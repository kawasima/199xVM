public class ClinitReadDuringInitTest {
    static class BadInit {
        static int count = 1;
        static {
            Reader.read();
            if (count == 1) {
                throw new RuntimeException("clinit failed");
            }
        }
    }

    static class Reader {
        // This getstatic runs first while BadInit.<clinit> is still in
        // progress, and again after it has failed.
        static int read() {
            return BadInit.count;
        }
    }

    public static String run() {
        String first;
        try {
            first = "value:" + BadInit.count;
        } catch (ExceptionInInitializerError e) {
            first = "EIIE";
        }
        String second;
        try {
            second = "value:" + Reader.read();
        } catch (NoClassDefFoundError e) {
            second = "NCDFE";
        }
        return first + "," + second;
    }
}
