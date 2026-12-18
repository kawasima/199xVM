public class MemberSelectionTest {
    /** A subinterface default implemented by C beats one inherited through C's superclass. */
    public static String superclassInterfaceOrder() throws Exception {
        return MemberSelectionFixtures.run(
                "phase4.SpecChild",
                new String[] { "phase4.SpecChild", "phase4.SpecBase", "phase4.DefaultJ", "phase4.DefaultI" },
                new String[] {
                    MemberSelectionFixtures.SPEC_CHILD_B64,
                    MemberSelectionFixtures.SPEC_BASE_B64,
                    MemberSelectionFixtures.SPEC_J_B64,
                    MemberSelectionFixtures.SPEC_I_B64
                });
    }

    /** A default method re-abstracted by a subinterface is not selected. */
    public static String reabstractedDefault() throws Exception {
        return MemberSelectionFixtures.run(
                "phase4.ReX",
                new String[] { "phase4.ReX", "phase4.ReJ", "phase4.ReI" },
                new String[] {
                    MemberSelectionFixtures.REABSTRACT_X_B64,
                    MemberSelectionFixtures.REABSTRACT_J_B64,
                    MemberSelectionFixtures.REABSTRACT_I_B64
                });
    }

    /** Two unrelated default methods make selection fail. */
    public static String conflictingDefaults() throws Exception {
        return MemberSelectionFixtures.run(
                "phase4.CoX",
                new String[] { "phase4.CoX", "phase4.CoJ", "phase4.CoI" },
                new String[] {
                    MemberSelectionFixtures.CONFLICT_X_B64,
                    MemberSelectionFixtures.CONFLICT_J_B64,
                    MemberSelectionFixtures.CONFLICT_I_B64
                });
    }

    /** super.hashCode() reaching native Object.hashCode does not re-enter the override. */
    public static String superCallToNative() throws Exception {
        return MemberSelectionFixtures.run(
                "phase4.HashChild",
                new String[] { "phase4.HashChild", "phase4.HashParent" },
                new String[] {
                    MemberSelectionFixtures.HASH_CHILD_B64,
                    MemberSelectionFixtures.HASH_PARENT_B64
                });
    }

    /** invokeinterface whose resolved method became static. */
    public static String invokeinterfaceOnStatic() throws Exception {
        return MemberSelectionFixtures.run(
                "phase4.StIImpl",
                new String[] { "phase4.StIImpl", "phase4.StI" },
                new String[] {
                    MemberSelectionFixtures.STATIC_IFACE_IMPL_B64,
                    MemberSelectionFixtures.STATIC_IFACE_B64
                });
    }

    /** invokespecial whose resolved method became static. */
    public static String invokespecialOnStatic() throws Exception {
        return MemberSelectionFixtures.run(
                "phase4.StChild",
                new String[] { "phase4.StChild", "phase4.StBase" },
                new String[] {
                    MemberSelectionFixtures.STATIC_CHILD_B64,
                    MemberSelectionFixtures.STATIC_BASE_B64
                });
    }

    /**
     * A class whose superinterface cannot be loaded fails to load (JVMS
     * 5.3.5 step 3), with the name of the missing interface.
     */
    public static String missingSuperinterface() throws Exception {
        try {
            return MemberSelectionFixtures.run(
                    "phase4.MissingImpl",
                    new String[] { "phase4.MissingImpl", "phase4.PresentI" },
                    new String[] {
                        MemberSelectionFixtures.MISSING_IFACE_IMPL_B64,
                        MemberSelectionFixtures.PRESENT_IFACE_B64
                    });
        } catch (NoClassDefFoundError e) {
            return "NoClassDefFoundError:" + e.getMessage();
        }
    }
}
