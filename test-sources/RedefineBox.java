import java.lang.reflect.Field;
import java.lang.reflect.ParameterizedType;
import java.lang.reflect.Type;
import java.lang.reflect.TypeVariable;
import java.util.ArrayList;
import java.util.List;

/** A generic class for redefinition tests. */
public class RedefineBox<T extends List<String>> {
    @Deprecated
    public T value;

    public static int value() {
        return 1;
    }

    /** A class whose generic types are resolved through the type parameter of RedefineBox. */
    public class In extends ArrayList<T> {
        public T item;
    }

    static Field item;
    static Field kept;

    /** The class's type parameter, and the generic type of its field. */
    public static String generics() throws Exception {
        return RedefineBox.class.getTypeParameters()[0] + " " + RedefineBox.class.getField("value").getGenericType();
    }

    /**
     * The bound of T in the generic superclass of In, and in the generic
     * type of a Field of In got once and kept.
     */
    public static String throughIn() throws Exception {
        if (item == null) item = RedefineBox.In.class.getField("item");
        return bound(((ParameterizedType) RedefineBox.In.class.getGenericSuperclass()).getActualTypeArguments()[0]) + " " + bound(item.getGenericType());
    }

    static Type bound(Type type) {
        return ((TypeVariable<?>) type).getBounds()[0];
    }

    /**
     * At the first call, gets the Field `value` and keeps it; then its
     * generic type, or what it throws.
     */
    public static String kept() throws Exception {
        if (kept == null) {
            kept = RedefineBox.class.getField("value");
            return "kept";
        }
        try {
            return kept.getGenericType().toString();
        } catch (TypeNotPresentException e) {
            return e.toString();
        }
    }
}
