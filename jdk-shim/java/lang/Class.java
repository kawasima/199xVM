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

import java.io.InputStream;
import java.lang.reflect.Array;
import java.lang.reflect.GenericArrayType;
import java.lang.reflect.GenericDeclaration;
import java.lang.reflect.Type;
import java.lang.reflect.TypeVariable;
import java.lang.reflect.Constructor;
import java.lang.reflect.Field;
import java.lang.reflect.Method;
import java.lang.reflect.RecordComponent;
import java.lang.annotation.Annotation;
import java.net.URL;
import java.util.ArrayList;

import sun.reflect.generics.factory.CoreReflectionFactory;
import sun.reflect.generics.factory.GenericsFactory;
import sun.reflect.generics.repository.ClassRepository;
import sun.reflect.generics.repository.ConstructorRepository;
import sun.reflect.generics.repository.MethodRepository;
import sun.reflect.generics.scope.ClassScope;

public final class Class<T> implements GenericDeclaration, Type {
    // Managed natively by the VM.
    // The VM creates Class objects and sets the name field.
    private String name;

    // Private constructor — only the VM creates Class instances.
    private Class() {}

    public native String getName();

    static native <T> Class<T> getPrimitiveClass(String name);

    public String getSimpleName() {
        if (isArray()) {
            return getComponentType().getSimpleName().concat("[]");
        }
        String simpleName = getSimpleBinaryName();
        if (simpleName == null) { // top level class
            simpleName = getName();
            simpleName = simpleName.substring(simpleName.lastIndexOf('.') + 1); // strip the package name
        }
        return simpleName;
    }

    public String getCanonicalName() {
        if (isArray()) {
            String canonicalName = getComponentType().getCanonicalName();
            if (canonicalName != null)
                return canonicalName.concat("[]");
            else
                return null;
        }
        if (isHidden() || isLocalOrAnonymousClass())
            return null;
        Class<?> enclosingClass = getEnclosingClass();
        if (enclosingClass == null) { // top level class
            return getName();
        } else {
            String enclosingName = enclosingClass.getCanonicalName();
            if (enclosingName == null)
                return null;
            String simpleName = getSimpleName();
            return new StringBuilder(enclosingName.length() + simpleName.length() + 1)
                    .append(enclosingName)
                    .append('.')
                    .append(simpleName)
                    .toString();
        }
    }

    public boolean isAnonymousClass() {
        return !isArray() && isLocalOrAnonymousClass() &&
                getSimpleBinaryName0() == null;
    }

    public boolean isLocalClass() {
        return isLocalOrAnonymousClass() &&
                (isArray() || getSimpleBinaryName0() != null);
    }

    public boolean isMemberClass() {
        return !isLocalOrAnonymousClass() && getDeclaringClass0() != null;
    }

    private String getSimpleBinaryName() {
        if (isTopLevelClass())
            return null;
        String name = getSimpleBinaryName0();
        if (name == null) // anonymous class
            return "";
        return name;
    }

    private native String getSimpleBinaryName0();

    private boolean isTopLevelClass() {
        return !isLocalOrAnonymousClass() && getDeclaringClass0() == null;
    }

    private boolean isLocalOrAnonymousClass() {
        // JVM Spec 4.7.7: A class must have an EnclosingMethod
        // attribute if and only if it is a local class or an
        // anonymous class.
        return hasEnclosingMethodInfo();
    }

    private boolean hasEnclosingMethodInfo() {
        Object[] enclosingInfo = getEnclosingMethod0();
        if (enclosingInfo != null) {
            EnclosingMethodInfo.validate(enclosingInfo);
            return true;
        }
        return false;
    }

    private native Object[] getEnclosingMethod0();

    /**
     * If this {@code Class} object represents a local or anonymous
     * class within a method, returns a {@link
     * java.lang.reflect.Method Method} object representing the
     * immediately enclosing method of the underlying class. Returns
     * {@code null} otherwise.
     *
     * In particular, this method returns {@code null} if the underlying
     * class is a local or anonymous class immediately enclosed by a class or
     * interface declaration, instance initializer or static initializer.
     *
     * @return the immediately enclosing method of the underlying class, if
     *     that class is a local or anonymous class; otherwise {@code null}.
     *
     * @since 1.5
     */
    public Method getEnclosingMethod() {
        EnclosingMethodInfo enclosingInfo = getEnclosingMethodInfo();

        if (enclosingInfo == null)
            return null;
        else {
            if (!enclosingInfo.isMethod())
                return null;

            MethodRepository typeInfo = MethodRepository.make(enclosingInfo.getDescriptor(),
                                                              getFactory());
            Class<?>   returnType       = toClass(typeInfo.getReturnType());
            Type []    parameterTypes   = typeInfo.getParameterTypes();
            Class<?>[] parameterClasses = new Class<?>[parameterTypes.length];

            // Convert Types to Classes; returned types *should*
            // be class objects since the methodDescriptor's used
            // don't have generics information
            for(int i = 0; i < parameterClasses.length; i++)
                parameterClasses[i] = toClass(parameterTypes[i]);

            final Class<?> enclosingCandidate = enclosingInfo.getEnclosingClass();
            Method[] candidates = enclosingCandidate.getDeclaredMethods0(false);

            /*
             * Loop over all declared methods; match method name,
             * number of and type of parameters, *and* return
             * type.  Matching return type is also necessary
             * because of covariant returns, etc.
             */
            for (Method m : candidates) {
                if (m.getName().equals(enclosingInfo.getName()) &&
                    arrayContentsEq(parameterClasses,
                                    m.getParameterTypes())) {
                    // finally, check return type
                    if (m.getReturnType().equals(returnType)) {
                        return m;
                    }
                }
            }

            throw new InternalError("Enclosing method not found");
        }
    }

    private EnclosingMethodInfo getEnclosingMethodInfo() {
        Object[] enclosingInfo = getEnclosingMethod0();
        if (enclosingInfo == null)
            return null;
        else {
            return new EnclosingMethodInfo(enclosingInfo);
        }
    }

    private static final class EnclosingMethodInfo {
        private final Class<?> enclosingClass;
        private final String name;
        private final String descriptor;

        static void validate(Object[] enclosingInfo) {
            if (enclosingInfo.length != 3)
                throw new InternalError("Malformed enclosing method information");
            try {
                // The array is expected to have three elements:

                // the immediately enclosing class
                Class<?> enclosingClass = (Class<?>)enclosingInfo[0];
                assert(enclosingClass != null);

                // the immediately enclosing method or constructor's
                // name (can be null).
                String name = (String)enclosingInfo[1];

                // the immediately enclosing method or constructor's
                // descriptor (null iff name is).
                String descriptor = (String)enclosingInfo[2];
                assert((name != null && descriptor != null) || name == descriptor);
            } catch (ClassCastException cce) {
                throw new InternalError("Invalid type in enclosing method information", cce);
            }
        }

        EnclosingMethodInfo(Object[] enclosingInfo) {
            validate(enclosingInfo);
            this.enclosingClass = (Class<?>)enclosingInfo[0];
            this.name = (String)enclosingInfo[1];
            this.descriptor = (String)enclosingInfo[2];
        }

        boolean isPartial() {
            return enclosingClass == null || name == null || descriptor == null;
        }

        boolean isConstructor() { return !isPartial() && "<init>".equals(name); }

        boolean isMethod() { return !isPartial() && !isConstructor() && !"<clinit>".equals(name); }

        Class<?> getEnclosingClass() { return enclosingClass; }

        String getName() { return name; }

        String getDescriptor() { return descriptor; }

    }

    private static Class<?> toClass(Type o) {
        if (o instanceof GenericArrayType gat)
            return toClass(gat.getGenericComponentType()).arrayType();
        return (Class<?>)o;
     }

    /**
     * If this {@code Class} object represents a local or anonymous
     * class within a constructor, returns a {@link
     * java.lang.reflect.Constructor Constructor} object representing
     * the immediately enclosing constructor of the underlying
     * class. Returns {@code null} otherwise.  In particular, this
     * method returns {@code null} if the underlying class is a local
     * or anonymous class immediately enclosed by a class or
     * interface declaration, instance initializer or static initializer.
     *
     * @return the immediately enclosing constructor of the underlying class, if
     *     that class is a local or anonymous class; otherwise {@code null}.
     *
     * @since 1.5
     */
    public Constructor<?> getEnclosingConstructor() {
        EnclosingMethodInfo enclosingInfo = getEnclosingMethodInfo();

        if (enclosingInfo == null)
            return null;
        else {
            if (!enclosingInfo.isConstructor())
                return null;

            ConstructorRepository typeInfo = ConstructorRepository.make(enclosingInfo.getDescriptor(),
                                                                        getFactory());
            Type []    parameterTypes   = typeInfo.getParameterTypes();
            Class<?>[] parameterClasses = new Class<?>[parameterTypes.length];

            // Convert Types to Classes; returned types *should*
            // be class objects since the methodDescriptor's used
            // don't have generics information
            for (int i = 0; i < parameterClasses.length; i++)
                parameterClasses[i] = toClass(parameterTypes[i]);


            final Class<?> enclosingCandidate = enclosingInfo.getEnclosingClass();
            Constructor<?>[] candidates = enclosingCandidate
                    .getDeclaredConstructors0(false);
            /*
             * Loop over all declared constructors; match number
             * of and type of parameters.
             */
            for (Constructor<?> c : candidates) {
                if (arrayContentsEq(parameterClasses,
                                    c.getParameterTypes())) {
                    return c;
                }
            }

            throw new InternalError("Enclosing constructor not found");
        }
    }

    public String getPackageName() {
        Class<?> c = this;
        while (c.isArray()) {
            c = c.getComponentType();
        }
        if (c.isPrimitive()) {
            return "java.lang";
        }
        String cn = c.getName();
        int dot = cn.lastIndexOf('.');
        return (dot != -1) ? cn.substring(0, dot).intern() : "";
    }

    public native boolean isInstance(Object obj);

    public native boolean isAssignableFrom(Class<?> cls);

    public native boolean isInterface();

    public native boolean isHidden();

    public native int getModifiers();

    public boolean isArray() {
        return getName().startsWith("[");
    }

    public boolean isPrimitive() {
        String n = getName();
        return "boolean".equals(n) || "byte".equals(n) || "char".equals(n)
            || "short".equals(n) || "int".equals(n) || "long".equals(n)
            || "float".equals(n) || "double".equals(n) || "void".equals(n);
    }

    @SuppressWarnings("unchecked")
    public T cast(Object obj) {
        if (obj != null && !isInstance(obj)) {
            throw new ClassCastException();
        }
        return (T) obj;
    }

    public native Class<?> getComponentType();

    public native Class<? super T> getSuperclass();

    public native Class<?>[] getInterfaces();

    /**
     * Returns an array of {@code TypeVariable} objects that represent the
     * type variables declared by the generic declaration represented by this
     * {@code GenericDeclaration} object, in declaration order.  Returns an
     * array of length 0 if the underlying generic declaration declares no type
     * variables.
     *
     * @return an array of {@code TypeVariable} objects that represent
     *     the type variables declared by this generic declaration
     * @throws java.lang.reflect.GenericSignatureFormatError if the generic
     *     signature of this generic declaration does not conform to
     *     the format specified in section {@jvms 4.7.9} of
     *     <cite>The Java Virtual Machine Specification</cite>
     * @since 1.5
     */
    @SuppressWarnings("unchecked")
    public TypeVariable<Class<T>>[] getTypeParameters() {
        ClassRepository info = getGenericInfo();
        if (info != null)
            return (TypeVariable<Class<T>>[])info.getTypeParameters();
        else
            return (TypeVariable<Class<T>>[])new TypeVariable<?>[0];
    }

    /**
     * Returns the {@code Type} representing the direct superclass of
     * the entity (class, interface, primitive type or void) represented by
     * this {@code Class} object.
     *
     * <p>If the superclass is a parameterized type, the {@code Type}
     * object returned must accurately reflect the actual type
     * arguments used in the source code. The parameterized type
     * representing the superclass is created if it had not been
     * created before. See the declaration of {@link
     * java.lang.reflect.ParameterizedType ParameterizedType} for the
     * semantics of the creation process for parameterized types.  If
     * this {@code Class} object represents either the {@code Object}
     * class, an interface, a primitive type, or void, then null is
     * returned.  If this {@code Class} object represents an array class
     * then the {@code Class} object representing the {@code Object} class is
     * returned.
     *
     * @throws java.lang.reflect.GenericSignatureFormatError if the generic
     *     class signature does not conform to the format specified in
     *     section {@jvms 4.7.9} of <cite>The Java Virtual
     *     Machine Specification</cite>
     * @throws TypeNotPresentException if the generic superclass
     *     refers to a non-existent type declaration
     * @throws java.lang.reflect.MalformedParameterizedTypeException if the
     *     generic superclass refers to a parameterized type that cannot be
     *     instantiated  for any reason
     * @return the direct superclass of the class represented by this {@code Class} object
     * @since 1.5
     */
    public Type getGenericSuperclass() {
        ClassRepository info = getGenericInfo();
        if (info == null) {
            return getSuperclass();
        }

        // Historical irregularity:
        // Generic signature marks interfaces with superclass = Object
        // but this API returns null for interfaces
        if (isInterface()) {
            return null;
        }

        return info.getSuperclass();
    }

    /**
     * Returns the {@code Type}s representing the interfaces
     * directly implemented by the class or interface represented by
     * this {@code Class} object.
     *
     * <p>If a superinterface is a parameterized type, the
     * {@code Type} object returned for it must accurately reflect
     * the actual type arguments used in the source code. The
     * parameterized type representing each superinterface is created
     * if it had not been created before. See the declaration of
     * {@link java.lang.reflect.ParameterizedType ParameterizedType}
     * for the semantics of the creation process for parameterized
     * types.
     *
     * <p>If this {@code Class} object represents a class, the return value is an array
     * containing objects representing all interfaces directly implemented by
     * the class.  The order of the interface objects in the array corresponds
     * to the order of the interface names in the {@code implements} clause of
     * the declaration of the class represented by this {@code Class} object.
     *
     * <p>If this {@code Class} object represents an interface, the array contains objects
     * representing all interfaces directly extended by the interface.  The
     * order of the interface objects in the array corresponds to the order of
     * the interface names in the {@code extends} clause of the declaration of
     * the interface represented by this {@code Class} object.
     *
     * <p>If this {@code Class} object represents a class or interface that implements no
     * interfaces, the method returns an array of length 0.
     *
     * <p>If this {@code Class} object represents a primitive type or void, the method
     * returns an array of length 0.
     *
     * <p>If this {@code Class} object represents an array type, the
     * interfaces {@code Cloneable} and {@code java.io.Serializable} are
     * returned in that order.
     *
     * @throws java.lang.reflect.GenericSignatureFormatError
     *     if the generic class signature does not conform to the
     *     format specified in section {@jvms 4.7.9} of <cite>The
     *     Java Virtual Machine Specification</cite>
     * @throws TypeNotPresentException if any of the generic
     *     superinterfaces refers to a non-existent type declaration
     * @throws java.lang.reflect.MalformedParameterizedTypeException
     *     if any of the generic superinterfaces refer to a parameterized
     *     type that cannot be instantiated for any reason
     * @return an array of interfaces directly implemented by this class
     * @since 1.5
     */
    public Type[] getGenericInterfaces() {
        ClassRepository info = getGenericInfo();
        return (info == null) ?  getInterfaces() : info.getSuperInterfaces();
    }

    public T[] getEnumConstants() {
        T[] values = getEnumConstantsShared();
        return (values != null) ? values.clone() : null;
    }

    T[] getEnumConstantsShared() {
        T[] constants = enumConstants;
        if (constants == null) {
            if (!isEnum()) return null;
            try {
                final Method values = getMethod("values");
                values.setAccessible(true);
                @SuppressWarnings("unchecked")
                T[] temporaryConstants = (T[])values.invoke(null);
                enumConstants = constants = temporaryConstants;
            }
            // These can happen when users concoct enum-like classes
            // that don't comply with the enum spec.
            catch (java.lang.reflect.InvocationTargetException | NoSuchMethodException |
                   IllegalAccessException | NullPointerException |
                   ClassCastException ex) { return null; }
        }
        return constants;
    }
    private transient volatile T[] enumConstants;

    java.util.Map<String, T> enumConstantDirectory() {
        java.util.Map<String, T> directory = enumConstantDirectory;
        if (directory == null) {
            T[] universe = getEnumConstantsShared();
            if (universe == null)
                throw new IllegalArgumentException(
                    getName() + " is not an enum class");
            directory = java.util.HashMap.newHashMap(universe.length);
            for (T constant : universe) {
                directory.put(((Enum<?>)constant).name(), constant);
            }
            enumConstantDirectory = directory;
        }
        return directory;
    }
    private transient volatile java.util.Map<String, T> enumConstantDirectory;

    public Class<?> getEnclosingClass() {
        // There are five kinds of classes (or interfaces):
        // a) Top level classes
        // b) Nested classes (static member classes)
        // c) Inner classes (non-static member classes)
        // d) Local classes (named classes declared within a method)
        // e) Anonymous classes


        // JVM Spec 4.7.7: A class must have an EnclosingMethod
        // attribute if and only if it is a local class or an
        // anonymous class.
        EnclosingMethodInfo enclosingInfo = getEnclosingMethodInfo();
        Class<?> enclosingCandidate;

        if (enclosingInfo == null) {
            // This is a top level or a nested class or an inner class (a, b, or c)
            enclosingCandidate = getDeclaringClass0();
        } else {
            Class<?> enclosingClass = enclosingInfo.getEnclosingClass();
            // This is a local class or an anonymous class (d or e)
            if (enclosingClass == this || enclosingClass == null)
                throw new InternalError("Malformed enclosing method information");
            else
                enclosingCandidate = enclosingClass;
        }
        return enclosingCandidate;
    }

    public Class<?> getDeclaringClass() {
        return getDeclaringClass0();
    }

    private native Class<?> getDeclaringClass0();

    public native boolean isRecord();

    public native RecordComponent[] getRecordComponents();

    public boolean isEnum() {
        // An enum must both directly extend java.lang.Enum and have
        // the ENUM bit set; classes for specialized enum constants
        // don't do the former.
        return (this.getModifiers() & 0x4000) != 0 &&
        this.getSuperclass() == java.lang.Enum.class;
    }

    public boolean isAnnotation() {
        return (getModifiers() & 0x2000) != 0;
    }

    public boolean isSynthetic() {
        return (getModifiers() & 0x1000) != 0;
    }

    public native ClassLoader getClassLoader();

    /**
     * Finds a resource with a given name.
     *
     * <p> The rules for searching resources associated with a given class
     * are implemented by the defining {@linkplain ClassLoader class loader}
     * of the class.  This method delegates to this {@code Class} object's
     * class loader.
     * If this {@code Class} object was loaded by the bootstrap class loader,
     * the method delegates to {@link ClassLoader#getSystemResourceAsStream}.
     *
     * <p> Before delegation, an absolute resource name is constructed from the
     * given resource name using this algorithm:
     *
     * <ul>
     *
     * <li> If the {@code name} begins with a {@code '/'}
     * (<code>'&#92;u002f'</code>), then the absolute name of the resource is the
     * portion of the {@code name} following the {@code '/'}.
     *
     * <li> Otherwise, the absolute name is of the following form:
     *
     * <blockquote>
     *   {@code modified_package_name/name}
     * </blockquote>
     *
     * <p> Where the {@code modified_package_name} is the package name of this
     * object with {@code '/'} substituted for {@code '.'}
     * (<code>'&#92;u002e'</code>).
     *
     * </ul>
     *
     * @param  name name of the desired resource
     * @return  A {@link java.io.InputStream} object; {@code null} if no
     *          resource with this name is found
     * @throws  NullPointerException If {@code name} is {@code null}
     *
     * @since  1.1
     */
    public InputStream getResourceAsStream(String name) {
        name = resolveName(name);

        // unnamed module
        ClassLoader cl = getClassLoader();
        if (cl == null) {
            return ClassLoader.getSystemResourceAsStream(name);
        } else {
            return cl.getResourceAsStream(name);
        }
    }

    /**
     * Finds a resource with a given name.
     *
     * <p> The rules for searching resources associated with a given class
     * are implemented by the defining {@linkplain ClassLoader class loader}
     * of the class.  This method delegates to this {@code Class} object's
     * class loader.
     * If this {@code Class} object was loaded by the bootstrap class loader,
     * the method delegates to {@link ClassLoader#getSystemResource}.
     *
     * <p> Before delegation, an absolute resource name is constructed from the
     * given resource name using this algorithm:
     *
     * <ul>
     *
     * <li> If the {@code name} begins with a {@code '/'}
     * (<code>'&#92;u002f'</code>), then the absolute name of the resource is the
     * portion of the {@code name} following the {@code '/'}.
     *
     * <li> Otherwise, the absolute name is of the following form:
     *
     * <blockquote>
     *   {@code modified_package_name/name}
     * </blockquote>
     *
     * <p> Where the {@code modified_package_name} is the package name of this
     * object with {@code '/'} substituted for {@code '.'}
     * (<code>'&#92;u002e'</code>).
     *
     * </ul>
     *
     * @param  name name of the desired resource
     * @return A {@link java.net.URL} object; {@code null} if no resource with
     *         this name is found or the resource cannot be located by a URL
     * @throws NullPointerException If {@code name} is {@code null}
     * @since  1.1
     */
    public URL getResource(String name) {
        name = resolveName(name);

        // unnamed module
        ClassLoader cl = getClassLoader();
        if (cl == null) {
            return ClassLoader.getSystemResource(name);
        } else {
            return cl.getResource(name);
        }
    }

    /**
     * Add a package name prefix if the name is not absolute. Remove leading "/"
     * if name is absolute
     */
    private String resolveName(String name) {
        if (!name.startsWith("/")) {
            String baseName = getPackageName();
            if (!baseName.isEmpty()) {
                int len = baseName.length() + 1 + name.length();
                StringBuilder sb = new StringBuilder(len);
                name = sb.append(baseName.replace('.', '/'))
                    .append('/')
                    .append(name)
                    .toString();
            }
        } else {
            name = name.substring(1);
        }
        return name;
    }

    public <A extends Annotation> A getAnnotation(Class<A> annotationClass) {
        Annotation[] annotations = getDeclaredAnnotations();
        for (int i = 0; i < annotations.length; i++) {
            Annotation a = annotations[i];
            if (annotationClass.isInstance(a)) {
                return annotationClass.cast(a);
            }
        }
        return null;
    }

    public boolean isAnnotationPresent(Class<? extends Annotation> annotationClass) {
        return getAnnotation(annotationClass) != null;
    }

    public Annotation[] getAnnotations() {
        return getDeclaredAnnotations();
    }

    public native Annotation[] getDeclaredAnnotations();

    public <A extends Annotation> A getDeclaredAnnotation(Class<A> annotationClass) {
        java.util.Objects.requireNonNull(annotationClass);
        for (Annotation a : getDeclaredAnnotations()) {
            if (annotationClass.isInstance(a)) {
                return annotationClass.cast(a);
            }
        }
        return null;
    }

    @SuppressWarnings("unchecked")
    public <A extends Annotation> A[] getAnnotationsByType(Class<A> annotationClass) {
        return (A[]) new Annotation[0];
    }

    @SuppressWarnings("unchecked")
    public <A extends Annotation> A[] getDeclaredAnnotationsByType(Class<A> annotationClass) {
        return (A[]) new Annotation[0];
    }

    // JDK 25 loads with the caller's class loader (Reflection.getCallerClass);
    // 199xVM has no caller-sensitive methods, so the system class loader loads.
    public static Class<?> forName(String className) throws ClassNotFoundException {
        return forName(className, true, ClassLoader.getSystemClassLoader());
    }

    private static native Class<?> forName1(String className, boolean initialize, ClassLoader loader);

    public static Class<?> forName(String className, boolean initialize, ClassLoader loader)
            throws ClassNotFoundException {
        Class<?> c = forName1(className, initialize, loader);
        if (c == null) {
            throw new ClassNotFoundException(className);
        }
        return c;
    }

    private native Field[] getDeclaredFields0(boolean publicOnly);

    public Field[] getDeclaredFields() {
        return getDeclaredFields0(false);
    }

    private native Method[] getDeclaredMethods0(boolean publicOnly);

    public Method[] getDeclaredMethods() {
        return getDeclaredMethods0(false);
    }

    @SuppressWarnings("unchecked")
    private native Constructor<T>[] getDeclaredConstructors0(boolean publicOnly);

    @SuppressWarnings("unchecked")
    public Constructor<T>[] getDeclaredConstructors() {
        return getDeclaredConstructors0(false);
    }

    public Field getDeclaredField(String name) throws NoSuchFieldException {
        Field[] fields = getDeclaredFields();
        for (int i = 0; i < fields.length; i++) {
            if (name.equals(fields[i].getName())) {
                return fields[i];
            }
        }
        throw new NoSuchFieldException(name);
    }

    public Method getDeclaredMethod(String name, Class<?>... parameterTypes) throws NoSuchMethodException {
        Method[] methods = getDeclaredMethods();
        for (int i = 0; i < methods.length; i++) {
            Method m = methods[i];
            if (!name.equals(m.getName())) {
                continue;
            }
            Class<?>[] params = m.getParameterTypes();
            if (params.length != parameterTypes.length) {
                continue;
            }
            boolean same = true;
            for (int j = 0; j < params.length; j++) {
                if (params[j] != parameterTypes[j]) {
                    same = false;
                    break;
                }
            }
            if (same) {
                return m;
            }
        }
        throw new NoSuchMethodException(name);
    }

    /**
     * Creates a new instance of the class represented by this {@code Class}
     * object.  The class is instantiated as if by a {@code new}
     * expression with an empty argument list.  The class is initialized if it
     * has not already been initialized.
     *
     * @deprecated This method propagates any exception thrown by the
     * nullary constructor, including a checked exception.  Use of
     * this method effectively bypasses the compile-time exception
     * checking that would otherwise be performed by the compiler.
     * The {@link
     * java.lang.reflect.Constructor#newInstance(java.lang.Object...)
     * Constructor.newInstance} method avoids this problem by wrapping
     * any exception thrown by the constructor in a (checked) {@link
     * java.lang.reflect.InvocationTargetException}.
     *
     * <p>The call
     *
     * {@snippet lang="java" :
     * clazz.newInstance()
     * }
     *
     * can be replaced by
     *
     * {@snippet lang="java" :
     * clazz.getDeclaredConstructor().newInstance()
     * }
     *
     * The latter sequence of calls is inferred to be able to throw
     * the additional exception types {@link
     * InvocationTargetException} and {@link
     * NoSuchMethodException}. Both of these exception types are
     * subclasses of {@link ReflectiveOperationException}.
     *
     * @return  a newly allocated instance of the class represented by this
     *          object.
     * @throws  IllegalAccessException  if the class or its nullary
     *          constructor is not accessible.
     * @throws  InstantiationException
     *          if this {@code Class} represents an abstract class,
     *          an interface, an array class, a primitive type, or void;
     *          or if the class has no nullary constructor;
     *          or if the instantiation fails for some other reason.
     * @throws  ExceptionInInitializerError if the initialization
     *          provoked by this method fails.
     */
    @Deprecated(since="9")
    public T newInstance()
        throws InstantiationException, IllegalAccessException
    {
        // Constructor lookup
        Constructor<T> tmpConstructor = cachedConstructor;
        if (tmpConstructor == null) {
            if (this == Class.class) {
                throw new IllegalAccessException(
                    "Can not call newInstance() on the Class for java.lang.Class"
                );
            }
            try {
                // 199xVM: the declared nullary constructor, in place of
                // ReflectionFactory.copyConstructor(getConstructor0(...)).
                final Constructor<T> c = getDeclaredConstructor();
                // Disable accessibility checks on the constructor
                // access check is done with the true caller
                c.setAccessible(true);
                cachedConstructor = tmpConstructor = c;
            } catch (NoSuchMethodException e) {
                throw (InstantiationException)
                    new InstantiationException(getName()).initCause(e);
            }
        }

        try {
            // 199xVM: the VM does not report the caller's class, so the
            // constructor is not checked for access by the caller.
            return tmpConstructor.newInstance();
        } catch (java.lang.reflect.InvocationTargetException e) {
            // 199xVM: in place of Unsafe.throwException.
            Class.<RuntimeException>throwException(e.getTargetException());
            // Not reached
            return null;
        }
    }

    private transient volatile Constructor<T> cachedConstructor;

    // 199xVM: stands in for Unsafe.throwException, which throws any
    // throwable, a checked exception included, without declaring it.
    @SuppressWarnings("unchecked")
    private static <E extends Throwable> void throwException(Throwable t) throws E {
        throw (E) t;
    }

    @SuppressWarnings("unchecked")
    public Constructor<T> getDeclaredConstructor(Class<?>... parameterTypes) throws NoSuchMethodException {
        Constructor<?>[] ctors = getDeclaredConstructors();
        for (int i = 0; i < ctors.length; i++) {
            Constructor<?> c = ctors[i];
            Class<?>[] params = c.getParameterTypes();
            if (params.length != parameterTypes.length) {
                continue;
            }
            boolean same = true;
            for (int j = 0; j < params.length; j++) {
                if (params[j] != parameterTypes[j]) {
                    same = false;
                    break;
                }
            }
            if (same) {
                return (Constructor<T>) c;
            }
        }
        throw new NoSuchMethodException(getName());
    }

    public Field[] getFields() {
        ArrayList<Field> out = new ArrayList<>();
        Class<?> c = this;
        while (c != null) {
            Field[] fields = c.getDeclaredFields0(true);
            for (int i = 0; i < fields.length; i++) {
                out.add(fields[i]);
            }
            c = c.getSuperclass();
        }
        Field[] arr = new Field[out.size()];
        for (int i = 0; i < out.size(); i++) {
            arr[i] = out.get(i);
        }
        return arr;
    }

    public Method[] getMethods() {
        ArrayList<Method> out = new ArrayList<>();
        ArrayList<Class<?>> seenInterfaces = new ArrayList<>();
        Class<?> c = this;
        while (c != null) {
            Method[] methods = c.getDeclaredMethods0(true);
            for (int i = 0; i < methods.length; i++) {
                out.add(methods[i]);
            }
            Class<?>[] interfaces = c.getInterfaces();
            for (int i = 0; i < interfaces.length; i++) {
                collectInterfaceMethods(interfaces[i], out, seenInterfaces);
            }
            c = c.getSuperclass();
        }
        // Deduplicate: keep first occurrence of each (name, descriptor) pair.
        // A class method overriding an interface default must appear only once.
        ArrayList<Method> deduped = new ArrayList<>();
        for (int i = 0; i < out.size(); i++) {
            Method m = out.get(i);
            boolean seen = false;
            for (int j = 0; j < deduped.size(); j++) {
                Method d = deduped.get(j);
                if (d.getName().equals(m.getName())) {
                    Class<?>[] dp = d.getParameterTypes();
                    Class<?>[] mp = m.getParameterTypes();
                    if (dp.length == mp.length) {
                        boolean same = true;
                        for (int k = 0; k < dp.length; k++) {
                            if (dp[k] != mp[k]) { same = false; break; }
                        }
                        if (same) { seen = true; break; }
                    }
                }
            }
            if (!seen) {
                deduped.add(m);
            }
        }
        Method[] arr = new Method[deduped.size()];
        for (int i = 0; i < deduped.size(); i++) {
            arr[i] = deduped.get(i);
        }
        return arr;
    }

    public Constructor<?>[] getConstructors() {
        return getDeclaredConstructors0(true);
    }

    public Field getField(String name) throws NoSuchFieldException {
        Class<?> c = this;
        while (c != null) {
            try {
                return c.getDeclaredField(name);
            } catch (NoSuchFieldException ignored) {
            }
            c = c.getSuperclass();
        }
        throw new NoSuchFieldException(name);
    }

    public Method getMethod(String name, Class<?>... parameterTypes) throws NoSuchMethodException {
        Method[] methods = getMethods();
        for (int i = 0; i < methods.length; i++) {
            Method m = methods[i];
            if (!name.equals(m.getName())) {
                continue;
            }
            Class<?>[] params = m.getParameterTypes();
            if (params.length != parameterTypes.length) {
                continue;
            }
            boolean same = true;
            for (int j = 0; j < params.length; j++) {
                if (params[j] != parameterTypes[j]) {
                    same = false;
                    break;
                }
            }
            if (same) {
                return m;
            }
        }
        throw new NoSuchMethodException(name);
    }

    private static void collectInterfaceMethods(Class<?> iface, ArrayList<Method> out, ArrayList<Class<?>> seenInterfaces) {
        for (int i = 0; i < seenInterfaces.size(); i++) {
            if (seenInterfaces.get(i) == iface) {
                return;
            }
        }
        seenInterfaces.add(iface);
        Method[] methods = iface.getDeclaredMethods0(true);
        for (int i = 0; i < methods.length; i++) {
            out.add(methods[i]);
        }
        Class<?>[] superInterfaces = iface.getInterfaces();
        for (int i = 0; i < superInterfaces.length; i++) {
            collectInterfaceMethods(superInterfaces[i], out, seenInterfaces);
        }
    }

    @SuppressWarnings("unchecked")
    public Constructor<T> getConstructor(Class<?>... parameterTypes) throws NoSuchMethodException {
        Constructor<?>[] ctors = getDeclaredConstructors0(true);
        for (int i = 0; i < ctors.length; i++) {
            Constructor<?> c = ctors[i];
            Class<?>[] params = c.getParameterTypes();
            if (params.length != parameterTypes.length) {
                continue;
            }
            boolean same = true;
            for (int j = 0; j < params.length; j++) {
                if (params[j] != parameterTypes[j]) {
                    same = false;
                    break;
                }
            }
            if (same) {
                return (Constructor<T>) c;
            }
        }
        throw new NoSuchMethodException(getName());
    }

    /**
     * Returns a {@code Class} for an array type whose component type
     * is described by this {@linkplain Class}.
     *
     * @throws UnsupportedOperationException if this component type is {@linkplain
     *         Void#TYPE void} or if the number of dimensions of the resulting array
     *         type would exceed 255.
     * @return a {@code Class} describing the array type
     * @jvms 4.3.2 Field Descriptors
     * @jvms 4.4.1 The {@code CONSTANT_Class_info} Structure
     * @since 12
     */
    public Class<?> arrayType() {
        try {
            return Array.newInstance(this, 0).getClass();
        } catch (IllegalArgumentException iae) {
            throw new UnsupportedOperationException(iae);
        }
    }

    private static boolean arrayContentsEq(Object[] a1, Object[] a2) {
        if (a1 == null) {
            return a2 == null || a2.length == 0;
        }

        if (a2 == null) {
            return a1.length == 0;
        }

        if (a1.length != a2.length) {
            return false;
        }

        for (int i = 0; i < a1.length; i++) {
            if (a1[i] != a2[i]) {
                return false;
            }
        }

        return true;
    }

    // Generic signature handling
    private native String getGenericSignature0();

    // Incremented by the VM on each call to JVM TI RedefineClasses()
    // that redefines this class or a superclass.
    private transient volatile int classRedefinedCount;

    // Generic info repository; lazily initialized. Unlike the JDK's, made
    // again after a redefinition, which may change the Signature attribute
    // it is made from, as ReflectionData is.
    private transient volatile GenericInfo genericInfo;

    private static final class GenericInfo {
        final ClassRepository repository;
        final int redefinedCount;

        GenericInfo(ClassRepository repository, int redefinedCount) {
            this.repository = repository;
            this.redefinedCount = redefinedCount;
        }
    }

    // accessor for factory
    private GenericsFactory getFactory() {
        // create scope and factory
        return CoreReflectionFactory.make(this, ClassScope.make(this));
    }

    // accessor for generic info repository;
    // generic info is lazily initialized
    private ClassRepository getGenericInfo() {
        GenericInfo cached = this.genericInfo;
        int classRedefinedCount = this.classRedefinedCount;
        ClassRepository genericInfo;
        if (cached != null && cached.redefinedCount == classRedefinedCount) {
            genericInfo = cached.repository;
        } else {
            String signature = getGenericSignature0();
            if (signature == null) {
                genericInfo = ClassRepository.NONE;
            } else {
                genericInfo = ClassRepository.make(signature, getFactory());
            }
            this.genericInfo = new GenericInfo(genericInfo, classRedefinedCount);
        }
        return (genericInfo != ClassRepository.NONE) ? genericInfo : null;
    }

    public String getTypeName() {
        if (isArray()) {
            try {
                Class<?> cl = this;
                int dimensions = 0;
                do {
                    dimensions++;
                    cl = cl.getComponentType();
                } while (cl.isArray());
                return cl.getName().concat("[]".repeat(dimensions));
            } catch (Throwable e) { /*FALLTHRU*/ }
        }
        return getName();
    }

    public boolean desiredAssertionStatus() {
        return false;
    }

    @Override
    public String toString() {
        String kind = isInterface() ? "interface " : isPrimitive() ? "" : "class ";
        return kind.concat(getName());
    }
}
