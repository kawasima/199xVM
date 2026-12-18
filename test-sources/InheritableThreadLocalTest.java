/**
 * Tests ThreadLocal and InheritableThreadLocal on green threads:
 * - a child receives the parent's value as it was when the child was constructed
 * - plain ThreadLocal values are not inherited
 * - childValue() is applied, and runs on the parent thread
 * - removed values are not inherited; a grandchild inherits from the child
 * - a child's set() does not change the parent's value
 * - inheritance follows the creating thread, not the thread that calls start()
 */
public class InheritableThreadLocalTest {
    static final StringBuilder out = new StringBuilder();

    static final InheritableThreadLocal<String> inherited = new InheritableThreadLocal<>();
    static final ThreadLocal<String> plain = new ThreadLocal<>();
    static final ThreadLocal<String> initial = new ThreadLocal<String>() {
        @Override
        protected String initialValue() {
            return "init";
        }
    };
    static final InheritableThreadLocal<String> removed = new InheritableThreadLocal<>();
    static final InheritableThreadLocal<Integer> counted = new InheritableThreadLocal<Integer>() {
        @Override
        protected Integer childValue(Integer parentValue) {
            out.append("childValue@").append(Thread.currentThread().getName()).append(';');
            return parentValue + 1;
        }
    };

    static void runAndJoin(Thread t) {
        t.start();
        try {
            t.join();
        } catch (InterruptedException e) {
            throw new RuntimeException(e);
        }
    }

    public static String run() {
        Thread.currentThread().setName("parent");
        inherited.set("A");
        plain.set("P");
        removed.set("R");
        removed.remove();
        counted.set(1);

        Thread child = new Thread(() -> {
            out.append("child:").append(inherited.get())
               .append(',').append(plain.get())
               .append(',').append(initial.get())
               .append(',').append(removed.get())
               .append(',').append(counted.get()).append(';');
            inherited.set("C");
            Thread grandchild = new Thread(() ->
                out.append("grandchild:").append(inherited.get())
                   .append(',').append(counted.get()).append(';'), "grandchild");
            runAndJoin(grandchild);
        }, "child");
        inherited.set("B");
        runAndJoin(child);
        out.append("parent:").append(inherited.get()).append(',').append(plain.get()).append(';');

        // Built on the parent, started from another thread: values come from the parent.
        inherited.set("D");
        Thread built = new Thread(() -> out.append("built:").append(inherited.get()).append(';'), "built");
        Thread starter = new Thread(() -> {
            inherited.set("E");
            runAndJoin(built);
        }, "starter");
        runAndJoin(starter);
        return out.toString();
    }
}
