import java.util.HashMap;

/**
 * Object.clone, reached through super.clone() from any class: it copies an
 * instance of a class that implements Cloneable, and throws
 * CloneNotSupportedException for one that does not.
 */
public class ObjectCloneTest {
    static class Point implements Cloneable {
        int x, y;
        Point(int x, int y) { this.x = x; this.y = y; }
        @Override
        public Point clone() {
            try {
                return (Point) super.clone();
            } catch (CloneNotSupportedException e) {
                throw new AssertionError(e);
            }
        }
    }

    static class Plain {
        Object copy() throws CloneNotSupportedException {
            return super.clone();
        }
    }

    public static String run() {
        StringBuilder sb = new StringBuilder();
        Point p = new Point(1, 2);
        Point q = p.clone();
        q.x = 5;
        sb.append(p.x).append(',').append(q.x).append(',').append(q.y).append(',').append(p != q).append(' ');
        HashMap<String, String> map = new HashMap<>();
        map.put("a", "b");
        @SuppressWarnings("unchecked")
        HashMap<String, String> copy = (HashMap<String, String>) map.clone();
        copy.put("c", "d");
        sb.append(map).append(copy).append(' ');
        int[] a = {1, 2, 3};
        int[] b = a.clone();
        b[0] = 9;
        sb.append(a[0]).append(b[0]).append(' ');
        try {
            new Plain().copy();
            sb.append("cloned");
        } catch (CloneNotSupportedException e) {
            sb.append(e);
        }
        return sb.toString();
    }

    public static void main(String[] args) {
        System.out.println(run());
    }
}
