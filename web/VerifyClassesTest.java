import java.lang.classfile.*;
import java.lang.classfile.attribute.*;
import java.lang.classfile.constantpool.ConstantPoolBuilder;
import java.net.URI;
import java.util.*;
import java.util.concurrent.CompletableFuture;
import java.util.function.Function;
import javax.tools.*;

/**
 * Checks VerifyClasses on class files javac writes and on copies made wrong
 * in one place each: what it is to find wrong fails, and what it cannot check
 * without a class missing from the JDK does not hide what it can. Run by
 * web/javac.test.ts, it prints "VerifyClassesTest: ok", or a line
 * "VerifyClassesTest: " and the case for each case that went otherwise.
 * Before them, it checks the compilations on standard input as VerifyClasses
 * does, while javac compiles the source of the cases, so that one JVM runs
 * both.
 */
public class VerifyClassesTest {
    static final String SOURCE = """
        import java.util.*;
        public class K<T> {
            List<String> f;
            T t;
            int n;
            Ext<String> ext;
            List<String> m() { return null; }
            void none() {}
            void one(String s) {}
            K(List<String> l) {}
            class In { In(T t) {} }
            private class Priv { Priv(List<T> l) {} }
            static class Nested { Nested(List<String> l) {} }
            enum E { A(List.of()); E(List<String> l) {} }
            record R(List<String> l) { R {} }
            <X> void local(X x, List<String> captured) {
                class Local { Local(List<X> l) { captured.size(); } }
                new Local(null);
            }
            static void inStatic(List<String> captured) {
                class StaticLocal<Y> { StaticLocal(Y y) { captured.size(); } }
                new StaticLocal<>(null);
            }
        }
        class Ext<E> {}
        """;

    static int failures = 0;

    public static void main(String[] args) throws Exception {
        CompletableFuture<Map<String, byte[]>> compiled = CompletableFuture.supplyAsync(() -> compile(SOURCE));
        VerifyClasses.main(args);
        Map<String, byte[]> javac = compiled.join();
        for (String name : javac.keySet()) expect("what javac writes", javac, Map.of(), name, "OK");

        expect("a parameterized type with more type arguments than its class has type parameters, which toGenericString turns into text",
            javac, Map.of("K", signature("m", "()Ljava/util/List<Ljava/lang/String;Ljava/lang/String;>;")), "K", "FAIL K.m()Ljava/util/List;: arity");
        expect("a type variable not in scope", javac, Map.of("K", signature("f", "Ljava/util/List<TX;>;")), "K", "FAIL K.f: scope");
        expect("a type that does not erase to the descriptor's", javac, Map.of("K", signature("f", "Ljava/util/Set<Ljava/lang/String;>;")), "K", "FAIL K.f: erasure");
        expect("a malformed signature", javac, Map.of("K", signature("t", "TT")), "K", "FAIL K.t: malformed");
        expect("a parameter in the signature of a method that has none, where reflection falls back to the descriptor",
            javac, Map.of("K", signature("none", "(TT;)V")), "K", "FAIL K.none()V: erasure");
        expect("two parameters in the signature of a method that has one",
            javac, Map.of("K", signature("one", "(TT;TT;)V")), "K", "FAIL K.one(Ljava/lang/String;)V: erasure");
        expect("a constructor's signature that is not of the parameters it declares",
            javac, Map.of("K$In", signature("<init>", "(Ljava/lang/String;)V")), "K$In", "FAIL K$In.<init>(LK;Ljava/lang/Object;)V: erasure");
        expect("a constructor's signature without the parameters a top level class's constructor declares",
            javac, Map.of("K", signature("<init>", "()V")), "K", "FAIL K.<init>(Ljava/util/List;)V: declared parameters");
        expect("an enum constructor's signature with the name and ordinal the compiler adds",
            javac, Map.of("K$E", signature("<init>", "(Ljava/lang/String;ILjava/util/List<Ljava/lang/String;>;)V")), "K$E", "FAIL K$E.<init>(Ljava/lang/String;ILjava/util/List;)V: declared parameters");
        expect("a local class's constructor's signature with the variable it captures",
            javac, Map.of("K$1Local", signature("<init>", "(Ljava/util/List<TX;>;Ljava/util/List<Ljava/lang/String;>;)V")), "K$1Local", "FAIL K$1Local.<init>(LK;Ljava/util/List;Ljava/util/List;)V: parameter flags");
        expect("a constructor's declared parameter MethodParameters marks synthetic",
            javac, Map.of("K$In", methodParameters("<init>", 0x8010, 0x1000)), "K$In", "FAIL K$In.<init>(LK;Ljava/lang/Object;)V: parameter flags");
        expect("an enclosing instance MethodParameters does not mark",
            javac, Map.of("K$In", methodParameters("<init>", 0x0010, 0)), "K$In", "FAIL K$In.<init>(LK;Ljava/lang/Object;)V: parameter flags");
        expect("a captured variable MethodParameters does not mark",
            javac, Map.of("K$1StaticLocal", methodParameters("<init>", 0, 0x0010)), "K$1StaticLocal", "FAIL K$1StaticLocal.<init>(Ljava/lang/Object;Ljava/util/List;)V: parameter flags");
        expect("a field signature of a primitive type, which erases to the descriptor", javac, Map.of("K", signature("n", "I")), "K", "FAIL K.n: reference type");
        expect("a MethodParameters attribute with fewer parameters than the descriptor",
            javac, Map.of("K$In", methodParameters("<init>", 0x8010)), "K$In", "FAIL K$In.<init>(LK;Ljava/lang/Object;)V: MethodParameters count");

        Map<String, byte[]> withoutExt = new TreeMap<>(javac);
        withoutExt.remove("Ext");
        expect("a parameterized type of a class missing from the JDK, whose type parameters it cannot count", withoutExt, Map.of(), "K", "SKIP K.ext: java.lang.ClassNotFoundException: Ext");
        expect("a bad method beside a field that cannot be checked",
            withoutExt, Map.of("K", signature("m", "()Ljava/util/List<Ljava/lang/String;Ljava/lang/String;>;")), "K", "FAIL K.m()Ljava/util/List;: arity");
        expect("a signature naming a class missing from the JDK as a type argument only",
            javac, Map.of("K", signature("<init>", "(Ljava/util/List<Lno/Such;>;)V")), "K", "OK");

        Map<String, byte[]> withMalformed = new TreeMap<>(javac);
        withMalformed.put("Bad", new byte[] {(byte) 0xCA, (byte) 0xFE});
        expect("a class file that does not parse", withMalformed, Map.of(), "Bad", "FAIL malformed class file");
        expect("a class beside a class file that does not parse", withMalformed, Map.of(), "K", "OK");

        Map<String, byte[]> withoutIn = new TreeMap<>(javac);
        withoutIn.remove("K$In");
        expect("a nested class of the compilation missing", withoutIn, Map.of(), "K", "FAIL K InnerClasses: missing class K$In");

        if (failures == 0) System.out.println("VerifyClassesTest: ok");
    }

    /** Check that VerifyClasses reports for class `name` of `classes`, each of `changes` changed, a result starting with `expected`. */
    static void expect(String what, Map<String, byte[]> classes, Map<String, ClassTransform> changes, String name, String expected) throws Exception {
        Map<String, byte[]> changed = new TreeMap<>(classes);
        changes.forEach((c, change) -> changed.put(c, ClassFile.of().transformClass(ClassFile.of().parse(changed.get(c)), change)));
        String result = VerifyClasses.verify(changed, null).get(name);
        if (result == null || !result.startsWith(expected)) {
            failures++;
            System.out.println("VerifyClassesTest: " + what + ": expected " + expected + ", got " + result);
        }
    }

    /** The class file written anew with member `member`'s Signature attribute `sig`. */
    static ClassTransform signature(String member, String sig) {
        return replacing(member, SignatureAttribute.class, pool -> SignatureAttribute.of(pool.utf8Entry(sig)));
    }

    /** The class file written anew with member `member`'s MethodParameters attribute having parameters of flags `flags`, unnamed. */
    static ClassTransform methodParameters(String member, int... flags) {
        return replacing(member, MethodParametersAttribute.class, pool -> MethodParametersAttribute.of(
            Arrays.stream(flags).mapToObj(f -> MethodParameterInfo.ofParameter(Optional.empty(), f)).toList()));
    }

    /** A class file with the attribute of class `kind` of the field or method named `member` replaced by what `make` makes. */
    static ClassTransform replacing(String member, Class<? extends Attribute<?>> kind, Function<ConstantPoolBuilder, Attribute<?>> make) {
        return (builder, e) -> {
            if (e instanceof FieldModel f && f.fieldName().equalsString(member)) {
                builder.transformField(f, FieldTransform.dropping(kind::isInstance)
                    .andThen(FieldTransform.endHandler(b -> b.with((FieldElement) make.apply(builder.constantPool())))));
            } else if (e instanceof MethodModel m && m.methodName().equalsString(member)) {
                builder.transformMethod(m, MethodTransform.dropping(kind::isInstance)
                    .andThen(MethodTransform.endHandler(b -> b.with((MethodElement) make.apply(builder.constantPool())))));
            } else {
                builder.with(e);
            }
        };
    }

    static Map<String, byte[]> compile(String source) {
        JavaCompiler compiler = ToolProvider.getSystemJavaCompiler();
        Map<String, byte[]> out = new TreeMap<>();
        var files = new ForwardingJavaFileManager<>(compiler.getStandardFileManager(null, null, null)) {
            @Override
            public JavaFileObject getJavaFileForOutput(Location location, String className, JavaFileObject.Kind kind, FileObject sibling) {
                return new SimpleJavaFileObject(URI.create("mem:///" + className + ".class"), kind) {
                    @Override
                    public java.io.OutputStream openOutputStream() {
                        return new java.io.ByteArrayOutputStream() {
                            @Override
                            public void close() { out.put(className, toByteArray()); }
                        };
                    }
                };
            }
        };
        var unit = new SimpleJavaFileObject(URI.create("string:///K.java"), JavaFileObject.Kind.SOURCE) {
            @Override
            public CharSequence getCharContent(boolean ignoreEncodingErrors) { return source; }
        };
        if (!compiler.getTask(null, files, null, null, null, List.of(unit)).call()) throw new IllegalStateException("javac failed");
        return out;
    }
}
