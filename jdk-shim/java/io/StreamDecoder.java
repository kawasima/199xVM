/*
 * Copyright (c) 2001, 2024, Oracle and/or its affiliates. All rights reserved.
 * DO NOT ALTER OR REMOVE COPYRIGHT NOTICES OR THIS FILE HEADER.
 *
 * This code is free software; you can redistribute it and/or modify it
 * under the terms of the GNU General Public License version 2 only, as
 * published by the Free Software Foundation.  Oracle designates this
 * particular file as subject to the "Classpath" exception as provided
 * by Oracle in the LICENSE file that accompanied this code.
 *
 * This code is distributed in the hope that it will be useful, but WITHOUT
 * ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or
 * FITNESS FOR A PARTICULAR PURPOSE.  See the GNU General Public License
 * version 2 for more details (a copy is included in the LICENSE file that
 * accompanied this code).
 *
 * You should have received a copy of the GNU General Public License version
 * 2 along with this work; if not, write to the Free Software Foundation,
 * Inc., 51 Franklin St, Fifth Floor, Boston, MA 02110-1301 USA.
 *
 * Please contact Oracle, 500 Oracle Parkway, Redwood Shores, CA 94065 USA
 * or visit www.oracle.com if you need additional information or have any
 * questions.
 */

package java.io;

import java.nio.charset.Charset;
import java.nio.charset.IllegalCharsetNameException;
import java.nio.charset.UnsupportedCharsetException;

/**
 * The decoder behind InputStreamReader, in place of sun.nio.cs.StreamDecoder:
 * it decodes with {@link String#String(byte[], int, int, Charset)}, so it
 * supports the charsets {@link Charset} provides, and replaces malformed
 * input as StreamDecoder does. Bytes that begin a character and end a read
 * wait for the rest of it; at the end of input they are malformed.
 */
final class StreamDecoder {
    private final InputStream in;
    private final Object lock;
    // The charset the reader was made with, which getEncoding names.
    private final Charset cs;
    // The charset that decodes the bytes: cs, or for UTF-16 the byte order
    // its byte-order mark chooses.
    private Charset coder;
    private boolean closed;
    private boolean eof;
    // The bytes of an incomplete character at the end of the last read.
    private byte[] pending = new byte[0];
    // Characters decoded and not yet read.
    private char[] chars = new char[0];
    private int charPos;

    private StreamDecoder(InputStream in, Object lock, Charset cs) {
        this.in = in;
        this.lock = lock;
        this.cs = cs;
        this.coder = cs;
    }

    static StreamDecoder forInputStreamReader(InputStream in, Object lock, String charsetName)
            throws UnsupportedEncodingException {
        try {
            return new StreamDecoder(in, lock, Charset.forName(charsetName));
        } catch (IllegalCharsetNameException | UnsupportedCharsetException x) {
            throw new UnsupportedEncodingException(charsetName);
        }
    }

    static StreamDecoder forInputStreamReader(InputStream in, Object lock, Charset cs) {
        return new StreamDecoder(in, lock, cs);
    }

    String getEncoding() {
        return closed ? null : StreamEncoder.historicalName(cs);
    }

    int read() throws IOException {
        char[] cb = new char[1];
        return read(cb, 0, 1) == -1 ? -1 : cb[0];
    }

    int read(char[] cbuf, int off, int len) throws IOException {
        synchronized (lock) {
            ensureOpen();
            java.util.Objects.checkFromIndexSize(off, len, cbuf.length);
            if (len == 0) {
                return 0;
            }
            while (charPos == chars.length) {
                if (!fill()) {
                    return -1;
                }
            }
            int n = Math.min(len, chars.length - charPos);
            System.arraycopy(chars, charPos, cbuf, off, n);
            charPos += n;
            return n;
        }
    }

    boolean ready() throws IOException {
        synchronized (lock) {
            ensureOpen();
            return charPos < chars.length || in.available() > 0;
        }
    }

    void close() throws IOException {
        synchronized (lock) {
            if (closed)
                return;
            try {
                in.close();
            } finally {
                closed = true;
            }
        }
    }

    // Decodes the next bytes of the stream; false at the end of input.
    private boolean fill() throws IOException {
        if (eof) {
            return false;
        }
        byte[] buf = new byte[Math.max(8192, pending.length + 1)];
        System.arraycopy(pending, 0, buf, 0, pending.length);
        int n = in.read(buf, pending.length, buf.length - pending.length);
        int total = pending.length + Math.max(n, 0);
        int start = 0;
        if (n == -1) {
            eof = true;
            pending = new byte[0];
            if (total == 0) {
                return false;
            }
            decode(buf, 0, total);
            return true;
        }
        if (coder.name().equals("UTF-16")) {
            if (total < 2) {
                pending = java.util.Arrays.copyOf(buf, total);
                return true;
            }
            // UnicodeDecoder: a byte-order mark chooses the byte order once.
            int mark = ((buf[0] & 0xff) << 8) | (buf[1] & 0xff);
            boolean little = mark == 0xfffe;
            coder = Charset.forName(little ? "UTF-16LE" : "UTF-16BE");
            start = (mark == 0xfeff || little) ? 2 : 0;
        }
        int end = completeLength(buf, start, total);
        pending = java.util.Arrays.copyOfRange(buf, end, total);
        decode(buf, start, end);
        return true;
    }

    private void decode(byte[] buf, int from, int to) {
        chars = new String(buf, from, to - from, coder).toCharArray();
        charPos = 0;
    }

    // The end of the characters in buf[from, to) that are complete.
    private int completeLength(byte[] buf, int from, int to) {
        switch (coder.name()) {
            case "UTF-8": {
                // Find the last lead byte and see whether its sequence is all here.
                int i = to;
                while (i > from && i > to - 4 && (buf[i - 1] & 0xc0) == 0x80) {
                    i--;
                }
                if (i == from) {
                    return to;
                }
                int lead = buf[i - 1] & 0xff;
                int need = lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 1;
                return (i - 1 + need > to) ? i - 1 : to;
            }
            case "UTF-16BE":
            case "UTF-16LE": {
                int end = from + ((to - from) & ~1);
                if (end - from >= 2) {
                    boolean big = coder.name().equals("UTF-16BE");
                    char last = big
                        ? (char) (((buf[end - 2] & 0xff) << 8) | (buf[end - 1] & 0xff))
                        : (char) (((buf[end - 1] & 0xff) << 8) | (buf[end - 2] & 0xff));
                    if (Character.isHighSurrogate(last)) {
                        end -= 2;
                    }
                }
                return end;
            }
            default:
                return to;
        }
    }

    private void ensureOpen() throws IOException {
        if (closed)
            throw new IOException("Stream closed");
    }
}
