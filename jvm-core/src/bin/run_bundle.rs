use std::env;
use std::fs;

fn main() {
    let args: Vec<String> = env::args().collect();
    if args.len() < 5 {
        eprintln!("usage: run_bundle <shim_bundle> <bundle_or_jar>... <main_class> <method> <descriptor>");
        eprintln!("  The shim bundle is a JAR of the bootstrap loader's classes and resources.");
        eprintln!("  Files ending in .jar are loaded via the JAR loader.");
        eprintln!("  All other files are treated as flat bundle format.");
        std::process::exit(2);
    }
    // The shim bundle first, then the class path; the last 3 args are class, method, descriptor.
    let shim = fs::read(&args[1]).unwrap_or_else(|e| {
        eprintln!("failed to read {}: {}", args[1], e);
        std::process::exit(2);
    });
    let input_files = &args[2..args.len() - 3];
    let main_class = &args[args.len() - 3];
    let method = &args[args.len() - 2];
    let descriptor = &args[args.len() - 1];

    let mut vm = jvm_core::interpreter::Vm::new();
    if let Err(e) = vm.load_boot_jar(&shim) {
        eprintln!("failed to load the shim bundle {}: {}", args[1], e);
        std::process::exit(2);
    }

    for path in input_files {
        let data = fs::read(path).unwrap_or_else(|e| {
            eprintln!("failed to read {}: {}", path, e);
            std::process::exit(2);
        });
        if path.ends_with(".jar") {
            match vm.load_jar(&data) {
                Ok(count) => eprintln!("Loaded JAR {}: {} classes", path, count),
                Err(e) => {
                    eprintln!("failed to load JAR {}: {}", path, e);
                    std::process::exit(2);
                }
            }
        } else {
            jvm_core::load_bundle(&mut vm, &data);
        }
    }

    let result = vm.invoke_static_threaded(main_class, method, descriptor, vec![]);
    vm.flush_printstreams();
    match result {
        Ok(v) => {
            let s = match &v {
                jvm_core::heap::JValue::Ref(Some(r)) => {
                    let is_str = matches!(r.borrow().native, jvm_core::heap::NativePayload::JavaString(_));
                    if is_str {
                        r.borrow().java_string_to_string_lossy().unwrap_or_default()
                    } else {
                        let cn = r.borrow().class_name.clone();
                        match vm.invoke_virtual(r.clone(), &cn, "toString", "()Ljava/lang/String;", vec![]) {
                            Ok(jvm_core::heap::JValue::Ref(Some(s))) => {
                                s.borrow()
                                    .java_string_to_string_lossy()
                                    .unwrap_or_default()
                            }
                            _ => format!("{}@obj", cn),
                        }
                    }
                }
                jvm_core::heap::JValue::Void => "void".to_owned(),
                jvm_core::heap::JValue::Int(i) => i.to_string(),
                jvm_core::heap::JValue::Long(l) => l.to_string(),
                jvm_core::heap::JValue::Float(f) => f.to_string(),
                jvm_core::heap::JValue::Double(d) => d.to_string(),
                jvm_core::heap::JValue::Ref(None) => "null".to_owned(),
                _ => format!("{:?}", v),
            };
            println!("{s}");
        }
        Err(e) => {
            eprintln!("ERROR: {e}");
            std::process::exit(1);
        }
    }
}
