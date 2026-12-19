/**
 * A class that is its own superclass or superinterface, directly or through
 * another class, fails to load with ClassCircularityError (JVMS 5.3.5),
 * also when its class loader finds it while it is being defined.
 */
public class ClassCircularityTest {
    // Generated with the JDK 25 ClassFile API: javac rejects such classes.
    // phase9.Self extends phase9.Self.
    static final String SELF = "yv66vgAAAEUAAwEAC3BoYXNlOS9TZWxmBwABAAEAAgACAAAAAAAAAAA=";
    // interface phase9.SelfI extends phase9.SelfI.
    static final String SELF_I = "yv66vgAAAEUABQEADHBoYXNlOS9TZWxmSQcAAQEAEGphdmEvbGFuZy9PYmplY3QHAAMGAQACAAQAAQACAAAAAAAA";
    // phase9.P extends phase9.Q, and phase9.Q extends phase9.P.
    static final String P = "yv66vgAAAEUABQEACHBoYXNlOS9QBwABAQAIcGhhc2U5L1EHAAMAAQACAAQAAAAAAAAAAA==";
    static final String Q = "yv66vgAAAEUABQEACHBoYXNlOS9RBwABAQAIcGhhc2U5L1AHAAMAAQACAAQAAAAAAAAAAA==";

    public static String run() {
        LoaderPhase0Fixtures.BytesLoader loader = new LoaderPhase0Fixtures.BytesLoader(
                new String[] { "phase9.Self", "phase9.SelfI", "phase9.P", "phase9.Q" },
                new byte[][] {
                    LoaderPhase0Fixtures.bytes(SELF), LoaderPhase0Fixtures.bytes(SELF_I),
                    LoaderPhase0Fixtures.bytes(P), LoaderPhase0Fixtures.bytes(Q) });
        StringBuilder sb = new StringBuilder();
        for (String name : new String[] { "phase9.Self", "phase9.SelfI", "phase9.P" }) {
            try {
                loader.loadClass(name);
                sb.append(name).append(" loaded;");
            } catch (Throwable t) {
                sb.append(t).append(';');
            }
        }
        return sb.toString();
    }

    public static void main(String[] args) {
        System.out.println(run());
    }
}
