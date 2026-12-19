import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.DataInputStream;
import java.io.DataOutputStream;
import java.io.EOFException;
import java.io.IOException;
import java.io.UTFDataFormatException;
import java.util.HexFormat;
import java.util.zip.CRC32;

/**
 * DataOutputStream writes every primitive type and modified UTF-8 strings
 * in the JDK's byte format, and DataInputStream reads them back; CRC32
 * checks the bytes.
 */
public class DataStreamTest {
    public static String run() throws IOException {
        StringBuilder sb = new StringBuilder();
        ByteArrayOutputStream bytes = new ByteArrayOutputStream();
        DataOutputStream out = new DataOutputStream(bytes);
        out.writeBoolean(true);
        out.writeByte(-2);
        out.writeShort(-12345);
        out.writeChar('\u3042');
        out.writeInt(0x89abcdef);
        out.writeLong(0x0123456789abcdefL);
        out.writeFloat(3.25f);
        out.writeDouble(-1.0e-300);
        out.writeFloat(Float.NaN);
        out.writeUTF("");
        out.writeUTF("ASCII");
        out.writeUTF("a\u0000\u00e9\u3042\uD83D\uDE00");
        out.writeBytes("AB");
        out.writeChars("\u00e9z");
        out.flush();
        byte[] data = bytes.toByteArray();
        sb.append(out.size()).append(' ').append(data.length).append('\n');
        sb.append(HexFormat.of().formatHex(data)).append('\n');
        CRC32 crc = new CRC32();
        crc.update(data);
        long whole = crc.getValue();
        crc.reset();
        crc.update(data, 0, 10);
        crc.update(data[10]);
        crc.update(java.nio.ByteBuffer.wrap(data, 11, data.length - 11));
        sb.append(Long.toHexString(whole)).append(' ').append(crc.getValue() == whole).append('\n');

        DataInputStream in = new DataInputStream(new ByteArrayInputStream(data));
        sb.append(in.readBoolean()).append(' ')
          .append(in.readByte()).append(' ')
          .append(in.readShort()).append(' ')
          .append((int) in.readChar()).append(' ')
          .append(Integer.toHexString(in.readInt())).append(' ')
          .append(Long.toHexString(in.readLong())).append(' ')
          .append(in.readFloat()).append(' ')
          .append(in.readDouble()).append(' ')
          .append(in.readFloat()).append('\n');
        String empty = in.readUTF();
        String ascii = in.readUTF();
        String mixed = in.readUTF();
        sb.append('[').append(empty).append("] ").append(ascii).append(' ')
          .append(mixed.length()).append(' ')
          .append(mixed.equals("a\u0000\u00e9\u3042\uD83D\uDE00")).append(' ')
          .append(mixed.codePointAt(4)).append(' ')
          .append((char) in.readUnsignedByte()).append((char) in.readByte()).append(' ')
          .append(in.readChar()).append(in.readChar()).append(' ')
          .append(in.available()).append('\n');
        try {
            in.readInt();
        } catch (EOFException e) {
            sb.append("EOFException").append('\n');
        }

        // readUnsigned*, readFully, skipBytes, readUTF from a DataInput
        DataInputStream in2 = new DataInputStream(new ByteArrayInputStream(
                new byte[] { (byte) 0xff, (byte) 0xfe, (byte) 0xfd, 1, 2, 3, 0, 2, 'h', 'i' }));
        byte[] two = new byte[2];
        sb.append(in2.readUnsignedByte()).append(' ')
          .append(in2.readUnsignedShort()).append(' ')
          .append(in2.skipBytes(1)).append(' ');
        in2.readFully(two);
        sb.append(two[0]).append(two[1]).append(' ')
          .append(DataInputStream.readUTF(in2)).append('\n');

        // Malformed and oversized modified UTF-8
        try {
            new DataInputStream(new ByteArrayInputStream(new byte[] { 0, 2, (byte) 0xc3, 'x' })).readUTF();
        } catch (UTFDataFormatException e) {
            sb.append("UTFDataFormatException: ").append(e.getMessage()).append('\n');
        }
        try {
            new DataInputStream(new ByteArrayInputStream(new byte[] { 0, 3, 'a', 'b' })).readUTF();
        } catch (EOFException e) {
            sb.append("EOFException").append('\n');
        }
        try {
            new DataOutputStream(new ByteArrayOutputStream()).writeUTF("\u3042".repeat(21846));
        } catch (UTFDataFormatException e) {
            sb.append("UTFDataFormatException: ").append(e.getMessage());
        }
        return sb.toString();
    }

    public static void main(String[] args) throws IOException {
        System.out.print(run());
    }
}
