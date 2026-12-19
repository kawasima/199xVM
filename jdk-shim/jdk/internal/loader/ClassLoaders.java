/*
 * Copyright (c) 2015, 2024, Oracle and/or its affiliates. All rights reserved.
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

package jdk.internal.loader;

import java.io.IOException;
import java.net.URL;
import java.security.SecureClassLoader;
import java.util.Enumeration;

/**
 * Create and provides access to the built-in platform and application class
 * loaders. It also creates the class loader that is used to locate resources
 * in modules defined to the boot class loader.
 *
 * In this VM the boot class loader is the VM's own (null in Java), and the
 * built-in loaders are not BuiltinClassLoaders: the platform loader defines
 * no classes and has no resources, as the platform classes and resources are
 * all the boot loader's, and the application loader finds its classes and
 * resources on the VM's class path. Both run the delegation of
 * {@link ClassLoader#loadClass(String, boolean)} and
 * {@link ClassLoader#getResource(String)}.
 */

public class ClassLoaders {

    private ClassLoaders() { }

    // the built-in class loaders
    private static final PlatformClassLoader PLATFORM_LOADER;
    private static final AppClassLoader APP_LOADER;

    // Creates the built-in class loaders.
    static {
        PLATFORM_LOADER = new PlatformClassLoader();
        APP_LOADER = new AppClassLoader(PLATFORM_LOADER);
    }

    /**
     * Returns the class loader that is used to find resources in modules
     * defined to the boot class loader.
     */
    public static ClassLoader platformClassLoader() {
        return PLATFORM_LOADER;
    }

    /**
     * Returns the application class loader.
     */
    public static ClassLoader appClassLoader() {
        return APP_LOADER;
    }

    /**
     * The platform class loader, a unique type to make it easier to distinguish
     * from the application class loader.
     */
    private static class PlatformClassLoader extends SecureClassLoader {
        PlatformClassLoader() {
            super("platform", null);
        }
    }

    /**
     * The application class loader that is a {@code BuiltinClassLoader} with
     * customizations to be compatible with long standing behavior.
     */
    private static class AppClassLoader extends SecureClassLoader {
        // the class path, the JARs the VM loaded for this loader
        private final VmClassPath ucp = new VmClassPath("app");

        AppClassLoader(ClassLoader parent) {
            super("app", parent);
        }

        /**
         * Finds the class on the VM's class path, as BuiltinClassLoader
         * finds it on the application class path.
         */
        @Override
        protected native Class<?> findClass(String cn) throws ClassNotFoundException;

        /**
         * Finds a resource with the given name on the class path, as
         * BuiltinClassLoader finds it on the application class path.
         */
        @Override
        public URL findResource(String name) {
            return ucp.findResource(name);
        }

        /**
         * Returns an enumeration of URL objects to all the resources with the
         * given name on the class path, as BuiltinClassLoader finds them on
         * the application class path.
         */
        @Override
        public Enumeration<URL> findResources(String name) throws IOException {
            return ucp.findResources(name);
        }
    }
}
