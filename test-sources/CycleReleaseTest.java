import java.util.LinkedList;
import java.util.List;
import java.util.TreeMap;

/**
 * Objects whose fields refer back to them, returned to a Rust test that
 * checks the VM frees them once nothing outside them refers to them.
 */
public class CycleReleaseTest {
    public String name;

    public CycleReleaseTest(String name) {
        this.name = name;
    }

    /** A Throwable refers to itself: its cause is itself until one is set. */
    public static Object throwable() {
        try {
            throw new IllegalStateException("thrown");
        } catch (IllegalStateException e) {
            return e;
        }
    }

    static Object kept;

    /** A Throwable, as {@code throwable}, that the class keeps until the VM is dropped. */
    public static Object kept() {
        kept = throwable();
        return kept;
    }

    /** The nodes of a LinkedList refer to the nodes beside them. */
    public static Object linkedList() {
        LinkedList<String> list = new LinkedList<>();
        list.add("a");
        list.add("b");
        return list;
    }

    /** The nodes of a TreeMap refer to their parents. */
    public static Object treeMap() {
        TreeMap<String, String> map = new TreeMap<>();
        map.put("a", "1");
        map.put("b", "2");
        return map;
    }

    /** A constructor caches its parameters, each of which refers back to it. */
    public static Object parameters() throws Exception {
        var constructor = CycleReleaseTest.class.getConstructor(String.class);
        constructor.getParameters();
        return constructor;
    }

    public static <T> List<T> generic() {
        return List.of();
    }

    /** A Method caches its generic information, which refers back to it. */
    public static Object genericInfo() throws Exception {
        var method = CycleReleaseTest.class.getMethod("generic");
        method.getGenericReturnType();
        return method;
    }
}
