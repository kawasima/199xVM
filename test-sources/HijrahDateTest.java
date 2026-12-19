import java.time.LocalDate;
import java.time.chrono.HijrahChronology;
import java.time.chrono.HijrahDate;
import java.time.format.DateTimeFormatter;
import java.time.temporal.ChronoField;
import java.util.Locale;

/**
 * HijrahChronology reads its Umm al-Qura configuration, a resource of
 * java.base, through Class.getResourceAsStream.
 */
public class HijrahDateTest {
    public static String run() {
        StringBuilder sb = new StringBuilder();
        HijrahDate h = HijrahDate.from(LocalDate.of(2026, 12, 19));
        sb.append(h).append('|')
          .append(h.lengthOfMonth()).append('|')
          .append(h.lengthOfYear()).append('|')
          .append(h.get(ChronoField.DAY_OF_YEAR)).append('|')
          .append(LocalDate.from(HijrahDate.of(1447, 9, 1))).append('|')
          .append(HijrahChronology.INSTANCE.getId()).append(' ')
          .append(HijrahChronology.INSTANCE.getCalendarType()).append('|')
          .append(HijrahChronology.INSTANCE.range(ChronoField.YEAR)).append('|')
          .append(h.plus(3, java.time.temporal.ChronoUnit.MONTHS)).append('|')
          .append(DateTimeFormatter.ofPattern("G y MMMM d", Locale.US)
                  .withChronology(HijrahChronology.INSTANCE).format(LocalDate.of(2026, 12, 19)));
        return sb.toString();
    }

    public static void main(String[] args) {
        System.out.print(run());
    }
}
