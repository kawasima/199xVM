import java.lang.reflect.InvocationTargetException;

/**
 * The built-in loaders are Java objects that run ClassLoader's delegation:
 * the system loader finds a class on the class path that nothing has loaded
 * yet, through its own loadClass or a loader that delegates to it. A
 * loader's ClassNotFoundException means "not found" only when it is the
 * exception thrown, not when it is the cause of another.
 */
public class LoaderContractTest {
    public static String run() throws Exception {
        ClassLoader system = ClassLoader.getSystemClassLoader();
        ClassLoader platform = system.getParent();
        StringBuilder sb = new StringBuilder();
        sb.append(system.getClass().getName()).append(',')
          .append(platform.getClass().getName()).append(',')
          .append(platform.getParent()).append(',')
          .append(ClassLoader.getPlatformClassLoader() == platform).append(',')
          .append(system.loadClass("LoaderContractUnreferenced").getClassLoader() == system).append(',')
          .append(new ClassLoader() {}.loadClass("LoaderContractUnreferencedToo").getName()).append(',')
          .append(find(system, "NoSuchClassAnywhere")).append(',')
          .append(find(platform, "LoaderContractTest")).append(';');

        Thread main = Thread.currentThread();
        sb.append(main.getName()).append(',')
          .append(main.getThreadGroup().getName()).append(',')
          .append(main.getPriority()).append(',')
          .append(main.isDaemon()).append(',')
          .append(main.getContextClassLoader() == system).append(';');

        ClassLoader loader = new ClassLoader(null) {
            @Override
            protected Class<?> findClass(String name) throws ClassNotFoundException {
                if (name.equals("phase0.MissingDependency")) {
                    throw new LinkageError("loader failure", new ClassNotFoundException(name));
                }
                if (name.equals("phase0.MissingClassCaller")) {
                    byte[] bytes = LoaderPhase0Fixtures.bytes(LoaderPhase0Fixtures.MISSING_CLASS_CALLER_B64);
                    return defineClass(name, bytes, 0, bytes.length);
                }
                throw new ClassNotFoundException(name);
            }
        };
        try {
            LoaderPhase0Fixtures.invokeString(loader.loadClass("phase0.MissingClassCaller"), "run");
        } catch (InvocationTargetException e) {
            sb.append(e.getCause()).append(" <- ").append(e.getCause().getCause());
        }
        return sb.toString();
    }

    static String find(ClassLoader loader, String name) {
        try {
            return loader.loadClass(name).getName();
        } catch (ClassNotFoundException e) {
            return "CNFE " + e.getMessage();
        }
    }

    public static void main(String[] args) throws Exception {
        System.out.println(run());
    }
}

class LoaderContractUnreferenced {}

class LoaderContractUnreferencedToo {}
