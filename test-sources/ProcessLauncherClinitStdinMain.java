import java.io.BufferedReader;
import java.io.IOException;
import java.io.InputStreamReader;

public class ProcessLauncherClinitStdinMain {
    static final String FIRST = readFirst();

    static String readFirst() {
        try {
            return new BufferedReader(new InputStreamReader(System.in)).readLine();
        } catch (IOException e) {
            throw new RuntimeException(e);
        }
    }

    public static void main(String[] args) {
        System.out.print("first=" + FIRST);
        System.out.flush();
    }
}
