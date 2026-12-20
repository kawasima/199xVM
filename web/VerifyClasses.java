import java.lang.classfile.*;
import java.lang.classfile.attribute.CodeAttribute;
import java.io.ByteArrayInputStream;
import java.nio.file.*;
import java.util.*;

/**
 * Checks class files the web compiler produced, for web/javac.test.ts. Each
 * argument is a directory holding the classes of one compilation. Every method
 * body is rebuilt through the Class-File API, which adds stack maps and computes
 * the frame sizes a method needs; a class whose max_stack or max_locals is
 * below those fails. The API finds branch targets in a class without stack maps
 * only up to version 50, so each class is read as version 50 and written back
 * at its own version. The rebuilt class is then loaded, so that HotSpot verifies
 * it. Prints one line per class: "OK", "SKIP" when a class it needs is not on
 * the JDK, or "FAIL" and the reason; a missing class of the compilation
 * itself fails the class that needs it (see `missing`). A directory may also
 * hold a file `run.expected`: a class name on its first line, then what its
 * `static String run()` returned on 199xVM, which for an exception is
 * "ERROR: " and its simple class name. The method is run on HotSpot too, the
 * classes defined again so that it initializes them in its own order, and a
 * different result fails the class: loading verifies a class but resolves
 * none of the methods it invokes. Last, reflection reads the Signature
 * attributes of each class that loads, which loading does not (see
 * `checkSignatures`).
 */
public class VerifyClasses {
    public static void main(String[] args) throws Exception {
        for (String arg : args) {
            Path dir = Path.of(arg);
            Map<String, byte[]> classes = new TreeMap<>();
            Path expectedRun = dir.resolve("run.expected");
            try (var files = Files.list(dir)) {
                for (Path file : (Iterable<Path>) files::iterator) {
                    if (file.equals(expectedRun)) continue;
                    classes.put(file.getFileName().toString().replace(".class", ""), Files.readAllBytes(file));
                }
            }
            Map<String, byte[]> rebuilt = new HashMap<>();
            ClassLoader loader = loaderOf(name -> rebuilt.getOrDefault(name, classes.get(name)));
            ClassHierarchyResolver ownClasses = ClassHierarchyResolver.ofResourceParsing(desc -> {
                byte[] bytes = classes.get(desc.descriptorString().replaceAll("^L|;$", "").replace('/', '.'));
                return bytes == null ? null : new ByteArrayInputStream(bytes);
            });
            ClassFile cf = ClassFile.of(
                ClassFile.ClassHierarchyResolverOption.of(
                    ownClasses.orElse(ClassHierarchyResolver.ofClassLoading(VerifyClasses.class.getClassLoader()))),
                ClassFile.ConstantPoolSharingOption.NEW_POOL);
            Map<String, String> results = new TreeMap<>();
            for (String name : classes.keySet()) {
                try {
                    byte[] original = classes.get(name);
                    ClassFileVersion version = ClassFileVersion.of((original[6] & 0xff) << 8 | (original[7] & 0xff), 0);
                    byte[] asVersion50 = original.clone();
                    asVersion50[6] = 0;
                    asVersion50[7] = 50;
                    ClassModel model = cf.parse(asVersion50);
                    byte[] bytes = cf.transformClass(model, ClassTransform.transformingMethodBodies(CodeTransform.ACCEPT_ALL)
                        .andThen((builder, element) -> builder.with(element instanceof ClassFileVersion ? version : element)));
                    String undersized = undersized(model, cf.parse(bytes));
                    if (undersized != null) results.put(name, "FAIL " + undersized);
                    else rebuilt.put(name, bytes);
                } catch (IllegalArgumentException e) {
                    var unresolved = e.getMessage() == null ? null : UNRESOLVED.matcher(e.getMessage());
                    results.put(name, unresolved != null && unresolved.find() ? missing(classes, unresolved.group(1), e) : "FAIL " + e);
                } catch (Throwable e) {
                    results.put(name, "FAIL " + e);
                }
            }
            for (String name : rebuilt.keySet()) {
                String result;
                try {
                    Class.forName(name, true, loader);
                    result = "OK";
                } catch (ExceptionInInitializerError e) {
                    result = "OK";
                } catch (NoClassDefFoundError e) {
                    result = missing(classes, e.getMessage(), e);
                } catch (Throwable e) {
                    result = "FAIL " + e;
                }
                if (result.equals("OK")) result = checkSignatures(classes, Class.forName(name, false, loader));
                results.put(name, result);
            }
            if (Files.exists(expectedRun)) {
                String text = Files.readString(expectedRun);
                int nl = text.indexOf('\n');
                String name = text.substring(0, nl), expected = text.substring(nl + 1);
                if ("OK".equals(results.get(name))) results.put(name, run(loaderOf(n -> rebuilt.getOrDefault(n, classes.get(n))), name, expected));
            }
            results.forEach((name, result) -> System.out.println(dir.getFileName() + " " + name + " " + result.replace('\n', ' ')));
        }
    }

    private static final java.util.regex.Pattern UNRESOLVED = java.util.regex.Pattern.compile("Could not resolve class (\\S+)");

    /**
     * What a class missing from the JDK and from the compilation `classes`
     * makes of the class that needs it: "SKIP", as the class cannot be checked
     * without it, unless it is a member, local or anonymous class of one in
     * `classes`, whose binary name starts with the name of its top level class
     * and a "$" (JLS 13.1): every such class is of the same compilation, so the
     * compiler did not write it, and the class fails.
     */
    static String missing(Map<String, byte[]> classes, String className, Throwable e) {
        String name = className.replace('/', '.');
        int nested = name.indexOf('$', name.lastIndexOf('.') + 1);
        return nested > 0 && classes.containsKey(name.substring(0, nested)) ? "FAIL " + e : "SKIP " + e;
    }

    /**
     * Whether reflection reads the Signature attributes of class `c` and of
     * each of its members (JVMS 4.7.9), which loading does not: "OK", or the
     * first declaration it fails on and why. A generic type is read when
     * reflection resolves every name in it, and every type variable to one in
     * scope; it is right when its erasure is the type the descriptor gives
     * (JLS 4.6), which reflection takes on trust. "SKIP" when a declaration
     * names a class missing from the JDK (see `missing`), which leaves the
     * other declarations checked.
     */
    static String checkSignatures(Map<String, byte[]> classes, Class<?> c) {
        List<Map.Entry<String, Runnable>> declarations = new ArrayList<>();
        declarations.add(Map.entry(c.getName(), () -> {
            typeParameters(c.getTypeParameters());
            if (c.getGenericSuperclass() != null) erasesTo(c.getGenericSuperclass(), c.getSuperclass());
            erasesTo(c.getGenericInterfaces(), c.getInterfaces());
        }));
        String skip = null;
        try {
            for (var f : c.getDeclaredFields()) declarations.add(Map.entry(f.toString(), () -> erasesTo(f.getGenericType(), f.getType())));
            for (var m : c.getDeclaredMethods()) declarations.add(Map.entry(m.toString(), () -> {
                executable(m);
                erasesTo(m.getGenericReturnType(), m.getReturnType());
            }));
            for (var k : c.getDeclaredConstructors()) declarations.add(Map.entry(k.toString(), () -> executable(k)));
            if (c.isRecord()) for (var r : c.getRecordComponents()) declarations.add(Map.entry(c.getName() + "." + r.getName(), () -> erasesTo(r.getGenericType(), r.getType())));
        } catch (NoClassDefFoundError e) {
            skip = missing(classes, e.getMessage(), e);
            if (skip.startsWith("FAIL")) return skip;
        }
        for (var d : declarations) {
            try {
                d.getValue().run();
            } catch (TypeNotPresentException e) {
                // Reflection throws it for a type variable not in scope too, with no cause.
                if (!(e.getCause() instanceof ClassNotFoundException)) return "FAIL " + d.getKey() + ": " + e;
                String result = missing(classes, e.typeName(), e);
                if (result.startsWith("FAIL")) return "FAIL " + d.getKey() + ": " + e;
                skip = skip == null ? "SKIP " + d.getKey() + ": " + e : skip;
            } catch (Throwable e) {
                return "FAIL " + d.getKey() + ": " + e;
            }
        }
        return skip == null ? "OK" : skip;
    }

    /** Check the generic types of executable `e`: of its type parameters, its parameters as `Parameter` matches them to the descriptor's, and what it throws. */
    static void executable(java.lang.reflect.Executable e) {
        typeParameters(e.getTypeParameters());
        for (var p : e.getParameters()) erasesTo(p.getParameterizedType(), p.getType());
        erasesTo(e.getGenericExceptionTypes(), e.getExceptionTypes());
    }

    /** Resolve the bounds of each type parameter of `vars`, which reflection reads only when asked. */
    static void typeParameters(java.lang.reflect.TypeVariable<?>[] vars) {
        for (var v : vars) for (var b : v.getBounds()) resolve(b);
    }

    static void erasesTo(java.lang.reflect.Type[] generic, Class<?>[] erased) {
        if (generic.length != erased.length) throw new AssertionError(Arrays.toString(generic) + " for " + Arrays.toString(erased));
        for (int i = 0; i < generic.length; i++) erasesTo(generic[i], erased[i]);
    }

    static void erasesTo(java.lang.reflect.Type generic, Class<?> erased) {
        resolve(generic);
        if (erasure(generic) != erased) throw new AssertionError(generic.getTypeName() + " does not erase to " + erased.getTypeName());
    }

    /** Resolve every type in `t`: reflection resolves a class name when asked, and leaves a type variable not in scope null. */
    static void resolve(java.lang.reflect.Type t) {
        switch (Objects.requireNonNull(t, "a type variable not in scope")) {
            case java.lang.reflect.ParameterizedType p -> {
                if (p.getOwnerType() != null) resolve(p.getOwnerType());
                for (var a : p.getActualTypeArguments()) resolve(a);
            }
            case java.lang.reflect.GenericArrayType a -> resolve(a.getGenericComponentType());
            case java.lang.reflect.WildcardType w -> {
                for (var b : w.getUpperBounds()) resolve(b);
                for (var b : w.getLowerBounds()) resolve(b);
            }
            default -> { }
        }
    }

    /** The erasure of `t` (JLS 4.6). */
    static Class<?> erasure(java.lang.reflect.Type t) {
        return switch (t) {
            case Class<?> k -> k;
            case java.lang.reflect.ParameterizedType p -> (Class<?>) p.getRawType();
            case java.lang.reflect.GenericArrayType a -> erasure(a.getGenericComponentType()).arrayType();
            case java.lang.reflect.TypeVariable<?> v -> erasure(v.getBounds()[0]);
            default -> throw new AssertionError("no erasure of " + t);
        };
    }

    /** A class loader that defines each class from the bytes `bytes` gives for its name. */
    static ClassLoader loaderOf(java.util.function.Function<String, byte[]> bytes) {
        return new ClassLoader(VerifyClasses.class.getClassLoader()) {
            @Override
            protected Class<?> findClass(String name) throws ClassNotFoundException {
                byte[] b = bytes.apply(name);
                if (b == null) throw new ClassNotFoundException(name);
                return defineClass(name, b, 0, b.length);
            }
        };
    }

    /** "OK" when `static String run()` of class `name` returns `expected` on HotSpot, or throws what it names, else "FAIL" and what it did. */
    static String run(ClassLoader loader, String name, String expected) {
        String actual;
        try {
            actual = String.valueOf(Class.forName(name, true, loader).getMethod("run").invoke(null));
        } catch (java.lang.reflect.InvocationTargetException e) {
            actual = "ERROR: " + e.getCause().getClass().getSimpleName() + ": " + e.getCause().getMessage();
        } catch (Throwable e) {
            return "FAIL run() " + e;
        }
        boolean same = expected.startsWith("ERROR: ")
            ? actual.startsWith(expected.substring(0, expected.indexOf(':', 7) + 1))
            : expected.equals(actual);
        return same ? "OK" : "FAIL run() returned " + actual + " where 199xVM returned " + expected;
    }

    /** A method of `original` whose max_stack or max_locals is below what `rebuilt` computed. */
    static String undersized(ClassModel original, ClassModel rebuilt) {
        for (int i = 0; i < original.methods().size(); i++) {
            var mine = original.methods().get(i).findAttribute(Attributes.code());
            var needed = rebuilt.methods().get(i).findAttribute(Attributes.code());
            if (mine.isEmpty() || needed.isEmpty()) continue;
            CodeAttribute m = mine.get(), n = needed.get();
            if (m.maxStack() < n.maxStack() || m.maxLocals() < n.maxLocals()) {
                return original.methods().get(i).methodName() + ": max_stack " + m.maxStack() + "/" + n.maxStack()
                    + ", max_locals " + m.maxLocals() + "/" + n.maxLocals();
            }
        }
        return null;
    }
}
