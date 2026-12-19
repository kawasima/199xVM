/**
 * Class.newInstance: the nullary constructor, its exceptions thrown as they
 * are, and InstantiationException for a class that cannot be instantiated or
 * has no nullary constructor.
 */
public class ClassNewInstanceTest {
    public static class Boom {
        public Boom() throws Exception {
            throw new java.io.IOException("boom");
        }
    }

    abstract static class Abstract { }

    @SuppressWarnings("deprecation")
    public static String run() {
        StringBuilder sb = new StringBuilder();
        try {
            sb.append(Class.forName("java.util.ArrayList").newInstance().getClass().getName());
        } catch (Throwable t) {
            sb.append(t);
        }
        sb.append('|');
        try {
            Boom.class.newInstance();
        } catch (Throwable t) {
            sb.append(t);
        }
        sb.append('|');
        try {
            Abstract.class.newInstance();
        } catch (Throwable t) {
            sb.append(t.getClass().getName());
        }
        sb.append('|');
        try {
            Integer.class.newInstance();
        } catch (Throwable t) {
            sb.append(t.getClass().getName());
        }
        return sb.toString();
    }
}
