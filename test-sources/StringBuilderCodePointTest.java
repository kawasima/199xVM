public class StringBuilderCodePointTest {
    static String probe(CharSequence label, java.util.function.IntSupplier op) {
        try {
            return label + "=" + Integer.toHexString(op.getAsInt());
        } catch (RuntimeException e) {
            return label + "!" + e.getClass().getSimpleName();
        }
    }

    public static String run() {
        // a, U+1D15E (a surrogate pair), b
        String s = "a\ud834\udd5eb";
        StringBuilder sb = new StringBuilder(s);
        StringBuffer sf = new StringBuffer(s);
        StringBuilder out = new StringBuilder();
        for (CharSequence seq : new CharSequence[] { sb, sf }) {
            boolean builder = seq instanceof StringBuilder;
            String name = builder ? "builder" : "buffer";
            out.append(name).append(':');
            for (int i = 0; i <= 4; i++) {
                final int index = i;
                out.append(' ').append(probe("at" + i, () -> builder ? sb.codePointAt(index) : sf.codePointAt(index)));
                out.append(' ').append(probe("before" + i, () -> builder ? sb.codePointBefore(index) : sf.codePointBefore(index)));
            }
            out.append(' ').append(probe("count", () -> builder ? sb.codePointCount(0, 4) : sf.codePointCount(0, 4)));
            out.append(' ').append(probe("offset+2", () -> builder ? sb.offsetByCodePoints(0, 2) : sf.offsetByCodePoints(0, 2)));
            out.append(' ').append(probe("offset-1", () -> builder ? sb.offsetByCodePoints(3, -1) : sf.offsetByCodePoints(3, -1)));
            out.append(' ').append(probe("offset5", () -> builder ? sb.offsetByCodePoints(5, 0) : sf.offsetByCodePoints(5, 0)));
            out.append('\n');
        }
        return out.toString();
    }

    public static void main(String[] args) {
        System.out.print(run());
    }
}
