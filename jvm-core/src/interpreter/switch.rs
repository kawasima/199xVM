//! `SwitchBootstraps.typeSwitch` and `enumSwitch` (JDK 25): a call site's
//! labels are resolved once, when the site is linked, and kept in its cpCache
//! entry; each switch then tests the selector against them in order.

use std::rc::Rc;

use crate::class_file::{BootstrapMethod, ConstantPoolEntry};
use crate::heap::{JRef, JValue};

use super::class_identity::ClassId;
use super::cp_cache::CpCacheEntry;
use super::method::Method;
use super::Vm;

/// A case label of a pattern switch (JDK 25 `SwitchBootstraps`).
pub(crate) enum SwitchLabel {
    /// A type pattern: the selector is an instance of the class.
    Class(ClassId),
    /// A `String` constant, compared with `equals`.
    String(String),
    /// An `int` constant, compared with a `Number`'s `intValue` or a
    /// `Character`'s `charValue`.
    Int(i32),
    /// An enum constant: the selector is the constant `name` of the enum.
    Enum { class: ClassId, name: String },
}

impl Vm {
    /// The case index at a `typeSwitch` or `enumSwitch` call site, whose
    /// arguments are the selector and the restart index: the first label
    /// from the restart index on that matches the selector, the number of
    /// labels when none does, and -1 for a null selector. A failed guard
    /// restarts after its case.
    pub(super) fn type_switch(
        &mut self,
        caller: &Method,
        indy_index: u16,
        bootstrap: &BootstrapMethod,
        descriptor: &str,
        args: &[JValue],
    ) -> Result<JValue, String> {
        let selector = args.first().and_then(|v| v.as_ref()).cloned();
        let restart = args.get(1).map(|v| v.as_int().max(0) as usize).unwrap_or(0);
        let labels = self.switch_labels(caller, indy_index, bootstrap, descriptor)?;
        let Some(selector) = selector else {
            return Ok(JValue::Int(-1));
        };
        for (i, label) in labels.iter().enumerate().skip(restart) {
            if self.switch_label_matches(&selector, label)? {
                return Ok(JValue::Int(i as i32));
            }
        }
        Ok(JValue::Int(labels.len() as i32))
    }

    fn switch_labels(
        &mut self,
        caller: &Method,
        indy_index: u16,
        bootstrap: &BootstrapMethod,
        descriptor: &str,
    ) -> Result<Rc<[SwitchLabel]>, String> {
        if let Some(Some(CpCacheEntry::SwitchLabels(labels))) = caller.cache.borrow().get(indy_index as usize) {
            return Ok(Rc::clone(labels));
        }
        let bootstrap_name = method_handle_target(&caller.cp, bootstrap.bootstrap_method_ref)
            .map(|(_, name)| name)
            .unwrap_or_default();
        // enumSwitch names the constants of the enum its selector has.
        let enum_class = if bootstrap_name == "enumSwitch" {
            let (params, _) = Self::parse_method_descriptor_tokens(descriptor);
            let selector_type = params.first().cloned().unwrap_or_default();
            Some(self.resolve_descriptor_class(caller.class_id, &selector_type)?)
        } else {
            None
        };
        let mut labels = Vec::with_capacity(bootstrap.bootstrap_arguments.len());
        for &index in &bootstrap.bootstrap_arguments {
            let label = match (&caller.cp[index as usize], enum_class) {
                (ConstantPoolEntry::Class { .. }, _) => {
                    SwitchLabel::Class(self.resolve_symbolic_class(caller.class_id, &caller.cp, index)?)
                }
                (ConstantPoolEntry::String { string_index }, None) => SwitchLabel::String(utf8(&caller.cp, *string_index)?),
                (ConstantPoolEntry::String { string_index }, Some(class)) => {
                    SwitchLabel::Enum { class, name: utf8(&caller.cp, *string_index)? }
                }
                (ConstantPoolEntry::Integer(value), None) => SwitchLabel::Int(*value),
                (ConstantPoolEntry::Dynamic { .. }, None) => self.enum_desc_label(caller, index)?,
                (other, _) => {
                    let detail = format!("unsupported {bootstrap_name} label {other:?}");
                    return Err(self.vm_error("java/lang/BootstrapMethodError", detail));
                }
            };
            labels.push(label);
        }
        let labels: Rc<[SwitchLabel]> = labels.into();
        caller.cache.borrow_mut()[indy_index as usize] = Some(CpCacheEntry::SwitchLabels(Rc::clone(&labels)));
        Ok(labels)
    }

    /// An `EnumDesc` label, which javac writes as the dynamic constant
    /// `ConstantBootstraps.invoke(EnumDesc.of, ConstantBootstraps.invoke(ClassDesc.of, "binary.Name"), "NAME")`.
    fn enum_desc_label(&mut self, caller: &Method, index: u16) -> Result<SwitchLabel, String> {
        let cp: &[ConstantPoolEntry] = &caller.cp;
        let invoke_args = |index: u16, factory: &str| -> Option<Vec<u16>> {
            let ConstantPoolEntry::Dynamic { bootstrap_method_attr_index, .. } = cp.get(index as usize)? else {
                return None;
            };
            let bootstrap = caller.bootstrap_methods.get(*bootstrap_method_attr_index as usize)?;
            let (handle, args) = bootstrap.bootstrap_arguments.split_first()?;
            let (owner, name) = method_handle_target(cp, *handle)?;
            (method_handle_target(cp, bootstrap.bootstrap_method_ref)? == ("java/lang/invoke/ConstantBootstraps", "invoke")
                && (owner, name) == (factory, "of"))
                .then(|| args.to_vec())
        };
        let label = invoke_args(index, "java/lang/Enum$EnumDesc").and_then(|args| {
            let [class_desc, name] = args.as_slice() else { return None };
            let class_args = invoke_args(*class_desc, "java/lang/constant/ClassDesc")?;
            let [class_name] = class_args.as_slice() else { return None };
            Some((string_constant(cp, *class_name)?, string_constant(cp, *name)?))
        });
        let Some((class_name, name)) = label else {
            let detail = format!("unsupported typeSwitch label {:?}", cp.get(index as usize));
            return Err(self.vm_error("java/lang/BootstrapMethodError", detail));
        };
        let class = self.resolve_symbolic_class_name(caller.class_id, &class_name.replace('.', "/"))?;
        Ok(SwitchLabel::Enum { class, name })
    }

    fn switch_label_matches(&mut self, selector: &JRef, label: &SwitchLabel) -> Result<bool, String> {
        Ok(match label {
            SwitchLabel::Class(class) => self.object_is_instance_of(selector, *class),
            SwitchLabel::String(value) => selector.borrow().as_java_string() == Some(value.as_str()),
            SwitchLabel::Int(value) => {
                let unboxed = if self.is_instance_of_system(selector, "java/lang/Number") {
                    Some(self.invoke_virtual(Rc::clone(selector), "java/lang/Number", "intValue", "()I", vec![])?)
                } else if self.is_instance_of_system(selector, "java/lang/Character") {
                    Some(self.invoke_virtual(Rc::clone(selector), "java/lang/Character", "charValue", "()C", vec![])?)
                } else {
                    None
                };
                unboxed.is_some_and(|v| v.as_int() == *value)
            }
            SwitchLabel::Enum { class, name } => {
                self.object_is_instance_of(selector, *class) && {
                    let constant_name = selector.borrow().fields.get("name").and_then(|v| v.as_ref().cloned());
                    constant_name.is_some_and(|n| n.borrow().as_java_string() == Some(name.as_str()))
                }
            }
        })
    }

    fn is_instance_of_system(&mut self, obj: &JRef, class_name: &str) -> bool {
        self.system_class_id(class_name).is_some_and(|class| self.object_is_instance_of(obj, class))
    }
}

fn utf8(cp: &[ConstantPoolEntry], index: u16) -> Result<String, String> {
    match cp.get(index as usize) {
        Some(ConstantPoolEntry::Utf8(s)) => Ok(s.clone()),
        other => Err(format!("java/lang/ClassFormatError: expected Utf8 at #{index}, got {other:?}")),
    }
}

fn string_constant(cp: &[ConstantPoolEntry], index: u16) -> Option<String> {
    match cp.get(index as usize)? {
        ConstantPoolEntry::String { string_index } => utf8(cp, *string_index).ok(),
        _ => None,
    }
}

/// The class and name of the method a `CONSTANT_MethodHandle` refers to.
fn method_handle_target(cp: &[ConstantPoolEntry], index: u16) -> Option<(&str, &str)> {
    let ConstantPoolEntry::MethodHandle { reference_index, .. } = cp.get(index as usize)? else {
        return None;
    };
    let (class_index, nat_index) = match cp.get(*reference_index as usize)? {
        ConstantPoolEntry::Methodref { class_index, name_and_type_index }
        | ConstantPoolEntry::InterfaceMethodref { class_index, name_and_type_index } => (*class_index, *name_and_type_index),
        _ => return None,
    };
    let ConstantPoolEntry::Class { name_index } = cp.get(class_index as usize)? else {
        return None;
    };
    let ConstantPoolEntry::NameAndType { name_index: method_name_index, .. } = cp.get(nat_index as usize)? else {
        return None;
    };
    match (cp.get(*name_index as usize)?, cp.get(*method_name_index as usize)?) {
        (ConstantPoolEntry::Utf8(class), ConstantPoolEntry::Utf8(name)) => Some((class.as_str(), name.as_str())),
        _ => None,
    }
}
