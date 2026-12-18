/*
 * Copyright (c) 1994, 2025, Oracle and/or its affiliates. All rights reserved.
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

/**
 * 199xVM stub: FileOutputStream is not supported (no filesystem).
 * Constructors throw UnsupportedOperationException.
 */
public class FileOutputStream extends OutputStream {

    public FileOutputStream(String name) throws FileNotFoundException {
        throw new FileNotFoundException("199xVM: no filesystem — " + name);
    }

    public FileOutputStream(String name, boolean append) throws FileNotFoundException {
        throw new FileNotFoundException("199xVM: no filesystem — " + name);
    }

    public FileOutputStream(File file) throws FileNotFoundException {
        throw new FileNotFoundException("199xVM: no filesystem — " + file.getPath());
    }

    public FileOutputStream(File file, boolean append) throws FileNotFoundException {
        throw new FileNotFoundException("199xVM: no filesystem — " + file.getPath());
    }

    // The descriptor of a stream made from one: the VM writes to standard
    // output and standard error; there is no file system.
    private FileDescriptor fd;

    public FileOutputStream(FileDescriptor fdObj) {
        if (fdObj == null) {
            throw new NullPointerException();
        }
        this.fd = fdObj;
    }

    public final FileDescriptor getFD() throws IOException {
        if (fd != null) {
            return fd;
        }
        throw new IOException();
    }

    public void write(int b) throws IOException {
        write(new byte[] { (byte) b }, 0, 1);
    }

    public void write(byte[] b) throws IOException {
        write(b, 0, b.length);
    }

    public void write(byte[] b, int off, int len) throws IOException {
        java.util.Objects.checkFromIndexSize(off, len, b.length);
        if (fd != FileDescriptor.out && fd != FileDescriptor.err) {
            throw new IOException("Bad file descriptor");
        }
        writeBytes(b, off, len, fd == FileDescriptor.err);
    }

    /** Writes to standard output, or standard error when {@code err}. */
    private static native void writeBytes(byte[] b, int off, int len, boolean err);

    /**
     * The VM passes standard output and standard error to its host a line at
     * a time; flushing passes on a partial line.
     */
    public void flush() throws IOException {
        if (fd == FileDescriptor.out || fd == FileDescriptor.err) {
            flush0(fd == FileDescriptor.err);
        }
    }

    private static native void flush0(boolean err);

    public void close() throws IOException {}
}
