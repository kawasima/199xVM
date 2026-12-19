/**
 * A static field with a ConstantValue attribute holds its value before the
 * class's static initializer runs (JVMS 4.7.2, 5.5 step 6). javac inlines
 * these constants, so the test reads them through reflection.
 */
public class ConstantValueTest {
    static class Holder {
        static final int I = 42;
        static final long J = 1L << 40;
        static final float F = Float.NaN;
        static final double D = -0.0;
        static final String S = "\u00e9t\u00e9";
        static final char C = 'x';
        static final boolean Z = true;
        static final String SEEN_IN_CLINIT;

        static {
            try {
                SEEN_IN_CLINIT = String.valueOf(Holder.class.getDeclaredField("I").get(null));
            } catch (ReflectiveOperationException e) {
                throw new AssertionError(e);
            }
        }
    }

    public static String run() throws Exception {
        StringBuilder sb = new StringBuilder();
        for (String name : new String[] {"I", "J", "F", "D", "S", "C", "Z"}) {
            sb.append(Holder.class.getDeclaredField(name).get(null)).append(',');
        }
        return sb.append(Holder.SEEN_IN_CLINIT).toString();
    }
}
