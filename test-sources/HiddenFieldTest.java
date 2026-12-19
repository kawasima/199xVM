/**
 * A field that hides a field of a superclass is a field of its own (JLS
 * 8.3): an object of the subclass holds both, whatever their access.
 */
public class HiddenFieldTest {
    static class Base {
        private int count = 1;
        String name = "base";

        int baseCount() {
            return count;
        }

        void bumpBase() {
            count += 10;
        }
    }

    static class Derived extends Base {
        private int count = 2;
        String name = "derived";

        int derivedCount() {
            return count;
        }
    }

    public static String run() throws Exception {
        Derived d = new Derived();
        d.bumpBase();
        Base b = d;
        StringBuilder sb = new StringBuilder();
        sb.append(d.baseCount()).append(',').append(d.derivedCount()).append(',')
          .append(b.name).append(',').append(d.name).append(',')
          .append(Base.class.getDeclaredField("name").get(d)).append(',')
          .append(Derived.class.getDeclaredField("name").get(d)).append(',');
        Base.class.getDeclaredField("name").set(d, "base2");
        sb.append(b.name).append(',').append(d.name).append(';');

        // Platform classes whose fields hide a superclass's: LineNumberReader's
        // skipLF and SingletonMap's keySet and values.
        java.io.LineNumberReader reader = new java.io.LineNumberReader(new java.io.StringReader("a\r\nb\rc\nd"));
        for (String line; (line = reader.readLine()) != null; ) {
            sb.append(reader.getLineNumber()).append(':').append(line).append(' ');
        }
        java.util.Map<String, Integer> single = java.util.Collections.singletonMap("k", 1);
        sb.append(single.keySet()).append(single.values()).append(single.keySet() == single.keySet());
        return sb.toString();
    }

    public static void main(String[] args) throws Exception {
        System.out.println(run());
    }
}
