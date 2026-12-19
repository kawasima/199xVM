import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;

/**
 * A symbolic reference that failed to resolve with a LinkageError keeps
 * failing (JVMS 5.4.3), even once its class can be loaded: later attempts
 * throw an error of the same class and message, without the first cause.
 */
public class ResolutionErrorTest {
    static final String MISSING_DEPENDENCY_B64 = "yv66vgAAADQADgoAAgADBwAEDAAFAAYBABBqYXZhL2xhbmcvT2JqZWN0AQAGPGluaXQ+AQADKClWCAAIAQAFZm91bmQHAAoBABhwaGFzZTAvTWlzc2luZ0RlcGVuZGVuY3kBAARDb2RlAQAIdG9TdHJpbmcBABQoKUxqYXZhL2xhbmcvU3RyaW5nOwAhAAkAAgAAAAAAAgABAAUABgABAAsAAAARAAEAAQAAAAUqtwABsQAAAAAAAQAMAA0AAQALAAAADwABAAEAAAADEgewAAAAAAAA";

    static final class LateLoader extends ClassLoader {
        boolean ready;

        LateLoader() {
            super(null);
        }

        @Override
        protected Class<?> findClass(String name) throws ClassNotFoundException {
            String encoded = name.equals("phase0.MissingClassCaller") ? LoaderPhase0Fixtures.MISSING_CLASS_CALLER_B64
                    : ready && name.equals("phase0.MissingDependency") ? MISSING_DEPENDENCY_B64
                    : null;
            if (encoded == null) {
                throw new ClassNotFoundException(name);
            }
            byte[] bytes = LoaderPhase0Fixtures.bytes(encoded);
            return defineClass(name, bytes, 0, bytes.length);
        }
    }

    public static String run() throws Exception {
        LateLoader loader = new LateLoader();
        Method run = loader.loadClass("phase0.MissingClassCaller").getDeclaredMethod("run", new Class<?>[0]);
        StringBuilder sb = new StringBuilder();
        sb.append(attempt(run)).append('\n');
        sb.append(attempt(run)).append('\n');
        loader.ready = true;
        sb.append(loader.loadClass("phase0.MissingDependency").getName()).append('\n');
        sb.append(attempt(run)).append('\n');

        // A caller defined afterwards resolves the class anew.
        LateLoader other = new LateLoader();
        other.ready = true;
        sb.append(attempt(other.loadClass("phase0.MissingClassCaller").getDeclaredMethod("run", new Class<?>[0])));
        return sb.toString();
    }

    static String attempt(Method method) throws Exception {
        try {
            return String.valueOf(method.invoke(null, new Object[0]));
        } catch (InvocationTargetException e) {
            Throwable t = e.getCause();
            return t + " <- " + t.getCause();
        }
    }

    public static void main(String[] args) throws Exception {
        System.out.println(run());
    }
}
