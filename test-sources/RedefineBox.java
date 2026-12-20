/** A generic class for redefinition tests. */
public class RedefineBox<T> {
    @Deprecated
    public T value;

    public static int value() {
        return 1;
    }

    /** The class's type parameter, and the generic type of its field. */
    public static String generics() throws Exception {
        return RedefineBox.class.getTypeParameters()[0] + " " + RedefineBox.class.getField("value").getGenericType();
    }
}
