import java.io.FileNotFoundException;
import java.io.IOException;
import java.io.InputStream;
import java.net.URL;
import java.net.URLConnection;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.Collections;
import java.util.Enumeration;
import java.util.List;

/**
 * Resources of the class loaders. The class path is the test JAR followed by
 * two JARs that both hold {@code resourcetest/greeting.txt} ("first" and
 * "second") and of which the second also holds
 * {@code resourcetest/second-only.txt} ("second only").
 */
public class ResourceLookupTest {

    /** What the JDK specifies, whatever the scheme of the URLs. */
    public static String run() throws Exception {
        StringBuilder sb = new StringBuilder();
        ClassLoader app = ClassLoader.getSystemClassLoader();

        // Class.getResource(AsStream): relative (this class is in the
        // unnamed package) and absolute names.
        sb.append(text(ResourceLookupTest.class.getResource("resourcetest/greeting.txt"))).append('|');
        sb.append(text(ResourceLookupTest.class.getResourceAsStream("/resourcetest/greeting.txt"))).append('|');
        // A class of the bootstrap loader finds its own resources, relative
        // and absolute.
        sb.append(magic(Object.class.getResourceAsStream("Object.class"))).append('|');
        sb.append(magic(Object.class.getResource("/java/lang/String.class").openStream())).append('|');

        // ClassLoader.getSystemResource(AsStream) and the system loader.
        sb.append(text(ClassLoader.getSystemResource("resourcetest/second-only.txt"))).append('|');
        sb.append(text(ClassLoader.getSystemResourceAsStream("resourcetest/greeting.txt"))).append('|');
        sb.append(text(app.getResourceAsStream("resourcetest/greeting.txt"))).append('|');

        // getResources: one URL per JAR, in class path order.
        List<String> all = new ArrayList<>();
        for (URL url : Collections.list(app.getResources("resourcetest/greeting.txt"))) {
            all.add(text(url));
        }
        sb.append(all).append('|');
        sb.append(Collections.list(ClassLoader.getSystemResources("resourcetest/second-only.txt")).size()).append('|');
        sb.append(app.resources("resourcetest/greeting.txt").count()).append('|');

        // A loader with no parent delegates to the bootstrap loader only.
        ClassLoader orphan = new ClassLoader(null) { };
        sb.append(orphan.getResource("resourcetest/greeting.txt")).append('|');
        sb.append(Collections.list(orphan.getResources("resourcetest/greeting.txt")).size()).append('|');
        sb.append(orphan.getResource("java/lang/Object.class") != null).append('|');

        // A loader that finds a resource of its own, after its parent.
        ClassLoader aliasing = new ClassLoader(app) {
            @Override
            protected URL findResource(String name) {
                return name.equals("alias.txt") ? getParent().getResource("resourcetest/second-only.txt") : null;
            }

            @Override
            protected Enumeration<URL> findResources(String name) {
                URL url = findResource(name);
                return url == null ? Collections.emptyEnumeration() : Collections.enumeration(List.of(url));
            }
        };
        sb.append(text(aliasing.getResourceAsStream("alias.txt"))).append('|');
        sb.append(text(aliasing.getResource("resourcetest/greeting.txt"))).append('|');
        sb.append(Collections.list(aliasing.getResources("alias.txt")).size()).append('|');

        // Reading through the URL.
        URL second = ClassLoader.getSystemResource("resourcetest/second-only.txt");
        URLConnection connection = second.openConnection();
        sb.append(connection.getContentLengthLong()).append('|');
        sb.append(connection.getContentLength()).append('|');
        try (InputStream in = connection.getInputStream()) {
            sb.append(new String(in.readAllBytes(), StandardCharsets.UTF_8).trim()).append('|');
        }
        sb.append(second.equals(ClassLoader.getSystemResource("resourcetest/second-only.txt"))).append('|');
        sb.append(second.sameFile(app.getResource("resourcetest/greeting.txt"))).append('|');

        // Missing resources, and names that are not relative to the loader.
        sb.append(app.getResource("resourcetest/missing.txt")).append('|');
        sb.append(app.getResourceAsStream("resourcetest/missing.txt")).append('|');
        sb.append(ClassLoader.getSystemResource("/resourcetest/greeting.txt")).append('|');
        sb.append(ResourceLookupTest.class.getResource("missing.txt")).append('|');
        sb.append(app.getResources("resourcetest/missing.txt").hasMoreElements()).append('|');

        // The content type of a name, from the JDK's content-types.properties.
        sb.append(URLConnection.guessContentTypeFromName("notes.txt")).append('|');
        sb.append(URLConnection.guessContentTypeFromName("picture.png")).append('|');

        // Reflection sees every openConnection of URL, the one that takes a
        // Proxy included, as Clojure's reflector does.
        sb.append(java.util.Arrays.stream(URL.class.getMethods())
                .filter(m -> m.getName().equals("openConnection")).count());
        return sb.toString();
    }

    /**
     * The URLs: the JDK's are jar: URLs of the JAR files, 199xVM's are
     * resource: URLs of the JARs the VM loaded (see
     * sun.net.www.protocol.resource.Handler).
     */
    public static String urls() throws Exception {
        StringBuilder sb = new StringBuilder();
        ClassLoader app = ClassLoader.getSystemClassLoader();
        List<URL> greetings = Collections.list(app.getResources("resourcetest/greeting.txt"));
        for (URL url : greetings) {
            sb.append(url).append('|');
        }
        URL first = greetings.get(0);
        URL second = greetings.get(1);
        sb.append(first.getProtocol()).append('|').append(first.getHost()).append('|');
        sb.append(first.getPath()).append('|');
        sb.append(first.equals(second)).append('|');
        sb.append(first.equals(new URL(first.toExternalForm()))).append('|');
        sb.append(first.hashCode() == new URL(first.toExternalForm()).hashCode()).append('|');
        sb.append(first.toURI()).append('|');
        sb.append(first.equals(first.toURI().toURL())).append('|');
        // A relative URL resolves within the same JAR.
        sb.append(text(new URL(second, "second-only.txt"))).append('|');
        try {
            new URL(first, "second-only.txt").openStream();
            sb.append("opened").append('|');
        } catch (FileNotFoundException e) {
            sb.append("FileNotFoundException").append('|');
        }
        sb.append(Object.class.getResource("Object.class")).append('|');
        sb.append(first.openConnection().getLastModified());
        return sb.toString();
    }

    private static String text(URL url) throws IOException {
        return url == null ? "null" : text(url.openStream());
    }

    private static String text(InputStream in) throws IOException {
        if (in == null) {
            return "null";
        }
        try (in) {
            return new String(in.readAllBytes(), StandardCharsets.UTF_8).trim();
        }
    }

    private static String magic(InputStream in) throws IOException {
        try (in) {
            byte[] b = in.readNBytes(4);
            return String.format("%02x%02x%02x%02x", b[0], b[1], b[2], b[3]);
        }
    }

    public static void main(String[] args) throws Exception {
        System.out.println(run());
        System.out.println(urls());
    }
}
