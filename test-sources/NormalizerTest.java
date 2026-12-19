import java.text.Normalizer;
import java.text.Normalizer.Form;

public class NormalizerTest {
    static String hex(String s) {
        StringBuilder sb = new StringBuilder();
        s.codePoints().forEach(cp -> {
            if (sb.length() > 0) sb.append(' ');
            sb.append(Integer.toHexString(cp));
        });
        return sb.toString();
    }

    public static String run() {
        String[] inputs = {
            "e\u0301",            // e + combining acute
            "\u00e9",             // precomposed e acute
            "\u1e9b\u0323",       // long s with dot above + dot below
            "\uac00",             // Hangul syllable GA
            "\u1100\u1161\u11a8", // Hangul jamo G + A + final G
            "\ud55c\uae00",       // Hangul syllables HAN GEUL
            "\ufb01",             // fi ligature
            "\uff21\uff11",       // full-width A and 1
            "\u2460",             // circled digit one
            "\ud834\udd5e",       // U+1D15E musical symbol half note
        };
        StringBuilder sb = new StringBuilder();
        for (String in : inputs) {
            sb.append(hex(in)).append(':');
            for (Form form : Form.values()) {
                String out = Normalizer.normalize(in, form);
                sb.append(' ').append(form).append('=').append(hex(out))
                  .append(Normalizer.isNormalized(in, form) ? "+" : "-");
            }
            sb.append('\n');
        }
        return sb.toString();
    }

    public static void main(String[] args) {
        System.out.print(run());
    }
}
