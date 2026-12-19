import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.io.Reader;
import java.io.Writer;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.CharBuffer;
import java.nio.IntBuffer;
import java.nio.LongBuffer;
import java.nio.ReadOnlyBufferException;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.Charset;
import java.nio.charset.CharsetDecoder;
import java.nio.charset.CharsetEncoder;
import java.nio.charset.CoderResult;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.Arrays;

/**
 * java.nio buffers and the charset coders: heap buffers and their views,
 * encoders and decoders with each error action, Charset.encode and decode,
 * and readers and writers over them.
 */
public class NioCodingTest {
    public static String run() throws Exception {
        StringBuilder sb = new StringBuilder();

        // Buffers: position, limit, flip, order, slice, duplicate, compact.
        ByteBuffer bb = ByteBuffer.wrap(new byte[] { 1, 2, 3, 4, 5, 6, 7, 8 });
        sb.append(bb.getInt()).append(',').append(bb.order().equals(ByteOrder.BIG_ENDIAN));
        bb.order(ByteOrder.LITTLE_ENDIAN);
        sb.append(',').append(bb.getInt()).append(',').append(bb.position());
        bb.rewind();
        sb.append(',').append(Long.toHexString(bb.getLong(0)));
        ByteBuffer b2 = ByteBuffer.allocate(16);
        b2.putShort((short) -2).putChar('\u00e9').putFloat(1.5f).putDouble(-0.25);
        b2.flip();
        sb.append('|').append(b2.remaining()).append(',').append(b2.getShort()).append(',')
          .append((int) b2.getChar()).append(',').append(b2.getFloat()).append(',').append(b2.getDouble());
        ByteBuffer src = ByteBuffer.wrap("abcdefgh".getBytes(StandardCharsets.US_ASCII));
        src.position(2).limit(6);
        ByteBuffer slice = src.slice();
        ByteBuffer dup = src.duplicate();
        sb.append('|').append(slice.remaining()).append(',').append((char) slice.get(0)).append(',')
          .append(slice.arrayOffset()).append(',').append(dup.position()).append(',').append(dup.limit());
        slice.put(0, (byte) 'X');
        sb.append(',').append((char) src.get(2));
        ByteBuffer c = ByteBuffer.wrap("hello".getBytes(StandardCharsets.US_ASCII));
        c.get();
        c.get();
        c.compact();
        sb.append('|').append(c.position()).append(',').append(c.limit()).append(',')
          .append(new String(c.array(), StandardCharsets.US_ASCII));
        ByteBuffer ro = ByteBuffer.wrap(new byte[4]).asReadOnlyBuffer();
        sb.append('|').append(ro.isReadOnly()).append(',').append(ro.hasArray());
        try {
            ro.put((byte) 1);
            sb.append(",no exception");
        } catch (ReadOnlyBufferException e) {
            sb.append(",ROBE");
        }
        try {
            ByteBuffer.allocate(2).getInt();
            sb.append(",no exception");
        } catch (java.nio.BufferUnderflowException e) {
            sb.append(",BUE");
        }
        sb.append(',').append(ByteBuffer.wrap(new byte[] { 1, 2 }).compareTo(ByteBuffer.wrap(new byte[] { 1, 3 })))
          .append(',').append(ByteBuffer.wrap(new byte[] { 5, 6, 7 }).mismatch(ByteBuffer.wrap(new byte[] { 5, 6, 8 })));

        // Views: an IntBuffer and a LongBuffer over a byte buffer, in each order.
        ByteBuffer vb = ByteBuffer.allocate(16);
        IntBuffer ib = vb.asIntBuffer();
        ib.put(0x01020304).put(-1);
        sb.append('|').append(Arrays.toString(Arrays.copyOf(vb.array(), 8)));
        LongBuffer lb = vb.order(ByteOrder.LITTLE_ENDIAN).asLongBuffer();
        sb.append(',').append(Long.toHexString(lb.get(0))).append(',').append(lb.order());
        IntBuffer heapInts = IntBuffer.wrap(new int[] { 7, 8, 9 });
        IntBuffer copy = IntBuffer.allocate(3);
        copy.put(heapInts);
        sb.append(',').append(Arrays.toString(copy.array())).append(',').append(copy.order().equals(ByteOrder.nativeOrder()));
        // A put from a buffer that shares the array copies as if through a
        // temporary array.
        ByteBuffer shared = ByteBuffer.wrap(new byte[] { 1, 2, 3, 4, 5, 6, 7, 8 });
        ByteBuffer from = shared.duplicate();
        from.limit(4);
        shared.position(2);
        shared.put(from);
        IntBuffer iv = ByteBuffer.wrap(new byte[] { 0, 0, 0, 1, 0, 0, 0, 2, 0, 0, 0, 3 }).asIntBuffer();
        IntBuffer ivFrom = iv.duplicate();
        ivFrom.limit(2);
        iv.position(1);
        iv.put(ivFrom);
        sb.append(',').append(Arrays.toString(shared.array())).append(',').append(iv.get(1)).append(iv.get(2));
        CharBuffer cv = ByteBuffer.wrap(new byte[] { 0, 'h', 0, 'i' }).asCharBuffer();
        sb.append(',').append(cv).append(',').append(cv.isReadOnly());

        // CharBuffer over a string and over an array.
        CharBuffer cs = CharBuffer.wrap("hello world", 6, 11);
        sb.append('|').append(cs).append(',').append(cs.length()).append(',').append(cs.charAt(1))
          .append(',').append(cs.isReadOnly()).append(',').append(cs.subSequence(1, 3));
        CharBuffer ca = CharBuffer.allocate(8);
        ca.append("ab").append('c').put("de");
        ca.flip();
        sb.append(',').append(ca).append(',').append(ca.chars().sum());

        // Encoders and decoders.
        CharsetEncoder enc = StandardCharsets.UTF_8.newEncoder();
        ByteBuffer encoded = enc.encode(CharBuffer.wrap("h\u00e9\u3042"));
        sb.append('|').append(encoded.remaining()).append(',').append(enc.maxBytesPerChar())
          .append(',').append(enc.averageBytesPerChar());
        byte[] bad = { 'a', (byte) 0xc3, 'b', (byte) 0xff, 'c' };
        for (CodingErrorAction action : new CodingErrorAction[] {
                CodingErrorAction.REPORT, CodingErrorAction.REPLACE, CodingErrorAction.IGNORE }) {
            CharsetDecoder dec = StandardCharsets.UTF_8.newDecoder()
                .onMalformedInput(action).onUnmappableCharacter(action);
            sb.append(',').append(action).append('=');
            try {
                sb.append(codes(dec.decode(ByteBuffer.wrap(bad)).toString()));
            } catch (CharacterCodingException e) {
                sb.append(e);
            }
        }
        CharsetEncoder ascii = StandardCharsets.US_ASCII.newEncoder();
        sb.append(',').append(ascii.canEncode('\u00e9')).append(',').append(ascii.canEncode("abc"));
        try {
            ascii.encode(CharBuffer.wrap("a\u00e9"));
        } catch (CharacterCodingException e) {
            sb.append(',').append(e);
        }
        CharsetEncoder latin = StandardCharsets.ISO_8859_1.newEncoder()
            .onUnmappableCharacter(CodingErrorAction.REPLACE).replaceWith(new byte[] { '*' });
        sb.append(',').append(new String(latin.encode(CharBuffer.wrap("\u00e9\u3042!")).array(), StandardCharsets.ISO_8859_1).trim());

        // Decoding a split sequence across calls, as a stream decoder does.
        CharsetDecoder step = StandardCharsets.UTF_8.newDecoder();
        CharBuffer out = CharBuffer.allocate(4);
        ByteBuffer in = ByteBuffer.wrap(new byte[] { (byte) 0xe3, (byte) 0x81 });
        CoderResult r1 = step.decode(in, out, false);
        sb.append('|').append(r1.isUnderflow()).append(',').append(in.remaining());
        ByteBuffer rest = ByteBuffer.allocate(3);
        rest.put(in).put((byte) 0x82).flip();
        CoderResult r2 = step.decode(rest, out, true);
        step.flush(out);
        out.flip();
        sb.append(',').append(r2).append(',').append(codes(out.toString()));
        CoderResult overflow = StandardCharsets.UTF_16BE.newEncoder()
            .encode(CharBuffer.wrap("abc"), ByteBuffer.allocate(3), true);
        sb.append(',').append(overflow);

        // Charset.encode and decode replace what they cannot code.
        ByteBuffer csEncoded = StandardCharsets.UTF_8.encode("x\ud800y");
        sb.append('|').append(csEncoded.remaining()).append(',').append(csEncoded.get(1));
        sb.append(',').append(codes(StandardCharsets.UTF_8.decode(ByteBuffer.wrap(bad)).toString()));
        sb.append(',').append(codes(StandardCharsets.UTF_16.decode(ByteBuffer.wrap(new byte[] { -1, -2, 'A', 0 })).toString()));
        sb.append(',').append(Arrays.toString(toArray(StandardCharsets.UTF_16LE.encode("A\u00e9"))));
        sb.append(',').append(Arrays.toString(toArray(StandardCharsets.UTF_32.encode("A"))));
        sb.append(',').append(Arrays.toString("\u00e9".getBytes("UTF-32LE")));
        sb.append(',').append(codes(new String(new byte[] { 0, 0, 0, 'Z' }, StandardCharsets.UTF_32BE)));

        // Charset lookup.
        sb.append('|').append(Charset.forName("utf8")).append(',').append(Charset.forName("latin1"))
          .append(',').append(Charset.forName("UnicodeLittle")).append(',').append(Charset.isSupported("CESU-8"))
          .append(',').append(Charset.forName("UTF-16").contains(StandardCharsets.US_ASCII))
          .append(',').append(Charset.forName("x-UTF-32BE-BOM").aliases().contains("UTF_32BE_BOM"))
          .append(',').append(Charset.defaultCharset());
        try {
            Charset.forName("x-no-such-charset");
        } catch (java.nio.charset.UnsupportedCharsetException e) {
            sb.append(",UCE");
        }
        try {
            Charset.forName("bad name");
        } catch (java.nio.charset.IllegalCharsetNameException e) {
            sb.append(",ICNE");
        }
        sb.append(',').append(Charset.availableCharsets().containsKey("UTF-32LE"));

        // Readers and writers in several charsets.
        String text = "a\u00e9\u3042\ud83d\ude00z";
        for (String name : new String[] { "UTF-8", "UTF-16", "UTF-16LE", "UTF-32", "CESU-8", "ISO-8859-1" }) {
            ByteArrayOutputStream bout = new ByteArrayOutputStream();
            Writer w = new OutputStreamWriter(bout, name);
            w.write(text, 0, 3);
            w.write(text.substring(3));
            w.close();
            byte[] bytes = bout.toByteArray();
            Reader rd = new InputStreamReader(new ByteArrayInputStream(bytes), name);
            StringBuilder back = new StringBuilder();
            char[] cbuf = new char[3];
            for (int n; (n = rd.read(cbuf)) != -1; ) back.append(cbuf, 0, n);
            sb.append('|').append(name).append(':').append(bytes.length).append(',').append(codes(back.toString()));
        }
        Reader target = new InputStreamReader(new ByteArrayInputStream("xyz".getBytes(StandardCharsets.UTF_8)), StandardCharsets.UTF_8);
        CharBuffer tb = CharBuffer.allocate(8);
        sb.append('|').append(target.read(tb)).append(',').append(tb.flip());
        ByteArrayOutputStream eout = new ByteArrayOutputStream();
        Writer ew = new OutputStreamWriter(eout, StandardCharsets.US_ASCII.newEncoder());
        try {
            ew.write("\u00e9");
            ew.flush();
            sb.append(",no exception");
        } catch (java.io.IOException e) {
            sb.append(',').append(e.getClass().getName());
        }
        return sb.toString();
    }

    static byte[] toArray(ByteBuffer b) {
        byte[] a = new byte[b.remaining()];
        b.get(a);
        return a;
    }

    static String codes(String s) {
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < s.length(); i++) {
            if (i > 0) sb.append(' ');
            sb.append(Integer.toHexString(s.charAt(i)));
        }
        return sb.toString();
    }
}
