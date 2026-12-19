import java.util.function.Supplier;

/**
 * Each lambda call site links once to its own hidden class (JDK 25
 * InnerClassLambdaMetafactory): not found by name, made in the caller's
 * loader, reused by the site, and initialized before it is instantiated. A
 * site whose implementation does not take the captured and interface
 * arguments fails to link with BootstrapMethodError.
 */
public class LambdaLinkageTest {
    // phase7.BadArity.run() links a Supplier whose implementation method
    // takes an int, which a no-argument get() cannot supply. Generated with
    // the JDK 25 ClassFile API: javac does not emit such a call site.
    static final String BAD_ARITY_B64 = "yv66vgAAAEUAHQEAD3BoYXNlNy9CYWRBcml0eQcAAQEABGltcGwBABUoSSlMamF2YS9sYW5nL09iamVjdDsBAANydW4BABQoKUxqYXZhL2xhbmcvU3RyaW5nOwEAImphdmEvbGFuZy9pbnZva2UvTGFtYmRhTWV0YWZhY3RvcnkHAAcBAAttZXRhZmFjdG9yeQEAzChMamF2YS9sYW5nL2ludm9rZS9NZXRob2RIYW5kbGVzJExvb2t1cDtMamF2YS9sYW5nL1N0cmluZztMamF2YS9sYW5nL2ludm9rZS9NZXRob2RUeXBlO0xqYXZhL2xhbmcvaW52b2tlL01ldGhvZFR5cGU7TGphdmEvbGFuZy9pbnZva2UvTWV0aG9kSGFuZGxlO0xqYXZhL2xhbmcvaW52b2tlL01ldGhvZFR5cGU7KUxqYXZhL2xhbmcvaW52b2tlL0NhbGxTaXRlOwwACQAKCgAIAAsPBgAMAQAUKClMamF2YS9sYW5nL09iamVjdDsQAA4MAAMABAoAAgAQDwYAEQEAA2dldAEAHygpTGphdmEvdXRpbC9mdW5jdGlvbi9TdXBwbGllcjsMABMAFBIAAAAVAQAGbGlua2VkCAAXAQAQamF2YS9sYW5nL09iamVjdAcAGQEABENvZGUBABBCb290c3RyYXBNZXRob2RzACEAAgAaAAAAAAACAAoAAwAEAAEAGwAAAA4AAQABAAAAAgGwAAAAAAAJAAUABgABABsAAAAVAAEAAAAAAAm6ABYAAFcSGLAAAAAAAAEAHAAAAAwAAQANAAMADwASAA8=";

    static Supplier<String> site(String s) {
        return () -> s;
    }

    public static String run() throws Exception {
        Supplier<String> a = site("a");
        Supplier<String> b = site("b");
        Supplier<String> other = () -> "other";
        Class<?> lambda = a.getClass();
        return a.get() + b.get() + other.get()
                + "," + (lambda == b.getClass())
                + "," + (lambda != other.getClass())
                + "," + lambda.isHidden()
                + "," + (lambda.getClassLoader() == LambdaLinkageTest.class.getClassLoader())
                + "," + forName(lambda.getName())
                + "," + badArity();
    }

    static String forName(String name) {
        try {
            return "found " + Class.forName(name);
        } catch (ClassNotFoundException e) {
            return "CNFE";
        }
    }

    static String badArity() throws Exception {
        LoaderPhase0Fixtures.BytesLoader loader = new LoaderPhase0Fixtures.BytesLoader(
                new String[] { "phase7.BadArity" },
                new byte[][] { LoaderPhase0Fixtures.bytes(BAD_ARITY_B64) });
        try {
            return LoaderPhase0Fixtures.invokeString(loader.loadClass("phase7.BadArity"), "run");
        } catch (java.lang.reflect.InvocationTargetException e) {
            return e.getCause().getClass().getSimpleName();
        }
    }
}
