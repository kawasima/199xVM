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

package jdk.internal.loader;

import java.net.MalformedURLException;
import java.net.URL;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.List;

import sun.net.www.ParseUtil;

/**
 * The class path of a built-in class loader in 199xVM: the JARs the VM
 * loaded for the loader, in the order it loaded them. It takes the place of
 * the loader's {@code URLClassPath}: the bootstrap loader's class path holds
 * the JDK shim, the application loader's the class path the VM was given.
 *
 * <p>A resource on it is named by a {@code resource:} URL, which says the
 * loader, the position of the JAR on the loader's class path and the name
 * of the resource; {@link sun.net.www.protocol.resource.Handler} describes
 * the URL.
 */
public final class VmClassPath {

    // The name the resource: URLs give the loader: "boot" or "app".
    private final String loader;

    VmClassPath(String loader) {
        this.loader = loader;
    }

    /**
     * Finds the resource with the given name on this class path, as
     * {@code URLClassPath.findResource} does.
     *
     * @return a {@code URL} for the resource in the first JAR that holds
     *         it, or {@code null} if no JAR holds it
     */
    public URL findResource(String name) {
        int[] jars = jarsWith(loader, name);
        return jars.length == 0 ? null : toURL(jars[0], name);
    }

    /**
     * Finds all the resources with the given name on this class path, as
     * {@code URLClassPath.findResources} does.
     *
     * @return the {@code URL}s for the resource, one for each JAR that holds
     *         it, in class path order
     */
    public Enumeration<URL> findResources(String name) {
        int[] jars = jarsWith(loader, name);
        List<URL> urls = new ArrayList<>(jars.length);
        for (int jar : jars) {
            urls.add(toURL(jar, name));
        }
        return Collections.enumeration(urls);
    }

    // The name is encoded as URLClassPath encodes it, so the spec is a valid
    // URL and URI and needs no URI to be parsed first.
    @SuppressWarnings("deprecation")
    private URL toURL(int jar, String name) {
        try {
            return new URL("resource:/" + loader + "/" + jar + "/" + ParseUtil.encodePath(name, false));
        } catch (MalformedURLException e) {
            throw new InternalError(e);
        }
    }

    /**
     * Returns the positions on the class path of the given built-in loader
     * of the JARs that hold an entry with the given name, first one first.
     */
    private static native int[] jarsWith(String loader, String name);
}
