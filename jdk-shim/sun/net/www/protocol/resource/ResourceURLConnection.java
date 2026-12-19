/*
 * DO NOT ALTER OR REMOVE COPYRIGHT NOTICES OR THIS FILE HEADER.
 *
 * This code is free software; you can redistribute it and/or modify it
 * under the terms of the GNU General Public License version 2 only, as
 * published by the Free Software Foundation, with the "Classpath"
 * exception that the rest of the JDK shim carries.
 *
 * This code is distributed in the hope that it will be useful, but WITHOUT
 * ANY WARRANTY; without even the implied warranty of MERCHANTABILITY or
 * FITNESS FOR A PARTICULAR PURPOSE.  See the GNU General Public License
 * version 2 for more details (a copy is included in the LICENSE file that
 * accompanied this code).
 */

package sun.net.www.protocol.resource;

import java.io.ByteArrayInputStream;
import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.net.URL;
import java.net.URLConnection;

import sun.net.www.ParseUtil;

/**
 * A connection to a resource of a built-in class loader, which a
 * {@code resource:} URL names (see {@link Handler}). Connecting finds the
 * resource; its input stream reads the resource's bytes from its JAR.
 */
final class ResourceURLConnection extends URLConnection {

    private String loader;
    private int jar;
    private String name;
    private long contentLength = -1;
    private long lastModified;

    ResourceURLConnection(URL url) {
        super(url);
    }

    /**
     * Finds the resource that the URL names.
     *
     * @throws FileNotFoundException if there is no such resource
     */
    @Override
    public void connect() throws IOException {
        if (connected) {
            return;
        }
        // The path is /<loader>/<jar>/<name>.
        String path = url.getPath();
        int loaderEnd = path.indexOf('/', 1);
        int jarEnd = loaderEnd < 0 ? -1 : path.indexOf('/', loaderEnd + 1);
        long[] attributes = null;
        if (path.startsWith("/") && jarEnd > 0) {
            try {
                loader = path.substring(1, loaderEnd);
                jar = Integer.parseInt(path, loaderEnd + 1, jarEnd, 10);
                name = ParseUtil.decode(path.substring(jarEnd + 1));
                attributes = attributes(loader, jar, name);
            } catch (IllegalArgumentException e) {
                // not a position or a name: no such resource
            }
        }
        if (attributes == null) {
            throw new FileNotFoundException(url.toString());
        }
        contentLength = attributes[0];
        lastModified = attributes[1];
        connected = true;
    }

    @Override
    public InputStream getInputStream() throws IOException {
        connect();
        byte[] bytes = read(loader, jar, name);
        if (bytes == null) {
            throw new FileNotFoundException(url.toString());
        }
        return new ByteArrayInputStream(bytes);
    }

    /**
     * Returns the size of the resource, or -1 if there is no such resource.
     */
    @Override
    public long getContentLengthLong() {
        try {
            connect();
        } catch (IOException e) {
            return -1;
        }
        return contentLength;
    }

    /**
     * Returns the time the resource's JAR entry was last modified, as
     * {@code ZipEntry.getTime} gives it, or 0 if there is no such resource.
     */
    @Override
    public long getLastModified() {
        try {
            connect();
        } catch (IOException e) {
            return 0;
        }
        return lastModified;
    }

    /**
     * Returns the size of the given resource and the time it was last
     * modified, or {@code null} if the JAR at the given position of the
     * class path of the given built-in loader holds no such resource.
     */
    private static native long[] attributes(String loader, int jar, String name);

    /**
     * Returns the bytes of the given resource, or {@code null} if the JAR
     * at the given position of the class path of the given built-in loader
     * holds no such resource.
     *
     * @throws IOException if the JAR entry cannot be read
     */
    private static native byte[] read(String loader, int jar, String name) throws IOException;
}
