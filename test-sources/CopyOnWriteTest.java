import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.BitSet;
import java.util.Iterator;
import java.util.List;
import java.util.TreeMap;
import java.util.TreeSet;
import java.util.concurrent.CopyOnWriteArrayList;

/**
 * CopyOnWriteArrayList and the reverse-ordered views of the sequenced
 * collections, from JDK 25 with jdk.internal.util.ArraysSupport.
 */
public class CopyOnWriteTest {
    public static String run() {
        StringBuilder sb = new StringBuilder();
        CopyOnWriteArrayList<String> cow = new CopyOnWriteArrayList<>(List.of("a", "b", "c"));
        Iterator<String> snapshot = cow.iterator();
        cow.add("d");
        cow.addIfAbsent("a");
        cow.addIfAbsent("e");
        cow.remove("b");
        StringBuilder seen = new StringBuilder();
        snapshot.forEachRemaining(seen::append);
        @SuppressWarnings("unchecked")
        CopyOnWriteArrayList<String> clone = (CopyOnWriteArrayList<String>) cow.clone();
        clone.set(0, "z");
        sb.append(cow).append(' ').append(seen).append(' ').append(clone).append(' ')
          .append(cow.reversed()).append(' ')
          .append(Arrays.toString(cow.reversed().toArray())).append(' ')
          .append(cow.subList(1, 3)).append(' ')
          .append(cow.indexOf("d")).append('\n');

        List<Integer> list = new ArrayList<>(List.of(1, 2, 3, 4));
        List<Integer> rev = list.reversed();
        rev.add(0);
        rev.addAll(0, List.of(9, 8));
        sb.append(list).append(' ').append(rev).append(' ')
          .append(Arrays.toString(rev.toArray(new Integer[0]))).append(' ')
          .append(new ArrayDeque<>(List.of(1, 2, 3)).reversed()).append(' ')
          .append(new TreeSet<>(List.of(3, 1, 2)).reversed()).append(' ')
          .append(new TreeMap<>(java.util.Map.of(1, "x", 2, "y")).reversed()).append('\n');

        BitSet a = new BitSet();
        a.set(3);
        a.set(200);
        BitSet b = (BitSet) a.clone();
        BitSet c = (BitSet) a.clone();
        c.set(130);
        sb.append(a.equals(b)).append(' ').append(a.equals(c)).append(' ')
          .append(Arrays.equals(new long[] { 1, 2, 3 }, new long[] { 1, 2, 3 })).append(' ')
          .append(Arrays.mismatch(new int[] { 1, 2, 3 }, new int[] { 1, 2, 4 }));
        return sb.toString();
    }

    public static void main(String[] args) {
        System.out.print(run());
    }
}
