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
 * the JDK, or "FAIL" and the reason.
 */
public class VerifyClasses {
    public static void main(String[] args) throws Exception {
        for (String arg : args) {
            Path dir = Path.of(arg);
            Map<String, byte[]> classes = new TreeMap<>();
            try (var files = Files.list(dir)) {
                for (Path file : (Iterable<Path>) files::iterator) {
                    classes.put(file.getFileName().toString().replace(".class", ""), Files.readAllBytes(file));
                }
            }
            Map<String, byte[]> rebuilt = new HashMap<>();
            ClassLoader loader = new ClassLoader(VerifyClasses.class.getClassLoader()) {
                @Override
                protected Class<?> findClass(String name) throws ClassNotFoundException {
                    byte[] bytes = rebuilt.getOrDefault(name, classes.get(name));
                    if (bytes == null) throw new ClassNotFoundException(name);
                    return defineClass(name, bytes, 0, bytes.length);
                }
            };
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
                results.put(name, result);
            }
            results.forEach((name, result) -> System.out.println(dir.getFileName() + " " + name + " " + result.replace('\n', ' ')));
        }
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
