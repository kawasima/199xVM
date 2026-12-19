/**
 * SwitchBootstraps labels beyond type patterns: String and Integer
 * constants, qualified enum constants (EnumDesc), and enumSwitch.
 */
public class PatternSwitchLabelsTest {
    sealed interface Shape permits Color, Box {}
    enum Color implements Shape { RED, GREEN }
    record Box(int w) implements Shape {}

    static String string(String x) {
        return switch (x) {
            case "a" -> "A";
            case String t when t.length() > 2 -> "long";
            default -> "other";
        };
    }

    static String integer(Integer x) {
        return switch (x) {
            case 1 -> "one";
            case Integer n when n > 10 -> "big";
            default -> "other";
        };
    }

    static String shape(Shape x) {
        return switch (x) {
            case Color.RED -> "red";
            case Color c -> "color";
            case Box b -> "box";
        };
    }

    static String color(Color x) {
        return switch (x) {
            case RED -> "r";
            case Color c when c.ordinal() == 1 -> "g";
            default -> "?";
        };
    }

    public static String run() {
        return string("a") + "," + string("abc") + "," + string("b")
                + "," + integer(1) + "," + integer(11) + "," + integer(2)
                + "," + shape(Color.RED) + "," + shape(Color.GREEN) + "," + shape(new Box(1))
                + "," + color(Color.RED) + "," + color(Color.GREEN);
    }
}
