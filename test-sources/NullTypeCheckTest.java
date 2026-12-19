import java.lang.reflect.InvocationTargetException;
import java.lang.reflect.Method;

/**
 * checkcast and instanceof on null do not resolve the class they name: a
 * null passes a cast and is no instance even when that class is missing.
 */
public class NullTypeCheckTest {
    // phase11.NullCaller: run(Object o) casts o to phase11.Gone, which is
    // not defined, and tests o instanceof Gone.
    static final String NULL_CALLER_B64 = "yv66vgAAADQAIQoAAgADBwAEDAAFAAYBABBqYXZhL2xhbmcvT2JqZWN0AQAGPGluaXQ+AQADKClWBwAIAQAMcGhhc2UxMS9Hb25lBwAKAQAXamF2YS9sYW5nL1N0cmluZ0J1aWxkZXIKAAkAAwoACQANDAAOAA8BAAZhcHBlbmQBABwoWilMamF2YS9sYW5nL1N0cmluZ0J1aWxkZXI7CAARAQABLAoACQATDAAOABQBAC0oTGphdmEvbGFuZy9TdHJpbmc7KUxqYXZhL2xhbmcvU3RyaW5nQnVpbGRlcjsKAAkAFgwADgAXAQAtKExqYXZhL2xhbmcvT2JqZWN0OylMamF2YS9sYW5nL1N0cmluZ0J1aWxkZXI7CgAJABkMABoAGwEACHRvU3RyaW5nAQAUKClMamF2YS9sYW5nL1N0cmluZzsHAB0BABJwaGFzZTExL051bGxDYWxsZXIBAARDb2RlAQADcnVuAQAmKExqYXZhL2xhbmcvT2JqZWN0OylMamF2YS9sYW5nL1N0cmluZzsAIQAcAAIAAAAAAAIAAQAFAAYAAQAeAAAAEQABAAEAAAAFKrcAAbEAAAAAAAkAHwAgAAEAHgAAACwAAgACAAAAICrAAAdMuwAJWbcACyrBAAe2AAwSELYAEiu2ABW2ABiwAAAAAAAA";

    public static String run() throws Exception {
        LoaderPhase0Fixtures.BytesLoader loader = new LoaderPhase0Fixtures.BytesLoader(
                new String[] { "phase11.NullCaller" },
                new byte[][] { LoaderPhase0Fixtures.bytes(NULL_CALLER_B64) });
        Method run = loader.loadClass("phase11.NullCaller").getDeclaredMethod("run", Object.class);
        StringBuilder sb = new StringBuilder();
        for (Object arg : new Object[] { null, "x", null }) {
            try {
                sb.append(run.invoke(null, arg));
            } catch (InvocationTargetException e) {
                sb.append(e.getCause());
            }
            sb.append(';');
        }
        return sb.toString();
    }

    public static void main(String[] args) throws Exception {
        System.out.println(run());
    }
}
