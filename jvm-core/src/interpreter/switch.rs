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
    /// Link a `typeSwitch` or (`is_enum`) `enumSwitch` call site.
    pub(super) fn link_switch(&mut self, call: &BootstrapCall, is_enum: bool) -> Result<CallSite, String> {
        let caller = call.caller;
        let cp: &[ConstantPoolEntry] = &caller.cp;
        // enumSwitch names the constants of the enum its selector has.
        let enum_class = if is_enum {
            let (params, _) = Self::parse_method_descriptor_tokens(call.method_type);
            let selector_type = params.first().cloned().unwrap_or_default();
            Some(self.resolve_descriptor_class(caller.class_id, &selector_type)?)
        } else {
            None
        };
        let mut labels = Vec::with_capacity(call.arguments.len());
        for &index in call.arguments {
            let label = match (cp.entry(index), enum_class) {
                (ConstantPoolEntry::Class { .. }, _) => SwitchLabel::Class(self.resolve_symbolic_class(caller.class_id, cp, index)?),
                (ConstantPoolEntry::String { string_index }, None) => SwitchLabel::String(cp.string_value(*string_index)),
                (ConstantPoolEntry::String { string_index }, Some(class)) => {
                    SwitchLabel::Enum { class, name: cp.string_value(*string_index) }
                }
                (ConstantPoolEntry::Integer(value), None) => SwitchLabel::Int(*value),
                (ConstantPoolEntry::Dynamic { .. }, _) => self.enum_desc_label(caller, index)?,
                (other, _) => {
                    let detail = format!("label with illegal type found: {other:?}");
                    return Err(self.bootstrap_error(detail));
                }
            };
            labels.push(label);
        }
        let null_first = is_enum && !labels.is_empty() && labels.iter().all(|l| matches!(l, SwitchLabel::Enum { .. }));
        Ok(CallSite::Switch(Rc::new(SwitchSite { labels, null_first })))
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
            let detail = format!("label with illegal type found: {:?}", cp.entry(index));
            return Err(self.bootstrap_error(detail));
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
