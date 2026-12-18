public class SelectCaller {
    public static int call() {
        SelectBase receiver = new SelectSub();
        return receiver.value();
    }
}
