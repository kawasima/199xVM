/**
 * Double and Float render and parse text as JDK 25 does (shortest decimal
 * that rounds to the value, FloatingDecimal for parsing), and compare,
 * hash and test equality by their bits.
 */
public class FloatingPointTextTest {
    public static String run() {
        StringBuilder sb = new StringBuilder();
        double[] ds = {0.0, -0.0, 1.0, 1e10, 1e-5, 0.1, 1.0 / 3, 123456789.125, 1e7, 1e-3,
                Double.MIN_VALUE, Double.MAX_VALUE, Double.NaN, Double.NEGATIVE_INFINITY, 2e-323, 9007199254740993.0};
        for (double d : ds) sb.append(d).append(' ').append(Double.hashCode(d)).append(' ');
        float[] fs = {1.0f, 1e-5f, 0.1f, 3.4028235e38f, 1.4e-45f, 16777216f, 1.17549435E-38f};
        for (float f : fs) sb.append(f).append(' ').append(Float.floatToIntBits(f)).append(' ');
        String[] ps = {"1.5", "-0", "1e400", "0x1.8p1", "  2.5  ", "NaN", "1e-400", "4.9e-324", "123456789012345678901234567890"};
        for (String p : ps) sb.append(Double.parseDouble(p)).append(',').append(Float.parseFloat(p)).append(' ');
        try {
            Double.parseDouble("abc");
        } catch (NumberFormatException e) {
            sb.append(e.getMessage()).append(' ');
        }
        sb.append(Double.toHexString(0.1)).append(' ')
          .append(Double.compare(0.0, -0.0))
          .append(Double.valueOf(Double.NaN).equals(Double.NaN)).append(' ')
          .append(String.format("%.3f|%e|%g", Math.PI, 12345.678, 0.0001234));
        return sb.toString();
    }

    public static void main(String[] args) {
        System.out.println(run());
    }
}
