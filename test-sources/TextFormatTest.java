import java.math.BigDecimal;
import java.math.RoundingMode;
import java.text.ChoiceFormat;
import java.text.DateFormat;
import java.text.DateFormatSymbols;
import java.text.DecimalFormat;
import java.text.MessageFormat;
import java.text.NumberFormat;
import java.text.ParseException;
import java.text.ParsePosition;
import java.text.SimpleDateFormat;
import java.util.Calendar;
import java.util.Date;
import java.util.GregorianCalendar;
import java.util.Locale;
import java.util.TimeZone;

/**
 * java.text number and date formats, Calendar arithmetic and the date
 * conversions of String.format on Date and Calendar, through the JDK's locale
 * providers and the CLDR data of java.base, in the VM's en_US locale and UTC.
 */
public class TextFormatTest {
    public static String run() throws ParseException {
        StringBuilder sb = new StringBuilder();

        // Numbers
        NumberFormat nf = NumberFormat.getInstance();
        NumberFormat in = NumberFormat.getIntegerInstance();
        sb.append(nf.format(1234567.891)).append('|').append(nf.format(-0.00049)).append('|')
          .append(in.format(2.5)).append(',').append(in.format(3.5)).append(',').append(in.format(-2.5)).append('|')
          .append(NumberFormat.getPercentInstance().format(0.256)).append('|')
          .append(nf.parse("1,234.5")).append('|').append(nf.parse("-42abc", new ParsePosition(0))).append('\n');
        DecimalFormat df = new DecimalFormat("#,##0.00");
        sb.append(df.format(1234.5)).append('|').append(df.format(0.125)).append('|');
        df.setRoundingMode(RoundingMode.HALF_UP);
        sb.append(df.format(0.125)).append('|')
          .append(new DecimalFormat("0.###E0").format(123456.789)).append('|')
          .append(new DecimalFormat("00.00;(00.00)").format(-3.14159)).append('|')
          .append(new DecimalFormat("#,##0.###").format(new BigDecimal("12345678901234567890.12345"))).append('|')
          .append(df.toPattern()).append('|')
          .append(NumberFormat.getCompactNumberInstance(Locale.US, NumberFormat.Style.SHORT).format(1_234_567)).append(',')
          .append(NumberFormat.getCompactNumberInstance(Locale.US, NumberFormat.Style.LONG).format(25_000)).append('\n');

        // Messages and choices
        ChoiceFormat cf = new ChoiceFormat("0#no files|1#one file|1<{0,number,integer} files");
        Date epoch = new Date(1_000_000_000_000L);
        sb.append(cf.format(0)).append(',').append(cf.format(1)).append(',').append(cf.format(2)).append('|')
          .append(MessageFormat.format("{0} has {1,number,integer} items, {2,number,percent} done on {3,date,long} at {3,time,short}",
                  "Cart", 1234, 0.5, epoch)).append('|')
          .append(MessageFormat.format("There {0,choice,0#are no files|1#is one file|1<are {0,number,integer} files}.", 3))
          .append('\n');

        // Dates
        SimpleDateFormat sdf = new SimpleDateFormat("EEE, d MMM yyyy HH:mm:ss Z");
        String formatted = sdf.format(epoch);
        sb.append(formatted).append('|').append(sdf.parse(formatted).getTime()).append('|')
          .append(new SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSSXXX G EEEE MMMM a hh K k").format(epoch)).append('|')
          .append(new SimpleDateFormat("dd/MM/yy").parse("31/12/99").getTime()).append('|')
          .append(DateFormat.getDateInstance(DateFormat.LONG).format(epoch)).append('|')
          .append(DateFormat.getDateTimeInstance(DateFormat.MEDIUM, DateFormat.SHORT).format(epoch)).append('\n');
        DateFormatSymbols dfs = DateFormatSymbols.getInstance();
        sb.append(dfs.getShortWeekdays()[Calendar.MONDAY]).append(',').append(dfs.getMonths()[Calendar.JUNE]).append(',')
          .append(String.join("/", dfs.getAmPmStrings())).append(',').append(String.join("/", dfs.getEras())).append('\n');

        // Calendar arithmetic
        Calendar cal = new GregorianCalendar(2026, Calendar.DECEMBER, 19, 22, 5, 30);
        sb.append(cal.get(Calendar.DAY_OF_WEEK)).append(',').append(cal.get(Calendar.WEEK_OF_YEAR)).append(',')
          .append(cal.get(Calendar.DAY_OF_YEAR)).append(',').append(cal.get(Calendar.AM_PM)).append(',')
          .append(cal.getTimeInMillis()).append(' ');
        cal.add(Calendar.MONTH, 2);
        sb.append(cal.get(Calendar.YEAR)).append('-').append(cal.get(Calendar.MONTH) + 1).append('-').append(cal.get(Calendar.DATE)).append(' ');
        cal.roll(Calendar.DAY_OF_MONTH, 15);
        sb.append(cal.get(Calendar.DATE)).append(' ');
        cal.set(2028, Calendar.FEBRUARY, 1);
        sb.append(cal.getActualMaximum(Calendar.DAY_OF_MONTH)).append(' ');
        cal.add(Calendar.DATE, -32);
        sb.append(cal.get(Calendar.YEAR)).append('-').append(cal.get(Calendar.MONTH) + 1).append('-').append(cal.get(Calendar.DATE)).append(' ')
          .append(cal.getFirstDayOfWeek()).append(',').append(cal.getMinimalDaysInFirstWeek()).append(' ')
          .append(TimeZone.getDefault().getID()).append('\n');

        // String.format date conversions
        Calendar c2 = new GregorianCalendar(2026, Calendar.DECEMBER, 19, 22, 5, 30);
        sb.append(String.format("%tF %<tT|%<tB %<te, %<tY|%<tA %<ta %<tb|%<tI:%<tM %<Tp|%<tZ", c2)).append('|')
          .append(String.format("%tc", epoch)).append('|')
          .append(String.format("%,.2f %08.3f %e %+d", 1234567.891, -3.14159, 0.000123, 42));
        return sb.toString();
    }

    public static void main(String[] args) throws ParseException {
        System.out.println(run());
    }
}
