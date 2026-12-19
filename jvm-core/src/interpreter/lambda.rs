//! `LambdaMetafactory` (`metafactory` and `altMetafactory`): for each call
//! site, define a class that implements the functional interface, as
//! `InnerClassLambdaMetafactory` does in JDK 25. The class keeps the captured
//! arguments in fields, and its interface method converts its arguments,
//! invokes the implementation method and converts the result. A lambda is
//! then an ordinary object: `checkcast`, `instanceof`, `getClass()` and
//! default methods need nothing from the VM beyond what any class gets.
//!
//! The class is a hidden class, as in JDK 25: it has its own identity and no
//! loader finds it by its name. Each call site spins its own class.

use crate::class_file::{ConstantPoolEntry, ConstantPoolRefs};
use crate::class_writer::{class_of, slots, split_method_type, ClassWriter, Code, CodeBuilder};

use super::Vm;
use super::call_site::{BootstrapCall, CallSite};

const ACC_PUBLIC: u16 = 0x0001;
const ACC_PRIVATE: u16 = 0x0002;
const ACC_STATIC: u16 = 0x0008;
const ACC_FINAL: u16 = 0x0010;
const ACC_SUPER: u16 = 0x0020;
const ACC_BRIDGE: u16 = 0x0040;
const ACC_SYNTHETIC: u16 = 0x1000;

const REF_INVOKE_VIRTUAL: u8 = 5;
const REF_INVOKE_STATIC: u8 = 6;
const REF_INVOKE_SPECIAL: u8 = 7;
const REF_NEW_INVOKE_SPECIAL: u8 = 8;
const REF_INVOKE_INTERFACE: u8 = 9;

const FLAG_SERIALIZABLE: i32 = 1 << 0;
const FLAG_MARKERS: i32 = 1 << 1;
const FLAG_BRIDGES: i32 = 1 << 2;

/// What a `LambdaMetafactory` call site asks for (JDK 25 `LambdaMetafactory`).
struct LambdaSpec {
    /// The class defining the call site.
    caller: String,
    /// `interfaceMethodName`, the name of the method to implement.
    method_name: String,
    /// `factoryType`: the captured arguments, returning the interface.
    factory_type: String,
    /// `interfaceMethodType`, the erased type of the method to implement.
    interface_method_type: String,
    /// `dynamicMethodType`, the type the method is instantiated with.
    dynamic_method_type: String,
    impl_kind: u8,
    impl_class: String,
    impl_name: String,
    impl_type: String,
    impl_is_interface: bool,
    /// `altMetafactory` marker interfaces, `Serializable` included when asked for.
    marker_interfaces: Vec<String>,
    /// `altMetafactory` bridge method types.
    bridges: Vec<String>,
}

/// The static method of a lambda class that makes a lambda from the
/// captured arguments, as the target of the call site.
const FACTORY: &str = "get$Lambda";

impl Vm {
    /// Link a `LambdaMetafactory` call site: spin the lambda class, and
    /// target its factory. A lambda that captures nothing is made once, and
    /// the site returns that one instance, as JDK 25 does.
    pub(super) fn link_lambda(&mut self, call: &BootstrapCall) -> Result<CallSite, String> {
        let spec = lambda_spec(call).map_err(|detail| self.bootstrap_arguments_error(detail))?;
        // The metafactory rejects types that do not fit together.
        validate_arity(&spec).map_err(|detail| self.vm_error("java/lang/invoke/LambdaConversionException", detail))?;
        let class_name = self.spun_class_name(call.caller, "Lambda");
        let bytes = spin_lambda_class(&class_name, &spec);
        let factory = self.define_call_site_target(call.caller, &bytes, FACTORY, &spec.factory_type)?;
        if factory.param_types.is_empty() {
            self.ensure_initialized(&factory.class_initialized, factory.class_id)?;
            let invoked = self.invoke_method(&factory, None, Vec::new(), true)?;
            return self.complete_invocation(invoked).map(CallSite::Constant);
        }
        Ok(CallSite::Invoke(factory))
    }
}

/// Check that the call site's types fit together, as JDK 25
/// `AbstractValidatingLambdaMetafactory.validateMetafactoryArgs` does: the
/// implementation is a method, the
/// captured arguments and the interface method's parameters together are
/// the implementation's parameters (its receiver counted), and every bridge
/// takes as many parameters as the interface method.
fn validate_arity(spec: &LambdaSpec) -> Result<(), String> {
    if matches!(spec.impl_kind, 1..=4) {
        return Err(format!("Unsupported MethodHandle kind: {} {}.{}:{}", spec.impl_kind, spec.impl_class, spec.impl_name, spec.impl_type));
    }
    let (captured, _) = split_method_type(&spec.factory_type);
    let (sam_params, _) = split_method_type(&spec.interface_method_type);
    let (impl_params, _) = split_method_type(&spec.impl_type);
    let receiver = usize::from(!matches!(spec.impl_kind, REF_INVOKE_STATIC | REF_NEW_INVOKE_SPECIAL));
    let impl_arity = impl_params.len() + receiver;
    if captured.len() + sam_params.len() != impl_arity {
        return Err(format!(
            "Incorrect number of parameters for {} method {}.{}{}; {} captured parameters, {} functional interface method parameters, {} implementation parameters",
            if receiver == 1 { "instance" } else { "static" },
            spec.impl_class,
            spec.impl_name,
            spec.impl_type,
            captured.len(),
            sam_params.len(),
            impl_arity,
        ));
    }
    if let Some(bridge) = spec.bridges.iter().find(|b| split_method_type(b).0.len() != sam_params.len()) {
        return Err(format!("Incorrect number of parameters for bridge signature {bridge}; incompatible with {}", spec.interface_method_type));
    }
    if split_method_type(&spec.dynamic_method_type).0.len() != sam_params.len() {
        return Err(format!(
            "Incorrect number of parameters for dynamic method type {}; incompatible with {}",
            spec.dynamic_method_type, spec.interface_method_type
        ));
    }
    Ok(())
}

fn captured_field(i: usize) -> String {
    format!("arg${}", i + 1)
}

/// Read the bootstrap arguments of a `metafactory` or `altMetafactory` call site.
fn lambda_spec(call: &BootstrapCall) -> Result<LambdaSpec, String> {
    let cp: &[ConstantPoolEntry] = &call.caller.cp;
    let args = call.arguments;
    let arg = |i: usize| args.get(i).copied().ok_or_else(|| format!("LambdaMetafactory needs argument {i}"));
    let method_type = |index: u16| match cp.entry(index) {
        ConstantPoolEntry::MethodType { descriptor_index } => Ok(cp.utf8(*descriptor_index).to_owned()),
        other => Err(format!("expected a MethodType, got {other:?}")),
    };
    let int = |index: u16| match cp.entry(index) {
        ConstantPoolEntry::Integer(value) => Ok(*value),
        other => Err(format!("expected an Integer, got {other:?}")),
    };
    let class_name = |index: u16| match cp.entry(index) {
        ConstantPoolEntry::Class { name_index } => Ok(cp.utf8(*name_index).to_owned()),
        other => Err(format!("expected a Class, got {other:?}")),
    };

    let implementation = arg(1)?;
    let ConstantPoolEntry::MethodHandle { reference_index, .. } = cp.entry(implementation) else {
        return Err(format!("expected a MethodHandle, got {:?}", cp.entry(implementation)));
    };
    let impl_is_interface = matches!(cp.entry(*reference_index), ConstantPoolEntry::InterfaceMethodref { .. });
    let (impl_kind, impl_class, impl_name, impl_type) = cp.method_handle(implementation);

    // altMetafactory: flags, then the marker interfaces and bridges they announce.
    let mut marker_interfaces = Vec::new();
    let mut bridges = Vec::new();
    if args.len() > 3 {
        let flags = int(arg(3)?)?;
        let mut next = 4;
        if flags & FLAG_MARKERS != 0 {
            let count = int(arg(next)?)? as usize;
            for i in 0..count {
                marker_interfaces.push(class_name(arg(next + 1 + i)?)?);
            }
            next += 1 + count;
        }
        if flags & FLAG_BRIDGES != 0 {
            let count = int(arg(next)?)? as usize;
            for i in 0..count {
                bridges.push(method_type(arg(next + 1 + i)?)?);
            }
        }
        if flags & FLAG_SERIALIZABLE != 0 {
            marker_interfaces.push("java/io/Serializable".to_owned());
        }
    }

    Ok(LambdaSpec {
        caller: call.caller.class_name.clone(),
        method_name: call.name.to_owned(),
        factory_type: call.method_type.to_owned(),
        interface_method_type: method_type(arg(0)?)?,
        dynamic_method_type: method_type(arg(2)?)?,
        impl_kind,
        impl_class: impl_class.to_owned(),
        impl_name: impl_name.to_owned(),
        impl_type: impl_type.to_owned(),
        impl_is_interface,
        marker_interfaces,
        bridges,
    })
}

/// The class file of the lambda class for `spec`.
fn spin_lambda_class(class_name: &str, spec: &LambdaSpec) -> Vec<u8> {
    let (captured, interface) = split_method_type(&spec.factory_type);
    let mut interfaces = vec![class_of(&interface).to_owned()];
    for marker in &spec.marker_interfaces {
        if !interfaces.contains(marker) {
            interfaces.push(marker.clone());
        }
    }
    let mut class = ClassWriter::new(ACC_FINAL | ACC_SUPER | ACC_SYNTHETIC, class_name, "java/lang/Object", &interfaces);
    for (i, descriptor) in captured.iter().enumerate() {
        class.field(ACC_PRIVATE | ACC_FINAL, &captured_field(i), descriptor);
    }
    let constructor_type = format!("({})V", captured.concat());
    let code = constructor(&mut class, class_name, &captured);
    class.method(ACC_PRIVATE, "<init>", &constructor_type, code);
    let code = factory(&mut class, class_name, &captured, &constructor_type, &interface);
    class.method(ACC_STATIC, FACTORY, &spec.factory_type, code);
    let code = forwarding_method(&mut class, class_name, spec, &spec.interface_method_type);
    class.method(ACC_PUBLIC, &spec.method_name, &spec.interface_method_type, code);
    let mut bridges: Vec<&String> = Vec::new();
    for bridge in &spec.bridges {
        if *bridge != spec.interface_method_type && !bridges.contains(&bridge) {
            bridges.push(bridge);
        }
    }
    for bridge in bridges {
        let code = forwarding_method(&mut class, class_name, spec, bridge);
        class.method(ACC_PUBLIC | ACC_BRIDGE | ACC_SYNTHETIC, &spec.method_name, bridge, code);
    }
    class.finish()
}

/// `<init>`: call `Object.<init>` and keep the captured arguments.
fn constructor(class: &mut ClassWriter, class_name: &str, captured: &[String]) -> Code {
    let mut code = CodeBuilder::default();
    let object_init = class.cp.method("java/lang/Object", "<init>", "()V", false);
    code.load("Ljava/lang/Object;", 0);
    code.invoke(0xb7, object_init, "()V", true);
    let mut local = 1u16;
    for (i, descriptor) in captured.iter().enumerate() {
        let field = class.cp.field(class_name, &captured_field(i), descriptor);
        code.load("Ljava/lang/Object;", 0);
        code.load(descriptor, local);
        code.op_u16(0xb5, field, -1 - slots(descriptor)); // putfield
        local += slots(descriptor) as u16;
    }
    code.return_value("V");
    code.finish(local)
}

/// The factory: a new lambda of the captured arguments.
fn factory(class: &mut ClassWriter, class_name: &str, captured: &[String], constructor_type: &str, interface: &str) -> Code {
    let mut code = CodeBuilder::default();
    let this_class = class.cp.class(class_name);
    let init = class.cp.method(class_name, "<init>", constructor_type, false);
    code.op_u16(0xbb, this_class, 1); // new
    code.op(0x59, 1); // dup
    let mut local = 0u16;
    for descriptor in captured {
        code.load(descriptor, local);
        local += slots(descriptor) as u16;
    }
    code.invoke(0xb7, init, constructor_type, true);
    code.return_value(interface);
    code.finish(local)
}

/// The body of an interface method of type `method_type`: load the captured
/// arguments and the method's own, converted to the implementation's
/// parameter types, invoke the implementation, and return its result
/// converted to the method's return type (`InnerClassLambdaMetafactory.forwardingMethod`).
fn forwarding_method(class: &mut ClassWriter, class_name: &str, spec: &LambdaSpec, method_type: &str) -> Code {
    let (captured, _) = split_method_type(&spec.factory_type);
    let (params, return_type) = split_method_type(method_type);
    let (dynamic_params, _) = split_method_type(&spec.dynamic_method_type);
    let (mut impl_params, mut impl_return) = split_method_type(&spec.impl_type);
    let impl_class_type = format!("L{};", spec.impl_class);
    match spec.impl_kind {
        REF_NEW_INVOKE_SPECIAL => impl_return = impl_class_type,
        REF_INVOKE_STATIC => {}
        _ => impl_params.insert(0, impl_class_type),
    }
    // A private method of the caller is invoked with invokevirtual or
    // invokeinterface, as JDK 25 does for a nestmate.
    let impl_kind = match spec.impl_kind {
        REF_INVOKE_SPECIAL if spec.impl_class == spec.caller => {
            if spec.impl_is_interface { REF_INVOKE_INTERFACE } else { REF_INVOKE_VIRTUAL }
        }
        REF_INVOKE_VIRTUAL if spec.impl_is_interface => REF_INVOKE_INTERFACE,
        kind => kind,
    };

    let mut code = CodeBuilder::default();
    if impl_kind == REF_NEW_INVOKE_SPECIAL {
        let class_index = class.cp.class(&spec.impl_class);
        code.op_u16(0xbb, class_index, 1); // new
        code.op(0x59, 1); // dup
    }
    for (i, descriptor) in captured.iter().enumerate() {
        let field = class.cp.field(class_name, &captured_field(i), descriptor);
        code.load("Ljava/lang/Object;", 0);
        code.op_u16(0xb4, field, slots(descriptor) - 1); // getfield
    }
    let mut local = 1u16;
    for (i, param) in params.iter().enumerate() {
        code.load(param, local);
        local += slots(param) as u16;
        let target = &impl_params[captured.len() + i];
        let functional = dynamic_params.get(i).unwrap_or(param);
        code.convert(&mut class.cp, param, target, functional);
    }
    let method = class.cp.method(&spec.impl_class, &spec.impl_name, &spec.impl_type, spec.impl_is_interface);
    let opcode = match impl_kind {
        REF_INVOKE_STATIC => 0xb8,
        REF_INVOKE_VIRTUAL => 0xb6,
        REF_INVOKE_INTERFACE => 0xb9,
        _ => 0xb7,
    };
    // A constructor's receiver is the new object the dup left.
    code.invoke(opcode, method, &spec.impl_type, impl_kind != REF_INVOKE_STATIC);
    code.convert(&mut class.cp, &impl_return, &return_type, &return_type);
    code.return_value(&return_type);
    code.finish(local)
}
