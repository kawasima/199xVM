import java.io.Serializable;
import java.lang.reflect.Modifier;

/** Primitive types, void and array classes as Class objects. */
public class ClassKindReflectionTest {
    public static String run() {
        return Object.class.isAssignableFrom(int.class)
                + "," + Object.class.isAssignableFrom(void.class)
                + "," + int.class.isAssignableFrom(int.class)
                + "," + int.class.isAssignableFrom(Integer.class)
                + "," + long.class.isAssignableFrom(int.class)
                + "," + Object[].class.isAssignableFrom(String[].class)
                + "," + Object[].class.isAssignableFrom(int[].class)
                + "," + Object.class.isAssignableFrom(int[].class)
                + "," + Serializable.class.isAssignableFrom(int[][].class)
                + "," + Number[].class.isAssignableFrom(Integer[].class)
                + "," + Integer[].class.isAssignableFrom(Number[].class)
                + "," + (int.class.getSuperclass() == null)
                + "," + (int[].class.getSuperclass() == Object.class)
                + "," + (Runnable.class.getSuperclass() == null)
                + "," + String[].class.getInterfaces().length
                + "," + int.class.getInterfaces().length
                + "," + (int.class.getModifiers() == (Modifier.PUBLIC | Modifier.ABSTRACT | Modifier.FINAL))
                + "," + (String[].class.getModifiers() == (Modifier.PUBLIC | Modifier.ABSTRACT | Modifier.FINAL))
                + "," + (int[][].class.getComponentType() == int[].class)
                + "," + (int.class.getComponentType() == null)
                + "," + int.class.isPrimitive()
                + "," + int[].class.getName()
                + "," + String[][].class.getName()
                + "," + void.class.getName()
                + "," + forName("int")
                + "," + forName("[I")
                + "," + forName("[[Ljava.lang.String;")
                + "," + forName("[V");
    }

    static String forName(String name) {
        try {
            return Class.forName(name).getName();
        } catch (ClassNotFoundException e) {
            return "CNFE";
        }
    }
}
