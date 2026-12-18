package java.lang.invoke;

import java.lang.annotation.ElementType;
import java.lang.annotation.Retention;
import java.lang.annotation.RetentionPolicy;
import java.lang.annotation.Target;
import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;
import java.lang.reflect.Modifier;
import java.util.Arrays;

public final class MethodHandle {
    /** Marks the signature polymorphic methods (JLS 15.12.3, JVMS 2.9.3). */
    @Target({ElementType.METHOD})
    @Retention(RetentionPolicy.RUNTIME)
    @interface PolymorphicSignature { }

    private final Method method;

    MethodHandle(Method method) {
        if (method == null) {
            throw new NullPointerException("method");
        }
        this.method = method;
    }

    /**
     * Signature polymorphic: a call site passes its own argument and return
     * types, and the VM runs {@link #invokeWithArguments(Object...)} with the
     * arguments boxed into an array.
     */
    @PolymorphicSignature
    public final native Object invokeExact(Object... args) throws Throwable;

    /** Signature polymorphic, like {@link #invokeExact(Object...)}. */
    @PolymorphicSignature
    public final native Object invoke(Object... args) throws Throwable;

    /**
     * Invoke the target method; for an instance method the first argument is
     * the receiver.
     */
    public Object invokeWithArguments(Object... arguments) throws Throwable {
        Object receiver = null;
        Object[] args = arguments;
        if (!Modifier.isStatic(method.getModifiers())) {
            receiver = arguments[0];
            args = Arrays.copyOfRange(arguments, 1, arguments.length);
        }
        try {
            return method.invoke(receiver, args);
        } catch (InvocationTargetException e) {
            if (e.getCause() != null) {
                throw e.getCause();
            }
            throw e;
        }
    }
}
