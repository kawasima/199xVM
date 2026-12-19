/**
 * Tests what happens around a thread's run(): an uncaught exception goes to
 * the thread's handler, or through its ThreadGroup to the default handler,
 * and the thread's state and group follow its life.
 */
public class ThreadLifecycleTest {
    static void runAndJoin(Thread t) {
        t.start();
        try {
            t.join();
        } catch (InterruptedException e) {
            throw new RuntimeException(e);
        }
    }

    public static String run() {
        StringBuilder out = new StringBuilder();
        Thread main = Thread.currentThread();
        ThreadGroup group = main.getThreadGroup();
        out.append(group.getName()).append('<').append(group.getParent().getName()).append(';');

        Thread failing = new Thread(() -> {
            throw new IllegalStateException("own");
        }, "failing");
        out.append(failing.getState()).append(',')
           .append(failing.getThreadGroup() == group).append(',');
        failing.setUncaughtExceptionHandler((t, e) ->
            out.append(t.getName()).append(':').append(e.getMessage()).append(','));
        runAndJoin(failing);
        out.append(failing.getState()).append(',')
           .append(failing.getThreadGroup()).append(';');

        // Without its own handler, the thread's group hands the exception
        // to the default handler.
        Thread.setDefaultUncaughtExceptionHandler((t, e) ->
            out.append("default:").append(t.getName()).append(':').append(e.getMessage()).append(';'));
        try {
            runAndJoin(new Thread(() -> {
                throw new IllegalStateException("group");
            }, "plain"));
        } finally {
            Thread.setDefaultUncaughtExceptionHandler(null);
        }

        Object lock = new Object();
        synchronized (lock) {
            out.append(Thread.holdsLock(lock)).append(',');
        }
        out.append(Thread.holdsLock(lock));
        return out.toString();
    }
}
