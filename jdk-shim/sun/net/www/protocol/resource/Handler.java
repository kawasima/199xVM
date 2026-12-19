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

import java.io.IOException;
import java.net.URL;
import java.net.URLConnection;
import java.net.URLStreamHandler;

/**
 * The stream handler for {@code resource:} URLs, the URLs of the resources
 * that the built-in class loaders of 199xVM find on their class paths, the
 * JARs the VM loaded for them. GraalVM's native image names the resources
 * embedded in an image with {@code resource:} URLs as well.
 *
 * <p>A resource URL has the form
 * <blockquote>{@code resource:/}<i>loader</i>{@code /}<i>jar</i>{@code /}<i>name</i></blockquote>
 * where <i>loader</i> is {@code boot} for the bootstrap class loader or
 * {@code app} for the application class loader, <i>jar</i> is the position,
 * from 0, of the JAR on that loader's class path, and <i>name</i> is the
 * name of the resource, encoded as {@link sun.net.www.ParseUtil#encodePath
 * ParseUtil.encodePath} encodes it. For example, the manifest of the second
 * JAR of the class path is
 * {@code resource:/app/1/META-INF/MANIFEST.MF}.
 *
 * <p>Two resources of the same name in two JARs are two URLs, which do not
 * compare equal and which read each its own resource. The URL has no
 * authority, query or fragment, so {@link URLStreamHandler}'s parsing,
 * comparison and external form apply to it unchanged, and a relative URL
 * resolves against it to a resource of the same JAR. GraalVM tells two
 * resources of the same name apart by a fragment ({@code #1}), which
 * {@link URLStreamHandler#sameFile} ignores and a relative URL drops; the
 * position of the JAR is in the path here for that reason.
 */
public class Handler extends URLStreamHandler {

    @Override
    protected URLConnection openConnection(URL u) throws IOException {
        return new ResourceURLConnection(u);
    }
}
