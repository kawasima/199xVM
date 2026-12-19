//! `SwitchBootstraps.typeSwitch` and `enumSwitch` (JDK 25). Linking a call
//! site resolves its labels once; each execution then tests the selector
//! against them in order.

use std::rc::Rc;

use crate::class_file::{ConstantPoolEntry, ConstantPoolRefs};
use crate::heap::{JRef, JValue, JavaStringValue};

use super::call_site::{BootstrapCall, CallSite};
use super::class_identity::ClassId;
use super::method::Method;
use super::Vm;

/// A case label of a pattern switch (JDK 25 `SwitchBootstraps`).
pub(crate) enum SwitchLabel {
    /// A type pattern: the selector is an instance of the class.
    Class(ClassId),
    /// A `String` constant, compared with `equals`.
    String(JavaStringValue),
    /// An `int` constant, compared with a `Number`'s `intValue` or a
    /// `Character`'s `charValue`.
    Int(i32),
    /// An enum constant: the selector is the constant `name` of the enum.
    Enum { class: ClassId, name: JavaStringValue },
}

/// A linked `typeSwitch` or `enumSwitch` call site.
pub(crate) struct SwitchSite {
    labels: Vec<SwitchLabel>,
    /// Whether a null selector is answered before the restart index is
    /// checked: an `enumSwitch` whose labels are all enum constants, which
    /// JDK 25 links to `mappedEnumSwitch`.
    null_first: bool,
}

impl Vm {
    /// Link a `typeSwitch` or (`is_enum`) `enumSwitch` call site. The checks
    /// and their messages are those of JDK 25 `SwitchBootstraps`; each
    /// failure is an `IllegalArgumentException`.
    pub(super) fn link_switch(&mut self, call: &BootstrapCall, is_enum: bool) -> Result<CallSite, String> {
        let caller = call.caller;
        let cp: &[ConstantPoolEntry] = &caller.cp;
        let int = self.primitive_class("int");
        let enum_class = self.core_class_id("java/lang/Enum")?;
        let valid_type = match call.invocation_type {
            [selector, index, ret] if *index == int && *ret == int => {
                !is_enum || (*selector != enum_class && self.is_subtype_of(*selector, enum_class))
            }
            _ => false,
        };
        if !valid_type {
            let detail = format!("Illegal invocation type {}", self.method_type_text(call.invocation_type)?);
            return Err(self.vm_error("java/lang/IllegalArgumentException", detail));
        }
        // enumSwitch names the constants of the enum its selector has.
        let selector_enum = is_enum.then(|| call.invocation_type[0]);
        let mut labels = Vec::with_capacity(call.arguments.len());
        for &index in call.arguments {
            let label = match (cp.entry(index), selector_enum) {
                (ConstantPoolEntry::Class { .. }, None) => SwitchLabel::Class(self.resolve_symbolic_class(caller.class_id, cp, index)?),
                (ConstantPoolEntry::Class { .. }, Some(selector)) => {
                    let class = self.resolve_symbolic_class(caller.class_id, cp, index)?;
                    if class != selector {
                        let label = self.class_text(class)?;
                        let expected = self.class_text(selector)?;
                        let detail = format!("the Class label: {label}, expected the provided enum class: {expected}");
                        return Err(self.vm_error("java/lang/IllegalArgumentException", detail));
                    }
                    SwitchLabel::Class(class)
                }
                (ConstantPoolEntry::String { string_index }, None) => SwitchLabel::String(cp.string_value(*string_index)),
                (ConstantPoolEntry::String { string_index }, Some(class)) => {
                    SwitchLabel::Enum { class, name: cp.string_value(*string_index) }
                }
                (ConstantPoolEntry::Integer(value), None) => SwitchLabel::Int(*value),
                (ConstantPoolEntry::Dynamic { .. }, None) => self.enum_desc_label(caller, index)?,
                (entry, _) => {
                    // A label of another type, which JDK 25 rejects without
                    // preview features. The constant is loaded first, as the
                    // JVM resolves every static argument.
                    let value = self.loadable_constant(caller.class_id, cp, index)?;
                    let boxed = match (entry, value) {
                        (_, JValue::Int(_)) => "class java.lang.Integer".to_owned(),
                        (_, JValue::Long(_)) => "class java.lang.Long".to_owned(),
                        (_, JValue::Float(_)) => "class java.lang.Float".to_owned(),
                        (_, JValue::Double(_)) => "class java.lang.Double".to_owned(),
                        (_, value) => {
                            let class = value.as_ref().and_then(|r| self.object_class_id(r)).expect("a loaded constant has a class");
                            self.class_text(class)?
                        }
                    };
                    let detail = if is_enum {
                        format!("label with illegal type found: {boxed}, expected label of type either String or Class")
                    } else {
                        format!("label with illegal type found: {boxed}")
                    };
                    return Err(self.vm_error("java/lang/IllegalArgumentException", detail));
                }
            };
            labels.push(label);
        }
        let null_first = is_enum && !labels.is_empty() && labels.iter().all(|l| matches!(l, SwitchLabel::Enum { .. }));
        Ok(CallSite::Switch(Rc::new(SwitchSite { labels, null_first })))
    }

    /// A class as `Class.toString` writes it: `class java.lang.Long`.
    fn class_text(&mut self, class: ClassId) -> Result<String, String> {
        let mirror = self.mirror(class);
        let text = self.invoke_virtual(mirror, "java/lang/Class", "toString", "()Ljava/lang/String;", vec![])?;
        Ok(text.as_ref().and_then(|r| r.borrow().java_string_to_string_lossy()).unwrap_or_default())
    }

    /// The case index for the selector and restart index in `args`: the
    /// first label from the restart index on that matches the selector, the
    /// number of labels when none does, and -1 for a null selector. The
    /// restart index must be from 0 to the number of labels, which the JDK's
    /// generated switch checks with `Objects.checkIndex`.
    pub(super) fn switch_index(&mut self, site: &SwitchSite, args: &[JValue]) -> Result<JValue, String> {
        let selector = args[0].as_ref().cloned();
        let restart = args[1].as_int();
        if site.null_first && selector.is_none() {
            return Ok(JValue::Int(-1));
        }
        let bound = JValue::Int(site.labels.len() as i32 + 1);
        self.invoke_static("java/util/Objects", "checkIndex", "(II)I", vec![JValue::Int(restart), bound])?;
        let Some(selector) = selector else {
            return Ok(JValue::Int(-1));
        };
        for (i, label) in site.labels.iter().enumerate().skip(restart as usize) {
            if self.switch_label_matches(&selector, label)? {
                return Ok(JValue::Int(i as i32));
            }
        }
        Ok(JValue::Int(site.labels.len() as i32))
    }

    /// An `EnumDesc` label, which javac writes as the dynamic constant
    /// `ConstantBootstraps.invoke(EnumDesc.of, ConstantBootstraps.invoke(ClassDesc.of, "binary.Name"), "NAME")`.
    fn enum_desc_label(&mut self, caller: &Method, index: u16) -> Result<SwitchLabel, String> {
        let cp: &[ConstantPoolEntry] = &caller.cp;
        let invoke_args = |index: u16, factory: &str| -> Option<Vec<u16>> {
            let ConstantPoolEntry::Dynamic { bootstrap_method_attr_index, .. } = cp.entry(index) else {
                return None;
            };
            let bootstrap = &caller.bootstrap_methods[*bootstrap_method_attr_index as usize];
            let (handle, args) = bootstrap.bootstrap_arguments.split_first()?;
            let is_invoke = method_handle_target(cp, bootstrap.bootstrap_method_ref) == ("java/lang/invoke/ConstantBootstraps", "invoke");
            (is_invoke
                && matches!(cp.entry(*handle), ConstantPoolEntry::MethodHandle { .. })
                && method_handle_target(cp, *handle) == (factory, "of"))
                .then(|| args.to_vec())
        };
        let string = |index: u16| match cp.entry(index) {
            ConstantPoolEntry::String { string_index } => Some(cp.string_value(*string_index)),
            _ => None,
        };
        let label = invoke_args(index, "java/lang/Enum$EnumDesc").and_then(|args| {
            let [class_desc, name] = args.as_slice() else { return None };
            let class_args = invoke_args(*class_desc, "java/lang/constant/ClassDesc")?;
            let [class_name] = class_args.as_slice() else { return None };
            Some((string(*class_name)?, string(*name)?))
        });
        let Some((class_name, name)) = label else {
            // A dynamic constant other than an EnumDesc, which the VM cannot
            // load.
            return Err(self.unsupported_constant(cp.entry(index)));
        };
        let class_name = class_name.to_string_lossy().replace('.', "/");
        let class = self.resolve_symbolic_class_name(caller.class_id, &class_name)?;
        Ok(SwitchLabel::Enum { class, name })
    }

    fn switch_label_matches(&mut self, selector: &JRef, label: &SwitchLabel) -> Result<bool, String> {
        Ok(match label {
            SwitchLabel::Class(class) => self.object_is_instance_of(selector, *class),
            SwitchLabel::String(value) => {
                selector.borrow().as_java_string_value().is_some_and(|s| s.utf16() == value.utf16())
            }
            SwitchLabel::Int(value) => {
                let unboxed = if self.is_instance_of_core(selector, "java/lang/Number")? {
                    Some(self.invoke_virtual(Rc::clone(selector), "java/lang/Number", "intValue", "()I", vec![])?)
                } else if self.is_instance_of_core(selector, "java/lang/Character")? {
                    Some(self.invoke_virtual(Rc::clone(selector), "java/lang/Character", "charValue", "()C", vec![])?)
                } else {
                    None
                };
                unboxed.is_some_and(|v| v.as_int() == *value)
            }
            SwitchLabel::Enum { class, name } => {
                self.object_is_instance_of(selector, *class) && {
                    let constant_name = selector.borrow().fields.get("name").and_then(|v| v.as_ref().cloned());
                    constant_name.is_some_and(|n| n.borrow().as_java_string_value().is_some_and(|s| s.utf16() == name.utf16()))
                }
            }
        })
    }

    fn is_instance_of_core(&mut self, obj: &JRef, class_name: &str) -> Result<bool, String> {
        let class = self.core_class_id(class_name)?;
        Ok(self.object_is_instance_of(obj, class))
    }
}

/// The class and name of the method a `CONSTANT_MethodHandle` refers to.
fn method_handle_target(cp: &[ConstantPoolEntry], index: u16) -> (&str, &str) {
    let (_, class, name, _) = cp.method_handle(index);
    (class, name)
}
