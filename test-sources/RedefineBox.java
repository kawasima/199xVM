/** A generic class for redefinition tests, which may change none of its declarations. */
public class RedefineBox<T> {
    @Deprecated
    public T value;

    public static int value() {
        return 1;
    }
}
