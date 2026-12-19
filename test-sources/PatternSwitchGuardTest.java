/**
 * A pattern switch whose guard fails resumes matching after that case: the
 * typeSwitch bootstrap gets a restart index, and an unmatched value selects
 * the default case.
 */
public class PatternSwitchGuardTest {
    static String classify(Object o) {
        return switch (o) {
            case String s when s.length() > 3 -> "long";
            case String s -> "short";
            case Integer i when i > 9 -> "big";
            case Integer i -> "int";
            case null -> "null";
            default -> "other";
        };
    }

    public static String run() {
        return classify("hello") + "," + classify("hi") + "," + classify(42) + "," + classify(7)
                + "," + classify(null) + "," + classify(1.5);
    }
}
