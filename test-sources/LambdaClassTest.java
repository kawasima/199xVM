import java.io.Serializable;
import java.util.ArrayList;
import java.util.List;
import java.util.function.BiFunction;
import java.util.function.Function;
import java.util.function.IntFunction;
import java.util.function.Supplier;
import java.util.function.ToIntFunction;
import java.util.function.ToLongFunction;

/**
 * Tests that a lambda is an instance of a class implementing its functional
 * interface, and that its interface method converts arguments and results as
 * LambdaMetafactory specifies.
 */
public class LambdaClassTest {
    interface Widening {
        long apply(int value);
    }

    private final String prefix;

    LambdaClassTest(String prefix) {
        this.prefix = prefix;
    }

    private String greet(String name) {
        return prefix + name;
    }

    static int twice(int value) {
        return value * 2;
    }

    static <T> T identity(T value) {
        return value;
    }

    public static String run() {
        StringBuilder out = new StringBuilder();
        Supplier<String> supplier = () -> "s";
        Object asObject = supplier;
        // A cast through a generic method checks the lambda's class.
        Supplier<String> back = identity(supplier);
        out.append(asObject instanceof Supplier).append(',')
           .append(asObject instanceof Runnable).append(',')
           .append(back.get()).append(',')
           .append(supplier.getClass().getName().startsWith("LambdaClassTest$$Lambda")).append(';');

        // Default method of the functional interface.
        Function<Integer, Integer> plusOne = x -> x + 1;
        out.append(plusOne.andThen(x -> x * 10).apply(4)).append(';');

        // Boxing, unboxing and widening between the interface and the implementation.
        IntFunction<Integer> boxed = LambdaClassTest::twice;
        ToIntFunction<Integer> unboxed = LambdaClassTest::twice;
        ToLongFunction<Integer> widened = LambdaClassTest::twice;
        Widening primitive = LambdaClassTest::twice;
        Supplier<Long> boxedLong = () -> 7L;
        out.append(boxed.apply(3)).append(',')
           .append(unboxed.applyAsInt(4)).append(',')
           .append(widened.applyAsLong(5)).append(',')
           .append(primitive.apply(6)).append(',')
           .append(boxedLong.get()).append(';');

        // Captured values of each kind.
        long l = 1L << 40;
        double d = 1.5;
        char c = 'x';
        Supplier<String> captured = () -> l + "/" + d + "/" + c;
        out.append(captured.get()).append(';');

        // Bound and unbound instance methods, and a constructor.
        LambdaClassTest test = new LambdaClassTest("hi ");
        Function<String, String> bound = test::greet;
        BiFunction<LambdaClassTest, String, String> unbound = LambdaClassTest::greet;
        Function<String, LambdaClassTest> constructor = LambdaClassTest::new;
        Supplier<List<String>> list = ArrayList::new;
        out.append(bound.apply("a")).append(',')
           .append(unbound.apply(test, "b")).append(',')
           .append(constructor.apply("yo ").greet("c")).append(',')
           .append(list.get().size()).append(';');

        // An intersection cast asks altMetafactory for a marker interface.
        Runnable marked = (Runnable & Serializable) () -> {};
        out.append(marked instanceof Serializable).append(',')
           .append(supplier instanceof Serializable);
        return out.toString();
    }
}
