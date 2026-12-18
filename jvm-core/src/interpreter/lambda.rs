//! `LambdaMetafactory` (`metafactory` and `altMetafactory`): for each call
//! site, define a class that implements the functional interface, as
//! `InnerClassLambdaMetafactory` does in JDK 25. The class keeps the captured
//! arguments in fields, and its interface method converts its arguments,
//! invokes the implementation method and converts the result. A lambda is
//! then an ordinary object: `checkcast`, `instanceof`, `getClass()` and
//! default methods need nothing from the VM beyond what any class gets.
//!
//! The class is a hidden class, as in JDK 25: it has its own identity, no
//! loader finds it by its name, and the call site keeps it in its cpCache
//! entry, so linking the site again (after a redefinition drops the cache)
//! defines a new class instead of finding one by name.

use crate::class_file::{BootstrapMethod, ConstantPoolEntry};
use crate::class_writer::{ClassWriter, Code};
use crate::heap::JValue;

use super::Vm;
use super::class_identity::ClassId;
use super::cp_cache::CpCacheEntry;
use super::method::Method;

const ACC_PUBLIC: u16 = 0x0001;
const ACC_PRIVATE: u16 = 0x0002;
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

impl Vm {
    /// Link a `LambdaMetafactory` call site and return the lambda for the
    /// captured arguments on the operand stack.
    pub(super) fn link_lambda(
        &mut self,
        caller: &Method,
        indy_index: u16,
        bootstrap: &BootstrapMethod,
        name: &str,
        factory_type: &str,
        captured: Vec<JValue>,
    ) -> Result<JValue, String> {
        let class_id = self.lambda_class(caller, indy_index, bootstrap, name, factory_type)?;
        let lambda = self.instantiate(class_id)?;
        {
            let mut object = lambda.borrow_mut();
            for (i, value) in captured.into_iter().enumerate() {
                object.fields.insert(captured_field(i), value);
            }
        }
        Ok(JValue::Ref(Some(lambda)))
    }

    /// The class spun for a call site, defined the first time the site is linked.
    fn lambda_class(
        &mut self,
        caller: &Method,
        indy_index: u16,
        bootstrap: &BootstrapMethod,
        name: &str,
        factory_type: &str,
    ) -> Result<ClassId, String> {
        if let Some(Some(CpCacheEntry::Class(class_id))) = caller.cache.borrow().get(indy_index as usize) {
            return Ok(*class_id);
        }
        let loader = self
            .class_record(caller.class_id)
            .map(|record| record.defining_loader)
            .ok_or_else(|| format!("java/lang/InternalError: no class record for {}", caller.class_name))?;
        let spec = lambda_spec(caller, bootstrap, name, factory_type)
            .and_then(|spec| validate_arity(&spec).map(|()| spec))
            .map_err(|detail| self.vm_error("java/lang/BootstrapMethodError", detail))?;
        // The name, after the site's constant pool entry, is only for display.
        let class_name = format!("{}$$Lambda${indy_index}", caller.class_name);
        let bytes = spin_lambda_class(&class_name, &spec);
        let class_id = self.define_hidden_class(loader, &bytes)?;
        if let Some(slot) = caller.cache.borrow_mut().get_mut(indy_index as usize) {
            *slot = Some(CpCacheEntry::Class(class_id));
        }
        Ok(class_id)
    }
}

/// Check that the call site's types fit together, as JDK 25
/// `AbstractValidatingLambdaMetafactory.validateMetafactoryArgs` does: the
/// captured arguments and the interface method's parameters together are
/// the implementation's parameters (its receiver counted), and every bridge
/// takes as many parameters as the interface method.
fn validate_arity(spec: &LambdaSpec) -> Result<(), String> {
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
fn lambda_spec(caller: &Method, bootstrap: &BootstrapMethod, name: &str, factory_type: &str) -> Result<LambdaSpec, String> {
    let cp: &[ConstantPoolEntry] = &caller.cp;
    let utf8 = |index: u16| match cp.get(index as usize) {
        Some(ConstantPoolEntry::Utf8(s)) => Ok(s.clone()),
        other => Err(format!("expected Utf8 at #{index}, got {other:?}")),
    };
    let class_name = |index: u16| match cp.get(index as usize) {
        Some(ConstantPoolEntry::Class { name_index }) => utf8(*name_index),
        other => Err(format!("expected Class at #{index}, got {other:?}")),
    };
    let method_type = |index: u16| match cp.get(index as usize) {
        Some(ConstantPoolEntry::MethodType { descriptor_index }) => utf8(*descriptor_index),
        other => Err(format!("expected MethodType at #{index}, got {other:?}")),
    };
    let int = |index: u16| match cp.get(index as usize) {
        Some(ConstantPoolEntry::Integer(value)) => Ok(*value),
        other => Err(format!("expected Integer at #{index}, got {other:?}")),
    };
    let args = &bootstrap.bootstrap_arguments;
    let arg = |i: usize| {
        args.get(i)
            .copied()
            .ok_or_else(|| format!("LambdaMetafactory needs argument {i}"))
    };

    let (impl_kind, member) = match cp.get(arg(1)? as usize) {
        Some(ConstantPoolEntry::MethodHandle { reference_kind, reference_index }) => (*reference_kind, *reference_index),
        other => return Err(format!("expected MethodHandle, got {other:?}")),
    };
    let (class_index, nat_index, impl_is_interface) = match cp.get(member as usize) {
        Some(ConstantPoolEntry::Methodref { class_index, name_and_type_index }) => (*class_index, *name_and_type_index, false),
        Some(ConstantPoolEntry::InterfaceMethodref { class_index, name_and_type_index }) => {
            (*class_index, *name_and_type_index, true)
        }
        other => return Err(format!("expected a method reference, got {other:?}")),
    };
    let (impl_name, impl_type) = match cp.get(nat_index as usize) {
        Some(ConstantPoolEntry::NameAndType { name_index, descriptor_index }) => (utf8(*name_index)?, utf8(*descriptor_index)?),
        other => return Err(format!("expected NameAndType, got {other:?}")),
    };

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
        caller: caller.class_name.clone(),
        method_name: name.to_owned(),
        factory_type: factory_type.to_owned(),
        interface_method_type: method_type(arg(0)?)?,
        dynamic_method_type: method_type(arg(2)?)?,
        impl_kind,
        impl_class: class_name(class_index)?,
        impl_name,
        impl_type,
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
        code.op_u8(0x19, 0, 1); // aload_0 (as aload 0)
        code.op_u16(0xb4, field, slots(descriptor) - 1); // getfield
    }
    let mut local = 1u16;
    for (i, param) in params.iter().enumerate() {
        code.load(param, local);
        local += slots(param) as u16;
        let target = &impl_params[captured.len() + i];
        let functional = dynamic_params.get(i).unwrap_or(param);
        code.convert(class, param, target, functional);
    }
    let method = class.cp.method(&spec.impl_class, &spec.impl_name, &spec.impl_type, spec.impl_is_interface);
    let arg_slots: i32 = impl_params.iter().map(|p| slots(p)).sum();
    let (opcode, popped) = match impl_kind {
        REF_INVOKE_STATIC => (0xb8, arg_slots),
        REF_INVOKE_VIRTUAL => (0xb6, arg_slots),
        REF_INVOKE_INTERFACE => (0xb9, arg_slots),
        // A constructor also takes the new object the dup left.
        REF_NEW_INVOKE_SPECIAL => (0xb7, arg_slots + 1),
        _ => (0xb7, arg_slots),
    };
    let pushed = if impl_kind == REF_NEW_INVOKE_SPECIAL { 0 } else { slots(&impl_return) };
    code.op_u16(opcode, method, pushed - popped);
    if opcode == 0xb9 {
        code.bytes.extend_from_slice(&[arg_slots as u8, 0]);
    }
    code.convert(class, &impl_return, &return_type, &return_type);
    code.op(return_opcode(&return_type), 0);
    Code { max_stack: code.max_stack as u16, max_locals: local, bytes: code.bytes }
}

/// Bytecode with the operand stack depth it reaches.
#[derive(Default)]
struct CodeBuilder {
    bytes: Vec<u8>,
    depth: i32,
    max_stack: i32,
}

impl CodeBuilder {
    fn op(&mut self, opcode: u8, stack_change: i32) {
        self.bytes.push(opcode);
        self.depth += stack_change;
        self.max_stack = self.max_stack.max(self.depth);
    }

    fn op_u8(&mut self, opcode: u8, operand: u8, stack_change: i32) {
        self.op(opcode, stack_change);
        self.bytes.push(operand);
    }

    fn op_u16(&mut self, opcode: u8, operand: u16, stack_change: i32) {
        self.op(opcode, stack_change);
        self.bytes.extend_from_slice(&operand.to_be_bytes());
    }

    fn load(&mut self, descriptor: &str, local: u16) {
        let opcode = match descriptor {
            "J" => 0x16,
            "F" => 0x17,
            "D" => 0x18,
            "Z" | "B" | "C" | "S" | "I" => 0x15,
            _ => 0x19,
        };
        let size = slots(descriptor);
        if local <= u8::MAX as u16 {
            self.op_u8(opcode, local as u8, size);
        } else {
            self.op(0xc4, 0); // wide
            self.op_u16(opcode, local, size);
        }
    }

    fn checkcast(&mut self, class: &mut ClassWriter, descriptor: &str) {
        if descriptor != "Ljava/lang/Object;" {
            let index = class.cp.class(class_of(descriptor));
            self.op_u16(0xc0, index, 0);
        }
    }

    /// Widen (or narrow) between the computational types of two primitives.
    fn widen(&mut self, from: &str, to: &str) {
        let (from, to) = (computational(from), computational(to));
        let opcode = match (from, to) {
            ('I', 'J') => 0x85,
            ('I', 'F') => 0x86,
            ('I', 'D') => 0x87,
            ('J', 'I') => 0x88,
            ('J', 'F') => 0x89,
            ('J', 'D') => 0x8a,
            ('F', 'I') => 0x8b,
            ('F', 'J') => 0x8c,
            ('F', 'D') => 0x8d,
            ('D', 'I') => 0x8e,
            ('D', 'J') => 0x8f,
            ('D', 'F') => 0x90,
            _ => return,
        };
        self.op(opcode, slots(&to.to_string()) - slots(&from.to_string()));
    }

    fn box_primitive(&mut self, class: &mut ClassWriter, primitive: &str) {
        let wrapper = wrapper_of(primitive);
        let method = class.cp.method(wrapper, "valueOf", &format!("({primitive})L{wrapper};"), false);
        self.op_u16(0xb8, method, 1 - slots(primitive));
    }

    fn unbox(&mut self, class: &mut ClassWriter, primitive: &str) {
        let (owner, name) = match primitive {
            "Z" => ("java/lang/Boolean", "booleanValue"),
            "C" => ("java/lang/Character", "charValue"),
            "B" => ("java/lang/Number", "byteValue"),
            "S" => ("java/lang/Number", "shortValue"),
            "I" => ("java/lang/Number", "intValue"),
            "J" => ("java/lang/Number", "longValue"),
            "F" => ("java/lang/Number", "floatValue"),
            _ => ("java/lang/Number", "doubleValue"),
        };
        let method = class.cp.method(owner, name, &format!("(){primitive}"), false);
        self.op_u16(0xb6, method, slots(primitive) - 1);
    }

    /// Convert the value on the stack from `arg` to `target`, where
    /// `functional` is the type the functional interface is instantiated with
    /// (JDK 25 `TypeConvertingMethodAdapter.convertType`).
    fn convert(&mut self, class: &mut ClassWriter, arg: &str, target: &str, functional: &str) {
        if (arg == target && arg == functional) || arg == "V" || target == "V" {
            return;
        }
        if is_primitive(arg) {
            if is_primitive(target) {
                self.widen(arg, target);
            } else if let Some(primitive) = primitive_of_wrapper(target) {
                self.widen(arg, primitive);
                self.box_primitive(class, primitive);
            } else {
                self.box_primitive(class, arg);
                self.checkcast(class, target);
            }
            return;
        }
        let source = if arg == functional || is_primitive(functional) {
            arg
        } else {
            self.checkcast(class, functional);
            functional
        };
        if is_primitive(target) {
            match primitive_of_wrapper(source) {
                Some(primitive) if primitive != "C" && primitive != "Z" => self.unbox(class, target),
                Some(primitive) => {
                    self.unbox(class, primitive);
                    self.widen(primitive, target);
                }
                None => {
                    let wrapper = match target {
                        "C" => "Ljava/lang/Character;",
                        "Z" => "Ljava/lang/Boolean;",
                        _ => "Ljava/lang/Number;",
                    };
                    self.checkcast(class, wrapper);
                    self.unbox(class, target);
                }
            }
        } else if source != target {
            self.checkcast(class, target);
        }
    }
}

/// The parameter descriptors and the return descriptor of a method type.
fn split_method_type(method_type: &str) -> (Vec<String>, String) {
    Vm::parse_method_descriptor_tokens(method_type)
}

fn is_primitive(descriptor: &str) -> bool {
    descriptor.len() == 1 && descriptor != "V"
}

fn slots(descriptor: &str) -> i32 {
    match descriptor {
        "V" => 0,
        "J" | "D" => 2,
        _ => 1,
    }
}

/// The type a primitive is computed as on the operand stack (JVMS §2.11.1).
fn computational(descriptor: &str) -> char {
    match descriptor {
        "J" => 'J',
        "F" => 'F',
        "D" => 'D',
        _ => 'I',
    }
}

/// The class name a `checkcast` or `CONSTANT_Class` uses for a reference descriptor.
fn class_of(descriptor: &str) -> &str {
    descriptor.strip_prefix('L').and_then(|d| d.strip_suffix(';')).unwrap_or(descriptor)
}

fn wrapper_of(primitive: &str) -> &'static str {
    match primitive {
        "Z" => "java/lang/Boolean",
        "B" => "java/lang/Byte",
        "S" => "java/lang/Short",
        "C" => "java/lang/Character",
        "I" => "java/lang/Integer",
        "J" => "java/lang/Long",
        "F" => "java/lang/Float",
        _ => "java/lang/Double",
    }
}

fn primitive_of_wrapper(descriptor: &str) -> Option<&'static str> {
    Some(match descriptor {
        "Ljava/lang/Boolean;" => "Z",
        "Ljava/lang/Byte;" => "B",
        "Ljava/lang/Short;" => "S",
        "Ljava/lang/Character;" => "C",
        "Ljava/lang/Integer;" => "I",
        "Ljava/lang/Long;" => "J",
        "Ljava/lang/Float;" => "F",
        "Ljava/lang/Double;" => "D",
        _ => return None,
    })
}

fn return_opcode(descriptor: &str) -> u8 {
    match descriptor {
        "V" => 0xb1,
        "J" => 0xad,
        "F" => 0xae,
        "D" => 0xaf,
        "Z" | "B" | "C" | "S" | "I" => 0xac,
        _ => 0xb0,
    }
}
