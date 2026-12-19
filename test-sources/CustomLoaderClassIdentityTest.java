import java.util.function.Supplier;

/**
 * A class that a custom loader defines is known by its ClassId, not its name:
 * reflection constructs it, checkcast and instanceof follow its hierarchy, its
 * static initializer runs, and Class.forName finds it through that loader.
 */
public class CustomLoaderClassIdentityTest {
    // phase0.Greeter implements Supplier<String>; get() returns a static field
    // that its static initializer sets to "clinit".
    static final String GREETER_B64 = "yv66vgAAADQAGgoAAgADBwAEDAAFAAYBABBqYXZhL2xhbmcvT2JqZWN0AQAGPGluaXQ+AQADKClWCQAIAAkHAAoMAAsADAEADnBoYXNlMC9HcmVldGVyAQAIZ3JlZXRpbmcBABJMamF2YS9sYW5nL1N0cmluZzsKAAgADgwADwAQAQADZ2V0AQAUKClMamF2YS9sYW5nL1N0cmluZzsIABIBAAZjbGluaXQHABQBABtqYXZhL3V0aWwvZnVuY3Rpb24vU3VwcGxpZXIBAARDb2RlAQAUKClMamF2YS9sYW5nL09iamVjdDsBAAg8Y2xpbml0PgEACVNpZ25hdHVyZQEAQ0xqYXZhL2xhbmcvT2JqZWN0O0xqYXZhL3V0aWwvZnVuY3Rpb24vU3VwcGxpZXI8TGphdmEvbGFuZy9TdHJpbmc7PjsAIQAIAAIAAQATAAEACAALAAwAAAAEAAEABQAGAAEAFQAAABEAAQABAAAABSq3AAGxAAAAAAABAA8AEAABABUAAAAQAAEAAQAAAASyAAewAAAAABBBAA8AFgABABUAAAARAAEAAQAAAAUqtgANsAAAAAAACAAXAAYAAQAVAAAAEgABAAAAAAAGEhGzAAexAAAAAAABABgAAAACABk=";

    public static String run() throws Exception {
        LoaderPhase0Fixtures.ExposedLoader loader = new LoaderPhase0Fixtures.ExposedLoader();
        Class<?> greeter = loader.define("phase0.Greeter", LoaderPhase0Fixtures.bytes(GREETER_B64));
        Object instance = greeter.getDeclaredConstructor().newInstance();
        String greeting = ((Supplier<?>) instance).get().toString();
        return (instance instanceof Supplier) + "," + greeting
                + "," + Supplier.class.isAssignableFrom(greeter)
                + "," + Supplier.class.isInstance(instance)
                + "," + (Class.forName("phase0.Greeter", true, loader) == greeter)
                + "," + mirrors(loader, greeter, instance)
                + "," + arrays(loader, greeter);
    }

    /** Every way back to the class's mirror gives the same Class object. */
    static String mirrors(ClassLoader loader, Class<?> greeter, Object instance) throws Exception {
        return (instance.getClass() == greeter)
                + ":" + (greeter.getClassLoader() == loader)
                + ":" + (greeter.getSuperclass() == Object.class)
                + ":" + (greeter.getInterfaces()[0] == Supplier.class)
                + ":" + (greeter.getDeclaredMethod("get").getDeclaringClass() == greeter)
                + ":" + (greeter.getDeclaredMethod("get").getReturnType() == String.class);
    }

    /** An array class is made from its component type, as the loader resolves it. */
    static String arrays(ClassLoader loader, Class<?> greeter) throws Exception {
        Class<?> array = Class.forName("[Lphase0.Greeter;", false, loader);
        return (array.getComponentType() == greeter)
                + ":" + (java.lang.reflect.Array.newInstance(greeter, 0).getClass() == array)
                + ":" + (array.getClassLoader() == loader)
                + ":" + notFound("[Lphase0.Greeter;", ClassLoader.getSystemClassLoader())
                + ":" + notFound("[Lphase0.Missing;", loader);
    }

    static String notFound(String name, ClassLoader loader) {
        try {
            return "found " + Class.forName(name, false, loader);
        } catch (ClassNotFoundException e) {
            return "CNFE";
        }
    }
}
