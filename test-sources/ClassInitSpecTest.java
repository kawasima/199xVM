/**
 * Tests class initialization as JVMS §5.5 specifies:
 * - an Error thrown by a static initializer propagates as it is
 * - when the superclass fails to initialize, the subclass is erroneous too
 * - a class initializes the superinterfaces that declare default methods,
 *   and only those
 */
public class ClassInitSpecTest {
    static final StringBuilder log = new StringBuilder();

    static String mark(String name) {
        log.append(name).append(' ');
        return name;
    }

    static class ThrowsError {
        static {
            if (true) throw new AssertionError("boom");
        }
        static void touch() {}
    }

    static class FailingSuper {
        static {
            if (true) throw new IllegalStateException("super");
        }
    }

    static class Sub extends FailingSuper {
        static void touch() {}
    }

    interface Plain {
        String P = mark("Plain");
    }

    interface WithDefault extends Plain {
        String W = mark("WithDefault");
        default void hello() {}
    }

    interface Inherits extends WithDefault {
        String I = mark("Inherits");
    }

    static class Impl implements Inherits {
        static {
            mark("Impl");
        }
        static void touch() {}
    }

    static String describe(Throwable t) {
        String name = t.getClass().getSimpleName();
        // JVMS names the cause of an ExceptionInInitializerError; HotSpot also
        // gives NoClassDefFoundError a cause, which the specification does not ask for.
        Throwable cause = t instanceof ExceptionInInitializerError ? t.getCause() : null;
        return cause == null ? name : name + "(" + cause.getClass().getSimpleName() + ")";
    }

    public static String run() {
        StringBuilder out = new StringBuilder();
        try {
            ThrowsError.touch();
        } catch (Throwable t) {
            out.append(describe(t)).append(',');
        }
        try {
            ThrowsError.touch();
        } catch (Throwable t) {
            out.append(describe(t)).append(';');
        }
        try {
            Sub.touch();
        } catch (Throwable t) {
            out.append(describe(t)).append(',');
        }
        try {
            Sub.touch();
        } catch (Throwable t) {
            out.append(describe(t)).append(':').append(t.getMessage()).append(';');
        }
        Impl.touch();
        out.append(log.toString().trim());
        return out.toString();
    }
}
