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
 * The encoder behind OutputStreamWriter, in place of sun.nio.cs.StreamEncoder:
 * it encodes with {@link String#getBytes(Charset)}, so it supports the
 * charsets {@link Charset} provides, and replaces malformed input as
 * StreamEncoder does. A high surrogate at the end of a write waits for the
 * low surrogate of the next one.
 */
final class StreamEncoder {
    private final OutputStream out;
    private final Object lock;
    // The charset the writer was made with, which getEncoding names.
    private final Charset cs;
    // The charset that encodes the next characters: cs, or for UTF-16
    // big-endian units once the byte-order mark is written.
    private Charset coder;
    private boolean closed;
    // A high surrogate at the end of the last write, or 0.
    private char leftover;

    private StreamEncoder(OutputStream out, Object lock, Charset cs) {
        this.out = out;
        this.lock = lock;
        this.cs = cs;
        this.coder = cs;
    }

    static StreamEncoder forOutputStreamWriter(OutputStream out, Object lock, String charsetName)
            throws UnsupportedEncodingException {
        try {
            return new StreamEncoder(out, lock, Charset.forName(charsetName));
        } catch (IllegalCharsetNameException | UnsupportedCharsetException x) {
            throw new UnsupportedEncodingException(charsetName);
        }
    }

    static StreamEncoder forOutputStreamWriter(OutputStream out, Object lock, Charset cs) {
        return new StreamEncoder(out, lock, cs);
    }

    String getEncoding() {
        return closed ? null : historicalName(cs);
    }

    // sun.nio.cs.HistoricallyNamedCharset.historicalName()
    static String historicalName(Charset cs) {
        switch (cs.name()) {
            case "UTF-8": return "UTF8";
            case "ISO-8859-1": return "ISO8859_1";
            case "US-ASCII": return "ASCII";
            case "UTF-16BE": return "UnicodeBigUnmarked";
            case "UTF-16LE": return "UnicodeLittleUnmarked";
            default: return cs.name();
        }
    }

    void write(int c) throws IOException {
        write(new char[] { (char) c }, 0, 1);
    }

    void write(String str, int off, int len) throws IOException {
        if (len < 0)
            throw new IndexOutOfBoundsException();
        char[] cbuf = new char[len];
        str.getChars(off, off + len, cbuf, 0);
        write(cbuf, 0, len);
    }

    void write(String str) throws IOException {
        write(str, 0, str.length());
    }

    void write(char[] cbuf, int off, int len) throws IOException {
        synchronized (lock) {
            ensureOpen();
            java.util.Objects.checkFromIndexSize(off, len, cbuf.length);
            if (len == 0) {
                return;
            }
            int start = leftover != 0 ? 1 : 0;
            char[] chars = new char[start + len];
            if (start == 1) {
                chars[0] = leftover;
                leftover = 0;
            }
            System.arraycopy(cbuf, off, chars, start, len);
            int n = chars.length;
            if (Character.isHighSurrogate(chars[n - 1])) {
                leftover = chars[--n];
            }
            encode(chars, n);
        }
    }

    private void encode(char[] chars, int n) throws IOException {
        if (n == 0) {
            return;
        }
        byte[] bytes = new String(chars, 0, n).getBytes(coder);
        // UTF-16 writes its byte-order mark once, then big-endian units.
        if (coder.name().equals("UTF-16")) {
            coder = Charset.forName("UTF-16BE");
        }
        out.write(bytes, 0, bytes.length);
    }

    void flushBuffer() throws IOException {
        synchronized (lock) {
            ensureOpen();
        }
    }

    void flush() throws IOException {
        synchronized (lock) {
            ensureOpen();
            out.flush();
        }
    }

    void close() throws IOException {
        synchronized (lock) {
            if (closed)
                return;
            try {
                if (leftover != 0) {
                    char[] last = { leftover };
                    leftover = 0;
                    encode(last, 1);
                }
                out.flush();
                out.close();
            } finally {
                closed = true;
            }
        }
    }

    private void ensureOpen() throws IOException {
        if (closed)
            throw new IOException("Stream closed");
    }
}
