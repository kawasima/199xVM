import java.text.DecimalFormatSymbols;
import java.text.NumberFormat;
import java.util.Currency;
import java.util.Locale;

/**
 * Currency reads the ISO 4217 table of JDK 25 (java/util/currency.data, a
 * resource of java.base) and its symbols and names come from the CLDR data;
 * NumberFormat formats currencies with them.
 */
public class CurrencyTest {
    public static String run() {
        StringBuilder sb = new StringBuilder();
        for (String code : new String[] { "USD", "JPY", "EUR", "BHD", "XAU" }) {
            Currency c = Currency.getInstance(code);
            sb.append(c.getCurrencyCode()).append(' ')
              .append(c.getSymbol(Locale.US)).append(' ')
              .append(c.getDefaultFractionDigits()).append(' ')
              .append(c.getNumericCode()).append(' ')
              .append(c.getNumericCodeAsString()).append(' ')
              .append(c.getDisplayName(Locale.US)).append('\n');
        }
        sb.append(Currency.getInstance(Locale.US)).append(' ')
          .append(Currency.getInstance(Locale.JAPAN)).append(' ')
          .append(Currency.getInstance(Locale.GERMANY)).append(' ')
          .append(Currency.getInstance(Locale.UK).getSymbol(Locale.UK)).append(' ')
          .append(Currency.getInstance("JPY").getSymbol(Locale.JAPAN)).append(' ')
          .append(Currency.getInstance("USD") == Currency.getInstance(Locale.US)).append(' ')
          .append(Currency.getAvailableCurrencies().size()).append(' ')
          .append(Currency.getAvailableCurrencies().contains(Currency.getInstance("CHF"))).append('\n');
        try {
            Currency.getInstance("ABC");
        } catch (IllegalArgumentException e) {
            sb.append("IllegalArgumentException: ").append(e.getMessage()).append('\n');
        }

        NumberFormat us = NumberFormat.getCurrencyInstance(Locale.US);
        NumberFormat jp = NumberFormat.getCurrencyInstance(Locale.JAPAN);
        NumberFormat de = NumberFormat.getCurrencyInstance(Locale.GERMANY);
        sb.append(us.format(1234.5)).append('|')
          .append(us.format(-0.125)).append('|')
          .append(jp.format(1234.5)).append('|')
          .append(de.format(1234.5)).append('|')
          .append(us.getCurrency()).append(' ').append(us.getMaximumFractionDigits()).append('\n');
        DecimalFormatSymbols sym = DecimalFormatSymbols.getInstance(Locale.US);
        sb.append(sym.getCurrency()).append(' ')
          .append(sym.getCurrencySymbol()).append(' ')
          .append(sym.getInternationalCurrencySymbol()).append(' ')
          .append(sym.getMonetaryDecimalSeparator());
        return sb.toString();
    }

    public static void main(String[] args) {
        System.out.print(run());
    }
}
