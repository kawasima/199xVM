public class PrivateMainTest {
    static String seen = "none";

    private static void main(String[] args) {
        seen = "private main(String[])";
    }

    static void main() {
        seen = "main()";
    }

    static String run() {
        return seen;
    }
}
