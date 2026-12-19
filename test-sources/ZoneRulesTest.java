import java.text.SimpleDateFormat;
import java.time.Instant;
import java.time.LocalDateTime;
import java.time.ZoneId;
import java.time.ZoneOffset;
import java.time.ZonedDateTime;
import java.time.format.DateTimeFormatter;
import java.time.zone.ZoneOffsetTransition;
import java.time.zone.ZoneRules;
import java.util.Arrays;
import java.util.Date;
import java.util.GregorianCalendar;
import java.util.Locale;
import java.util.Set;
import java.util.TimeZone;

/**
 * Region zones come from the time zone database of JDK 25 (lib/tzdb.dat,
 * a resource of the shim bundle): java.time's ZoneRules through
 * TzdbZoneRulesProvider, java.util.TimeZone through ZoneInfoFile, and the
 * zone names from the CLDR data of java.base.
 */
public class ZoneRulesTest {
    public static String run() {
        StringBuilder sb = new StringBuilder();
        Instant winter = Instant.parse("2026-01-15T12:00:00Z");
        Instant summer = Instant.parse("2026-07-15T12:00:00Z");

        // Offsets and the DST transitions of 2026
        for (String id : new String[] { "Europe/Paris", "America/New_York" }) {
            ZoneRules rules = ZoneId.of(id).getRules();
            ZoneOffsetTransition spring = rules.nextTransition(Instant.parse("2026-01-01T00:00:00Z"));
            ZoneOffsetTransition fall = rules.nextTransition(spring.getInstant());
            sb.append(id).append(' ')
              .append(rules.getOffset(winter)).append(' ')
              .append(rules.getOffset(summer)).append(' ')
              .append(rules.isDaylightSavings(summer)).append(' ')
              .append(rules.getStandardOffset(summer)).append(' ')
              .append(spring).append(' ').append(fall).append('\n');
        }

        // A gap and an overlap
        ZoneId ny = ZoneId.of("America/New_York");
        ZonedDateTime gap = ZonedDateTime.of(LocalDateTime.of(2026, 3, 8, 2, 30), ny);
        ZonedDateTime overlap = ZonedDateTime.of(LocalDateTime.of(2026, 11, 1, 1, 30), ny);
        sb.append(gap).append('|')
          .append(overlap).append('|')
          .append(overlap.withLaterOffsetAtOverlap()).append('|')
          .append(overlap.plusHours(1)).append('|')
          .append(ZonedDateTime.ofInstant(summer, ZoneId.of("Asia/Tokyo"))).append('|')
          .append(ZonedDateTime.of(2026, 12, 19, 10, 0, 0, 0, ZoneId.of("Europe/London"))
                  .withZoneSameInstant(ZoneId.of("Australia/Sydney"))).append('\n');

        // Available IDs, short IDs, the default zone
        Set<String> ids = ZoneId.getAvailableZoneIds();
        sb.append(ids.size()).append(' ')
          .append(ids.contains("Europe/Paris")).append(' ')
          .append(ids.contains("Asia/Kolkata")).append(' ')
          .append(ids.contains("Mars/Olympus")).append(' ')
          .append(ZoneId.SHORT_IDS.size()).append(' ')
          .append(ZoneId.of("EST", ZoneId.SHORT_IDS)).append(' ')
          .append(ZoneId.of("JST", ZoneId.SHORT_IDS)).append(' ')
          .append(ZoneId.of("US/Pacific").normalized()).append(' ')
          .append(ZoneId.systemDefault()).append('\n');
        try {
            ZoneId.of("Mars/Olympus");
        } catch (Exception e) {
            sb.append(e.getClass().getSimpleName()).append(": ").append(e.getMessage()).append('\n');
        }

        // Zone text: z, zzzz, VV, O, and parsing them back
        ZonedDateTime nyc = ZonedDateTime.of(2026, 7, 4, 9, 30, 0, 0, ny);
        ZonedDateTime paris = ZonedDateTime.of(2026, 1, 4, 9, 30, 0, 0, ZoneId.of("Europe/Paris"));
        DateTimeFormatter f = DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm z|zzzz|VV|O|OOOO", Locale.US);
        sb.append(f.format(nyc)).append('|').append(f.format(paris)).append('\n');
        sb.append(ZonedDateTime.parse("2026-07-04 09:30 PDT",
                    DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm z", Locale.US))).append('|')
          .append(ZonedDateTime.parse("2026-07-04 09:30 Central European Standard Time",
                    DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm zzzz", Locale.US))).append('|')
          .append(ZonedDateTime.parse("2026-07-04 09:30 Asia/Kolkata",
                    DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm VV", Locale.US))).append('|')
          .append(ZonedDateTime.parse("2026-07-04 09:30 GMT+5:45",
                    DateTimeFormatter.ofPattern("yyyy-MM-dd HH:mm O", Locale.US))).append('|')
          .append(DateTimeFormatter.RFC_1123_DATE_TIME.format(nyc)).append('\n');

        // java.util.TimeZone
        TimeZone la = TimeZone.getTimeZone("America/Los_Angeles");
        Date julyDate = Date.from(summer);
        Date janDate = Date.from(winter);
        sb.append(la.getID()).append(' ')
          .append(la.getRawOffset()).append(' ')
          .append(la.getOffset(julyDate.getTime())).append(' ')
          .append(la.getOffset(janDate.getTime())).append(' ')
          .append(la.inDaylightTime(julyDate)).append(' ')
          .append(la.inDaylightTime(janDate)).append(' ')
          .append(la.useDaylightTime()).append(' ')
          .append(la.getDSTSavings()).append(' ')
          .append(la.toZoneId()).append(' ')
          .append(la.getDisplayName(Locale.US)).append(' ')
          .append(la.getDisplayName(true, TimeZone.SHORT, Locale.US)).append('\n');
        String[] available = TimeZone.getAvailableIDs();
        sb.append(available.length).append(' ')
          .append(Arrays.asList(available).contains("Asia/Tokyo")).append(' ')
          .append(TimeZone.getAvailableIDs(9 * 3600_000).length).append(' ')
          .append(TimeZone.getTimeZone("Nowhere/City").getID()).append(' ')
          .append(TimeZone.getTimeZone("GMT+05:30").getID()).append(' ')
          .append(TimeZone.getTimeZone(ZoneOffset.ofHours(-3)).getID()).append(' ')
          .append(TimeZone.getTimeZone(ZoneId.of("Europe/Berlin")).getID()).append(' ')
          .append(TimeZone.getDefault().getID()).append(' ')
          .append(la.hasSameRules(TimeZone.getTimeZone("US/Pacific"))).append(' ')
          .append(la.hashCode()).append('\n');

        // Calendar and SimpleDateFormat in a region zone
        GregorianCalendar cal = new GregorianCalendar(TimeZone.getTimeZone("Asia/Tokyo"), Locale.US);
        cal.setTimeInMillis(summer.toEpochMilli());
        SimpleDateFormat sdf = new SimpleDateFormat("yyyy-MM-dd HH:mm zzz zzzz Z", Locale.US);
        sdf.setTimeZone(TimeZone.getTimeZone("Europe/Paris"));
        sb.append(cal.get(GregorianCalendar.HOUR_OF_DAY)).append(' ')
          .append(cal.get(GregorianCalendar.ZONE_OFFSET)).append('|')
          .append(sdf.format(julyDate)).append('|')
          .append(sdf.format(janDate));
        return sb.toString();
    }

    public static void main(String[] args) {
        System.out.print(run());
    }
}
