//! `ObjectMethods.bootstrap` (JDK 25): `toString`, `equals` and `hashCode`
//! of a record. Linking a call site spins a class whose static method does
//! what the method handle JDK 25 builds does, over the record's components.

use crate::class_file::{ConstantPoolEntry, ConstantPoolRefs};
use crate::class_writer::{ClassWriter, Code, CodeBuilder};
use crate::heap::JValue;

use super::call_site::{BootstrapCall, CallSite};
use super::Vm;

const ACC_FINAL: u16 = 0x0010;
const ACC_SUPER: u16 = 0x0020;
const ACC_STATIC: u16 = 0x0008;
const ACC_SYNTHETIC: u16 = 0x1000;

const REF_GET_FIELD: u8 = 1;

/// A record component: its name and how to read it from local 0 or 1.
struct Component {
    name: Vec<u16>,
    /// The kind, class, name and descriptor of its getter handle.
    getter: (u8, String, String, String),
}

impl Component {
    /// The component's type.
    fn descriptor(&self) -> &str {
        let (kind, _, _, descriptor) = &self.getter;
        if *kind == REF_GET_FIELD {
            descriptor
        } else {
            descriptor.rsplit(')').next().unwrap_or(descriptor)
        }
    }

    /// Push the component of the record in `local`, which holds a value of
    /// type `record` when `cast` is false and an `Object` otherwise.
    fn load(&self, code: &mut CodeBuilder, class: &mut ClassWriter, record: &str, local: u16, cast: bool) {
        code.load("Ljava/lang/Object;", local);
        if cast {
            let index = class.cp.class(record);
            code.op_u16(0xc0, index, 0); // checkcast
        }
        let (kind, owner, name, descriptor) = &self.getter;
        if *kind == REF_GET_FIELD {
            let field = class.cp.field(owner, name, descriptor);
            code.op_u16(0xb4, field, crate::class_writer::slots(descriptor) - 1); // getfield
        } else {
            let method = class.cp.method(owner, name, descriptor, *kind == 9);
            code.invoke(if *kind == 9 { 0xb9 } else { 0xb6 }, method, descriptor, true);
        }
    }
}

impl Vm {
    /// Link an `ObjectMethods.bootstrap` call site, whose static arguments
    /// are the record class, its component names separated by `;`, and a
    /// getter for each component. The checks and their exceptions are those
    /// of JDK 25 `ObjectMethods.bootstrap`.
    pub(super) fn link_object_method(&mut self, call: &BootstrapCall) -> Result<CallSite, String> {
        let cp: &[ConstantPoolEntry] = &call.caller.cp;
        let (record_index, names_index, getters) = match call.arguments {
            [record, names, getters @ ..] => (*record, *names, getters),
            _ => return Err(self.bootstrap_arguments_error("ObjectMethods.bootstrap needs the record class and its names".to_owned())),
        };
        let (ConstantPoolEntry::Class { .. }, ConstantPoolEntry::String { string_index }) = (cp.entry(record_index), cp.entry(names_index))
        else {
            return Err(self.bootstrap_arguments_error("ObjectMethods.bootstrap needs a Class and a String".to_owned()));
        };
        let mut components = Vec::with_capacity(getters.len());
        for &getter in getters {
            if !matches!(cp.entry(getter), ConstantPoolEntry::MethodHandle { .. }) {
                return Err(self.bootstrap_arguments_error(format!("the getter {:?} is not a MethodHandle", cp.entry(getter))));
            }
            let (kind, owner, name, descriptor) = cp.method_handle(getter);
            components.push((kind, owner.to_owned(), name.to_owned(), descriptor.to_owned()));
        }
        // The static arguments are resolved before the bootstrap method runs.
        let record_class = self.resolve_symbolic_class(call.caller.class_id, cp, record_index)?;
        let record = cp.class_name(record_index).to_owned();
        let names = cp.string_value(*string_index);
        let names: Vec<Vec<u16>> = if names.utf16().is_empty() {
            Vec::new()
        } else {
            names.utf16().split(|&unit| unit == u16::from(b';')).map(<[u16]>::to_vec).collect()
        };

        let object = self.core_class_id("java/lang/Object")?;
        let expected_type = match call.name {
            "equals" => vec![record_class, object, self.primitive_class("boolean")],
            "hashCode" => vec![record_class, self.primitive_class("int")],
            "toString" => vec![record_class, self.core_class_id("java/lang/String")?],
            name => return Err(self.vm_error("java/lang/IllegalArgumentException", name.to_owned())),
        };
        if call.invocation_type != expected_type.as_slice() {
            let detail = format!("Bad method type: {}", self.method_type_text(call.invocation_type)?);
            return Err(self.vm_error("java/lang/IllegalArgumentException", detail));
        }
        if call.name == "toString" && names.len() != components.len() {
            let detail = "Name list and accessor list do not match".to_owned();
            return Err(self.vm_error("java/lang/IllegalArgumentException", detail));
        }
        let components: Vec<Component> = components
            .into_iter()
            .enumerate()
            .map(|(i, getter)| Component { name: names.get(i).cloned().unwrap_or_default(), getter })
            .collect();

        let class_name = self.spun_class_name(call.caller, "ObjectMethods");
        let mut class = ClassWriter::new(ACC_FINAL | ACC_SUPER | ACC_SYNTHETIC, &class_name, "java/lang/Object", &[]);
        let code = match call.name {
            "toString" => {
                let mirror = self.mirror(record_class);
                let simple = self.invoke_virtual(mirror, "java/lang/Class", "getSimpleName", "()Ljava/lang/String;", vec![])?;
                let simple = match simple {
                    JValue::Ref(Some(s)) => s.borrow().as_java_string_value().map(|s| s.utf16().to_vec()).unwrap_or_default(),
                    _ => Vec::new(),
                };
                to_string(&mut class, &record, &simple, &components)
            }
            "hashCode" => hash_code(&mut class, &record, &components),
            _ => equals(&mut class, &record, &components),
        };
        class.method(ACC_STATIC, call.name, call.method_type, code);
        let target = self.define_call_site_target(call.caller, &class.finish(), call.name, call.method_type)?;
        Ok(CallSite::Invoke(target))
    }
}

/// `SimpleName[a=1, b=x]`, each value as `String.valueOf` formats it.
fn to_string(class: &mut ClassWriter, record: &str, simple_name: &[u16], components: &[Component]) -> Code {
    let mut code = CodeBuilder::default();
    let builder = class.cp.class("java/lang/StringBuilder");
    let init = class.cp.method("java/lang/StringBuilder", "<init>", "()V", false);
    let append = class.cp.method("java/lang/StringBuilder", "append", "(Ljava/lang/String;)Ljava/lang/StringBuilder;", false);
    code.op_u16(0xbb, builder, 1); // new
    code.op(0x59, 1); // dup
    code.invoke(0xb7, init, "()V", true);
    let mut text: Vec<u16> = simple_name.to_vec();
    text.push(u16::from(b'['));
    for (i, component) in components.iter().enumerate() {
        if i > 0 {
            text.extend(", ".encode_utf16());
        }
        text.extend_from_slice(&component.name);
        text.push(u16::from(b'='));
        let constant = class.cp.string(&std::mem::take(&mut text));
        code.ldc(constant);
        code.invoke(0xb6, append, "(Ljava/lang/String;)Ljava/lang/StringBuilder;", true);
        component.load(&mut code, class, record, 0, false);
        let value_type = match component.descriptor() {
            "B" | "S" | "I" => "I",
            d @ ("Z" | "C" | "J" | "F" | "D") => d,
            _ => "Ljava/lang/Object;",
        };
        let value_of_type = format!("({value_type})Ljava/lang/String;");
        let value_of = class.cp.method("java/lang/String", "valueOf", &value_of_type, false);
        code.invoke(0xb8, value_of, &value_of_type, false);
        code.invoke(0xb6, append, "(Ljava/lang/String;)Ljava/lang/StringBuilder;", true);
    }
    text.push(u16::from(b']'));
    let constant = class.cp.string(&text);
    code.ldc(constant);
    code.invoke(0xb6, append, "(Ljava/lang/String;)Ljava/lang/StringBuilder;", true);
    let to_string = class.cp.method("java/lang/StringBuilder", "toString", "()Ljava/lang/String;", false);
    code.invoke(0xb6, to_string, "()Ljava/lang/String;", true);
    code.return_value("Ljava/lang/String;");
    code.finish(1)
}

/// `31 * h + hash(c)` over the components from 0, where `hash` is the
/// wrapper's static `hashCode` for a primitive and `Objects.hashCode` otherwise.
fn hash_code(class: &mut ClassWriter, record: &str, components: &[Component]) -> Code {
    let mut code = CodeBuilder::default();
    code.int(&mut class.cp, 0);
    for component in components {
        code.int(&mut class.cp, 31);
        code.op(0x68, -1); // imul
        component.load(&mut code, class, record, 0, false);
        let (owner, hash_type) = match component.descriptor() {
            "B" | "S" | "I" => ("java/lang/Integer", "(I)I".to_owned()),
            d @ ("Z" | "C" | "J" | "F" | "D") => (crate::class_writer::wrapper_of(d), format!("({d})I")),
            _ => ("java/util/Objects", "(Ljava/lang/Object;)I".to_owned()),
        };
        let hash = class.cp.method(owner, "hashCode", &hash_type, false);
        code.invoke(0xb8, hash, &hash_type, false);
        code.op(0x60, -1); // iadd
    }
    code.return_value("I");
    code.finish(1)
}

/// True for the same object; false for an object that is not a record of
/// this class; otherwise whether every component is equal: `Float.compare`
/// and `Double.compare` for `float` and `double`, `==` for other
/// primitives and `Objects.equals` for references. JDK 25 tests the last
/// component first.
fn equals(class: &mut ClassWriter, record: &str, components: &[Component]) -> Code {
    let mut code = CodeBuilder::default();
    let not_same = code.new_label();
    let unequal = code.new_label();
    code.load("Ljava/lang/Object;", 0);
    code.load("Ljava/lang/Object;", 1);
    code.jump(0xa6, not_same, -2); // if_acmpne
    code.int(&mut class.cp, 1);
    code.return_value("Z");
    code.bind(not_same);
    code.load("Ljava/lang/Object;", 1);
    let record_index = class.cp.class(record);
    code.op_u16(0xc1, record_index, 0); // instanceof
    code.jump(0x99, unequal, -1); // ifeq
    for component in components.iter().rev() {
        let descriptor = component.descriptor().to_owned();
        component.load(&mut code, class, record, 0, false);
        component.load(&mut code, class, record, 1, true);
        match descriptor.as_str() {
            "J" => {
                code.op(0x94, -3); // lcmp
                code.jump(0x9a, unequal, -1); // ifne
            }
            "F" | "D" => {
                let owner = if descriptor == "F" { "java/lang/Float" } else { "java/lang/Double" };
                let compare_type = format!("({descriptor}{descriptor})I");
                let compare = class.cp.method(owner, "compare", &compare_type, false);
                code.invoke(0xb8, compare, &compare_type, false);
                code.jump(0x9a, unequal, -1); // ifne
            }
            "Z" | "B" | "S" | "C" | "I" => code.jump(0xa0, unequal, -2), // if_icmpne
            _ => {
                let objects_equals = class.cp.method("java/util/Objects", "equals", "(Ljava/lang/Object;Ljava/lang/Object;)Z", false);
                code.invoke(0xb8, objects_equals, "(Ljava/lang/Object;Ljava/lang/Object;)Z", false);
                code.jump(0x99, unequal, -1); // ifeq
            }
        }
    }
    code.int(&mut class.cp, 1);
    code.return_value("Z");
    code.bind(unequal);
    code.int(&mut class.cp, 0);
    code.return_value("Z");
    code.finish(2)
}
