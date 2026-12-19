import java.lang.reflect.InvocationTargetException;

/**
 * Reflection throws what initializing a class throws as it is (JLS 12.4.2):
 * an ExceptionInInitializerError the first time, a NoClassDefFoundError
 * after. Only what the invoked method or constructor throws is wrapped in an
 * InvocationTargetException.
 */
public class ReflectionInitFailureTest {
    static class BadConstructed {
        static { if (true) throw new IllegalStateException("ctor clinit"); }
        BadConstructed() {}
    }

    static class BadInvoked {
        static { if (true) throw new IllegalStateException("method clinit"); }
        static String m() { return "m"; }
    }

    static class Throwing {
        Throwing() { throw new UnsupportedOperationException("from ctor"); }
        static String m() { throw new UnsupportedOperationException("from method"); }
    }

    static abstract class Abstract {}

    public static String run() throws Exception {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < 2; i++) {
            sb.append(thrown(() -> BadConstructed.class.getDeclaredConstructor().newInstance())).append(';');
        }
        for (int i = 0; i < 2; i++) {
            sb.append(thrown(() -> BadInvoked.class.getDeclaredMethod("m").invoke(null))).append(';');
        }
        sb.append(thrown(() -> Throwing.class.getDeclaredConstructor().newInstance())).append(';');
        sb.append(thrown(() -> Throwing.class.getDeclaredMethod("m").invoke(null))).append(';');
        sb.append(thrown(() -> Abstract.class.getDeclaredConstructor().newInstance()));
        return sb.toString();
    }

    interface Action { Object run() throws Exception; }

    static String thrown(Action action) {
        try {
            return "returned " + action.run();
        } catch (InvocationTargetException e) {
            return "ITE(" + e.getCause().getClass().getSimpleName() + ")";
        } catch (Throwable t) {
            return t.getClass().getSimpleName();
        }
    }
}
