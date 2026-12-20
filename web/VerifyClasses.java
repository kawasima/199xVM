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
 * the JDK, or "FAIL" and the reason. A directory may also hold a file
 * `run.expected`: a class name on its first line, then what its
 * `static String run()` returned on 199xVM, which for an exception is
 * "ERROR: " and its simple class name. The method is run on HotSpot too, the
 * classes defined again so that it initializes them in its own order, and a
 * different result fails the class: loading verifies a class but resolves
 * none of the methods it invokes. Last, reflection reads the Signature
 * attributes of each class that loads, which loading does not.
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
                    results.put(name, e.getMessage() != null && e.getMessage().contains("Could not resolve class")
                        ? "SKIP " + e.getMessage() : "FAIL " + e);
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
                    result = "SKIP " + e.getMessage();
                } catch (Throwable e) {
                    result = "FAIL " + e;
                }
                if (result.equals("OK")) {
                    String malformed = malformedSignature(Class.forName(name, false, loader));
                    if (malformed != null) result = "FAIL " + malformed;
                }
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

    /**
     * What reflection finds wrong in the Signature attributes of class `c` and
     * its members (JVMS 4.7.9), which loading does not read; null when it reads
     * them all, or cannot as a class they name is not on the JDK.
     */
    static String malformedSignature(Class<?> c) {
        try {
            List<String> types = new ArrayList<>();
            for (var v : c.getTypeParameters()) for (var b : v.getBounds()) types.add(b.getTypeName());
            if (c.getGenericSuperclass() != null) types.add(c.getGenericSuperclass().getTypeName());
            for (var i : c.getGenericInterfaces()) types.add(i.getTypeName());
            for (var f : c.getDeclaredFields()) types.add(f.toGenericString());
            for (var m : c.getDeclaredMethods()) types.add(m.toGenericString());
            for (var k : c.getDeclaredConstructors()) types.add(k.toGenericString());
            if (c.isRecord()) for (var r : c.getRecordComponents()) types.add(r.getGenericType().getTypeName());
            return null;
        } catch (java.lang.reflect.GenericSignatureFormatError | java.lang.reflect.MalformedParameterizedTypeException e) {
            return "Signature " + e;
        } catch (Throwable e) {
            return null;
        }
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
