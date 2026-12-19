/**
 * A new thread starts with its creator's context class loader, or the system
 * class loader when it does not inherit (JDK 25 java.lang.Thread); an
 * explicit null stays null.
 */
public class ThreadContextClassLoaderTest {
    public static String run() throws Exception {
        Thread main = Thread.currentThread();
        ClassLoader original = main.getContextClassLoader();
        StringBuilder sb = new StringBuilder();
        sb.append(original == ClassLoader.getSystemClassLoader());
        ClassLoader custom = new ClassLoader(null) {};
        try {
            main.setContextClassLoader(custom);
            sb.append(',').append(new Thread(() -> {}).getContextClassLoader() == custom);
            Thread noInherit = new Thread(null, () -> {}, "t", 0, false);
            sb.append(',').append(noInherit.getContextClassLoader() == ClassLoader.getSystemClassLoader());
            ClassLoader[] seen = new ClassLoader[1];
            Thread started = new Thread(() -> seen[0] = Thread.currentThread().getContextClassLoader());
            started.start();
            started.join();
            sb.append(',').append(seen[0] == custom);
            main.setContextClassLoader(null);
            sb.append(',').append(main.getContextClassLoader());
            sb.append(',').append(new Thread(() -> {}).getContextClassLoader());
        } finally {
            main.setContextClassLoader(original);
        }
        return sb.toString();
    }
}
