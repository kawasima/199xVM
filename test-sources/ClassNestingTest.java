import java.util.function.Supplier;

/**
 * Class names and nesting come from the InnerClasses and EnclosingMethod
 * attributes, and Enum.valueOf finds constants by name.
 */
public class ClassNestingTest {
    interface Shape {}
    static class Member {}
    enum Color { RED, GREEN { @Override public String toString() { return "g"; } } }

    public static String run() {
        class Local {}
        Object anonymous = new Object() {};
        Supplier<String> lambda = () -> "";
        StringBuilder sb = new StringBuilder();
        for (Class<?> c : new Class<?>[] { ClassNestingTest.class, Member.class, Shape.class, Local.class,
                anonymous.getClass(), Member[][].class, int.class, int[].class, Color.GREEN.getClass() }) {
            sb.append(c.getSimpleName()).append(';')
              .append(c.getCanonicalName()).append(';')
              .append(c.getTypeName()).append(';')
              .append(c).append(';')
              .append(c.getEnclosingClass() == null ? "-" : c.getEnclosingClass().getSimpleName()).append(';')
              .append(c.getDeclaringClass() == null ? "-" : c.getDeclaringClass().getSimpleName()).append(';')
              .append(c.isMemberClass() ? 'M' : '-')
              .append(c.isLocalClass() ? 'L' : '-')
              .append(c.isAnonymousClass() ? 'A' : '-')
              .append(c.isEnum() ? 'E' : '-')
              .append(" | ");
        }
        sb.append(lambda.getClass().getCanonicalName()).append(',')
          .append(Color.valueOf("GREEN")).append(',')
          .append(Enum.valueOf(Color.class, "RED")).append(',')
          .append(Color.class.getEnumConstants().length).append(',')
          .append(Color.GREEN.getClass().getEnumConstants());
        try {
            Color.valueOf("BLUE");
        } catch (IllegalArgumentException e) {
            sb.append(',').append(e.getMessage());
        }
        try {
            Color.valueOf(null);
        } catch (NullPointerException e) {
            sb.append(',').append(e.getMessage());
        }
        return sb.toString();
    }
}
