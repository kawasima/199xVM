/*
 * Copyright (c) 1996, 2024, Oracle and/or its affiliates. All rights reserved.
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

package java.lang;

import java.io.Serializable;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.Locale;
import java.util.Optional;
import java.util.function.Function;
import java.util.stream.Stream;
import java.util.stream.StreamImpl;

public final class String implements CharSequence, Comparable<String>, Serializable {
    public static final Comparator<String> CASE_INSENSITIVE_ORDER = new Comparator<String>() {
        public int compare(String a, String b) {
            return a.compareToIgnoreCase(b);
        }
    };

    // The characters are stored natively in the VM (NativePayload::JavaString):
    // String(char[], int, int, Void) is the one constructor the VM implements,
    // and every other constructor computes the characters and calls it.

    public String() {
        this(new char[0], 0, 0, null);
    }

    public String(String original) {
        this(original.toCharArray(), 0, original.length(), null);
    }

    public String(char[] value) {
        this(value, 0, value.length, null);
    }

    public String(char[] value, int offset, int count) {
        this(value, offset, count, rangeCheck(value, offset, count));
    }

    private static Void rangeCheck(char[] value, int offset, int count) {
        checkBoundsOffCount(offset, count, value.length);
        return null;
    }

    public String(int[] codePoints, int offset, int count) {
        checkBoundsOffCount(offset, count, codePoints.length);
        // StringUTF16.toBytes: size the result, then fill it.
        int end = offset + count;
        int n = count;
        for (int i = offset; i < end; i++) {
            int cp = codePoints[i];
            if (Character.isBmpCodePoint(cp)) {
                continue;
            } else if (Character.isValidCodePoint(cp)) {
                n++;
            } else {
                throw new IllegalArgumentException(Integer.toString(cp));
            }
        }
        char[] chars = new char[n];
        for (int i = offset, j = 0; i < end; i++) {
            j += Character.toChars(codePoints[i], chars, j);
        }
        this(chars, 0, n, null);
    }

    @Deprecated(since="1.1")
    public String(byte[] ascii, int hibyte, int offset, int count) {
        checkBoundsOffCount(offset, count, ascii.length);
        hibyte <<= 8;
        char[] chars = new char[count];
        for (int i = 0; i < count; i++) {
            chars[i] = (char) (hibyte | (ascii[offset++] & 0xff));
        }
        this(chars, 0, count, null);
    }

    @Deprecated(since="1.1")
    public String(byte[] ascii, int hibyte) {
        this(ascii, hibyte, 0, ascii.length);
    }

    public String(byte[] bytes, int offset, int length, String charsetName)
            throws java.io.UnsupportedEncodingException {
        this(lookupCharset(charsetName), bytes, checkBoundsOffCount(offset, length, bytes.length), length);
    }

    public String(byte[] bytes, int offset, int length, java.nio.charset.Charset charset) {
        this(java.util.Objects.requireNonNull(charset), bytes, checkBoundsOffCount(offset, length, bytes.length), length);
    }

    public String(byte[] bytes, String charsetName)
            throws java.io.UnsupportedEncodingException {
        this(lookupCharset(charsetName), bytes, 0, bytes.length);
    }

    public String(byte[] bytes, java.nio.charset.Charset charset) {
        this(java.util.Objects.requireNonNull(charset), bytes, 0, bytes.length);
    }

    public String(byte[] bytes, int offset, int length) {
        this(java.nio.charset.Charset.defaultCharset(), bytes, checkBoundsOffCount(offset, length, bytes.length), length);
    }

    public String(byte[] bytes) {
        this(java.nio.charset.Charset.defaultCharset(), bytes, 0, bytes.length);
    }

    public String(StringBuffer buffer) {
        this(buffer.toString());
    }

    public String(StringBuilder builder) {
        this(builder.toString());
    }

    private String(java.nio.charset.Charset charset, byte[] bytes, int offset, int length) {
        char[] chars = decode(charset, bytes, offset, length);
        this(chars, 0, chars.length, null);
    }

    /** Implemented by the VM: the string of {@code value[off, off + len)}, whose bounds are checked. */
    private String(char[] value, int off, int len, Void sig) {}

    static int checkBoundsOffCount(int offset, int count, int length) {
        if ((length | offset | count) < 0 || count > length - offset) {
            throw new StringIndexOutOfBoundsException(
                "offset " + offset + ", count " + count + ", length " + length);
        }
        return offset;
    }

    private static java.nio.charset.Charset lookupCharset(String csn) throws java.io.UnsupportedEncodingException {
        java.util.Objects.requireNonNull(csn);
        try {
            return java.nio.charset.Charset.forName(csn);
        } catch (java.nio.charset.UnsupportedCharsetException | java.nio.charset.IllegalCharsetNameException x) {
            throw new java.io.UnsupportedEncodingException(csn);
        }
    }

    // Native core
    public native int length();
    public native char charAt(int index);
    public native boolean isEmpty();
    public native boolean equals(Object anObject);
    public native int hashCode();
    public native String substring(int beginIndex);
    public native String substring(int beginIndex, int endIndex);
    public native String concat(String str);
    public native boolean contains(CharSequence s);
    public native boolean startsWith(String prefix);
    public native boolean endsWith(String suffix);
    public native int indexOf(String str);
    public native int indexOf(int ch);
    public native int lastIndexOf(int ch);
    public native String trim();
    public native String toLowerCase();
    public native String toUpperCase();
    public native char[] toCharArray();

    public int codePointAt(int index) {
        return Character.codePointAt(this, index);
    }

    public int codePointBefore(int index) {
        return Character.codePointBefore(this, index);
    }

    public int codePointCount(int beginIndex, int endIndex) {
        return Character.codePointCount(this, beginIndex, endIndex);
    }

    public int offsetByCodePoints(int index, int codePointOffset) {
        int i = index;
        if (codePointOffset >= 0) {
            for (int c = 0; c < codePointOffset; c++) {
                if (i >= length()) throw new IndexOutOfBoundsException();
                i++;
            }
        } else {
            for (int c = 0; c < -codePointOffset; c++) {
                if (i <= 0) throw new IndexOutOfBoundsException();
                i--;
            }
        }
        return i;
    }

    public void getChars(int srcBegin, int srcEnd, char[] dst, int dstBegin) {
        if (srcBegin < 0 || srcEnd < srcBegin || srcEnd > length()) throw new IndexOutOfBoundsException();
        for (int i = srcBegin; i < srcEnd; i++) {
            dst[dstBegin++] = charAt(i);
        }
    }

    @Deprecated(since="1.1")
    public void getBytes(int srcBegin, int srcEnd, byte[] dst, int dstBegin) {
        if (srcBegin < 0 || srcEnd < srcBegin || srcEnd > length()) {
            throw new StringIndexOutOfBoundsException(
                "begin " + srcBegin + ", end " + srcEnd + ", length " + length());
        }
        java.util.Objects.requireNonNull(dst);
        if (dstBegin < 0 || dstBegin > dst.length - (srcEnd - srcBegin)) {
            throw new StringIndexOutOfBoundsException(
                "offset " + dstBegin + ", count " + (srcEnd - srcBegin) + ", length " + dst.length);
        }
        for (int i = srcBegin; i < srcEnd; i++) {
            dst[dstBegin++] = (byte) charAt(i);
        }
    }

    public byte[] getBytes(String charsetName) throws java.io.UnsupportedEncodingException {
        return encode(lookupCharset(charsetName), toCharArray());
    }

    public byte[] getBytes(java.nio.charset.Charset charset) {
        return encode(java.util.Objects.requireNonNull(charset), toCharArray());
    }

    public byte[] getBytes() {
        return encode(java.nio.charset.Charset.defaultCharset(), toCharArray());
    }

    // ---- Coding for the charsets java.nio.charset.Charset provides ----
    // UTF-8, ISO-8859-1 and US-ASCII follow JDK 25 String's own coders; the
    // UTF-16 charsets follow sun.nio.cs.UnicodeDecoder and UnicodeEncoder.
    // Malformed input and unmappable characters are replaced, as String does.

    private static final char REPL = '\ufffd';

    private static char[] decode(java.nio.charset.Charset cs, byte[] bytes, int offset, int length) {
        switch (cs.name()) {
            case "UTF-8": {
                char[] dst = new char[length];
                int dp = decodeUTF8_UTF16(bytes, offset, offset + length, dst, 0);
                return dp == dst.length ? dst : java.util.Arrays.copyOf(dst, dp);
            }
            case "ISO-8859-1": {
                char[] dst = new char[length];
                for (int i = 0; i < length; i++) {
                    dst[i] = (char) (bytes[offset + i] & 0xff);
                }
                return dst;
            }
            case "US-ASCII": {
                char[] dst = new char[length];
                for (int i = 0; i < length; i++) {
                    int b = bytes[offset + i];
                    dst[i] = (b >= 0) ? (char) b : REPL;
                }
                return dst;
            }
            case "UTF-16": return decodeUTF16(bytes, offset, length, UTF16_NONE);
            case "UTF-16BE": return decodeUTF16(bytes, offset, length, UTF16_BIG);
            case "UTF-16LE": return decodeUTF16(bytes, offset, length, UTF16_LITTLE);
            default: throw new java.nio.charset.UnsupportedCharsetException(cs.name());
        }
    }

    private static byte[] encode(java.nio.charset.Charset cs, char[] val) {
        switch (cs.name()) {
            case "UTF-8": return encodeUTF8_UTF16(val);
            case "ISO-8859-1": return encodeSingleByte(val, 0xff);
            case "US-ASCII": return encodeSingleByte(val, 0x7f);
            case "UTF-16": return encodeUTF16(val, true, true);
            case "UTF-16BE": return encodeUTF16(val, true, false);
            case "UTF-16LE": return encodeUTF16(val, false, false);
            default: throw new java.nio.charset.UnsupportedCharsetException(cs.name());
        }
    }

    // encodeASCII and encode8859_1: a character above max, or a surrogate
    // pair, becomes one '?'.
    private static byte[] encodeSingleByte(char[] val, int max) {
        int len = val.length;
        byte[] dst = new byte[len];
        int dp = 0;
        for (int i = 0; i < len; i++) {
            char c = val[i];
            if (c <= max) {
                dst[dp++] = (byte) c;
                continue;
            }
            if (Character.isHighSurrogate(c) && i + 1 < len &&
                    Character.isLowSurrogate(val[i + 1])) {
                i++;
            }
            dst[dp++] = '?';
        }
        return dp == len ? dst : java.util.Arrays.copyOf(dst, dp);
    }

    private static boolean isNotContinuation(int b) {
        return (b & 0xc0) != 0x80;
    }

    private static boolean isMalformed3(int b1, int b2, int b3) {
        return (b1 == (byte)0xe0 && (b2 & 0xe0) == 0x80) ||
                (b2 & 0xc0) != 0x80 || (b3 & 0xc0) != 0x80;
    }

    private static boolean isMalformed3_2(int b1, int b2) {
        return (b1 == (byte)0xe0 && (b2 & 0xe0) == 0x80) ||
                (b2 & 0xc0) != 0x80;
    }

    private static boolean isMalformed4(int b2, int b3, int b4) {
        return (b2 & 0xc0) != 0x80 || (b3 & 0xc0) != 0x80 ||
                (b4 & 0xc0) != 0x80;
    }

    private static boolean isMalformed4_2(int b1, int b2) {
        return (b1 == 0xf0 && (b2 < 0x90 || b2 > 0xbf)) ||
                (b1 == 0xf4 && (b2 & 0xf0) != 0x80) ||
                (b2 & 0xc0) != 0x80;
    }

    private static boolean isMalformed4_3(int b3) {
        return (b3 & 0xc0) != 0x80;
    }

    private static char decode2(int b1, int b2) {
        return (char)(((b1 << 6) ^ b2) ^
                (((byte) 0xC0 << 6) ^
                        ((byte) 0x80 << 0)));
    }

    private static char decode3(int b1, int b2, int b3) {
        return (char)((b1 << 12) ^
                (b2 <<  6) ^
                (b3 ^
                        (((byte) 0xE0 << 12) ^
                                ((byte) 0x80 <<  6) ^
                                ((byte) 0x80 <<  0))));
    }

    private static int decode4(int b1, int b2, int b3, int b4) {
        return ((b1 << 18) ^
                (b2 << 12) ^
                (b3 <<  6) ^
                (b4 ^
                        (((byte) 0xF0 << 18) ^
                                ((byte) 0x80 << 12) ^
                                ((byte) 0x80 <<  6) ^
                                ((byte) 0x80 <<  0))));
    }

    private static int malformed3(byte[] src, int sp) {
        int b1 = src[sp++];
        int b2 = src[sp];    // no need to lookup b3
        return ((b1 == (byte)0xe0 && (b2 & 0xe0) == 0x80) ||
                isNotContinuation(b2)) ? 1 : 2;
    }

    private static int malformed4(byte[] src, int sp) {
        // we don't care the speed here
        int b1 = src[sp++] & 0xff;
        int b2 = src[sp++] & 0xff;
        if (b1 > 0xf4 ||
                (b1 == 0xf0 && (b2 < 0x90 || b2 > 0xbf)) ||
                (b1 == 0xf4 && (b2 & 0xf0) != 0x80) ||
                isNotContinuation(b2))
            return 1;
        if (isNotContinuation(src[sp]))
            return 2;
        return 3;
    }

    private static int decodeUTF8_UTF16(byte[] src, int sp, int sl, char[] dst, int dp) {
        while (sp < sl) {
            int b1 = src[sp++];
            if (b1 >= 0) {
                dst[dp++] = (char) b1;
            } else if ((b1 >> 5) == -2 && (b1 & 0x1e) != 0) {
                if (sp < sl) {
                    int b2 = src[sp++];
                    if (isNotContinuation(b2)) {
                        dst[dp++] = REPL;
                        sp--;
                    } else {
                        dst[dp++] = decode2(b1, b2);
                    }
                    continue;
                }
                dst[dp++] = REPL;
                break;
            } else if ((b1 >> 4) == -2) {
                if (sp + 1 < sl) {
                    int b2 = src[sp++];
                    int b3 = src[sp++];
                    if (isMalformed3(b1, b2, b3)) {
                        dst[dp++] = REPL;
                        sp -= 3;
                        sp += malformed3(src, sp);
                    } else {
                        char c = decode3(b1, b2, b3);
                        if (Character.isSurrogate(c)) {
                            dst[dp++] = REPL;
                        } else {
                            dst[dp++] = c;
                        }
                    }
                    continue;
                }
                if (sp < sl && isMalformed3_2(b1, src[sp])) {
                    dst[dp++] = REPL;
                    continue;
                }
                dst[dp++] = REPL;
                break;
            } else if ((b1 >> 3) == -2) {
                if (sp + 2 < sl) {
                    int b2 = src[sp++];
                    int b3 = src[sp++];
                    int b4 = src[sp++];
                    int uc = decode4(b1, b2, b3, b4);
                    if (isMalformed4(b2, b3, b4) ||
                            !Character.isSupplementaryCodePoint(uc)) { // shortest form check
                        dst[dp++] = REPL;
                        sp -= 4;
                        sp += malformed4(src, sp);
                    } else {
                        dst[dp++] = Character.highSurrogate(uc);
                        dst[dp++] = Character.lowSurrogate(uc);
                    }
                    continue;
                }
                b1 &= 0xff;
                if (b1 > 0xf4 || sp < sl && isMalformed4_2(b1, src[sp] & 0xff)) {
                    dst[dp++] = REPL;
                    continue;
                }
                sp++;
                dst[dp++] = REPL;
                if (sp < sl && isMalformed4_3(src[sp])) {
                    continue;
                }
                break;
            } else {
                dst[dp++] = REPL;
            }
        }
        return dp;
    }

    private static byte[] encodeUTF8_UTF16(char[] val) {
        int dp = 0;
        int sp = 0;
        int sl = val.length;
        byte[] dst = new byte[sl * 3];
        while (sp < sl) {
            char c = val[sp++];
            if (c < 0x80) {
                dst[dp++] = (byte)c;
            } else if (c < 0x800) {
                dst[dp++] = (byte)(0xc0 | (c >> 6));
                dst[dp++] = (byte)(0x80 | (c & 0x3f));
            } else if (Character.isSurrogate(c)) {
                int uc = -1;
                char c2;
                if (Character.isHighSurrogate(c) && sp < sl &&
                        Character.isLowSurrogate(c2 = val[sp])) {
                    uc = Character.toCodePoint(c, c2);
                }
                if (uc < 0) {
                    dst[dp++] = '?';
                } else {
                    dst[dp++] = (byte)(0xf0 | ((uc >> 18)));
                    dst[dp++] = (byte)(0x80 | ((uc >> 12) & 0x3f));
                    dst[dp++] = (byte)(0x80 | ((uc >>  6) & 0x3f));
                    dst[dp++] = (byte)(0x80 | (uc & 0x3f));
                    sp++;  // 2 chars
                }
            } else {
                // 3 bytes, 16 bits
                dst[dp++] = (byte)(0xe0 | ((c >> 12)));
                dst[dp++] = (byte)(0x80 | ((c >>  6) & 0x3f));
                dst[dp++] = (byte)(0x80 | (c & 0x3f));
            }
        }
        return dp == dst.length ? dst : java.util.Arrays.copyOf(dst, dp);
    }

    private static final int UTF16_NONE = 0;
    private static final int UTF16_BIG = 1;
    private static final int UTF16_LITTLE = 2;

    // UnicodeDecoder.decodeLoop with CharsetDecoder's replacement: a malformed
    // sequence, or input left over at the end, becomes one REPL.
    private static char[] decodeUTF16(byte[] src, int sp, int length, int byteOrder) {
        int sl = sp + length;
        char[] dst = new char[length / 2 + 1];
        int dp = 0;
        while (sl - sp > 1) {
            int b1 = src[sp] & 0xff;
            int b2 = src[sp + 1] & 0xff;
            if (byteOrder == UTF16_NONE) {
                char m = (char) ((b1 << 8) | b2);
                if (m == '\ufeff') {
                    byteOrder = UTF16_BIG;
                    sp += 2;
                    continue;
                } else if (m == '\ufffe') {
                    byteOrder = UTF16_LITTLE;
                    sp += 2;
                    continue;
                }
                byteOrder = UTF16_BIG;
            }
            char c = utf16Char(byteOrder, b1, b2);
            if (Character.isHighSurrogate(c)) {
                if (sl - sp < 4) {
                    break;
                }
                char c2 = utf16Char(byteOrder, src[sp + 2] & 0xff, src[sp + 3] & 0xff);
                sp += 4;
                if (Character.isLowSurrogate(c2)) {
                    dst[dp++] = c;
                    dst[dp++] = c2;
                } else {
                    dst[dp++] = REPL;
                }
                continue;
            }
            sp += 2;
            dst[dp++] = Character.isLowSurrogate(c) ? REPL : c;
        }
        if (sp < sl) {
            dst[dp++] = REPL;
        }
        return java.util.Arrays.copyOf(dst, dp);
    }

    private static char utf16Char(int byteOrder, int b1, int b2) {
        return byteOrder == UTF16_BIG ? (char) ((b1 << 8) | b2) : (char) ((b2 << 8) | b1);
    }

    // UnicodeEncoder.encodeLoop with CharsetEncoder's replacement, U+FFFD in
    // the charset's byte order, for an unpaired surrogate.
    private static byte[] encodeUTF16(char[] val, boolean big, boolean mark) {
        byte[] dst = new byte[(val.length + (mark && val.length > 0 ? 1 : 0)) * 2];
        int dp = 0;
        if (mark && val.length > 0) {
            dp = putUTF16(dst, dp, '\ufeff', big);
        }
        for (int sp = 0; sp < val.length; sp++) {
            char c = val[sp];
            if (!Character.isSurrogate(c)) {
                dp = putUTF16(dst, dp, c, big);
            } else if (Character.isHighSurrogate(c) && sp + 1 < val.length
                    && Character.isLowSurrogate(val[sp + 1])) {
                dp = putUTF16(dst, dp, c, big);
                dp = putUTF16(dst, dp, val[++sp], big);
            } else {
                dp = putUTF16(dst, dp, REPL, big);
            }
        }
        return dst;
    }

    private static int putUTF16(byte[] dst, int dp, char c, boolean big) {
        dst[dp++] = (byte) (big ? c >> 8 : c);
        dst[dp++] = (byte) (big ? c : c >> 8);
        return dp;
    }

    public boolean contentEquals(StringBuffer sb) {
        return sb != null && contentEquals((CharSequence) sb);
    }

    public boolean contentEquals(CharSequence cs) {
        if (cs == null || cs.length() != length()) return false;
        for (int i = 0; i < length(); i++) {
            if (charAt(i) != cs.charAt(i)) return false;
        }
        return true;
    }

    public boolean equalsIgnoreCase(String anotherString) {
        return (this == anotherString) ? true
                : (anotherString != null)
                && (anotherString.length() == length())
                && compareToIgnoreCase(anotherString) == 0;
    }

    public int compareTo(String anotherString) {
        int n1 = length();
        int n2 = anotherString.length();
        int lim = n1 < n2 ? n1 : n2;
        for (int i = 0; i < lim; i++) {
            char c1 = charAt(i);
            char c2 = anotherString.charAt(i);
            if (c1 != c2) return c1 - c2;
        }
        return n1 - n2;
    }

    public int compareToIgnoreCase(String str) {
        int n1 = length();
        int n2 = str.length();
        int lim = n1 < n2 ? n1 : n2;
        for (int i = 0; i < lim; i++) {
            char c1 = Character.toLowerCase(charAt(i));
            char c2 = Character.toLowerCase(str.charAt(i));
            if (c1 != c2) return c1 - c2;
        }
        return n1 - n2;
    }

    public boolean regionMatches(int toffset, String other, int ooffset, int len) {
        return regionMatches(false, toffset, other, ooffset, len);
    }

    public boolean regionMatches(boolean ignoreCase, int toffset, String other, int ooffset, int len) {
        if (toffset < 0 || ooffset < 0 || len < 0) return false;
        if (toffset + len > length() || ooffset + len > other.length()) return false;
        for (int i = 0; i < len; i++) {
            char c1 = charAt(toffset + i);
            char c2 = other.charAt(ooffset + i);
            if (ignoreCase) {
                c1 = Character.toLowerCase(c1);
                c2 = Character.toLowerCase(c2);
            }
            if (c1 != c2) return false;
        }
        return true;
    }

    public boolean startsWith(String prefix, int toffset) {
        return regionMatches(toffset, prefix, 0, prefix.length());
    }

    public int indexOf(String str, int fromIndex) {
        if (str == null) return -1;
        if (fromIndex < 0) fromIndex = 0;
        int n = length();
        int m = str.length();
        if (m == 0) return fromIndex <= n ? fromIndex : n;
        if (m > n) return -1;
        for (int i = fromIndex; i <= n - m; i++) {
            if (regionMatches(i, str, 0, m)) return i;
        }
        return -1;
    }

    public int indexOf(int ch, int fromIndex) {
        if (fromIndex < 0) fromIndex = 0;
        for (int i = fromIndex; i < length(); i++) {
            if (charAt(i) == (char) ch) return i;
        }
        return -1;
    }

    public int indexOf(int ch, int beginIndex, int endIndex) {
        if (beginIndex < 0) beginIndex = 0;
        if (endIndex > length()) endIndex = length();
        for (int i = beginIndex; i < endIndex; i++) {
            if (charAt(i) == (char) ch) return i;
        }
        return -1;
    }

    public int indexOf(String str, int beginIndex, int endIndex) {
        if (beginIndex < 0) beginIndex = 0;
        if (endIndex > length()) endIndex = length();
        int max = endIndex - str.length();
        for (int i = beginIndex; i <= max; i++) {
            if (regionMatches(i, str, 0, str.length())) return i;
        }
        return -1;
    }

    public int lastIndexOf(int ch, int fromIndex) {
        if (fromIndex >= length()) fromIndex = length() - 1;
        for (int i = fromIndex; i >= 0; i--) {
            if (charAt(i) == (char) ch) return i;
        }
        return -1;
    }

    public int lastIndexOf(String str) {
        return lastIndexOf(str, length());
    }

    public int lastIndexOf(String str, int fromIndex) {
        int m = str.length();
        if (m == 0) return fromIndex < length() ? fromIndex : length();
        if (fromIndex > length() - m) fromIndex = length() - m;
        for (int i = fromIndex; i >= 0; i--) {
            if (regionMatches(i, str, 0, m)) return i;
        }
        return -1;
    }

    @Override
    public CharSequence subSequence(int start, int end) {
        return substring(start, end);
    }

    public String replace(char oldChar, char newChar) {
        if (oldChar == newChar) return this;
        StringBuilder sb = new StringBuilder(length());
        for (int i = 0; i < length(); i++) {
            char c = charAt(i);
            sb.append(c == oldChar ? newChar : c);
        }
        return sb.toString();
    }

    public String replace(CharSequence target, CharSequence replacement) {
        return replace(target.toString(), replacement.toString());
    }

    public String replace(String target, String replacement) {
        if (target == null || replacement == null) throw new NullPointerException();
        if (target.length() == 0) return this;
        StringBuilder sb = new StringBuilder();
        int from = 0;
        int at;
        while ((at = indexOf(target, from)) >= 0) {
            sb.append(substring(from, at));
            sb.append(replacement);
            from = at + target.length();
        }
        sb.append(substring(from));
        return sb.toString();
    }

    public boolean matches(String regex) {
        return java.util.regex.Pattern.matches(regex, this);
    }

    public String replaceFirst(String regex, String replacement) {
        return java.util.regex.Pattern.compile(regex).matcher(this).replaceFirst(replacement);
    }

    public String replaceAll(String regex, String replacement) {
        return java.util.regex.Pattern.compile(regex).matcher(this).replaceAll(replacement);
    }

    public String[] split(String regex, int limit) {
        return split(regex, limit, false);
    }

    public String[] splitWithDelimiters(String regex, int limit) {
        return split(regex, limit, true);
    }

    private String[] split(String regex, int limit, boolean withDelimiters) {
        /* fastpath if the regex is a
         * (1) one-char String and this character is not one of the
         *     RegEx's meta characters ".$|()[{^?*+\\", or
         * (2) two-char String and the first char is the backslash and
         *     the second is not the ascii digit or ascii letter.
         */
        char ch = 0;
        if (((regex.length() == 1 &&
                ".$|()[{^?*+\\".indexOf(ch = regex.charAt(0)) == -1) ||
                (regex.length() == 2 &&
                        regex.charAt(0) == '\\' &&
                        (((ch = regex.charAt(1))-'0')|('9'-ch)) < 0 &&
                        ((ch-'a')|('z'-ch)) < 0 &&
                        ((ch-'A')|('Z'-ch)) < 0)) &&
                (ch < Character.MIN_HIGH_SURROGATE ||
                        ch > Character.MAX_LOW_SURROGATE))
        {
            // All the checks above can potentially be constant folded by
            // a JIT/AOT compiler when the regex is a constant string.
            // That requires method inlining of the checks, which is only
            // possible when the actual split logic is in a separate method
            // because the large split loop can usually not be inlined.
            return split(ch, limit, withDelimiters);
        }
        java.util.regex.Pattern pattern = java.util.regex.Pattern.compile(regex);
        return withDelimiters
                ? pattern.splitWithDelimiters(this, limit)
                : pattern.split(this, limit);
    }

    private String[] split(char ch, int limit, boolean withDelimiters) {
        int matchCount = 0;
        int off = 0;
        int next;
        boolean limited = limit > 0;
        ArrayList<String> list = new ArrayList<>();
        String del = withDelimiters ? String.valueOf(ch) : null;
        while ((next = indexOf(ch, off)) != -1) {
            if (!limited || matchCount < limit - 1) {
                list.add(substring(off, next));
                if (withDelimiters) {
                    list.add(del);
                }
                off = next + 1;
                ++matchCount;
            } else {    // last one
                int last = length();
                list.add(substring(off, last));
                off = last;
                ++matchCount;
                break;
            }
        }
        // If no match was found, return this
        if (off == 0)
            return new String[] {this};

        // Add remaining segment
        if (!limited || matchCount < limit)
            list.add(substring(off, length()));

        // Construct result
        int resultSize = list.size();
        if (limit == 0) {
            while (resultSize > 0 && list.get(resultSize - 1).isEmpty()) {
                resultSize--;
            }
        }
        String[] result = new String[resultSize];
        return list.subList(0, resultSize).toArray(result);
    }

    public String[] split(String regex) {
        return split(regex, 0, false);
    }

    public static String join(CharSequence delimiter, CharSequence... elements) {
        if (delimiter == null || elements == null) throw new NullPointerException();
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < elements.length; i++) {
            if (i > 0) sb.append(delimiter);
            CharSequence e = elements[i];
            sb.append(e == null ? "null" : e.toString());
        }
        return sb.toString();
    }

    public static String join(CharSequence delimiter, Iterable<? extends CharSequence> elements) {
        if (delimiter == null || elements == null) throw new NullPointerException();
        StringBuilder sb = new StringBuilder();
        boolean first = true;
        for (CharSequence e : elements) {
            if (!first) sb.append(delimiter);
            first = false;
            sb.append(e == null ? "null" : e.toString());
        }
        return sb.toString();
    }

    public String toLowerCase(Locale locale) { return toLowerCase(); }
    public String toUpperCase(Locale locale) { return toUpperCase(); }

    public String strip() {
        return trim();
    }

    public String stripLeading() {
        int i = 0;
        while (i < length() && Character.isWhitespace(charAt(i))) i++;
        return substring(i);
    }

    public String stripTrailing() {
        int i = length() - 1;
        while (i >= 0 && Character.isWhitespace(charAt(i))) i--;
        return substring(0, i + 1);
    }

    public boolean isBlank() {
        for (int i = 0; i < length(); i++) {
            if (!Character.isWhitespace(charAt(i))) return false;
        }
        return true;
    }

    public String indent(int n) {
        if (n == 0) return this;
        String[] lines = split("\n", 0);
        String pad = n > 0 ? " ".repeat(n) : "";
        StringBuilder sb = new StringBuilder();
        for (int i = 0; i < lines.length; i++) {
            String line = lines[i];
            if (n > 0) {
                sb.append(pad).append(line);
            } else {
                int cut = -n;
                int j = 0;
                while (j < line.length() && j < cut && line.charAt(j) == ' ') j++;
                sb.append(line.substring(j));
            }
            if (i + 1 < lines.length) sb.append('\n');
        }
        return sb.toString();
    }

    public String stripIndent() {
        return this;
    }

    public String translateEscapes() {
        return this;
    }

    public <R> R transform(Function<? super String, ? extends R> f) {
        return f.apply(this);
    }

    @Override
    public native String toString();

    public Stream<String> lines() {
        ArrayList<String> out = new ArrayList<>();
        int n = length();
        int start = 0;
        for (int i = 0; i < n; i++) {
            char ch = charAt(i);
            if (ch == '\n' || ch == '\r') {
                out.add(substring(start, i));
                if (ch == '\r' && i + 1 < n && charAt(i + 1) == '\n') i++;
                start = i + 1;
            }
        }
        if (start <= n) out.add(substring(start, n));
        return new StreamImpl<>(out);
    }

    public static String format(String format, Object... args) {
        return new java.util.Formatter().format(format, args).toString();
    }

    public static String format(Locale locale, String format, Object... args) {
        return new java.util.Formatter().format(format, args).toString();
    }

    public String formatted(Object... args) {
        return new java.util.Formatter().format(this, args).toString();
    }

    public static String valueOf(Object obj) {
        return (obj == null) ? "null" : obj.toString();
    }

    public static String valueOf(char[] data) {
        return new String(data);
    }

    public static String valueOf(char[] data, int offset, int count) {
        return new String(data, offset, count);
    }

    public static String copyValueOf(char[] data, int offset, int count) {
        return valueOf(data, offset, count);
    }

    public static String copyValueOf(char[] data) {
        return valueOf(data);
    }

    public static String valueOf(int i) {
        return Integer.toString(i);
    }

    public static String valueOf(long l) {
        return Long.toString(l);
    }

    public static String valueOf(boolean b) {
        return b ? "true" : "false";
    }

    public static String valueOf(char c) {
        return "" + c;
    }

    public static String valueOf(double d) {
        return Double.toString(d);
    }

    public static String valueOf(float f) {
        return Float.toString(f);
    }

    public native String intern();

    public String repeat(int count) {
        if (count < 0) throw new IllegalArgumentException("count is negative: " + count);
        if (count == 0 || isEmpty()) return "";
        StringBuilder sb = new StringBuilder(length() * count);
        for (int i = 0; i < count; i++) {
            sb.append(this);
        }
        return sb.toString();
    }

    public Optional<String> describeConstable() {
        return Optional.of(this);
    }
}
