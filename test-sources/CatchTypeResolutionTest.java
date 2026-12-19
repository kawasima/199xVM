/**
 * A catch type that cannot be resolved is not a catch type that does not
 * match: the class fails with NoClassDefFoundError instead of handling the
 * exception with a later handler. HotSpot's verifier loads the catch type
 * when it links the class; this VM, which does not verify, resolves it when
 * it searches the handlers, and that error replaces the exception.
 */
public class CatchTypeResolutionTest {
    // phase6.CatchMissing.run() throws IllegalStateException inside
    // try { ... } catch (MissingEx e) { ... } catch (IllegalStateException e) { return "ise"; },
    // and the loader is never given phase6.MissingEx.
    static final String CATCH_MISSING_B64 = "yv66vgAAAEEAHQoAAgADBwAEDAAFAAYBABBqYXZhL2xhbmcvT2JqZWN0AQAGPGluaXQ+AQADKClWBwAIAQAfamF2YS9sYW5nL0lsbGVnYWxTdGF0ZUV4Y2VwdGlvbggACgEAAXgKAAcADAwABQANAQAVKExqYXZhL2xhbmcvU3RyaW5nOylWBwAPAQAQcGhhc2U2L01pc3NpbmdFeAgAEQEAB21pc3NpbmcIABMBAANpc2UHABUBABNwaGFzZTYvQ2F0Y2hNaXNzaW5nAQAEQ29kZQEAD0xpbmVOdW1iZXJUYWJsZQEAA3J1bgEAFCgpTGphdmEvbGFuZy9TdHJpbmc7AQANU3RhY2tNYXBUYWJsZQEAClNvdXJjZUZpbGUBABFDYXRjaE1pc3NpbmcuamF2YQAhABQAAgAAAAAAAgABAAUABgABABYAAAAdAAEAAQAAAAUqtwABsQAAAAEAFwAAAAYAAQAAAAIACQAYABkAAQAWAAAAWgADAAEAAAASuwAHWRIJtwALv0sSELBLEhKwAAIAAAAKAAoADgAAAAoADgAHAAIAFwAAABYABQAAAAUACgAGAAsABwAOAAgADwAJABoAAAAKAAJKBwAOQwcABwABABsAAAACABw=";

    public static String run() throws Exception {
        LoaderPhase0Fixtures.BytesLoader loader = new LoaderPhase0Fixtures.BytesLoader(
                new String[] { "phase6.CatchMissing" },
                new byte[][] { LoaderPhase0Fixtures.bytes(CATCH_MISSING_B64) });
        try {
            return LoaderPhase0Fixtures.invokeString(loader.loadClass("phase6.CatchMissing"), "run");
        } catch (Throwable t) {
            Throwable e = t instanceof java.lang.reflect.InvocationTargetException ? t.getCause() : t;
            return e.getClass().getSimpleName() + ":" + e.getMessage();
        }
    }
}
