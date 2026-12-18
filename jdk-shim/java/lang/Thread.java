/*
 * Copyright (c) 1996, 2024, Oracle and/or its affiliates. All rights reserved.
 * DO NOT ALTER OR REMOVE COPYRIGHT NOTICES OR THIS FILE HEADER.
 *
 * This code is free software; you can redistribute it and/or modify it
 * under the terms of the GNU General Public License version 2 only, as
 * published by the Free Software Foundation.  Oracle designates this
 * particular file as subject to the "Classpath" exception as provided
 * by Oracle in the LICENSE file that accompanied this code.
 *
 * This code is distributed in the hope that it will be useful, but WITHOUT
 * ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or
 * FITNESS FOR A PARTICULAR PURPOSE.  See the GNU General Public License
 * version 2 for more details (a copy is included in the LICENSE file that
 * accompanied this code).
 *
 * You should have received a copy of the GNU General Public License version
 * 2 along with this work; if not, write to the Free Software Foundation,
 * Inc., 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA.
 *
 * Please contact Oracle, 500 Oracle Parkway, Redwood Shores, CA 94065 USA
 * or visit www.oracle.com if you need additional information or have any
 * questions.
 */

package java.lang;

/**
 * A thread of execution in a program.
 *
 * <p>199xVM shim: threads are green threads that the VM schedules. The VM
 * starts a thread by running {@link #runThread()}, which does what the JDK's
 * VM does around {@code run()}: hand an uncaught exception to the thread's
 * handler and then let the thread clean up.
 */
public class Thread implements Runnable {
    /**
     * The minimum priority that a thread can have.
     */
    public static final int MIN_PRIORITY = 1;

    /**
     * The default priority that is assigned to a thread.
     */
    public static final int NORM_PRIORITY = 5;

    /**
     * The maximum priority that a thread can have.
     */
    public static final int MAX_PRIORITY = 10;

    @FunctionalInterface
    public static interface UncaughtExceptionHandler {
        void uncaughtException(Thread t, Throwable e);
    }

    private static int nextId = 1;

    private final int tid;
    private String name;
    private int priority = NORM_PRIORITY;
    private boolean daemon;
    private Runnable target;
    // The VM sets the main thread's to the system class loader.
    private volatile ClassLoader contextClassLoader;
    // null only for the main thread, whose object the VM makes without a constructor
    private ThreadGroup group;

    // null unless explicitly set
    private volatile UncaughtExceptionHandler uncaughtExceptionHandler;

    // null unless explicitly set
    private static volatile UncaughtExceptionHandler defaultUncaughtExceptionHandler;

    // ThreadLocal values pertaining to this thread. These maps are maintained
    // by the ThreadLocal class and created lazily on first use.
    private ThreadLocal.ThreadLocalMap threadLocals;

    // InheritableThreadLocal values pertaining to this thread, inherited from
    // the creating thread when this Thread is constructed.
    private ThreadLocal.ThreadLocalMap inheritableThreadLocals;

    public Thread() {
        this(null, null, null, true);
    }

    public Thread(Runnable target) {
        this(null, null, target, true);
    }

    public Thread(ThreadGroup group, Runnable target) {
        this(group, null, target, true);
    }

    public Thread(String name) {
        this(null, checkName(name), null, true);
    }

    public Thread(ThreadGroup group, String name) {
        this(group, checkName(name), null, true);
    }

    public Thread(Runnable target, String name) {
        this(null, checkName(name), target, true);
    }

    public Thread(ThreadGroup group, Runnable target, String name) {
        this(group, checkName(name), target, true);
    }

    public Thread(ThreadGroup group, Runnable target, String name, long stackSize) {
        this(group, checkName(name), target, true);
    }

    public Thread(ThreadGroup group, Runnable target, String name,
                  long stackSize, boolean inheritInheritableThreadLocals) {
        this(group, checkName(name), target, inheritInheritableThreadLocals);
    }

    private Thread(ThreadGroup g, String name, Runnable target, boolean inheritThreadLocals) {
        Thread parent = currentThread();
        if (g == null) {
            g = parent.getThreadGroup();
        }
        this.tid = nextId++;
        this.name = (name == null) ? ("Thread-" + this.tid) : name;
        this.target = target;
        this.group = g;
        this.daemon = parent.isDaemon();
        this.priority = Math.min(parent.getPriority(), g.getMaxPriority());

        // Inherit from the creating thread, as java.lang.Thread does in JDK 25.
        // childValue() runs here, on the parent thread, before start().
        if (inheritThreadLocals) {
            ThreadLocal.ThreadLocalMap parentMap = parent.inheritableThreadLocals;
            if (parentMap != null && parentMap.size() > 0) {
                this.inheritableThreadLocals = ThreadLocal.createInheritedMap(parentMap);
            }
            this.contextClassLoader = parent.getContextClassLoader();
        } else {
            // default CCL to the system class loader when not inheriting
            this.contextClassLoader = ClassLoader.getSystemClassLoader();
        }
    }

    private static String checkName(String name) {
        if (name == null) {
            throw new NullPointerException("'name' is null");
        }
        return name;
    }

    ThreadLocal.ThreadLocalMap threadLocals() {
        return threadLocals;
    }

    void setThreadLocals(ThreadLocal.ThreadLocalMap map) {
        threadLocals = map;
    }

    ThreadLocal.ThreadLocalMap inheritableThreadLocals() {
        return inheritableThreadLocals;
    }

    void setInheritableThreadLocals(ThreadLocal.ThreadLocalMap map) {
        inheritableThreadLocals = map;
    }

    // --- Native methods (implemented in Rust VM) ---

    public static native Thread currentThread();

    public static native void yield();

    public static native void sleep(long millis) throws InterruptedException;

    public static void sleep(long millis, int nanos) throws InterruptedException {
        sleep(millis);
    }

    public native void start();

    public native void join() throws InterruptedException;

    public final void join(long millis) throws InterruptedException {
        join();
    }

    public final void join(long millis, int nanos) throws InterruptedException {
        join();
    }

    public native boolean isAlive();

    /**
     * Returns {@code true} if and only if the current thread holds the
     * monitor lock on the specified object.
     */
    public static native boolean holdsLock(Object obj);

    /**
     * Return an array of all live threads.
     */
    static Thread[] getAllThreads() {
        return getThreads();
    }

    private static native Thread[] getThreads();

    // The ordinal of this thread's State.
    private native int threadStatus();

    // --- Java methods ---

    /**
     * The body of a started thread, which the VM runs. As the JDK's VM does,
     * it runs {@code run()}, hands an uncaught exception to the thread's
     * handler, ignoring anything the handler throws, and lets the thread
     * clean up before it terminates.
     */
    private void runThread() {
        try {
            run();
        } catch (Throwable e) {
            try {
                dispatchUncaughtException(e);
            } catch (Throwable ignore) {
            }
        } finally {
            exit();
        }
    }

    /**
     * Called before the thread terminates, to give it a chance to clean up.
     */
    private void exit() {
        clearReferences();
    }

    /**
     * Null out reference after Thread termination.
     */
    void clearReferences() {
        threadLocals = null;
        inheritableThreadLocals = null;
        if (uncaughtExceptionHandler != null)
            uncaughtExceptionHandler = null;
    }

    public void run() {
        if (target != null) {
            target.run();
        }
    }

    public final void setName(String name) {
        if (name == null) throw new NullPointerException();
        this.name = name;
    }

    public final String getName() {
        return name;
    }

    public final long getId() {
        return (long) tid;
    }

    public final long threadId() {
        return (long) tid;
    }

    public final int getPriority() {
        return priority;
    }

    public final void setPriority(int newPriority) {
        if (newPriority > MAX_PRIORITY || newPriority < MIN_PRIORITY) {
            throw new IllegalArgumentException();
        }
        ThreadGroup g = getThreadGroup();
        if (g != null && newPriority > g.getMaxPriority()) {
            newPriority = g.getMaxPriority();
        }
        this.priority = newPriority;
    }

    public final boolean isDaemon() {
        return daemon;
    }

    public final void setDaemon(boolean on) {
        if (isAlive()) {
            throw new IllegalThreadStateException();
        }
        this.daemon = on;
    }

    /**
     * Returns the thread's thread group or {@code null} if the thread has
     * terminated.
     *
     * @return  this thread's thread group or {@code null}
     */
    public final ThreadGroup getThreadGroup() {
        if (isTerminated()) {
            return null;
        }
        return (group != null) ? group : ThreadGroup.MAIN;
    }

    /**
     * Returns the thread group for virtual threads.
     */
    static ThreadGroup virtualThreadGroup() {
        return Constants.VTHREAD_GROUP;
    }

    private static class Constants {
        // Thread group for virtual threads.
        static final ThreadGroup VTHREAD_GROUP;

        static {
            ThreadGroup root = Thread.currentThread().getThreadGroup();
            for (ThreadGroup p; (p = root.getParent()) != null; ) {
                root = p;
            }
            VTHREAD_GROUP = new ThreadGroup(root, "VirtualThreads", MAX_PRIORITY, false);
        }
    }

    public ClassLoader getContextClassLoader() {
        return contextClassLoader;
    }

    public void setContextClassLoader(ClassLoader cl) {
        contextClassLoader = cl;
    }

    public static boolean interrupted() {
        return false;
    }

    public boolean isInterrupted() {
        return false;
    }

    public void interrupt() {}

    public StackTraceElement[] getStackTrace() {
        return new StackTraceElement[0];
    }

    public final boolean isVirtual() {
        return false;
    }

    /**
     * A thread state.  A thread can be in one of the following states:
     * <ul>
     * <li>{@link #NEW}<br>
     *     A thread that has not yet started is in this state.
     *     </li>
     * <li>{@link #RUNNABLE}<br>
     *     A thread executing in the Java virtual machine is in this state.
     *     </li>
     * <li>{@link #BLOCKED}<br>
     *     A thread that is blocked waiting for a monitor lock
     *     is in this state.
     *     </li>
     * <li>{@link #WAITING}<br>
     *     A thread that is waiting indefinitely for another thread to
     *     perform a particular action is in this state.
     *     </li>
     * <li>{@link #TIMED_WAITING}<br>
     *     A thread that is waiting for another thread to perform an action
     *     for up to a specified waiting time is in this state.
     *     </li>
     * <li>{@link #TERMINATED}<br>
     *     A thread that has exited is in this state.
     *     </li>
     * </ul>
     *
     * <p>
     * A thread can be in only one state at a given point in time.
     * These states are virtual machine states which do not reflect
     * any operating system thread states.
     *
     * @since   1.5
     * @see #getState
     */
    public enum State {
        /**
         * Thread state for a thread which has not yet started.
         */
        NEW,

        /**
         * Thread state for a runnable thread.  A thread in the runnable
         * state is executing in the Java virtual machine but it may
         * be waiting for other resources from the operating system
         * such as processor.
         */
        RUNNABLE,

        /**
         * Thread state for a thread blocked waiting for a monitor lock.
         * A thread in the blocked state is waiting for a monitor lock
         * to enter a synchronized block/method or
         * reenter a synchronized block/method after calling
         * {@link Object#wait() Object.wait}.
         */
        BLOCKED,

        /**
         * Thread state for a waiting thread.
         * A thread is in the waiting state due to calling one of the
         * following methods:
         * <ul>
         *   <li>{@link Object#wait() Object.wait} with no timeout</li>
         *   <li>{@link #join() Thread.join} with no timeout</li>
         *   <li>{@link LockSupport#park() LockSupport.park}</li>
         * </ul>
         *
         * <p>A thread in the waiting state is waiting for another thread to
         * perform a particular action.
         *
         * For example, a thread that has called {@code Object.wait()}
         * on an object is waiting for another thread to call
         * {@code Object.notify()} or {@code Object.notifyAll()} on
         * that object. A thread that has called {@code Thread.join()}
         * is waiting for a specified thread to terminate.
         */
        WAITING,

        /**
         * Thread state for a waiting thread with a specified waiting time.
         * A thread is in the timed waiting state due to calling one of
         * the following methods with a specified positive waiting time:
         * <ul>
         *   <li>{@link #sleep Thread.sleep}</li>
         *   <li>{@link Object#wait(long) Object.wait} with timeout</li>
         *   <li>{@link #join(long) Thread.join} with timeout</li>
         *   <li>{@link LockSupport#parkNanos LockSupport.parkNanos}</li>
         *   <li>{@link LockSupport#parkUntil LockSupport.parkUntil}</li>
         * </ul>
         */
        TIMED_WAITING,

        /**
         * Thread state for a terminated thread.
         * The thread has completed execution.
         */
        TERMINATED;
    }

    /**
     * Returns the state of this thread.
     * This method is designed for use in monitoring of the system state,
     * not for synchronization control.
     *
     * @return this thread's state.
     * @since 1.5
     */
    public State getState() {
        return threadState();
    }

    /**
     * Returns the state of this thread.
     * This method can be used instead of getState as getState is not final and
     * so can be overridden to run arbitrary code.
     */
    State threadState() {
        return State.values()[threadStatus()];
    }

    /**
     * Returns true if the thread has terminated.
     */
    boolean isTerminated() {
        return threadState() == State.TERMINATED;
    }

    public static void setDefaultUncaughtExceptionHandler(UncaughtExceptionHandler ueh) {
        defaultUncaughtExceptionHandler = ueh;
    }

    public static UncaughtExceptionHandler getDefaultUncaughtExceptionHandler() {
        return defaultUncaughtExceptionHandler;
    }

    public UncaughtExceptionHandler getUncaughtExceptionHandler() {
        if (isTerminated()) {
            // uncaughtExceptionHandler may be set to null after thread terminates
            return null;
        } else {
            UncaughtExceptionHandler ueh = uncaughtExceptionHandler;
            return (ueh != null) ? ueh : getThreadGroup();
        }
    }

    public void setUncaughtExceptionHandler(UncaughtExceptionHandler ueh) {
        uncaughtExceptionHandler = ueh;
    }

    /**
     * Dispatch an uncaught exception to the handler. This method is
     * called when a thread terminates with an exception.
     */
    void dispatchUncaughtException(Throwable e) {
        getUncaughtExceptionHandler().uncaughtException(this, e);
    }

    public String toString() {
        ThreadGroup g = getThreadGroup();
        return "Thread[#" + threadId() + "," + name + "," + priority + "," + (g == null ? "" : g.getName()) + "]";
    }
}
