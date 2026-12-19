import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.io.PrintStream;
import java.io.Reader;
import java.io.Writer;
import java.net.URLDecoder;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;

/**
 * String and the java.io readers and writers encode and decode with their
 * charset, replacing malformed input as JDK 25 does, and a character split
 * across two reads or writes comes out whole.
 */
public class CharsetCodingTest {
    public static String run() throws Exception {
        String text = "a\u00e9\u3042\ud83d\ude00";
        StringBuilder sb = new StringBuilder();
        for (String cs : new String[] { "UTF-8", "ISO-8859-1", "US-ASCII", "UTF-16", "UTF-16BE", "UTF-16LE" }) {
            byte[] bytes = text.getBytes(cs);
            sb.append(cs).append('=').append(Arrays.toString(bytes)).append('>')
              .append(codes(new String(bytes, cs))).append(' ');
        }
        sb.append('|').append(codes(new String(new byte[] { 'x', (byte) 0xc3, 'y', (byte) 0xe3, (byte) 0x81 }, StandardCharsets.UTF_8)));
        sb.append('|').append(codes(new String(new byte[] { (byte) 0xd8, 0x3d, 0x00, 0x41, 0x00 }, "UTF-16BE")));
        sb.append('|').append(Arrays.toString("\ud800x".getBytes(StandardCharsets.UTF_8)));
        sb.append('|').append(new String(new int[] { 0x61, 0x1f600, 0x62 }, 0, 3).length());
        sb.append('|').append(new String(new StringBuilder("sb"))).append(new String(new StringBuffer("sbuf")));
        sb.append('|').append(new String(new byte[] { 0x41, 0x42 }, 0x30, 0, 2).codePointAt(0));
        sb.append('|').append(new String(text.getBytes()).equals(text));
        try {
            new String(new char[2], 1, 2);
            sb.append("|no exception");
        } catch (StringIndexOutOfBoundsException e) {
            sb.append("|SIOOBE");
        }
        try {
            text.getBytes("no-such-charset");
        } catch (java.io.UnsupportedEncodingException e) {
            sb.append("|UEE");
        }

        // A writer that is given half of a surrogate pair at a time.
        ByteArrayOutputStream bout = new ByteArrayOutputStream();
        Writer w = new OutputStreamWriter(bout, StandardCharsets.UTF_8);
        w.write("\ud83d");
        w.write("\ude00\u00e9");
        w.close();
        sb.append('|').append(Arrays.toString(bout.toByteArray()));

        // A reader whose input arrives one byte at a time.
        byte[] utf8 = text.getBytes(StandardCharsets.UTF_8);
        Reader r = new InputStreamReader(new ByteArrayInputStream(utf8) {
            @Override public synchronized int read(byte[] b, int off, int len) {
                return super.read(b, off, Math.min(len, 1));
            }
        }, StandardCharsets.UTF_8);
        StringBuilder read = new StringBuilder();
        for (int c; (c = r.read()) != -1; ) read.append((char) c);
        sb.append('|').append(read.toString().equals(text));
        sb.append('|').append(new InputStreamReader(new ByteArrayInputStream(new byte[0]), "UTF-8").getEncoding());

        // The byte-order mark chooses the byte order; the encoding stays UTF-16.
        ByteArrayOutputStream u16out = new ByteArrayOutputStream();
        OutputStreamWriter u16w = new OutputStreamWriter(u16out, "UTF-16");
        u16w.write("a");
        u16w.flush();
        u16w.write("b");
        u16w.flush();
        sb.append('|').append(u16w.getEncoding()).append(java.util.Arrays.toString(u16out.toByteArray()));
        InputStreamReader u16r = new InputStreamReader(
            new ByteArrayInputStream(new byte[] { -1, -2, 97, 0, 98, 0 }), "UTF-16");
        sb.append(',').append((char) u16r.read()).append(u16r.getEncoding()).append((char) u16r.read());

        ByteArrayOutputStream pout = new ByteArrayOutputStream();
        PrintStream ps = new PrintStream(pout, true, "UTF-8");
        ps.print(text);
        ps.println('!');
        sb.append('|').append(pout.toString(StandardCharsets.UTF_8).equals(text + "!" + System.lineSeparator()));

        sb.append('|').append(codes(URLDecoder.decode("%C3%A9+%E3%81%82", StandardCharsets.UTF_8)));
        return sb.toString();
    }

    static String codes(String s) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < s.length(); i++) {
            if (i > 0) sb.append(',');
            sb.append(Integer.toHexString(s.charAt(i)));
        }
        return sb.toString();
    }
}
