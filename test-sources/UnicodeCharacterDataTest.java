/**
 * Character properties come from the Unicode data of JDK 25 (CharacterData),
 * across planes, and the regex Unicode classes use them.
 */
public class UnicodeCharacterDataTest {
    public static String run() {
        int[] codePoints = { '!', 'a', 'Z', '5', ' ', '\u00e9', '\u0130', '\u01c5', '\u0663',
                '\u2028', '\u3042', '\u4e00', '\uff21', 0x1d400, 0x1f600, 0x20000, 0xe0001, 0xf0000 };
        StringBuilder sb = new StringBuilder();
        for (int cp : codePoints) {
            sb.append(Character.getType(cp)).append(':')
              .append(Character.isLetter(cp) ? 'L' : '-')
              .append(Character.isDigit(cp) ? 'D' : '-')
              .append(Character.isWhitespace(cp) ? 'W' : '-')
              .append(Character.isJavaIdentifierStart(cp) ? 'J' : '-')
              .append(Character.isEmoji(cp) ? 'E' : '-')
              .append(Character.toUpperCase(cp)).append('/')
              .append(Character.toLowerCase(cp)).append('/')
              .append(Character.digit(cp, 16)).append('/')
              .append(Character.getDirectionality(cp)).append(' ');
        }
        sb.append('|').append("!".matches("\\p{P}"))
          .append(',').append("\u00e9".matches("\\p{Ll}"))
          .append(',').append("\u0663".matches("\\d"))
          .append(',').append("\u0663".matches("(?U)\\d"))
          .append(',').append("\u3042".matches("\\p{IsHiragana}"))
          .append(',').append("Ab1_".matches("\\w+"))
          .append(',').append("\u00c9COLE".toLowerCase().matches("\\p{L}+"))
          .append(',').append("x\u2028y".split("\\p{Zl}").length);
        return sb.toString();
    }
}
