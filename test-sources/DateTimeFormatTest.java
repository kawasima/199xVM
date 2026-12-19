import java.time.DayOfWeek;
import java.time.Instant;
import java.time.LocalDate;
import java.time.LocalDateTime;
import java.time.LocalTime;
import java.time.Month;
import java.time.OffsetDateTime;
import java.time.ZoneOffset;
import java.time.ZonedDateTime;
import java.time.chrono.JapaneseChronology;
import java.time.chrono.JapaneseDate;
import java.time.format.DateTimeFormatter;
import java.time.format.DateTimeParseException;
import java.time.format.FormatStyle;
import java.time.format.TextStyle;
import java.time.temporal.ChronoUnit;
import java.time.temporal.TemporalAdjusters;
import java.time.temporal.WeekFields;
import java.util.Calendar;
import java.util.Date;
import java.util.GregorianCalendar;
import java.util.Locale;

/**
 * java.time formats and parses through the JDK's DateTimeFormatter, with
 * month, day and era names, localized styles and week definitions from the
 * CLDR data of java.base, in the VM's en_US locale and UTC; Calendar, Date
 * and String.format meet java.time.
 */
public class DateTimeFormatTest {
    public static String run() {
        StringBuilder sb = new StringBuilder();
        LocalDateTime ldt = LocalDateTime.of(2026, 12, 19, 22, 5, 30, 123_000_000);
        LocalDate date = ldt.toLocalDate();
        OffsetDateTime odt = ldt.atOffset(ZoneOffset.ofHours(9));

        // ISO formatters
        sb.append(DateTimeFormatter.ISO_LOCAL_DATE.format(ldt)).append('|')
          .append(DateTimeFormatter.ISO_LOCAL_DATE_TIME.format(ldt)).append('|')
          .append(DateTimeFormatter.ISO_OFFSET_DATE_TIME.format(odt)).append('|')
          .append(DateTimeFormatter.ISO_INSTANT.format(odt)).append('|')
          .append(DateTimeFormatter.ISO_WEEK_DATE.format(date)).append('|')
          .append(DateTimeFormatter.ISO_ORDINAL_DATE.format(date)).append('|')
          .append(DateTimeFormatter.BASIC_ISO_DATE.format(date)).append('\n');
        sb.append(LocalDateTime.parse("2026-12-19T10:15:30")).append('|')
          .append(OffsetDateTime.parse("2026-12-19T10:15:30+09:00").toInstant()).append('|')
          .append(Instant.parse("2026-12-19T01:15:30.5Z").toEpochMilli()).append('\n');

        // Patterns with text fields
        sb.append(DateTimeFormatter.ofPattern("EEEE, MMMM d, uuuu h:mm a").format(ldt)).append('|')
          .append(DateTimeFormatter.ofPattern("EEE, d MMM yyyy").format(ldt)).append('|')
          .append(DateTimeFormatter.ofPattern("G yyyy QQQ QQQQ LLLL").format(ldt)).append('|')
          .append(DateTimeFormatter.ofPattern("GGGG uuuu-MM-dd'T'HH:mm:ss.SSS xxx").format(odt)).append('\n');
        DateTimeFormatter textParser = DateTimeFormatter.ofPattern("EEEE, MMMM d, uuuu h:mm a");
        sb.append(LocalDateTime.parse("Saturday, December 19, 2026 10:05 PM", textParser)).append('|')
          .append(LocalDate.parse("Sat, 19 Dec 2026", DateTimeFormatter.ofPattern("EEE, d MMM yyyy"))).append('|')
          .append(LocalTime.parse("7:45 AM", DateTimeFormatter.ofPattern("h:mm a"))).append('|')
          .append(LocalDate.parse("AD 2026-03-01", DateTimeFormatter.ofPattern("G yyyy-MM-dd"))).append('\n');
        try {
            LocalDate.parse("Funday, December 19, 2026 10:05 PM", textParser);
        } catch (DateTimeParseException e) {
            sb.append(e.getMessage()).append('|').append(e.getErrorIndex()).append('\n');
        }

        // RFC 1123
        ZonedDateTime gmt = ZonedDateTime.of(ldt.withNano(0), ZoneOffset.UTC);
        sb.append(DateTimeFormatter.RFC_1123_DATE_TIME.format(gmt)).append('|')
          .append(DateTimeFormatter.RFC_1123_DATE_TIME.format(odt)).append('|')
          .append(ZonedDateTime.parse("Tue, 3 Jun 2008 11:05:30 GMT", DateTimeFormatter.RFC_1123_DATE_TIME)).append('\n');

        // Localized styles
        for (FormatStyle style : FormatStyle.values()) {
            sb.append(DateTimeFormatter.ofLocalizedDate(style).format(date)).append('|');
        }
        sb.append(DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).format(ldt)).append('|')
          .append(DateTimeFormatter.ofLocalizedDateTime(FormatStyle.MEDIUM).format(ldt)).append('\n');

        // Display names
        for (TextStyle style : new TextStyle[] {TextStyle.FULL, TextStyle.SHORT, TextStyle.NARROW}) {
            sb.append(Month.MAY.getDisplayName(style, Locale.US)).append(',')
              .append(DayOfWeek.WEDNESDAY.getDisplayName(style, Locale.US)).append(' ');
        }
        sb.append(Month.SEPTEMBER.getDisplayName(TextStyle.FULL_STANDALONE, Locale.getDefault())).append('\n');

        // Week definitions
        LocalDate newYear = LocalDate.of(2027, 1, 1);
        for (WeekFields wf : new WeekFields[] {WeekFields.ISO, WeekFields.of(Locale.US)}) {
            sb.append(wf.getFirstDayOfWeek()).append(',').append(wf.getMinimalDaysInFirstWeek()).append(',')
              .append(date.get(wf.weekOfYear())).append(',').append(date.get(wf.weekOfWeekBasedYear())).append(',')
              .append(newYear.get(wf.weekOfWeekBasedYear())).append(',').append(newYear.get(wf.weekBasedYear())).append(',')
              .append(date.get(wf.dayOfWeek())).append(' ');
        }
        sb.append(DateTimeFormatter.ofPattern("YYYY-'W'ww-e").format(newYear)).append('\n');

        // Temporal adjusters
        sb.append(date.with(TemporalAdjusters.lastDayOfMonth())).append(' ')
          .append(date.with(TemporalAdjusters.firstInMonth(DayOfWeek.MONDAY))).append(' ')
          .append(date.with(TemporalAdjusters.next(DayOfWeek.FRIDAY))).append(' ')
          .append(date.with(TemporalAdjusters.previousOrSame(DayOfWeek.SATURDAY))).append(' ')
          .append(date.with(TemporalAdjusters.dayOfWeekInMonth(2, DayOfWeek.TUESDAY))).append(' ')
          .append(date.with(TemporalAdjusters.lastInMonth(DayOfWeek.SUNDAY))).append(' ')
          .append(date.with(TemporalAdjusters.firstDayOfNextYear())).append(' ')
          .append(ChronoUnit.DAYS.between(date, date.with(TemporalAdjusters.lastDayOfYear()))).append('\n');

        // Another chronology
        JapaneseDate jd = JapaneseDate.from(date);
        sb.append(jd).append('|')
          .append(DateTimeFormatter.ofPattern("GGGG y-MM-dd").withChronology(JapaneseChronology.INSTANCE).format(date))
          .append('|').append(DateTimeFormatter.ofLocalizedDate(FormatStyle.LONG)
                  .withChronology(JapaneseChronology.INSTANCE).format(date)).append('\n');

        // Between java.util and java.time
        Calendar cal = new GregorianCalendar(2026, Calendar.DECEMBER, 19, 22, 5, 30);
        sb.append(cal.toInstant()).append('|')
          .append(GregorianCalendar.from(gmt).getTimeInMillis()).append('|')
          .append(new Date(1_000_000_000_000L).toInstant()).append('|')
          .append(String.format("%tY-%<tm-%<td %<tj %<tA|%tT.%<tL %<tp", date, ldt));
        return sb.toString();
    }

    public static void main(String[] args) {
        System.out.println(run());
    }
}
