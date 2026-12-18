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
                + "," + (Class.forName("phase0.Greeter", true, loader) == greeter);
    }
}
