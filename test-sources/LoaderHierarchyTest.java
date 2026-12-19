/**
 * The platform classes are the bootstrap loader's: their getClassLoader()
 * is null, and a loader whose parent is the bootstrap loader finds them but
 * not the application's classes, which the system loader defines after
 * delegating to the bootstrap loader.
 */
public class LoaderHierarchyTest {
    public static String run() throws Exception {
        ClassLoader system = ClassLoader.getSystemClassLoader();
        ClassLoader isolated = new ClassLoader(null) {};
        StringBuilder sb = new StringBuilder();
        sb.append(String.class.getClassLoader()).append(',')
          .append(java.util.ArrayList.class.getClassLoader()).append(',')
          .append(LoaderHierarchyTest.class.getClassLoader() == system).append(',')
          .append(system.loadClass("java.lang.String") == String.class).append(',')
          .append(isolated.loadClass("java.util.ArrayList") == java.util.ArrayList.class).append(',')
          .append(find(isolated, "LoaderHierarchyTest")).append(',')
          .append(forName("LoaderHierarchyTest", null)).append(',')
          .append(forName("java.lang.Integer", null)).append(',')
          .append(forName("LoaderHierarchyTest", system));
        return sb.toString();
    }

    static String find(ClassLoader loader, String name) {
        try {
            return loader.loadClass(name).getName();
        } catch (ClassNotFoundException e) {
            return "CNFE";
        }
    }

    static String forName(String name, ClassLoader loader) {
        try {
            return Class.forName(name, false, loader).getName();
        } catch (ClassNotFoundException e) {
            return "CNFE";
        }
    }

    public static void main(String[] args) throws Exception {
        System.out.println(run());
    }
}
