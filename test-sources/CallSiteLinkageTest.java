import java.util.function.IntSupplier;
import java.util.function.Supplier;

/**
 * Each invokedynamic instruction is its own call site (JVMS 5.4.3), even
 * when two instructions name the same CONSTANT_InvokeDynamic, and a site
 * that failed to link throws the same error again. The bootstrap methods
 * the VM links itself give what JDK 25 gives: record methods as
 * ObjectMethods defines them, concatenation and switch labels on UTF-16
 * strings with unpaired surrogates, and a typeSwitch restart index checked
 * with Objects.checkIndex.
 */
public class CallSiteLinkageTest {
    record Pair(int a, String b) {}
    record Mixed(float f, double d, long l, char c, boolean z, Object o) {}
    record Empty() {}

    static String value() { return "x"; }
    // Both return statements compile to invokedynamic of the same constant.
    static Supplier<String> first() { return CallSiteLinkageTest::value; }
    static Supplier<String> second() { return CallSiteLinkageTest::value; }
    static IntSupplier capture(int k) { return () -> k + 1; }

    static String concat(int n) { return "\uD800" + n; }

    static String classify(String s) {
        return switch (s) {
            case "\uD800" -> "hit";
            case String t when t.length() > 1 -> "long";
            default -> "other";
        };
    }

    // phase8.BadRestart.run() runs a typeSwitch with one label and restart
    // index 2, past the labels. Generated with the JDK 25 ClassFile API:
    // javac does not emit such a call.
    static final String BAD_RESTART_B64 = "yv66vgAAAEUAGwEAEXBoYXNlOC9CYWRSZXN0YXJ0BwABAQADcnVuAQAUKClMamF2YS9sYW5nL1N0cmluZzsBAAF4CAAFAQAiamF2YS9sYW5nL3J1bnRpbWUvU3dpdGNoQm9vdHN0cmFwcwcABwEACnR5cGVTd2l0Y2gBAIYoTGphdmEvbGFuZy9pbnZva2UvTWV0aG9kSGFuZGxlcyRMb29rdXA7TGphdmEvbGFuZy9TdHJpbmc7TGphdmEvbGFuZy9pbnZva2UvTWV0aG9kVHlwZTtbTGphdmEvbGFuZy9PYmplY3Q7KUxqYXZhL2xhbmcvaW52b2tlL0NhbGxTaXRlOwwACQAKCgAIAAsPBgAMAQAQamF2YS9sYW5nL1N0cmluZwcADgEAFihMamF2YS9sYW5nL09iamVjdDtJKUkMAAkAEBIAAAARAQAHdmFsdWVPZgEAFShJKUxqYXZhL2xhbmcvU3RyaW5nOwwAEwAUCgAPABUBABBqYXZhL2xhbmcvT2JqZWN0BwAXAQAEQ29kZQEAEEJvb3RzdHJhcE1ldGhvZHMAAQACABgAAAAAAAEACQADAAQAAQAZAAAAGAACAAAAAAAMEgYFugASAAC4ABawAAAAAAABABoAAAAIAAEADQABAA8=";

    public static String run() throws Exception {
        StringBuilder sb = new StringBuilder();
        Pair p = new Pair(1, "q");
        String ps = p.toString();
        sb.append(ps.length()).append(':').append(ps).append(':')
          .append(p.equals(new Pair(1, "q"))).append(p.equals(p)).append(p.equals("x"))
          .append(p.equals(new Pair(2, "q"))).append(':')
          .append(p.hashCode()).append(':');
        Mixed m = new Mixed(Float.NaN, -0.0, 5L, 'c', true, null);
        sb.append(m).append(':')
          .append(m.equals(new Mixed(Float.NaN, -0.0, 5L, 'c', true, null)))
          .append(m.equals(new Mixed(Float.NaN, 0.0, 5L, 'c', true, null))).append(':')
          .append(m.hashCode()).append(':')
          .append(new Empty()).append(new Empty().hashCode()).append(':');
        sb.append(first().getClass() == second().getClass())
          .append(first() == first())
          .append(capture(3).getClass() == capture(4).getClass())
          .append(capture(2).getAsInt()).append(':');
        String c = concat(3);
        sb.append(c.length()).append(',').append((int) c.charAt(0)).append(':')
          .append(classify("\uD800")).append(',').append(classify("ab")).append(':')
          .append("f=" + 1.0f + ",d=" + 1e10 + ",n=" + null).append(':');
        LoaderPhase0Fixtures.BytesLoader loader = new LoaderPhase0Fixtures.BytesLoader(
                new String[] { "phase8.BadRestart" },
                new byte[][] { LoaderPhase0Fixtures.bytes(BAD_RESTART_B64) });
        try {
            sb.append(LoaderPhase0Fixtures.invokeString(loader.loadClass("phase8.BadRestart"), "run"));
        } catch (java.lang.reflect.InvocationTargetException e) {
            sb.append(e.getCause());
        }
        return sb.append(':').append(failsAgainAlike()).toString();
    }

    /** A site that failed to link throws an error of the same class with the same message again. */
    static boolean failsAgainAlike() throws Exception {
        LoaderPhase0Fixtures.BytesLoader loader = new LoaderPhase0Fixtures.BytesLoader(
                new String[] { "phase7.BadArity" },
                new byte[][] { LoaderPhase0Fixtures.bytes(LambdaLinkageTest.BAD_ARITY_B64) });
        Class<?> badArity = loader.loadClass("phase7.BadArity");
        Throwable[] errors = new Throwable[2];
        for (int i = 0; i < 2; i++) {
            try {
                LoaderPhase0Fixtures.invokeString(badArity, "run");
            } catch (java.lang.reflect.InvocationTargetException e) {
                errors[i] = e.getCause();
            }
        }
        return errors[0] instanceof BootstrapMethodError
                && errors[1].getClass() == errors[0].getClass()
                && errors[1].getMessage().equals(errors[0].getMessage());
    }

    public static void main(String[] args) throws Exception {
        System.out.println(run());
    }
}
