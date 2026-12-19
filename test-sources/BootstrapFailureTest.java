/**
 * What linking an invokedynamic throws when its bootstrap method fails
 * (JVMS 5.4.3.6): an Error as it is, any other exception as the cause of a
 * BootstrapMethodError; each bootstrap method throws what the JDK's throws.
 */
public class BootstrapFailureTest {
    // phase10.BadBootstraps: a concatenation given a constant its recipe does
    // not use, one whose type returns int, ObjectMethods asked for "clone", a
    // typeSwitch without the restart index, and a typeSwitch label of a
    // missing class. Generated with the JDK 25 ClassFile API: javac does not
    // emit such calls.
    static final String BAD_BOOTSTRAPS_B64 = "yv66vgAAAEUAQQEAFXBoYXNlMTAvQmFkQm9vdHN0cmFwcwcAAQEADWV4dHJhQ29uc3RhbnQBABQoKUxqYXZhL2xhbmcvU3RyaW5nOwEAJGphdmEvbGFuZy9pbnZva2UvU3RyaW5nQ29uY2F0RmFjdG9yeQcABQEAF21ha2VDb25jYXRXaXRoQ29uc3RhbnRzAQCYKExqYXZhL2xhbmcvaW52b2tlL01ldGhvZEhhbmRsZXMkTG9va3VwO0xqYXZhL2xhbmcvU3RyaW5nO0xqYXZhL2xhbmcvaW52b2tlL01ldGhvZFR5cGU7TGphdmEvbGFuZy9TdHJpbmc7W0xqYXZhL2xhbmcvT2JqZWN0OylMamF2YS9sYW5nL2ludm9rZS9DYWxsU2l0ZTsMAAcACAoABgAJDwYACgEAAQEIAAwBAAFjCAAOAQAVKEkpTGphdmEvbGFuZy9TdHJpbmc7DAAHABASAAAAEQEACWludENvbmNhdAEABChJKUkMAAcAFBIAAQAVAQAQamF2YS9sYW5nL1N0cmluZwcAFwEAB3ZhbHVlT2YMABkAEAoAGAAaAQAMb2JqZWN0TWV0aG9kAQAfamF2YS9sYW5nL3J1bnRpbWUvT2JqZWN0TWV0aG9kcwcAHQEACWJvb3RzdHJhcAEAsShMamF2YS9sYW5nL2ludm9rZS9NZXRob2RIYW5kbGVzJExvb2t1cDtMamF2YS9sYW5nL1N0cmluZztMamF2YS9sYW5nL2ludm9rZS9UeXBlRGVzY3JpcHRvcjtMamF2YS9sYW5nL0NsYXNzO0xqYXZhL2xhbmcvU3RyaW5nO1tMamF2YS9sYW5nL2ludm9rZS9NZXRob2RIYW5kbGU7KUxqYXZhL2xhbmcvT2JqZWN0OwwAHwAgCgAeACEPBgAiAQAACAAkAQAFY2xvbmUBABooTHBoYXNlMTAvQmFkQm9vdHN0cmFwczspSQwAJgAnEgACACgBAApzd2l0Y2hUeXBlAQABeAgAKwEAImphdmEvbGFuZy9ydW50aW1lL1N3aXRjaEJvb3RzdHJhcHMHAC0BAAp0eXBlU3dpdGNoAQCGKExqYXZhL2xhbmcvaW52b2tlL01ldGhvZEhhbmRsZXMkTG9va3VwO0xqYXZhL2xhbmcvU3RyaW5nO0xqYXZhL2xhbmcvaW52b2tlL01ldGhvZFR5cGU7W0xqYXZhL2xhbmcvT2JqZWN0OylMamF2YS9sYW5nL2ludm9rZS9DYWxsU2l0ZTsMAC8AMAoALgAxDwYAMgEAFShMamF2YS9sYW5nL09iamVjdDspSQwALwA0EgADADUBAAxtaXNzaW5nTGFiZWwBAA9waGFzZTEwL01pc3NpbmcHADgBABYoTGphdmEvbGFuZy9PYmplY3Q7SSlJDAAvADoSAAQAOwEAEGphdmEvbGFuZy9PYmplY3QHAD0BAARDb2RlAQAQQm9vdHN0cmFwTWV0aG9kcwABAAIAPgAAAAAABQAJAAMABAABAD8AAAATAAEAAAAAAAcEugASAACwAAAAAAAJABMABAABAD8AAAAWAAEAAAAAAAoEugAWAAC4ABuwAAAAAAAJABwABAABAD8AAAAWAAEAAAAAAAoBugApAAC4ABuwAAAAAAAJACoABAABAD8AAAAXAAEAAAAAAAsSLLoANgAAuAAbsAAAAAAACQA3AAQAAQA/AAAAGAACAAAAAAAMEiwDugA8AAC4ABuwAAAAAAABAEAAAAAkAAUACwACAA0ADwALAAEADQAjAAIAAgAlADMAAQAYADMAAQA5";

    public static String run() throws Exception {
        LoaderPhase0Fixtures.BytesLoader loader = new LoaderPhase0Fixtures.BytesLoader(
                new String[] { "phase10.BadBootstraps" },
                new byte[][] { LoaderPhase0Fixtures.bytes(BAD_BOOTSTRAPS_B64) });
        Class<?> bad = loader.loadClass("phase10.BadBootstraps");
        StringBuilder sb = new StringBuilder();
        for (String name : new String[] { "extraConstant", "intConcat", "objectMethod", "switchType", "missingLabel" }) {
            // Twice: a site that failed to link throws the same error again.
            for (int i = 0; i < 2; i++) {
                try {
                    sb.append(LoaderPhase0Fixtures.invokeString(bad, name));
                } catch (java.lang.reflect.InvocationTargetException e) {
                    Throwable t = e.getCause();
                    sb.append(t).append(" <- ").append(t.getCause());
                }
                sb.append('\n');
            }
        }
        return sb.toString();
    }

    public static void main(String[] args) throws Exception {
        System.out.print(run());
    }
}
