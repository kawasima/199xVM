import java.lang.classfile.*;
import java.lang.classfile.attribute.CodeAttribute;
import java.lang.classfile.attribute.MethodParameterInfo;
import java.io.BufferedInputStream;
import java.io.ByteArrayInputStream;
import java.io.DataInputStream;
import java.io.EOFException;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.util.*;

/**
 * Checks class files the web compiler produced, for web/javac.test.ts. The
 * compilations come on standard input, each one a label, its classes and what
 * its `run()` returned (see `main`), so that no file is written for them. Every method
 * body is rebuilt through the Class-File API, which adds stack maps and computes
 * the frame sizes a method needs; a class whose max_stack or max_locals is
 * below those fails. The API finds branch targets in a class without stack maps
 * only up to version 50, so each class is read as version 50 and written back
 * at its own version. The rebuilt class is then loaded, so that HotSpot verifies
 * it. Prints one line per class: "OK", "SKIP" when a class it needs is not on
 * the JDK, or "FAIL" and the reason; a missing class of the compilation
 * itself fails the class that needs it (see `missing`). A compilation may
 * also have a run: a class name on its first line, then what its
 * `static String run()` returned on 199xVM, which for an exception is
 * "ERROR: " and its simple class name. The method is run on HotSpot too, the
 * classes defined again so that it initializes them in its own order, and a
 * different result fails the class: loading verifies a class but resolves
 * none of the methods it invokes. Last, the Signature and MethodParameters
 * attributes of each class are checked, which loading does not read (see
 * `Signatures`).
 */
public class VerifyClasses {
    /**
     * Reads compilations from standard input until it ends, each one a text,
     * its label; an int, the number of its classes, and for each a text, its
     * binary name, and its bytes; then a text, its run, or the int -1 for
     * none. An int is four bytes, big-endian, and bytes and a text are an
     * int, their length, and as many bytes, a text's in UTF-8. Prints a line
     * "label class result" for each class.
     */
    public static void main(String[] args) throws Exception {
        DataInputStream in = new DataInputStream(new BufferedInputStream(System.in));
        while (true) {
            String label;
            try {
                label = text(in);
            } catch (EOFException end) {
                return;
            }
            Map<String, byte[]> classes = new TreeMap<>();
            for (int n = in.readInt(); n > 0; n--) classes.put(text(in), bytes(in));
            String run = text(in);
            verify(classes, run).forEach((name, result) -> System.out.println(label + " " + name + " " + result.replace('\n', ' ')));
        }
    }

    static byte[] bytes(DataInputStream in) throws IOException {
        int length = in.readInt();
        return length < 0 ? null : in.readNBytes(length);
    }

    static String text(DataInputStream in) throws IOException {
        byte[] bytes = bytes(in);
        return bytes == null ? null : new String(bytes, StandardCharsets.UTF_8);
    }

    /**
     * The result for each class of one compilation, `classes` by binary
     * name; `run` is what a file `run.expected` holds, or null.
     */
    static Map<String, String> verify(Map<String, byte[]> classes, String run) throws Exception {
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
            byte[] original = classes.get(name);
            try {
                ClassFile.of().parse(original);
            } catch (Throwable e) {
                results.put(name, "FAIL malformed class file: " + e);
                continue;
            }
            try {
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
            results.put(name, result);
        }
        // Every class, however it loaded: what its signatures say does not depend on what loading needs.
        Signatures signatures = new Signatures(classes, loader);
        for (String name : classes.keySet()) results.merge(name, signatures.check(name), VerifyClasses::worse);
        if (run != null) {
            int nl = run.indexOf('\n');
            String name = run.substring(0, nl), expected = run.substring(nl + 1);
            if ("OK".equals(results.get(name))) results.put(name, run(loaderOf(n -> rebuilt.getOrDefault(n, classes.get(n))), name, expected));
        }
        return results;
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
        String what = e == null ? "missing class " + name : e.toString();
        return (nested > 0 && classes.containsKey(name.substring(0, nested)) ? "FAIL " : "SKIP ") + what;
    }

    /** Of two results, the one that says less is right: "FAIL" before "SKIP" before "OK". */
    static String worse(String a, String b) {
        for (String kind : List.of("FAIL", "SKIP")) {
            if (a.startsWith(kind)) return a;
            if (b.startsWith(kind)) return b;
        }
        return a;
    }

    /**
     * Checks the Signature attributes (JVMS 4.7.9) and the MethodParameters
     * attributes (JVMS 4.7.24) of the classes of one compilation, by the rules
     * themselves, on the class files: reflection reads both, but falls back to
     * the descriptor where they disagree with it, and lists the members of a
     * class only when it can load every class they name. Each declaration is
     * checked on its own:
     * <ul>
     * <li>its signature parses;
     * <li>each type variable in it is declared in its scope: of the method,
     *     then of the class, then of the method or class it is declared in,
     *     as reflection resolves it ({@code sun.reflect.generics.scope});
     * <li>each parameterized class type has as many type arguments as its
     *     class has type parameters;
     * <li>that of a field or a record component is of a reference type;
     * <li>it erases (JLS 4.6) to the types the class file gives without it:
     *     the superclass and superinterfaces, the field type, the return
     *     type, the thrown types where it gives them, and the parameter types
     *     of a method, or for a constructor, of the parameters it declares
     *     (see {@code declaredParameters});
     * <li>its MethodParameters attribute has a parameter for each of the
     *     descriptor's, with flags and names JVMS 4.7.24 allows.
     * </ul>
     * A failure names the rule it breaks first ({@code broken}): malformed,
     * scope, arity, reference type, erasure, declared parameters,
     * MethodParameters count, parameter flags, parameter names or
     * EnclosingMethod; one that names none is a failure of the verifier.
     * A class is looked up only to count its type parameters, so a missing
     * class named elsewhere is no error, as it is none in a descriptor. A
     * declaration whose check needs a class missing from the JDK is
     * skipped, the others still checked (see {@code missing}). A class file
     * that does not parse fails its own class, and the declarations of
     * others whose checks need it.
     */
    static final class Signatures {
        private final Map<String, byte[]> classes;
        private final ClassLoader loader;
        /** The class files of the compilation, by internal name. */
        private final Map<String, byte[]> files = new HashMap<>();
        private final Map<String, ClassModel> models = new HashMap<>();
        private final Map<String, Scope> classScopes = new HashMap<>();

        Signatures(Map<String, byte[]> classes, ClassLoader loader) {
            this.classes = classes;
            this.loader = loader;
            classes.forEach((name, bytes) -> files.put(name.replace('.', '/'), bytes));
        }

        /** The class file of class `c` of the compilation, parsed; null for a class not in it. */
        private ClassModel model(String c) {
            if (!files.containsKey(c)) return null;
            return models.computeIfAbsent(c, n -> ClassFile.of().parse(files.get(n)));
        }

        /** A class a declaration names that is not in the compilation nor on the JDK. */
        static final class Missing extends RuntimeException {
            final String className;
            Missing(String className, Throwable cause) { super(className, cause); this.className = className; }
        }

        /** Type variables in scope: those a declaration declares, then those of the scope around it. */
        record Scope(List<Signature.TypeParam> declared, Scope enclosing) {
            /** The scope type variable `name` is declared in, with its declaration. */
            Map.Entry<Signature.TypeParam, Scope> lookup(String name) {
                for (Scope s = this; s != null; s = s.enclosing)
                    for (var p : s.declared) if (p.identifier().equals(name)) return Map.entry(p, s);
                throw broken("scope", "type variable " + name + " is not in scope");
            }
        }

        String check(String className) {
            ClassModel model;
            try {
                model = model(className.replace('.', '/'));
            } catch (Throwable e) {
                return "FAIL " + className + ": malformed class file: " + e;
            }
            String c = model.thisClass().asInternalName();
            List<Map.Entry<String, Runnable>> declarations = new ArrayList<>();
            declarations.add(Map.entry(c, () -> model.findAttribute(Attributes.signature()).ifPresent(a -> {
                ClassSignature cs = parsed(ClassSignature::parseFrom, a.signature().stringValue());
                Scope scope = classScope(c);
                typeParameters(cs.typeParameters(), scope);
                walk(cs.superclassSignature(), scope);
                cs.superinterfaceSignatures().forEach(i -> walk(i, scope));
                same("erasure", "superclass", erase(cs.superclassSignature(), scope), "L" + model.superclass().map(e -> e.asInternalName()).orElse("") + ";");
                same("erasure", "superinterfaces", cs.superinterfaceSignatures().stream().map(i -> erase(i, scope)).toList(),
                    model.interfaces().stream().map(i -> "L" + i.asInternalName() + ";").toList());
            })));
            for (FieldModel f : model.fields())
                declarations.add(Map.entry(c + "." + f.fieldName(), () -> field(c, f, f.fieldType().stringValue())));
            model.findAttribute(Attributes.record()).ifPresent(r -> {
                for (var rc : r.components())
                    declarations.add(Map.entry(c + "." + rc.name() + " (component)", () -> field(c, rc, rc.descriptor().stringValue())));
            });
            for (MethodModel m : model.methods())
                declarations.add(Map.entry(c + "." + m.methodName() + m.methodType(), () -> method(model, m)));
            // A nested class of the compilation, which the InnerClasses attribute names, is in it (JLS 13.1).
            declarations.add(Map.entry(c + " InnerClasses", () -> model.findAttribute(Attributes.innerClasses()).ifPresent(a -> {
                for (var i : a.classes()) {
                    String inner = i.innerClass().asInternalName();
                    if (!files.containsKey(inner) && missing(classes, inner, null).startsWith("FAIL")) throw new Missing(inner, null);
                }
            })));
            String skip = null;
            for (var d : declarations) {
                try {
                    d.getValue().run();
                } catch (Missing e) {
                    String result = missing(classes, e.className, e.getCause());
                    if (result.startsWith("FAIL")) return "FAIL " + d.getKey() + ": " + result.substring(5);
                    if (skip == null) skip = "SKIP " + d.getKey() + ": " + result.substring(5);
                } catch (AssertionError e) {
                    return "FAIL " + d.getKey() + ": " + e.getMessage();
                } catch (Throwable e) {
                    return "FAIL " + d.getKey() + ": no rule, " + e;
                }
            }
            return skip == null ? "OK" : skip;
        }

        /** A field or record component of class `c` with descriptor `descriptor`. */
        private void field(String c, AttributedElement e, String descriptor) {
            e.findAttribute(Attributes.signature()).ifPresent(a -> {
                Signature sig = parsed(Signature::parseFrom, a.signature().stringValue());
                if (!(sig instanceof Signature.RefTypeSig)) throw broken("reference type", "type " + sig.signatureString() + " is no reference type");
                Scope scope = classScope(c);
                walk(sig, scope);
                same("erasure", "type", erase(sig, scope), descriptor);
            });
        }

        private void method(ClassModel model, MethodModel m) {
            String c = model.thisClass().asInternalName();
            var type = java.lang.constant.MethodTypeDesc.ofDescriptor(m.methodType().stringValue());
            List<String> params = type.parameterList().stream().map(java.lang.constant.ClassDesc::descriptorString).toList();
            var parameters = m.findAttribute(Attributes.methodParameters()).map(a -> a.parameters()).orElse(null);
            if (parameters != null) {
                same("MethodParameters count", "parameters", parameters.size(), params.size());
                for (var p : parameters) {
                    if ((p.flagsMask() & ~(0x0010 | 0x1000 | 0x8000)) != 0) throw broken("parameter flags", "0x" + Integer.toHexString(p.flagsMask()));
                    p.name().map(n -> n.stringValue()).filter(n -> n.isEmpty() || n.chars().anyMatch(ch -> ".;[/".indexOf(ch) >= 0))
                        .ifPresent(n -> { throw broken("parameter names", "\"" + n + "\""); });
                }
            }
            m.findAttribute(Attributes.signature()).ifPresent(a -> {
                MethodSignature ms = parsed(MethodSignature::parseFrom, a.signature().stringValue());
                Scope scope = new Scope(ms.typeParameters(), classScope(c));
                typeParameters(ms.typeParameters(), scope);
                ms.arguments().forEach(x -> walk(x, scope));
                walk(ms.result(), scope);
                ms.throwableSignatures().forEach(x -> walk(x, scope));
                same("erasure", "return type", erase(ms.result(), scope), type.returnType().descriptorString());
                List<String> args = ms.arguments().stream().map(x -> erase(x, scope)).toList();
                same("erasure", "parameters", args, m.methodName().equalsString("<init>") ? declaredParameters(model, params, parameters, args.size()) : params);
                if (!ms.throwableSignatures().isEmpty()) {
                    same("erasure", "thrown types", ms.throwableSignatures().stream().map(x -> erase(x, scope)).toList(),
                        m.findAttribute(Attributes.exceptions()).map(e -> e.exceptions().stream().map(x -> "L" + x.asInternalName() + ";").toList()).orElse(List.of()));
                }
            });
        }

        /**
         * The parameters of `params`, those of a constructor of class `model`,
         * that the constructor declares, and so its Signature attribute gives
         * when it has one, as javac writes it: without those the compiler adds
         * (JLS 13.1). Before them come an enum's name and ordinal, or the
         * enclosing instance of an inner class: of a member class that is not
         * static, or of a local or anonymous class whose MethodParameters
         * attribute marks its first parameter, as a compiler marks an
         * enclosing instance and a local class in a static context has none.
         * After them, a local or anonymous class has the variables it
         * captures, all of which MethodParameters marks synthetic when there
         * is one; without one, those are not checked. So has a member class
         * of a local or anonymous class, which reads them from the body of a
         * class around it; its MethodParameters, which it has for its
         * enclosing instance, tells them. A record has none of
         * these. MethodParameters, when there is one, must mark those added
         * before too, and none declared synthetic. `count` is how many the
         * signature gives.
         */
        private static List<String> declaredParameters(ClassModel model, List<String> params, List<MethodParameterInfo> flags, int count) {
            String c = model.thisClass().asInternalName();
            boolean local = model.findAttribute(Attributes.enclosingMethod()).isPresent();
            boolean marked = flags != null && !flags.isEmpty() && (flags.getFirst().flagsMask() & (0x1000 | 0x8000)) != 0;
            boolean member = model.findAttribute(Attributes.innerClasses()).stream().flatMap(a -> a.classes().stream())
                .anyMatch(i -> i.innerClass().asInternalName().equals(c) && i.outerClass().isPresent() && (i.flagsMask() & 0x0008) == 0);
            int before = (model.flags().flagsMask() & 0x4000) != 0 ? 2
                : model.findAttribute(Attributes.record()).isPresent() ? 0
                : (local ? marked : member) ? 1 : 0;
            int after = params.size() - before - count;
            boolean capturedMarked = flags != null && after > 0
                && flags.subList(params.size() - after, params.size()).stream().allMatch(f -> (f.flagsMask() & 0x1000) != 0);
            if (after < 0 || after > 0 && !local && !capturedMarked)
                throw broken("declared parameters", count + " parameters are not those declared of " + params + ", " + before + " added before them");
            if (flags != null) {
                for (int i = 0; i < params.size(); i++) {
                    int mask = flags.get(i).flagsMask();
                    boolean marks = i < before ? (mask & (0x1000 | 0x8000)) != 0 : i >= before + count ? (mask & 0x1000) != 0 : (mask & 0x1000) == 0;
                    if (!marks) throw broken("parameter flags", "parameter " + i + " of " + params + " is marked 0x" + Integer.toHexString(mask)
                        + (i < before ? ", which the compiler adds before those declared" : i >= before + count ? ", which the compiler adds after those declared" : ", which is declared"));
                }
            }
            return params.subList(before, before + count);
        }

        /**
         * The type variables in scope in class `c`: its own, then those of the
         * method or class it is declared in, as reflection resolves them,
         * whether the class is static or not ({@code ClassScope}).
         */
        private Scope classScope(String c) {
            if (classScopes.containsKey(c)) return classScopes.get(c);
            ClassModel model = model(c);
            if (model == null) throw new Missing(c, null);
            Scope enclosing = null;
            var em = model.findAttribute(Attributes.enclosingMethod());
            if (em.isPresent()) {
                String outer = em.get().enclosingClass().asInternalName();
                enclosing = classScope(outer);
                var name = em.get().enclosingMethodName();
                var desc = em.get().enclosingMethodType();
                if (name.isPresent() && desc.isPresent()) {
                    MethodModel around = model(outer).methods().stream()
                        .filter(x -> x.methodName().equals(name.get()) && x.methodType().equals(desc.get())).findFirst()
                        .orElseThrow(() -> broken("EnclosingMethod", "names no method of " + outer));
                    var sig = around.findAttribute(Attributes.signature());
                    if (sig.isPresent()) enclosing = new Scope(parsed(MethodSignature::parseFrom, sig.get().signature().stringValue()).typeParameters(), enclosing);
                }
            } else {
                var outer = model.findAttribute(Attributes.innerClasses()).stream().flatMap(a -> a.classes().stream())
                    .filter(i -> i.innerClass().asInternalName().equals(c) && i.outerClass().isPresent()).findFirst();
                if (outer.isPresent()) enclosing = classScope(outer.get().outerClass().get().asInternalName());
            }
            var sig = model.findAttribute(Attributes.signature());
            Scope scope = new Scope(sig.map(a -> parsed(ClassSignature::parseFrom, a.signature().stringValue()).typeParameters()).orElse(List.of()), enclosing);
            classScopes.put(c, scope);
            return scope;
        }

        private void typeParameters(List<Signature.TypeParam> params, Scope scope) {
            for (var p : params) {
                p.classBound().ifPresent(b -> walk(b, scope));
                p.interfaceBounds().forEach(b -> walk(b, scope));
            }
        }

        /** Check that every type variable in `sig` is in `scope` and every parameterized type has its class's number of type arguments. */
        private void walk(Signature sig, Scope scope) {
            switch (sig) {
                case Signature.ClassTypeSig t -> {
                    t.outerType().ifPresent(o -> walk(o, scope));
                    if (!t.typeArgs().isEmpty()) same("arity", "type arguments of " + binaryName(t), t.typeArgs().size(), typeParameterCount(binaryName(t)));
                    for (var a : t.typeArgs()) if (a instanceof Signature.TypeArg.Bounded b) walk(b.boundType(), scope);
                }
                case Signature.ArrayTypeSig a -> walk(a.componentSignature(), scope);
                case Signature.TypeVarSig v -> scope.lookup(v.identifier());
                default -> { }
            }
        }

        /** The erasure of `sig` (JLS 4.6) in `scope`, as a descriptor: of a type variable, the erasure of its leftmost bound. */
        private String erase(Signature sig, Scope scope) {
            return switch (sig) {
                case Signature.ClassTypeSig t -> "L" + binaryName(t) + ";";
                case Signature.ArrayTypeSig a -> "[" + erase(a.componentSignature(), scope);
                case Signature.TypeVarSig v -> {
                    var declared = scope.lookup(v.identifier());
                    Signature.TypeParam p = declared.getKey();
                    yield p.classBound().map(b -> erase(b, declared.getValue()))
                        .orElseGet(() -> p.interfaceBounds().isEmpty() ? "Ljava/lang/Object;" : erase(p.interfaceBounds().getFirst(), declared.getValue()));
                }
                default -> sig.signatureString();
            };
        }

        private static String binaryName(Signature.ClassTypeSig t) {
            return t.outerType().map(o -> binaryName(o) + "$" + t.className()).orElse(t.className());
        }

        /** How many type parameters class `c` has, from its class file in the compilation or as the JDK has it. */
        private int typeParameterCount(String c) {
            ClassModel model = model(c);
            if (model != null)
                return model.findAttribute(Attributes.signature()).map(a -> parsed(ClassSignature::parseFrom, a.signature().stringValue()).typeParameters().size()).orElse(0);
            try {
                return Class.forName(c.replace('/', '.'), false, loader).getTypeParameters().length;
            } catch (ClassNotFoundException | LinkageError e) {
                throw new Missing(c, e);
            }
        }

        /** Check, by rule `rule`, that `actual` is `expected`, what the class file gives of `what`. */
        private static void same(String rule, String what, Object actual, Object expected) {
            if (!actual.equals(expected)) throw broken(rule, what + " " + actual + " where the class file has " + expected);
        }

        /**
         * A failure of rule `rule`, which the result names first: a check
         * of the verifier is known to find what it is to find only when the
         * result says which rule found it.
         */
        static AssertionError broken(String rule, String detail) {
            return new AssertionError(rule + ": " + detail);
        }

        /** `text` parsed by `parse`, or a failure of rule "malformed" (JVMS 4.7.9.1). */
        private static <T> T parsed(java.util.function.Function<String, T> parse, String text) {
            try {
                return parse.apply(text);
            } catch (IllegalArgumentException e) {
                throw broken("malformed", text + ": " + e.getMessage());
            }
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
