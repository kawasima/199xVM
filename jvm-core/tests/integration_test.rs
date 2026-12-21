//! Integration tests for the 199xVM.
//!
//! These tests load pre-compiled test classes from a JAR file and verify
//! bytecode execution without requiring a browser or WASM runtime.
//!
//! Prerequisites:
//!   ./build-shim.sh          (builds jdk-shim/bundle.bin)
//!   ./build-test-bundle.sh   (builds test-classes/test.jar)

fn shim_bundle() -> &'static [u8] {
    include_bytes!("../../jdk-shim/bundle.bin")
}

fn test_jar() -> &'static [u8] {
    include_bytes!("../../test-classes/test.jar")
}

fn jar_loader_test_jar() -> &'static [u8] {
    include_bytes!("test.jar")
}

fn framed_jars(jars: &[&[u8]]) -> Vec<u8> {
    let mut out = Vec::new();
    for jar in jars {
        let len = jar.len() as u32;
        out.extend_from_slice(&len.to_be_bytes());
        out.extend_from_slice(jar);
    }
    out
}

fn pump_process_to_exit(
    process: &mut jvm_core::JvmProcess,
    max_iters: usize,
    pump_rounds: usize,
) -> jvm_core::ProcessExit {
    for _ in 0..max_iters {
        match process.pump(pump_rounds) {
            jvm_core::ProcessState::Running => {}
            jvm_core::ProcessState::WaitingForInput => {
                panic!("process unexpectedly blocked on stdin");
            }
            jvm_core::ProcessState::Exited => {
                return process.exit().cloned().expect("process exit");
            }
        }
    }
    panic!("process did not exit after {max_iters} iterations with pump_rounds={pump_rounds}");
}

fn run_jar_test(class: &str, method: &str, descriptor: &str) -> String {
    let mut vm = jvm_core::interpreter::Vm::new();
    vm.load_boot_jar(shim_bundle()).expect("load the shim");
    vm.load_jar(test_jar()).expect("failed to load test JAR");
    let result = vm.invoke_static_threaded(class, method, descriptor, vec![]);
    vm.flush_printstreams();
    match result {
        Ok(v) => {
            if let jvm_core::heap::JValue::Ref(Some(ref r)) = v {
                let is_str = matches!(r.borrow().native, jvm_core::heap::NativePayload::JavaString(_));
                if !is_str {
                    let cn = r.borrow().class_name.clone();
                    if let Ok(s) = vm.invoke_virtual(r.clone(), &cn, "toString", "()Ljava/lang/String;", vec![]) {
                        return jvalue_to_string(&s);
                    }
                }
            }
            jvalue_to_string(&v)
        }
        Err(e) => format!("ERROR: {e}"),
    }
}

fn jvalue_to_string(v: &jvm_core::heap::JValue) -> String {
    match v {
        jvm_core::heap::JValue::Void => "void".to_owned(),
        jvm_core::heap::JValue::Int(i) => i.to_string(),
        jvm_core::heap::JValue::Long(l) => l.to_string(),
        jvm_core::heap::JValue::Float(f) => f.to_string(),
        jvm_core::heap::JValue::Double(d) => d.to_string(),
        jvm_core::heap::JValue::Ref(None) => "null".to_owned(),
        jvm_core::heap::JValue::Ref(Some(r)) => {
            let obj = r.borrow();
            match &obj.native {
                jvm_core::heap::NativePayload::JavaString(s) => s.to_string_lossy(),
                _ => format!("{}@obj", obj.class_name),
            }
        }
        jvm_core::heap::JValue::ReturnAddress(a) => format!("ret:{a}"),
    }
}

// ---------------------------------------------------------------------------
// Integer.toString via shim bytecode
// ---------------------------------------------------------------------------

#[test]
fn integer_tostring() {
    let result = run_jar_test(
        "IntToStringTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "42");
}

// ---------------------------------------------------------------------------
// String concatenation: "OK: " + Integer.valueOf(42)
// ---------------------------------------------------------------------------

#[test]
fn string_concat() {
    let result = run_jar_test(
        "StringConcatTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "OK: 42");
}

#[test]
fn string_emoji_length_and_char_at() {
    let result = run_jar_test(
        "StringEmojiLengthAndCharAtTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "2|55357|56832");
}

#[test]
fn string_emoji_substring_half_preserves_surrogates() {
    let result = run_jar_test(
        "StringEmojiSubstringHalfTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "1|55357|1|56832");
}

#[test]
fn string_surrogate_hash_and_intern() {
    let result = run_jar_test(
        "StringSurrogateHashAndInternTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "1772899|55357|true");
}

#[test]
fn string_concat_surrogate_half_preserves_utf16() {
    let result = run_jar_test(
        "StringConcatSurrogateHalfTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "2|55357|56832|true");
}

#[test]
fn string_cjk_substring_and_index_of_last_index_of() {
    let result = run_jar_test(
        "StringCjkSubstringAndIndexOfTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "\u{3042}\u{D55C}\u{4E2D}|2|4");
}

// ---------------------------------------------------------------------------
// String.format with %s (java.util.Formattable shim)
// ---------------------------------------------------------------------------

#[test]
fn string_format() {
    let result = run_jar_test(
        "StringFormatTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "a-1");
}

// ---------------------------------------------------------------------------
// ArrayList basic operations
// ---------------------------------------------------------------------------
// java.time.LocalDateTime.now() — regression for missing Clock shim
// ---------------------------------------------------------------------------

#[test]
fn local_datetime_now() {
    let result = run_jar_test(
        "LocalDateTimeNowTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "ok");
}

// ---------------------------------------------------------------------------

#[test]
fn arraylist_basics() {
    let result = run_jar_test(
        "ListTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "2: hello world");
}

// ---------------------------------------------------------------------------
// try/catch: NullPointerException caught in handler
// ---------------------------------------------------------------------------

#[test]
fn try_catch_npe() {
    let result = run_jar_test(
        "TryCatchTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "CAUGHT");
}

#[test]
fn try_catch_checked_exception() {
    let result = run_jar_test(
        "TryCatchCheckedExceptionTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "java.io.FileNotFoundException");
}

#[test]
fn factorial_long() {
    let result = run_jar_test(
        "Factorial",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "10!=3628800 15!=1307674368000");
}

// ---------------------------------------------------------------------------
// Arrays.copyOf(int[], int)
// ---------------------------------------------------------------------------

#[test]
fn arrays_copy_of_int() {
    let result = run_jar_test(
        "ArraysCopyOfTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "5:1,3,0");
}

// ---------------------------------------------------------------------------
// AccessController overloads
// ---------------------------------------------------------------------------

#[test]
fn access_controller_shims() {
    let result = run_jar_test(
        "AccessControllerShimTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "one|two|three|true");
}

#[test]
fn access_controller_exception_wrapper_reaches_process_boundary() {
    let jar_data = framed_jars(&[test_jar()]);
    let mut process = jvm_core::launch_classpath_main_native(
        shim_bundle(),
        &jar_data,
        "AccessControllerExceptionProcessMain",
        &[],
        jvm_core::StdioMode::Ignore,
        jvm_core::StdioMode::Pipe,
        jvm_core::StdioMode::Pipe,
    )
    .expect("launch classpath main");

    let exit = pump_process_to_exit(&mut process, 4096, 64);
    let stdout = String::from_utf8(process.take_stdout()).unwrap();
    let stderr = String::from_utf8(process.take_stderr()).unwrap();

    assert!(stdout.is_empty());
    assert!(stderr.is_empty());
    assert_eq!(exit.exit_code, 1);
    let uncaught = exit
        .uncaught_exception
        .expect("expected uncaught PrivilegedActionException at process boundary");
    assert!(uncaught.contains("java/security/PrivilegedActionException"));
    assert!(uncaught.contains("java/io/IOException: boom"));
}

/// A JAR holding `phase9/Self.class`, a class that names itself as its
/// superclass (see ClassCircularityTest).
fn circular_main_jar() -> Vec<u8> {
    use std::io::Write;
    const SELF: [u8; 41] = [
        0xca, 0xfe, 0xba, 0xbe, 0x00, 0x00, 0x00, 0x45, 0x00, 0x03, 0x01, 0x00, 0x0b, 0x70, 0x68, 0x61, 0x73, 0x65,
        0x39, 0x2f, 0x53, 0x65, 0x6c, 0x66, 0x07, 0x00, 0x01, 0x00, 0x01, 0x00, 0x02, 0x00, 0x02, 0x00, 0x00, 0x00,
        0x00, 0x00, 0x00, 0x00, 0x00,
    ];
    let mut jar = Vec::new();
    let mut writer = zip::ZipWriter::new(std::io::Cursor::new(&mut jar));
    writer.start_file("phase9/Self.class", zip::write::SimpleFileOptions::default()).unwrap();
    writer.write_all(&SELF).unwrap();
    writer.finish().unwrap();
    jar
}

#[test]
fn launcher_tells_a_main_class_that_fails_to_load_from_a_missing_main() {
    let launch = |jars: &[&[u8]], main: &str| {
        jvm_core::launch_classpath_main_native(
            shim_bundle(),
            &framed_jars(jars),
            main,
            &[],
            jvm_core::StdioMode::Ignore,
            jvm_core::StdioMode::Pipe,
            jvm_core::StdioMode::Pipe,
        )
        .err()
        .expect("launch fails")
    };
    assert_eq!(
        launch(&[test_jar()], "NoSuchMain"),
        "Error: Could not find or load main class NoSuchMain\nCaused by: java/lang/NoClassDefFoundError: NoSuchMain"
    );
    let circular = circular_main_jar();
    assert_eq!(
        launch(&[&circular], "phase9.Self"),
        "Error: Could not find or load main class phase9.Self\nCaused by: java/lang/ClassCircularityError: phase9/Self"
    );
    assert_eq!(
        launch(&[test_jar()], "ClassGetClassLoaderTest"),
        "Method not found: ClassGetClassLoaderTest.main([Ljava/lang/String;)V"
    );
}

#[test]
fn system_exit_sets_process_exit_code_without_uncaught_exception() {
    let jar_data = framed_jars(&[test_jar()]);
    let mut process = jvm_core::launch_classpath_main_native(
        shim_bundle(),
        &jar_data,
        "SystemExitProcessMain",
        &[],
        jvm_core::StdioMode::Ignore,
        jvm_core::StdioMode::Pipe,
        jvm_core::StdioMode::Pipe,
    )
    .expect("launch classpath main");

    let exit = pump_process_to_exit(&mut process, 4096, 64);
    let stdout = String::from_utf8(process.take_stdout()).unwrap();
    let stderr = String::from_utf8(process.take_stderr()).unwrap();

    assert!(stdout.is_empty());
    assert!(stderr.is_empty());
    assert_eq!(exit.exit_code, 7);
    assert_eq!(exit.uncaught_exception, None);
}

// ---------------------------------------------------------------------------
// Random / SecureRandom shim behavior and Collections.shuffle(Random)
// ---------------------------------------------------------------------------

#[test]
fn random_shims() {
    let result = run_jar_test(
        "RandomShimTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "true|true|true|[2, 4, 5, 1, 3]|true|true");
}

// ---------------------------------------------------------------------------
// Double.parseDouble / Float.parseFloat shim behavior
// ---------------------------------------------------------------------------

#[test]
fn parse_number_shims() {
    let result = run_jar_test(
        "ParseNumbersTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "3.5|2.25|true|true|true");
}

#[test]
fn stack_shim_api() {
    let result = run_jar_test(
        "StackShimTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "alpha|beta|beta|2|beta|false|alpha|true");
}

#[test]
fn floating_wrapper_instance_predicates() {
    let result = run_jar_test(
        "DoubleInstanceMethodsTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "true|true|true|true");
}

#[test]
fn objects_null_predicates() {
    let result = run_jar_test(
        "ObjectsPredicatesTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "true|false|false|true");
}

#[test]
fn integer_bit_intrinsics() {
    let result = run_jar_test(
        "IntegerBitIntrinsicsTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(
        result,
        "16|27|4|32|1|67305985|32|59|4|256|1|578437695752307201"
    );
}

// ---------------------------------------------------------------------------
// Stream.reduce(BinaryOperator) returning Optional
// ---------------------------------------------------------------------------

#[test]
fn stream_reduce_optional() {
    let result = run_jar_test(
        "StreamReduceTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "abc:false");
}

// ---------------------------------------------------------------------------
// Lambda SAM dispatch respects argument arity (overloaded interface methods)
// ---------------------------------------------------------------------------

#[test]
fn lambda_overload_arity() {
    let result = run_jar_test(
        "LambdaOverloadTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "HELLO!|HI?");
}

// ---------------------------------------------------------------------------
// Synchronized blocks (monitorenter / monitorexit)
// ---------------------------------------------------------------------------

#[test]
fn synchronized_blocks() {
    let result = run_jar_test(
        "SynchronizedTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "13");
}

#[test]
fn synchronized_null_monitor_throws_npe() {
    let result = run_jar_test(
        "SynchronizedNullTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "npe-ok");
}

// ---------------------------------------------------------------------------
// ClassLoader API: getSystemClassLoader, Class.forName, loadClass
// ---------------------------------------------------------------------------

#[test]
fn classloader_api() {
    let result = run_jar_test(
        "ClassLoaderTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "cl:ok|forName:ok|loadClass:ok");
}

#[test]
fn classloader_missing_class_throws_cnfe() {
    let result = run_jar_test(
        "ClassLoaderNegativeTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "ClassNotFoundException:com.example.NonExistentClass");
}

// ---------------------------------------------------------------------------
// Phase 0 loader identity regression targets
// ---------------------------------------------------------------------------

#[test]
fn define_class_duplicate_same_loader_throws_linkage_error() {
    let result = run_jar_test(
        "DefineClassDuplicateSameLoaderTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "LinkageError");
}

#[test]
fn define_class_explicit_name_mismatch_throws_no_class_def_found_error() {
    let result = run_jar_test(
        "DefineClassExplicitNameMismatchTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "NoClassDefFoundError");
}

#[test]
fn malformed_define_class_does_not_register_duplicate_identity() {
    let result = run_jar_test(
        "DefineClassMalformedDoesNotRegisterTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "ClassFormatError|ClassFormatError");
}

#[test]
fn same_binary_name_under_distinct_loaders_has_distinct_class_mirrors() {
    let result = run_jar_test(
        "LoaderDistinctClassMirrorTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "distinct");
}

#[test]
fn defined_class_reflection_metadata_uses_class_identity() {
    let result = run_jar_test(
        "DefinedClassReflectionMetadataTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(
        result,
        "public|fields=2|methods=2|ctors=1|annotations=0|declaring=same"
    );
}

#[test]
fn class_get_classloader_reflects_defining_loader_surface() {
    let result = run_jar_test(
        "ClassGetClassLoaderTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "primitive:null|custom:same");
}

#[test]
fn same_binary_name_under_distinct_loaders_isolates_static_state() {
    let result = run_jar_test(
        "LoaderDistinctStaticStateTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "isolated");
}

#[test]
fn caller_loader_context_changes_symbolic_class_resolution() {
    let result = run_jar_test(
        "CallerLoaderClassResolutionTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "left|right");
}

// ClassLoader.findLoadedClass never reports an array class (JDK 25
// `ClassLoader.checkName` rejects the name), though the VM records the
// loader that created it as an initiating loader (JVMS 5.3.3).
#[test]
fn find_loaded_class_does_not_report_array_classes() {
    let result = run_jar_test(
        "AnewArrayInitiatingLoaderTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "[Ljava.lang.String;|missing");
}

#[test]
fn loader_linkage_error_survives_symbolic_resolution() {
    let result = run_jar_test(
        "LoaderLinkageErrorPropagationTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "LinkageError");
}

#[test]
fn cp_cache_keeps_loader_distinct_member_owners_isolated() {
    let result = run_jar_test(
        "CpCacheOwnerIsolationTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "left-method|left-field|right-method|right-field");
}

#[test]
fn invokespecial_uses_resolved_declaring_owner_for_custom_loader_classes() {
    let result = run_jar_test(
        "InvokespecialResolvedOwnerTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "base");
}

#[test]
fn selection_prefers_subinterface_default_over_superclass_interface_default() {
    let result = run_jar_test("MemberSelectionTest", "superclassInterfaceOrder", "()Ljava/lang/String;");
    assert_eq!(result, "J");
}

#[test]
fn selection_does_not_run_reabstracted_default_method() {
    let result = run_jar_test("MemberSelectionTest", "reabstractedDefault", "()Ljava/lang/String;");
    assert_eq!(result, "java.lang.AbstractMethodError");
}

#[test]
fn selection_rejects_conflicting_default_methods() {
    let result = run_jar_test("MemberSelectionTest", "conflictingDefaults", "()Ljava/lang/String;");
    assert_eq!(result, "java.lang.IncompatibleClassChangeError");
}

#[test]
fn invokespecial_to_native_super_method_does_not_reselect_from_receiver() {
    let result = run_jar_test("MemberSelectionTest", "superCallToNative", "()Ljava/lang/String;");
    assert_eq!(result, "ok");
}

#[test]
fn invokeinterface_on_static_method_throws_icce() {
    let result = run_jar_test("MemberSelectionTest", "invokeinterfaceOnStatic", "()Ljava/lang/String;");
    assert_eq!(result, "java.lang.IncompatibleClassChangeError");
}

#[test]
fn invokespecial_on_static_method_throws_icce() {
    let result = run_jar_test("MemberSelectionTest", "invokespecialOnStatic", "()Ljava/lang/String;");
    assert_eq!(result, "java.lang.IncompatibleClassChangeError");
}

// JVMS 5.3.5: loading a class loads its superinterfaces; HotSpot (JDK 25)
// reports the missing one by its internal name.
#[test]
fn missing_superinterface_fails_class_loading() {
    let result = run_jar_test("MemberSelectionTest", "missingSuperinterface", "()Ljava/lang/String;");
    assert_eq!(result, "NoClassDefFoundError:phase4/MissingI");
}

#[test]
fn failed_symbolic_class_resolution_repeats_same_error_family() {
    let result = run_jar_test(
        "RepeatedResolutionFailureTest",
        "missingClass",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "NoClassDefFoundError");
}

#[test]
fn failed_symbolic_field_resolution_repeats_same_error_family() {
    let result = run_jar_test(
        "RepeatedResolutionFailureTest",
        "missingField",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "NoSuchFieldError");
}

#[test]
fn failed_symbolic_method_resolution_repeats_same_error_family() {
    let result = run_jar_test(
        "RepeatedResolutionFailureTest",
        "missingMethod",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "NoSuchMethodError");
}

#[test]
fn failed_symbolic_interface_method_resolution_repeats_same_error_family() {
    let result = run_jar_test(
        "RepeatedResolutionFailureTest",
        "missingInterfaceMethod",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "NoSuchMethodError");
}

#[test]
fn member_reference_kind_mismatch_throws_icce() {
    let result = run_jar_test(
        "MemberReferenceKindMismatchTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "IncompatibleClassChangeError|IncompatibleClassChangeError");
}

#[test]
fn field_access_kind_mismatch_throws_icce() {
    let result = run_jar_test(
        "MemberReferenceKindMismatchTest",
        "fieldAccessKindMismatch",
        "()Ljava/lang/String;",
    );
    assert_eq!(
        result,
        "IncompatibleClassChangeError|IncompatibleClassChangeError|IncompatibleClassChangeError|IncompatibleClassChangeError"
    );
}

#[test]
fn instance_field_resolution_uses_caller_loader() {
    let result = run_jar_test(
        "MemberReferenceKindMismatchTest",
        "instanceFieldResolutionUsesCallerLoader",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "none|IncompatibleClassChangeError");
}

#[test]
fn missing_instance_field_throws_no_such_field_error() {
    let result = run_jar_test(
        "MemberReferenceKindMismatchTest",
        "missingInstanceField",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "NoSuchFieldError");
}

#[test]
fn anewarray_preserves_array_component_descriptor() {
    let result = run_jar_test(
        "AnewArrayComponentDescriptorTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "[[[Ljava.lang.String;");
}

// ---------------------------------------------------------------------------
// JVMS §5.5: ExceptionInInitializerError when <clinit> throws
// ---------------------------------------------------------------------------

#[test]
fn clinit_exception_wrapped_in_eiie() {
    let result = run_jar_test(
        "ClinitExceptionTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "ExceptionInInitializerError");
}

// ---------------------------------------------------------------------------
// JVMS §5.4.3.3: AbstractMethodError does not fire for concrete implementations
// ---------------------------------------------------------------------------

#[test]
fn concrete_interface_method_no_abstract_method_error() {
    let result = run_jar_test(
        "AbstractMethodTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "hello");
}

// ---------------------------------------------------------------------------
// java.lang.ref queue bookkeeping
// ---------------------------------------------------------------------------

#[test]
fn reference_queue_basics() {
    let result = run_jar_test(
        "ReferenceQueueTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "ok");
}

// ---------------------------------------------------------------------------
// JVMS §5.5: erroneous-state — second access throws NoClassDefFoundError
// ---------------------------------------------------------------------------

#[test]
fn clinit_erroneous_state_throws_ncdfe_on_second_access() {
    let result = run_jar_test(
        "ClinitErroneousStateTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "EIIE,NCDFE");
}

#[test]
fn class_initialization_follows_jvms_5_5() {
    let result = run_jar_test("ClassInitSpecTest", "run", "()Ljava/lang/String;");
    // Same output as JDK 25 on the host.
    assert_eq!(
        result,
        "AssertionError,NoClassDefFoundError;\
         ExceptionInInitializerError(IllegalStateException),\
         NoClassDefFoundError:Could not initialize class ClassInitSpecTest$Sub;\
         WithDefault Impl"
    );
}

#[test]
fn static_fields_take_their_constant_values_before_clinit() {
    let result = run_jar_test("ConstantValueTest", "run", "()Ljava/lang/String;");
    // Same output as JDK 25 on the host.
    assert_eq!(result, "42,1099511627776,NaN,-0.0,\u{e9}t\u{e9},x,true,42");
}

#[test]
fn clinit_failure_after_static_read_during_init_throws_ncdfe() {
    // A getstatic that ran while <clinit> was in progress must not remember
    // the owner as initialized once that <clinit> fails.
    let result = run_jar_test(
        "ClinitReadDuringInitTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "EIIE,NCDFE");
}

// ---------------------------------------------------------------------------
// JVMS §5.4.3.4 / §6.5: interface method resolution and dispatch
// ---------------------------------------------------------------------------

#[test]
fn interface_default_method_dispatch() {
    let result = run_jar_test(
        "InterfaceDefaultMethodTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "I am Thing");
}

#[test]
fn interface_method_resolution_ignores_private_and_static_superinterface_methods() {
    let result = run_jar_test(
        "InterfaceMethodResolutionChoiceTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "ignored-static|ignored-private");
}

#[test]
fn reflection_includes_interface_default_methods() {
    let result = run_jar_test(
        "ReflectionInterfaceDefaultMethodTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "iface|true");
}

// ---------------------------------------------------------------------------
// Green threads: Thread.start() / Thread.join()
// ---------------------------------------------------------------------------

#[test]
fn thread_start_join_basic() {
    let result = run_jar_test(
        "ThreadBasicTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "ABC");
}

#[test]
fn lambda_is_an_instance_of_a_class_implementing_its_interface() {
    let result = run_jar_test("LambdaClassTest", "run", "()Ljava/lang/String;");
    // Same output as JDK 25 on the host.
    assert_eq!(
        result,
        "true,false,s,true;50;6,8,10,12,7;1099511627776/1.5/x;hi a,hi b,yo c,0;true,false"
    );
}

#[test]
fn custom_loader_class_is_known_by_class_id() {
    let result = run_jar_test("CustomLoaderClassIdentityTest", "run", "()Ljava/lang/String;");
    assert_eq!(
        result,
        "true,clinit,true,true,true,true:true:true:true:true:true,true:true:true:CNFE:CNFE"
    );
}

// JLS 12.4.2: reflection throws what initialization throws as it is; only the
// target's own exception is wrapped in InvocationTargetException.
#[test]
fn reflection_propagates_class_initialization_errors() {
    let result = run_jar_test("ReflectionInitFailureTest", "run", "()Ljava/lang/String;");
    assert_eq!(
        result,
        "ExceptionInInitializerError;NoClassDefFoundError;\
         ExceptionInInitializerError;NoClassDefFoundError;\
         ITE(UnsupportedOperationException);ITE(UnsupportedOperationException);\
         InstantiationException"
    );
}

#[test]
fn class_objects_model_primitive_and_array_kinds() {
    let result = run_jar_test("ClassKindReflectionTest", "run", "()Ljava/lang/String;");
    assert_eq!(
        result,
        "false,false,true,false,false,true,false,true,true,true,false,true,true,true,2,0,\
         true,true,true,true,true,[I,[[Ljava.lang.String;,void,CNFE,[I,[[Ljava.lang.String;,CNFE"
    );
}

#[test]
fn new_threads_inherit_the_context_class_loader() {
    let result = run_jar_test("ThreadContextClassLoaderTest", "run", "()Ljava/lang/String;");
    assert_eq!(result, "true,true,true,true,null,null");
}

#[test]
fn lambda_sites_link_to_their_own_hidden_classes() {
    let result = run_jar_test("LambdaLinkageTest", "run", "()Ljava/lang/String;");
    assert_eq!(result, "abother,true,true,true,true,CNFE,BootstrapMethodError");
}

// Expected values from JDK 25.
#[test]
fn each_invokedynamic_instruction_is_its_own_call_site() {
    let result = run_jar_test("CallSiteLinkageTest", "run", "()Ljava/lang/String;");
    assert_eq!(
        result,
        "14:Pair[a=1, b=q]:truetruefalsefalse:144:Mixed[f=NaN, d=-0.0, l=5, c=c, z=true, o=null]:truefalse:-666612081:Empty[]0:falsetruetrue3:2,55296:hit,long:f=1.0,d=1.0E10,n=null:java.lang.IndexOutOfBoundsException: Index 2 out of bounds for length 2:true"
    );
}

// Expected values from JDK 25.
#[test]
fn a_class_that_is_its_own_supertype_fails_with_class_circularity_error() {
    let result = run_jar_test("ClassCircularityTest", "run", "()Ljava/lang/String;");
    assert_eq!(
        result,
        "java.lang.ClassCircularityError: phase9/Self;java.lang.ClassCircularityError: phase9/SelfI;java.lang.ClassCircularityError: phase9/P;"
    );
}

// Expected values from JDK 25.
#[test]
fn null_passes_type_checks_without_resolving_the_class() {
    let result = run_jar_test("NullTypeCheckTest", "run", "()Ljava/lang/String;");
    assert_eq!(result, "false,null;java.lang.NoClassDefFoundError: phase11/Gone;false,null;");
}

// Expected values from JDK 25.
#[test]
fn a_field_that_hides_another_is_its_own() {
    let result = run_jar_test("HiddenFieldTest", "run", "()Ljava/lang/String;");
    assert_eq!(result, "11,2,base,derived,base,derived,base2,derived;1:a 2:b 3:c 4:d [k][1]true");
}

// Expected values from JDK 25.
#[test]
fn a_failed_resolution_keeps_failing() {
    let result = run_jar_test("ResolutionErrorTest", "run", "()Ljava/lang/String;");
    let ncdfe = "java.lang.NoClassDefFoundError: phase0/MissingDependency <- java.lang.ClassNotFoundException: phase0.MissingDependency";
    assert_eq!(result.lines().collect::<Vec<_>>(), [ncdfe, ncdfe, "phase0.MissingDependency", ncdfe, "found"]);
}

// Expected values from JDK 25.
#[test]
fn builtin_loaders_run_class_loader_delegation() {
    let result = run_jar_test("LoaderContractTest", "run", "()Ljava/lang/String;");
    assert_eq!(
        result,
        "jdk.internal.loader.ClassLoaders$AppClassLoader,jdk.internal.loader.ClassLoaders$PlatformClassLoader,null,true,true,\
         LoaderContractUnreferencedToo,CNFE NoSuchClassAnywhere,CNFE LoaderContractTest;main,main,5,false,true;\
         java.lang.LinkageError: loader failure <- java.lang.ClassNotFoundException: phase0.MissingDependency"
    );
}

// Expected values from JDK 25.
#[test]
fn bootstrap_method_failures_follow_jvms_5_4_3_6() {
    let result = run_jar_test("BootstrapFailureTest", "run", "()Ljava/lang/String;");
    let bme = "java.lang.BootstrapMethodError: bootstrap method initialization exception";
    let expected = [
        format!("{bme} <- java.lang.invoke.StringConcatException: Mismatched number of concat constants: recipe wants 0 constants, but only 1 are passed"),
        format!("{bme} <- null"),
        format!("{bme} <- java.lang.invoke.StringConcatException: The return type should be compatible with String, but it is int"),
        format!("{bme} <- null"),
        format!("{bme} <- java.lang.IllegalArgumentException: clone"),
        format!("{bme} <- null"),
        format!("{bme} <- java.lang.IllegalArgumentException: Illegal invocation type (Object)int"),
        format!("{bme} <- null"),
        "java.lang.NoClassDefFoundError: phase10/Missing <- java.lang.ClassNotFoundException: phase10.Missing".to_owned(),
        "java.lang.NoClassDefFoundError: phase10/Missing <- null".to_owned(),
    ];
    assert_eq!(result.lines().collect::<Vec<_>>(), expected);
}

// Expected values from JDK 25.
#[test]
fn platform_classes_are_the_bootstrap_loaders() {
    let result = run_jar_test("LoaderHierarchyTest", "run", "()Ljava/lang/String;");
    assert_eq!(result, "null,null,true,true,true,CNFE,CNFE,java.lang.Integer,LoaderHierarchyTest");
}

// Expected values from JDK 25.
#[test]
fn floating_point_text_follows_jdk_conversions() {
    let result = run_jar_test("FloatingPointTextTest", "run", "()Ljava/lang/String;");
    assert_eq!(
        result,
        "0.0 0 -0.0 -2147483648 1.0 1072693248 1.0E10 1644339295 1.0E-5 -1241018300 0.1 -1507852285 0.3333333333333333 1786773504 1.23456789125E8 354250548 1.0E7 1097011920 0.001 -308163663 4.9E-324 1 1.7976931348623157E308 -2146435072 NaN 2146959360 -Infinity -1048576 2.0E-323 4 9.007199254740992E15 1128267776 1.0 1065353216 1.0E-5 925353388 0.1 1036831949 3.4028235E38 2139095039 1.4E-45 1 1.6777216E7 1266679808 1.1754944E-38 8388608 1.5,1.5 -0.0,-0.0 Infinity,Infinity 3.0,3.0 2.5,2.5 NaN,NaN 0.0,0.0 4.9E-324,0.0 1.2345678901234568E29,1.2345679E29 For input string: \"abc\" 0x1.999999999999ap-4 1true 3.142|1.234568e+04|0.000123400"
    );
}

// Expected values from JDK 25 (Unicode 16.0).
#[test]
fn character_properties_follow_unicode_data() {
    let result = run_jar_test("UnicodeCharacterDataTest", "run", "()Ljava/lang/String;");
    assert_eq!(
        result,
        "24:-----33/33/-1/13 2:L--J-65/97/10/0 1:L--J-90/122/-1/0 9:-D--E53/53/5/3 12:--W--32/32/-1/12 2:L--J-201/233/-1/0 1:L--J-304/105/-1/0 3:L--J-452/454/-1/0 9:-D---1635/1635/3/6 13:--W--8232/8232/-1/12 5:L--J-12354/12354/-1/0 5:L--J-19968/19968/-1/0 1:L--J-65313/65345/10/0 1:L--J-119808/119808/-1/0 28:----E128512/128512/-1/13 5:L--J-131072/131072/-1/0 16:-----917505/917505/-1/9 18:-----983040/983040/-1/0 |true,true,false,true,true,true,true,2"
    );
}

// Expected values from JDK 25.
#[test]
fn nio_buffers_and_charset_coders_work_as_in_the_jdk() {
    let result = run_jar_test("NioCodingTest", "run", "()Ljava/lang/String;");
    assert_eq!(result, "16909060,true,134678021,8,807060504030201|16,-2,233,1.5,-0.25|4,c,2,2,6,X|3,5,llolo|true,false,ROBE,BUE,-1,2|[1, 2, 3, 4, -1, -1, -1, -1],ffffffff04030201,LITTLE_ENDIAN,[7, 8, 9],true,[1, 2, 1, 2, 3, 4, 7, 8],12,hi,false|world,5,o,true,or,abcde,495|6,3.0,1.1,REPORT=java.nio.charset.MalformedInputException: Input length = 1,REPLACE=61 fffd 62 fffd 63,IGNORE=61 62 63,false,true,java.nio.charset.UnmappableCharacterException: Input length = 1,é*!|true,2,UNDERFLOW,3042,OVERFLOW|3,63,61 fffd 62 fffd 63,41,[65, 0, -23, 0],[0, 0, 0, 65],[-23, 0, 0, 0],5a|UTF-8,ISO-8859-1,x-UTF-16LE-BOM,true,true,true,UTF-8,UCE,ICNE,true|UTF-8:11,61 e9 3042 d83d de00 7a|UTF-16:14,61 e9 3042 d83d de00 7a|UTF-16LE:12,61 e9 3042 d83d de00 7a|UTF-32:20,61 e9 3042 d83d de00 7a|CESU-8:13,61 e9 3042 d83d de00 7a|ISO-8859-1:5,61 e9 3f 3f 7a|3,xyz,java.nio.charset.UnmappableCharacterException");
}

// Expected values from JDK 25.
#[test]
fn strings_readers_and_writers_code_with_their_charset() {
    let result = run_jar_test("CharsetCodingTest", "run", "()Ljava/lang/String;");
    assert_eq!(result, "UTF-8=[97, -61, -87, -29, -127, -126, -16, -97, -104, -128]>61,e9,3042,d83d,de00 ISO-8859-1=[97, -23, 63, 63]>61,e9,3f,3f US-ASCII=[97, 63, 63, 63]>61,3f,3f,3f UTF-16=[-2, -1, 0, 97, 0, -23, 48, 66, -40, 61, -34, 0]>61,e9,3042,d83d,de00 UTF-16BE=[0, 97, 0, -23, 48, 66, -40, 61, -34, 0]>61,e9,3042,d83d,de00 UTF-16LE=[97, 0, -23, 0, 66, 48, 61, -40, 0, -34]>61,e9,3042,d83d,de00 |78,fffd,79,fffd|fffd,fffd|[63, 120]|4|sbsbuf|12353|true|SIOOBE|UEE|[-16, -97, -104, -128, -61, -87]|true|UTF8|UTF-16[-2, -1, 0, 97, 0, 98],aUTF-16b|true|e9,20,3042");
}

// Expected values from JDK 25.
#[test]
fn class_names_and_nesting_follow_inner_classes_attributes() {
    let result = run_jar_test("ClassNestingTest", "run", "()Ljava/lang/String;");
    assert_eq!(result, "ClassNestingTest;ClassNestingTest;ClassNestingTest;class ClassNestingTest;-;-;---- | Member;ClassNestingTest.Member;ClassNestingTest$Member;class ClassNestingTest$Member;ClassNestingTest;ClassNestingTest;M--- | Shape;ClassNestingTest.Shape;ClassNestingTest$Shape;interface ClassNestingTest$Shape;ClassNestingTest;ClassNestingTest;M--- | Local;null;ClassNestingTest$1Local;class ClassNestingTest$1Local;ClassNestingTest;-;-L-- | ;null;ClassNestingTest$1;class ClassNestingTest$1;ClassNestingTest;-;--A- | Member[][];ClassNestingTest.Member[][];ClassNestingTest$Member[][];class [[LClassNestingTest$Member;;-;-;---- | int;int;int;int;-;-;---- | int[];int[];int[];class [I;-;-;---- | ;null;ClassNestingTest$Color$1;class ClassNestingTest$Color$1;Color;-;--A- | null,g,RED,2,null,No enum constant ClassNestingTest.Color.BLUE,Name is null");
}

#[test]
fn pattern_switch_constant_and_enum_labels() {
    let result = run_jar_test("PatternSwitchLabelsTest", "run", "()Ljava/lang/String;");
    assert_eq!(result, "A,long,other,one,big,other,red,color,box,r,g");
}

#[test]
fn unresolvable_catch_type_fails_instead_of_skipping_the_handler() {
    let result = run_jar_test("CatchTypeResolutionTest", "run", "()Ljava/lang/String;");
    assert_eq!(result, "NoClassDefFoundError:phase6/MissingEx");
}

#[test]
fn pattern_switch_guard_resumes_after_its_case() {
    let result = run_jar_test("PatternSwitchGuardTest", "run", "()Ljava/lang/String;");
    assert_eq!(result, "long,short,big,int,null,other");
}

#[test]
fn clojure_default_imports_are_in_the_shim() {
    let result = run_jar_test("ClojureDefaultImportsTest", "run", "()Ljava/lang/String;");
    assert_eq!(result, "95");
}

#[test]
fn thread_lifecycle_dispatches_uncaught_exceptions() {
    let result = run_jar_test("ThreadLifecycleTest", "run", "()Ljava/lang/String;");
    // Same output as JDK 25 on the host.
    assert_eq!(
        result,
        "main<system;NEW,true,failing:own,TERMINATED,null;default:plain:group;true,false"
    );
}

#[test]
fn inheritable_thread_local_values_follow_the_creating_thread() {
    let result = run_jar_test(
        "InheritableThreadLocalTest",
        "run",
        "()Ljava/lang/String;",
    );
    // Same output as JDK 25 on the host.
    assert_eq!(
        result,
        "childValue@parent;child:A,null,init,null,2;\
         childValue@child;grandchild:C,3;\
         parent:B,P;\
         childValue@parent;childValue@parent;built:D;"
    );
}

#[test]
fn thread_get_stack_trace_shim() {
    let result = run_jar_test(
        "ThreadStackTraceShimTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "len=0");
}

#[test]
fn monitor_contention_two_threads() {
    let result = run_jar_test(
        "MonitorContentionTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "10");
}

#[test]
fn wait_notify_producer_consumer() {
    let result = run_jar_test(
        "WaitNotifyTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "produced:42,consumed:42");
}

#[test]
fn notify_all_wakes_multiple_waiters() {
    let result = run_jar_test(
        "NotifyAllTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "3");
}

#[test]
fn wait_without_lock_throws_imse() {
    let result = run_jar_test(
        "WaitWithoutLockTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "wait:IMSE,notify:IMSE,notifyAll:IMSE");
}

#[test]
fn reentrant_wait_restores_count() {
    let result = run_jar_test(
        "ReentrantWaitTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "ok");
}

// ---------------------------------------------------------------------------
// ACC_SYNCHRONIZED methods
// ---------------------------------------------------------------------------

#[test]
fn synchronized_methods() {
    let result = run_jar_test(
        "SynchronizedMethodTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "3,2,200,2");
}

// ---------------------------------------------------------------------------
// Compact source files (implicit classes)
// ---------------------------------------------------------------------------

#[test]
fn compact_source_file() {
    let result = run_jar_test(
        "CompactTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "ok");
}

/// A compact source file's main is an instance method of its implicit class,
/// and main(String[]) is chosen over main() (JEP 512).
#[test]
fn instance_main_of_compact_source_file() {
    let mut vm = jvm_core::interpreter::Vm::new();
    vm.load_boot_jar(shim_bundle()).expect("load the shim");
    vm.load_jar(test_jar()).expect("failed to load test JAR");
    vm.invoke_main_threaded("InstanceMainTest").expect("run main");
    let seen = vm
        .invoke_static_threaded("InstanceMainTest", "run", "()Ljava/lang/String;", vec![])
        .expect("read what main saw");
    assert_eq!(jvalue_to_string(&seen), "instance main, 0 arguments");
}

/// An instance main needs a constructor without parameters that the class itself declares.
#[test]
fn instance_main_without_own_constructor() {
    let mut vm = jvm_core::interpreter::Vm::new();
    vm.load_boot_jar(shim_bundle()).expect("load the shim");
    vm.load_jar(test_jar()).expect("failed to load test JAR");
    let err = vm.invoke_main_threaded("InstanceMainNoCtorTest").expect_err("no constructor to run main with");
    assert!(err.contains("non-private constructor with no parameters"), "{err}");
}

/// A private main is not a candidate (JLS 12.1.4).
#[test]
fn private_main_is_not_selected() {
    let mut vm = jvm_core::interpreter::Vm::new();
    vm.load_boot_jar(shim_bundle()).expect("load the shim");
    vm.load_jar(test_jar()).expect("failed to load test JAR");
    vm.invoke_main_threaded("PrivateMainTest").expect("run main");
    let seen = vm
        .invoke_static_threaded("PrivateMainTest", "run", "()Ljava/lang/String;", vec![])
        .expect("read what main saw");
    assert_eq!(jvalue_to_string(&seen), "main()");
}

// ---------------------------------------------------------------------------
// Lambda default method dispatch
// ---------------------------------------------------------------------------

#[test]
fn lambda_default_method() {
    let result = run_jar_test(
        "LambdaDefaultMethodTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "hello:default");
}

// ---------------------------------------------------------------------------
// java.net: URLEncoder, URLDecoder, URI
// ---------------------------------------------------------------------------

#[test]
fn net_test() {
    let result = run_jar_test(
        "NetTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "hello+world|hello world|example.com");
}

// Expected values from JDK 25.
#[test]
fn class_new_instance() {
    let result = run_jar_test("ClassNewInstanceTest", "run", "()Ljava/lang/String;");
    assert_eq!(
        result,
        "java.util.ArrayList|java.io.IOException: boom|java.lang.InstantiationException|java.lang.InstantiationException"
    );
}

// ---------------------------------------------------------------------------
// java.net.URL: parsing and URI.toURL() round-trip
// ---------------------------------------------------------------------------

#[test]
fn url_test() {
    let result = run_jar_test(
        "URLTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "https|example.com|8080|/path|q=1|frag|example.com");
}

// ---------------------------------------------------------------------------
// Matcher.matches(): already-anchored patterns and escaped \$ edge case
// ---------------------------------------------------------------------------

#[test]
fn matcher_test() {
    let result = run_jar_test(
        "MatcherTest",
        "run",
        "()Ljava/lang/String;",
    );
    // true|false|true|true|true|false|false
    // 1: ^foo$ matches "foo"
    // 2: ^foo$ does not match "foobar"
    // 3: email pattern matches "alice@example.com"
    // 4: ^foo\$ matches literal "foo$"
    // 5: non-anchored "foo" matches "foo" (full-string via wrapping)
    // 6: non-anchored "foo" does not match "foobar"
    // 7: alternation ^foo$|bar$ does NOT match "xxbar"
    assert_eq!(result, "true|false|true|true|true|false|false");
}

// ---------------------------------------------------------------------------
// Stream.filter().map().collect(Collectors.toList())
// ---------------------------------------------------------------------------

#[test]
fn stream_collect_filter_map() {
    let result = run_jar_test(
        "StreamCollectTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "APPLE,AVOCADO");
}

// ---------------------------------------------------------------------------
// Collectors.joining()
// ---------------------------------------------------------------------------

#[test]
fn stream_collectors_joining() {
    let result = run_jar_test(
        "StreamJoinTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "a-b-c");
}

// ---------------------------------------------------------------------------
// IntStream.range().filter().sum()
// ---------------------------------------------------------------------------

#[test]
fn int_stream_range_filter_sum() {
    let result = run_jar_test(
        "IntStreamTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "sum=30");
}

// ---------------------------------------------------------------------------
// TreeMap: natural ordering iteration
// ---------------------------------------------------------------------------

#[test]
fn tree_map_natural_ordering() {
    let result = run_jar_test(
        "TreeMapTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "apple=1,banana=2,cherry=3");
}

// ---------------------------------------------------------------------------
// TreeSet: sorted iteration
// ---------------------------------------------------------------------------

#[test]
fn tree_set_sorted_iteration() {
    let result = run_jar_test(
        "TreeSetTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "10,20,30");
}

// ---------------------------------------------------------------------------
// PriorityQueue: min-heap poll order
// ---------------------------------------------------------------------------

#[test]
fn priority_queue_poll_order() {
    let result = run_jar_test(
        "PriorityQueueTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "10,20,30");
}

// ---------------------------------------------------------------------------
// String.replace
// ---------------------------------------------------------------------------

#[test]
fn clojure_bootstrap_shims() {
    let result = run_jar_test("ClojureBootstrapShimsTest", "run", "()Ljava/lang/String;");
    assert_eq!(result, "eqIC|concat|regex|vparse|sysprop|tlocal|atomic|props|charset|replace|double|rwlock|file|bool");
}

#[test]
fn method_handle_shims() {
    let result = run_jar_test("MethodHandleShimTest", "run", "()Ljava/lang/String;");
    assert_eq!(result, "canAccess|()V|(I[Ljava/lang/Object;)Ljava/lang/String;|(Ljava/lang/Object;J)I|ab|y|cd");
}

#[test]
fn regex_capture_groups() {
    let result = run_jar_test("RegexGroupsTest", "run", "()Ljava/lang/String;");
    assert_eq!(result, "3|1.12.0|1|12|0");
}

#[test]
fn regex_find_escaped_parens() {
    let result = run_jar_test("RegexFindEscapedParensTest", "run", "()Ljava/lang/String;");
    assert_eq!(result, "true|Wrong number of args (0) passed to: :kw|false");
}

#[test]
fn regex_find_bmp_non_ascii_offsets() {
    let result = run_jar_test(
        "RegexFindBmpNonAsciiOffsetsTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "true|1|2|x");
}

#[test]
fn regex_find_cjk_offsets() {
    let result = run_jar_test(
        "RegexFindCjkOffsetsTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "true|2|4|\u{D55C}\u{4E2D}");
}

#[test]
fn regex_find_repeated_cjk_matches() {
    let result = run_jar_test(
        "RegexFindRepeatedCjkMatchesTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "1:2,3:4");
}

#[test]
fn regex_find_zero_length_cjk_boundaries() {
    let result = run_jar_test(
        "RegexFindZeroLengthCjkBoundariesTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "0:0,1:1,2:2");
}

#[test]
fn regex_find_emoji_offsets() {
    let result = run_jar_test(
        "RegexFindEmojiOffsetsTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, format!("true|1|3|{}", '\u{1F600}'));
}

#[test]
fn regex_find_empty_emoji_boundaries() {
    let result = run_jar_test(
        "RegexFindEmptyEmojiBoundariesTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "0:0,1:1,2:2");
}

#[test]
fn regex_surrogate_half_paths() {
    let result = run_jar_test(
        "RegexSurrogateHalfPathsTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "true|true|true|0|1|1|55357|false");
}

#[test]
fn regex_find_emoji_wildcard() {
    let result = run_jar_test(
        "RegexFindEmojiWildcardTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "true|0|2|2|55357|56832");
}

#[test]
fn string_replace_char() {
    let result = run_jar_test("StringReplaceTest", "run", "()Ljava/lang/String;");
    assert_eq!(result, "clojure.core_proxy__init");
}

// ---------------------------------------------------------------------------
// JAR loader: load classes from a JAR file
// ---------------------------------------------------------------------------

#[test]
fn load_jar_and_run() {
    let mut vm = jvm_core::interpreter::Vm::new();
    vm.load_boot_jar(shim_bundle()).expect("load the shim");
    let count = vm.load_jar(jar_loader_test_jar()).expect("load_jar failed");
    assert!(count > 0, "expected at least one class from JAR");
    let result = match vm.invoke_static_threaded(
        "JarTestEntry", "run", "()Ljava/lang/String;", vec![],
    ) {
        Ok(v) => match v {
            jvm_core::heap::JValue::Ref(Some(r)) => {
                r.borrow().as_java_string().unwrap_or_default().to_owned()
            }
            _ => format!("{v:?}"),
        },
        Err(e) => format!("ERROR: {e}"),
    };
    assert_eq!(result, "jar-ok");
}

#[test]
fn load_jar_resource() {
    use jvm_core::interpreter::LoaderId;
    let mut vm = jvm_core::interpreter::Vm::new();
    vm.load_boot_jar(shim_bundle()).expect("load the shim");
    vm.load_jar(jar_loader_test_jar()).expect("load_jar failed");
    // The class path's resources are the system loader's, not the bootstrap loader's.
    assert_eq!(vm.find_resources(LoaderId::SYSTEM, "resource.txt"), vec![0]);
    assert!(vm.find_resources(LoaderId::BOOTSTRAP, "resource.txt").is_empty());
    let data = vm.read_resource(LoaderId::SYSTEM, 0, "resource.txt")
        .expect("read_resource failed")
        .expect("resource.txt missing");
    let text = std::str::from_utf8(&data).unwrap().trim();
    assert_eq!(text, "hello from jar resource");
}

#[test]
fn shim_bundle_resources_are_the_bootstrap_loaders() {
    use jvm_core::interpreter::LoaderId;
    let mut vm = jvm_core::interpreter::Vm::new();
    vm.load_boot_jar(shim_bundle()).expect("load the shim");
    let name = "jdk/internal/icu/impl/data/icudt76b/nfc.nrm";
    assert_eq!(vm.find_resources(LoaderId::BOOTSTRAP, name), vec![0]);
    assert!(vm.find_resources(LoaderId::SYSTEM, name).is_empty());
    let data = vm.read_resource(LoaderId::BOOTSTRAP, 0, name)
        .expect("read_resource failed")
        .expect("resource missing");
    // An ICU data file names its data format at offset 12.
    assert_eq!(&data[12..16], b"Nrm2");
}

/// The JARs of resources that ResourceLookupTest reads after the test JAR
/// on the class path: both hold `resourcetest/greeting.txt` ("first",
/// "second"), the second also `resourcetest/second-only.txt`. Their entries
/// were last modified on 2024-09-05 at 19:03:32.
fn resource_lookup_class_path() -> [Vec<u8>; 2] {
    use std::io::Write;
    let jar = |entries: &[(&str, &str)]| {
        let mut jar = Vec::new();
        let mut writer = zip::ZipWriter::new(std::io::Cursor::new(&mut jar));
        let time = zip::DateTime::from_date_and_time(2024, 9, 5, 19, 3, 32).unwrap();
        for (name, text) in entries {
            writer.start_file(*name, zip::write::SimpleFileOptions::default().last_modified_time(time)).unwrap();
            writer.write_all(text.as_bytes()).unwrap();
        }
        writer.finish().unwrap();
        jar
    };
    [
        jar(&[("resourcetest/greeting.txt", "first\n")]),
        jar(&[("resourcetest/greeting.txt", "second\n"), ("resourcetest/second-only.txt", "second only\n")]),
    ]
}

fn run_resource_lookup_test(method: &str) -> String {
    let mut vm = jvm_core::interpreter::Vm::new();
    vm.load_boot_jar(shim_bundle()).expect("load the shim");
    vm.load_jar(test_jar()).expect("load the test JAR");
    for jar in resource_lookup_class_path() {
        vm.load_jar(&jar).expect("load a resource JAR");
    }
    match vm.invoke_static_threaded("ResourceLookupTest", method, "()Ljava/lang/String;", vec![]) {
        Ok(v) => jvalue_to_string(&v),
        Err(e) => format!("ERROR: {e}"),
    }
}

// Expected values from JDK 25, with the two resource JARs after the test
// classes on the class path.
#[test]
fn resource_lookup_through_class_loaders() {
    assert_eq!(
        run_resource_lookup_test("run"),
        "first|first|cafebabe|cafebabe|second only|first|first|[first, second]|1|2|null|0|true|\
         second only|first|1|12|12|second only|true|false|null|null|null|null|false|text/plain|image/png|2"
    );
}

// The JDK's URLs are jar: URLs of the JAR files and jrt: URLs of the
// runtime image, and its jar: connection reports the JAR file's time; the
// VM's are resource: URLs of the JARs it loaded, whose connection reports
// the entry's time. The other values are the JDK's.
#[test]
fn resource_urls_name_the_loader_and_the_jar() {
    assert_eq!(
        run_resource_lookup_test("urls"),
        "resource:/app/1/resourcetest/greeting.txt|resource:/app/2/resourcetest/greeting.txt|resource||\
         /app/1/resourcetest/greeting.txt|false|true|true|resource:/app/1/resourcetest/greeting.txt|true|\
         second only|FileNotFoundException|resource:/boot/0/java/lang/Object.class|1725563012000"
    );
}

#[test]
fn jar_to_bundle_roundtrip() {
    let bundle = jvm_core::jar_to_bundle_native(jar_loader_test_jar());
    assert!(!bundle.is_empty(), "jar_to_bundle returned empty");
    let result = jvm_core::run_static_native(
        shim_bundle(),
        &bundle,
        "JarTestEntry",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "jar-ok");
}

#[test]
fn launcher_process_pipe_roundtrip() {
    let jar_data = framed_jars(&[test_jar()]);
    let mut process = jvm_core::launch_classpath_main_native(
        shim_bundle(),
        &jar_data,
        "ProcessLauncherEchoMain",
        &["pipe".to_owned()],
        jvm_core::StdioMode::Pipe,
        jvm_core::StdioMode::Pipe,
        jvm_core::StdioMode::Pipe,
    )
    .expect("launch classpath main");

    let mut state = "running";
    for _ in 0..128 {
        match process.pump(64) {
            jvm_core::ProcessState::Running => {}
            jvm_core::ProcessState::WaitingForInput => {
                state = "waiting";
                break;
            }
            jvm_core::ProcessState::Exited => {
                state = "exited";
                break;
            }
        }
    }
    assert_eq!(state, "waiting", "process did not block on stdin");
    assert_eq!(String::from_utf8(process.take_stdout()).unwrap(), "pipe>");
    assert!(process.take_stderr().is_empty());

    process.write_stdin(b"abc!");

    state = "running";
    for _ in 0..128 {
        match process.pump(64) {
            jvm_core::ProcessState::Running | jvm_core::ProcessState::WaitingForInput => {}
            jvm_core::ProcessState::Exited => {
                state = "exited";
                break;
            }
        }
    }
    assert_eq!(state, "exited", "process did not exit after stdin payload");
    assert_eq!(String::from_utf8(process.take_stdout()).unwrap(), "abc");
    assert_eq!(String::from_utf8(process.take_stderr()).unwrap(), "bang");

    let exit = process.exit().expect("process exit");
    assert_eq!(exit.exit_code, 0);
    assert_eq!(exit.uncaught_exception, None);
}

/// The main class is initialized once the process runs, so its `<clinit>` can
/// read input written after launching.
#[test]
fn launcher_main_class_initializer_reads_stdin_written_after_launch() {
    let jar_data = framed_jars(&[test_jar()]);
    let mut process = jvm_core::launch_classpath_main_native(
        shim_bundle(),
        &jar_data,
        "ProcessLauncherClinitStdinMain",
        &[],
        jvm_core::StdioMode::Pipe,
        jvm_core::StdioMode::Pipe,
        jvm_core::StdioMode::Pipe,
    )
    .expect("launch classpath main");
    process.write_stdin(b"hello\n");

    let exit = pump_process_to_exit(&mut process, 128, 64);
    assert_eq!(exit.uncaught_exception, None);
    assert_eq!(String::from_utf8(process.take_stdout()).unwrap(), "first=hello");
}

#[test]
fn launcher_process_pipe_eof() {
    let jar_data = framed_jars(&[test_jar()]);
    let mut process = jvm_core::launch_classpath_main_native(
        shim_bundle(),
        &jar_data,
        "ProcessLauncherEchoMain",
        &["eof".to_owned()],
        jvm_core::StdioMode::Pipe,
        jvm_core::StdioMode::Pipe,
        jvm_core::StdioMode::Pipe,
    )
    .expect("launch classpath main");

    for _ in 0..128 {
        if matches!(process.pump(64), jvm_core::ProcessState::WaitingForInput) {
            break;
        }
    }
    assert_eq!(String::from_utf8(process.take_stdout()).unwrap(), "eof>");

    process.close_stdin();

    let mut exited = false;
    for _ in 0..128 {
        if matches!(process.pump(64), jvm_core::ProcessState::Exited) {
            exited = true;
            break;
        }
    }
    assert!(exited, "process did not exit after stdin EOF");
    assert_eq!(String::from_utf8(process.take_stdout()).unwrap(), "<eof>");
    assert!(process.take_stderr().is_empty());

    let exit = process.exit().expect("process exit");
    assert_eq!(exit.exit_code, 0);
    assert_eq!(exit.uncaught_exception, None);
}

#[test]
fn launcher_process_pipe_byte_writes() {
    let jar_data = framed_jars(&[test_jar()]);
    let mut process = jvm_core::launch_classpath_main_native(
        shim_bundle(),
        &jar_data,
        "ProcessLauncherEchoMain",
        &["bytes".to_owned()],
        jvm_core::StdioMode::Ignore,
        jvm_core::StdioMode::Pipe,
        jvm_core::StdioMode::Pipe,
    )
    .expect("launch classpath main");

    let mut exited = false;
    for _ in 0..128 {
        if matches!(process.pump(64), jvm_core::ProcessState::Exited) {
            exited = true;
            break;
        }
    }
    assert!(exited, "process did not exit after raw byte writes");
    assert_eq!(String::from_utf8(process.take_stdout()).unwrap(), "ABC");
    assert_eq!(String::from_utf8(process.take_stderr()).unwrap(), "DEF");

    let exit = process.exit().expect("process exit");
    assert_eq!(exit.exit_code, 0);
    assert_eq!(exit.uncaught_exception, None);
}

#[test]
fn launcher_process_pipe_close_system_streams() {
    let jar_data = framed_jars(&[test_jar()]);
    let mut process = jvm_core::launch_classpath_main_native(
        shim_bundle(),
        &jar_data,
        "ProcessLauncherEchoMain",
        &["close".to_owned()],
        jvm_core::StdioMode::Ignore,
        jvm_core::StdioMode::Pipe,
        jvm_core::StdioMode::Pipe,
    )
    .expect("launch classpath main");

    let mut exited = false;
    for _ in 0..128 {
        if matches!(process.pump(64), jvm_core::ProcessState::Exited) {
            exited = true;
            break;
        }
    }
    assert!(exited, "process did not exit after closing system streams");
    assert_eq!(String::from_utf8(process.take_stdout()).unwrap(), "A");
    assert_eq!(String::from_utf8(process.take_stderr()).unwrap(), "B");

    let exit = process.exit().expect("process exit");
    assert_eq!(exit.exit_code, 0);
    assert_eq!(exit.uncaught_exception, None);
}

#[test]
fn launcher_process_pipe_write_after_close_is_ignored() {
    let jar_data = framed_jars(&[test_jar()]);
    let mut process = jvm_core::launch_classpath_main_native(
        shim_bundle(),
        &jar_data,
        "ProcessLauncherEchoMain",
        &["write-after-close".to_owned()],
        jvm_core::StdioMode::Ignore,
        jvm_core::StdioMode::Pipe,
        jvm_core::StdioMode::Pipe,
    )
    .expect("launch classpath main");

    let mut exited = false;
    for _ in 0..128 {
        if matches!(process.pump(64), jvm_core::ProcessState::Exited) {
            exited = true;
            break;
        }
    }
    assert!(exited, "process did not exit after writing to closed system streams");
    assert_eq!(String::from_utf8(process.take_stdout()).unwrap(), "A");
    assert_eq!(String::from_utf8(process.take_stderr()).unwrap(), "B");

    let exit = process.exit().expect("process exit");
    assert_eq!(exit.exit_code, 0);
    assert_eq!(exit.uncaught_exception, None);
}

#[test]
fn launcher_process_rejects_invalid_classpath_jar() {
    let jar_data = framed_jars(&[b"not-a-jar"]);
    let err = match jvm_core::launch_classpath_main_native(
        shim_bundle(),
        &jar_data,
        "ProcessLauncherEchoMain",
        &[],
        jvm_core::StdioMode::Pipe,
        jvm_core::StdioMode::Pipe,
        jvm_core::StdioMode::Pipe,
    ) {
        Ok(_) => panic!("launch should fail for invalid classpath jar"),
        Err(err) => err,
    };
    assert!(
        err.contains("launchClasspathMain failed during classpath load: Failed to load classpath JAR #0"),
        "unexpected error: {err}"
    );
}

#[test]
fn printstream_non_marker_still_uses_underlying_stream() {
    let result = run_jar_test("PrintStreamNonMarkerTest", "run", "()Ljava/lang/String;");
    assert_eq!(result, "AB\\n|true");
}

// ---------------------------------------------------------------------------
// Boolean.TYPE — triggers Class.getPrimitiveClass native stub
// ---------------------------------------------------------------------------

#[test]
fn boolean_type() {
    let result = run_jar_test(
        "BooleanTypeTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "boolean");
}

// ---------------------------------------------------------------------------
// IO.println — verifies PrintStream native bridge does not silently fail
// ---------------------------------------------------------------------------

#[test]
fn io_println() {
    let result = run_jar_test(
        "IOPrintlnTest",
        "run",
        "()Ljava/lang/String;",
    );
    assert_eq!(result, "ok");
}

// Expected values from JDK 25.
#[test]
fn string_builder_code_points_pair_surrogates() {
    let result = run_jar_test("StringBuilderCodePointTest", "run", "()Ljava/lang/String;");
    let line = "at0=61 before0!StringIndexOutOfBoundsException at1=1d15e before1=61 \
                at2=dd5e before2=d834 at3=62 before3=1d15e at4!StringIndexOutOfBoundsException \
                before4=62 count=3 offset+2=3 offset-1=1 offset5!IndexOutOfBoundsException";
    assert_eq!(result, format!("builder: {line}\nbuffer: {line}\n"));
}

// ---------------------------------------------------------------------------
// java.text.Normalizer — ICU normalization data read as bootstrap resources
// ---------------------------------------------------------------------------

// Expected values from JDK 25.
#[test]
fn normalizer_composes_and_decomposes() {
    let result = run_jar_test("NormalizerTest", "run", "()Ljava/lang/String;");
    assert_eq!(
        result,
        "65 301: NFD=65 301+ NFC=e9- NFKD=65 301+ NFKC=e9-\n\
         e9: NFD=65 301- NFC=e9+ NFKD=65 301- NFKC=e9+\n\
         1e9b 323: NFD=17f 323 307- NFC=1e9b 323+ NFKD=73 323 307- NFKC=1e69-\n\
         ac00: NFD=1100 1161- NFC=ac00+ NFKD=1100 1161- NFKC=ac00+\n\
         1100 1161 11a8: NFD=1100 1161 11a8+ NFC=ac01- NFKD=1100 1161 11a8+ NFKC=ac01-\n\
         d55c ae00: NFD=1112 1161 11ab 1100 1173 11af- NFC=d55c ae00+ NFKD=1112 1161 11ab 1100 1173 11af- NFKC=d55c ae00+\n\
         fb01: NFD=fb01+ NFC=fb01+ NFKD=66 69- NFKC=66 69-\n\
         ff21 ff11: NFD=ff21 ff11+ NFC=ff21 ff11+ NFKD=41 31- NFKC=41 31-\n\
         2460: NFD=2460+ NFC=2460+ NFKD=31- NFKC=31-\n\
         1d15e: NFD=1d157 1d165- NFC=1d157 1d165- NFKD=1d157 1d165- NFKC=1d157 1d165-\n"
    );
}

// Expected values from JDK 25.
#[test]
fn object_clone_copies_only_cloneable_instances() {
    let result = run_jar_test("ObjectCloneTest", "run", "()Ljava/lang/String;");
    assert_eq!(
        result,
        "1,5,2,true {a=b}{a=b, c=d} 19 java.lang.CloneNotSupportedException: ObjectCloneTest$Plain"
    );
}

// Expected values from JDK 25 (java --limit-modules java.base, en_US, UTC).
#[test]
fn text_formats_and_calendar_use_locale_data() {
    let result = run_jar_test("TextFormatTest", "run", "()Ljava/lang/String;");
    assert_eq!(
        result,
        concat!(
            "1,234,567.891|-0|2,4,-2|26%|1234.5|-42\n",
            "1,234.50|0.12|0.13|1.235E5|(03.14)|12,345,678,901,234,567,890.123|#,##0.00|1M,25 thousand\n",
            "no files,one file,{0,number,integer} files|Cart has 1,234 items, 50% done on September 9, 2001 at 1:46\u{202f}AM|There are 3 files.\n",
            "Sun, 9 Sep 2001 01:46:40 +0000|1000000000000|2001-09-09T01:46:40.000Z AD Sunday September AM 01 1 1|946598400000|September 9, 2001|Sep 9, 2001, 1:46\u{202f}AM\n",
            "Mon,June,AM/PM,BC/AD\n",
            "7,51,353,1,1797717930000 2027-2-19 6 29 2027-12-31 1,1 UTC\n",
            "2026-12-19 22:05:30|December 19, 2026|Saturday Sat Dec|10:05 PM|UTC|Sun Sep 09 01:46:40 UTC 2001|1,234,567.89 -003.142 1.230000e-04 +42",
        )
    );
}

// Expected values from JDK 25 (java --limit-modules java.base, en_US, UTC).
#[test]
fn date_time_formatter_formats_and_parses_with_locale_data() {
    let result = run_jar_test("DateTimeFormatTest", "run", "()Ljava/lang/String;");
    assert_eq!(
        result,
        concat!(
            "2026-12-19|2026-12-19T22:05:30.123|2026-12-19T22:05:30.123+09:00|2026-12-19T13:05:30.123Z|2026-W51-6|2026-353|20261219\n",
            "2026-12-19T10:15:30|2026-12-19T01:15:30Z|1797642930500\n",
            "Saturday, December 19, 2026 10:05 PM|Sat, 19 Dec 2026|AD 2026 Q4 4th quarter December|Anno Domini 2026-12-19T22:05:30.123 +09:00\n",
            "2026-12-19T22:05|2026-12-19|07:45|2026-03-01\n",
            "Text 'Funday, December 19, 2026 10:05 PM' could not be parsed at index 0|0\n",
            "Sat, 19 Dec 2026 22:05:30 GMT|Sat, 19 Dec 2026 22:05:30 +0900|2008-06-03T11:05:30Z\n",
            "Saturday, December 19, 2026|December 19, 2026|Dec 19, 2026|12/19/26|10:05\u{202f}PM|Dec 19, 2026, 10:05:30\u{202f}PM\n",
            "May,Wednesday May,Wed M,W September\n",
            "MONDAY,4,51,51,53,2026,6 SUNDAY,1,51,51,1,2027,7 2027-W01-6\n",
            "2026-12-31 2026-12-07 2026-12-25 2026-12-19 2026-12-08 2026-12-27 2027-01-01 12\n",
            "Japanese Reiwa 8-12-19|Reiwa 8-12-19|December 19, 8 Reiwa\n",
            "2026-12-19T22:05:30Z|1797717930000|2001-09-09T01:46:40Z|2026-12-19 353 Saturday|22:05:30.123 pm",
        )
    );
}

// Expected values from JDK 25 (java --limit-modules java.base, en_US, UTC).
#[test]
fn region_zones_read_the_time_zone_database() {
    let result = run_jar_test("ZoneRulesTest", "run", "()Ljava/lang/String;");
    assert_eq!(
        result,
        concat!(
            "Europe/Paris +01:00 +02:00 true +01:00 Transition[Gap at 2026-03-29T02:00+01:00 to +02:00] Transition[Overlap at 2026-10-25T03:00+02:00 to +01:00]\n",
            "America/New_York -05:00 -04:00 true -05:00 Transition[Gap at 2026-03-08T02:00-05:00 to -04:00] Transition[Overlap at 2026-11-01T02:00-04:00 to -05:00]\n",
            "2026-03-08T03:30-04:00[America/New_York]|2026-11-01T01:30-04:00[America/New_York]|2026-11-01T01:30-05:00[America/New_York]|2026-11-01T01:30-05:00[America/New_York]|2026-07-15T21:00+09:00[Asia/Tokyo]|2026-12-19T21:00+11:00[Australia/Sydney]\n",
            "604 true true false 28 America/Panama Asia/Tokyo US/Pacific UTC\n",
            "ZoneRulesException: Unknown time-zone ID: Mars/Olympus\n",
            "2026-07-04 09:30 EDT|Eastern Daylight Time|America/New_York|GMT-4|GMT-04:00|2026-01-04 09:30 CET|Central European Standard Time|Europe/Paris|GMT+1|GMT+01:00\n",
            "2026-07-04T09:30-07:00[America/Los_Angeles]|2026-07-04T09:30+02:00[Europe/Paris]|2026-07-04T09:30+05:30[Asia/Kolkata]|2026-07-04T09:30+05:45|Sat, 4 Jul 2026 09:30:00 -0400\n",
            "America/Los_Angeles -28800000 -25200000 -28800000 true false true 3600000 America/Los_Angeles Pacific Standard Time PDT\n",
            "632 true 13 GMT GMT+05:30 GMT-03:00 Europe/Berlin UTC true -1487087254\n",
            "21 32400000|2026-07-15 14:00 CEST Central European Summer Time +0200|2026-01-15 13:00 CET Central European Standard Time +0100",
        )
    );
}

// Expected values from JDK 25.
#[test]
fn data_streams_round_trip_every_type_and_modified_utf8() {
    let result = run_jar_test("DataStreamTest", "run", "()Ljava/lang/String;");
    assert_eq!(
        result,
        concat!(
            "65 65\n",
            "01fecfc7304289abcdef0123456789abcdef4050000081a56e1fc2f8f3597fc00000000000054153434949000e61c080c3a9e38182eda0bdedb880414200e9007a\n",
            "fe1b7015 true\n",
            "true -2 -12345 12354 89abcdef 123456789abcdef 3.25 -1.0E-300 NaN\n",
            "[] ASCII 6 true 128512 AB \u{e9}z 0\n",
            "EOFException\n",
            "255 65277 1 23 hi\n",
            "UTFDataFormatException: malformed input around byte 2\n",
            "EOFException\n",
            "UTFDataFormatException: encoded string (\u{3042}\u{3042}\u{3042}\u{3042}\u{3042}\u{3042}\u{3042}\u{3042}...\u{3042}\u{3042}\u{3042}\u{3042}\u{3042}\u{3042}\u{3042}\u{3042}) too long: 65538 bytes",
        )
    );
}

// Expected values from JDK 25.
#[test]
fn copy_on_write_list_and_reversed_views() {
    let result = run_jar_test("CopyOnWriteTest", "run", "()Ljava/lang/String;");
    assert_eq!(
        result,
        concat!(
            "[a, c, d, e] abc [z, c, d, e] [e, d, c, a] [e, d, c, a] [c, d] 2\n",
            "[0, 1, 2, 3, 4, 8, 9] [9, 8, 4, 3, 2, 1, 0] [9, 8, 4, 3, 2, 1, 0] [3, 2, 1] [3, 2, 1] {2=y, 1=x}\n",
            "true false true 2",
        )
    );
}

// Expected values from JDK 25 (java --limit-modules java.base, en_US, UTC).
#[test]
fn hijrah_chronology_reads_its_configuration_resource() {
    let result = run_jar_test("HijrahDateTest", "run", "()Ljava/lang/String;");
    assert_eq!(
        result,
        "Hijrah-umalqura AH 1448-07-10|30|355|187|2026-02-18|Hijrah-umalqura islamic-umalqura|1300 - 1600|Hijrah-umalqura AH 1448-10-10|AH 1448 Rajab 10"
    );
}

// Expected values from JDK 25 (java --limit-modules java.base, en_US, UTC).
#[test]
fn currency_reads_the_iso_4217_table_and_formats() {
    let result = run_jar_test("CurrencyTest", "run", "()Ljava/lang/String;");
    assert_eq!(
        result,
        concat!(
            "USD $ 2 840 840 US Dollar\n",
            "JPY \u{a5} 0 392 392 Japanese Yen\n",
            "EUR \u{20ac} 2 978 978 Euro\n",
            "BHD BHD 3 48 048 Bahraini Dinar\n",
            "XAU XAU -1 959 959 Gold\n",
            "USD JPY EUR \u{a3} JP\u{a5} true 233 true\n",
            "IllegalArgumentException: The input currency code: \"ABC\" is not a valid ISO 4217 code\n",
            "$1,234.50|-$0.12|JP\u{a5}\u{a0}1,234|\u{20ac}\u{a0}1,234.50|USD 2\n",
            "USD $ USD .",
        )
    );
}

/// Each method returns an object that refers to a cycle, objects of a class
/// that refer to each other, which reference counting alone never frees.
/// Once the test lets go of the object, a collection frees them.
#[test]
fn cycles_are_freed_once_nothing_refers_to_them() {
    use jvm_core::heap::{JRef, JValue, NativePayload};
    use std::rc::{Rc, Weak};

    /// The objects of class `class_name` that `object` refers to, directly or not, itself included.
    fn reachable(object: &JRef, class_name: &str) -> Vec<Weak<std::cell::RefCell<jvm_core::heap::JObject>>> {
        let mut seen = std::collections::HashSet::new();
        let mut pending = vec![Rc::clone(object)];
        let mut found = Vec::new();
        while let Some(o) = pending.pop() {
            if !seen.insert(Rc::as_ptr(&o)) {
                continue;
            }
            let b = o.borrow();
            if b.class_name == class_name {
                found.push(Rc::downgrade(&o));
            }
            let elements = match &b.native {
                NativePayload::Array(elements) => elements.as_slice(),
                _ => &[],
            };
            for value in b.fields.values().chain(elements) {
                if let JValue::Ref(Some(r)) = value {
                    pending.push(Rc::clone(r));
                }
            }
        }
        found
    }

    let mut vm = jvm_core::interpreter::Vm::new();
    vm.load_boot_jar(shim_bundle()).expect("load the shim");
    vm.load_jar(test_jar()).expect("failed to load test JAR");
    for (method, cycle) in [
        ("throwable", "java/lang/IllegalStateException"),
        ("linkedList", "java/util/LinkedList$Node"),
        ("treeMap", "java/util/TreeMap$Entry"),
        ("parameters", "java/lang/reflect/Parameter"),
        ("genericInfo", "sun/reflect/generics/repository/MethodRepository"),
    ] {
        let returned = vm
            .invoke_static_threaded("CycleReleaseTest", method, "()Ljava/lang/Object;", vec![])
            .unwrap_or_else(|e| panic!("{method}: {e}"));
        let JValue::Ref(Some(object)) = returned else {
            panic!("{method} returned {returned:?}");
        };
        let objects = reachable(&object, cycle);
        assert!(!objects.is_empty(), "{method}: refers to no {cycle}");
        drop(object);
        assert!(objects.iter().all(|w| w.upgrade().is_some()), "{method}: the objects of {cycle} refer to each other");
        jvm_core::heap::collect_cycles();
        assert!(objects.iter().all(|w| w.upgrade().is_none()), "{method}: a collection frees them");
    }
}

fn cycle_release_vm() -> jvm_core::interpreter::Vm {
    let mut vm = jvm_core::interpreter::Vm::new();
    vm.load_boot_jar(shim_bundle()).expect("load the shim");
    vm.load_jar(test_jar()).expect("failed to load test JAR");
    vm
}

/// A caught exception, which refers to itself, from `vm`.
fn self_referring_exception(vm: &mut jvm_core::interpreter::Vm) -> jvm_core::heap::JRef {
    match vm.invoke_static_threaded("CycleReleaseTest", "throwable", "()Ljava/lang/Object;", vec![]) {
        Ok(jvm_core::heap::JValue::Ref(Some(exception))) => exception,
        other => panic!("throwable returned {other:?}"),
    }
}

/// An object a VM handed out lives as long as something refers to it, after
/// the VM is dropped too, and once released, a collection frees it.
#[test]
fn objects_outliving_their_vm_are_freed_once_released() {
    let mut vm = cycle_release_vm();
    let exception = self_referring_exception(&mut vm);
    drop(vm);
    assert!(exception.borrow().fields.contains_key("cause"), "dropping the VM leaves the exception as it was");
    let weak = std::rc::Rc::downgrade(&exception);
    drop(exception);
    jvm_core::heap::collect_cycles();
    assert!(weak.upgrade().is_none());
}

/// The VMs of a thread share its collector: dropping one frees the cycles it
/// left, and leaves the objects of another, live or not, to that one.
#[test]
fn vms_on_one_thread_share_the_collector() {
    let (mut first, mut second) = (cycle_release_vm(), cycle_release_vm());
    let from_first = std::rc::Rc::downgrade(&self_referring_exception(&mut first));
    let kept = self_referring_exception(&mut second);
    drop(first);
    assert!(from_first.upgrade().is_none(), "dropping a VM frees its cycles");
    assert!(kept.borrow().fields.contains_key("cause"), "another VM's live object keeps its references");
    let from_second = std::rc::Rc::downgrade(&self_referring_exception(&mut second));
    assert!(matches!(
        second.invoke_static_threaded("CycleReleaseTest", "linkedList", "()Ljava/lang/Object;", vec![]),
        Ok(jvm_core::heap::JValue::Ref(Some(_)))
    ));
    drop(second);
    assert!(from_second.upgrade().is_none());
}

/// A VM held in thread-local storage, and a cycle it keeps: whether a
/// collection freed the cycle once the VM was dropped.
struct HeldVm {
    vm: Option<jvm_core::interpreter::Vm>,
    left: std::rc::Weak<std::cell::RefCell<jvm_core::heap::JObject>>,
}

static LEFT_CYCLE_FREED: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);

impl Drop for HeldVm {
    fn drop(&mut self) {
        drop(self.vm.take());
        LEFT_CYCLE_FREED.store(self.left.upgrade().is_none(), std::sync::atomic::Ordering::SeqCst);
    }
}

thread_local! {
    static HELD: std::cell::RefCell<Option<HeldVm>> = const { std::cell::RefCell::new(None) };
}

/// A VM held in thread-local storage that the thread drops after the
/// collector's own: the thread ends normally, and the VM's handle on the
/// tracked objects frees the cycles it kept as it is dropped, after the
/// thread's last collection.
#[test]
fn a_vm_in_thread_local_storage_ends_with_its_thread() {
    std::thread::spawn(|| {
        // Initialized before the collector's storage, which a thread drops
        // in the reverse order of initialization, this is dropped after it.
        HELD.with(|_| {});
        let mut vm = cycle_release_vm();
        // A cycle the VM keeps, in a static field, until it is dropped.
        let left = match vm.invoke_static_threaded("CycleReleaseTest", "kept", "()Ljava/lang/Object;", vec![]) {
            Ok(jvm_core::heap::JValue::Ref(Some(exception))) => std::rc::Rc::downgrade(&exception),
            other => panic!("kept returned {other:?}"),
        };
        HELD.with(|held| *held.borrow_mut() = Some(HeldVm { vm: Some(vm), left }));
    })
    .join()
    .expect("the thread ends normally");
    assert!(LEFT_CYCLE_FREED.load(std::sync::atomic::Ordering::SeqCst), "dropping the VM freed the cycle it kept");
}
