//! What a redefinition may change. `Vm::load_class` redefines a class as
//! JVMTI `RedefineClasses` does: "The redefinition may change method
//! bodies, the constant pool and attributes (unless explicitly
//! prohibited). The redefinition must not add, remove or rename fields or
//! methods, change the signatures of methods, change modifiers, or change
//! inheritance. The redefinition must not change the NestHost, NestMembers,
//! PermittedSubclasses, or Record attributes." The checks are HotSpot's
//! (`VM_RedefineClasses::compare_and_normalize_class_versions`), in its
//! order and with the messages `java.lang.instrument` gives its errors.
//!
//! Every other attribute may change: the Signature attributes, the
//! annotations, MethodParameters, and InnerClasses, to which a new
//! reference in a method body adds entries. The VM reads those from the
//! current class file each time. The generic types Java code resolved from
//! the Signature attributes depend on the declarations of other classes
//! too, so a redefinition of any class has them resolved again (see
//! `Vm::begin_generic_generation`). A Field, Method, Constructor or
//! RecordComponent got before a redefinition keeps the signature of the
//! class file it was got from, as the JDK's does, and resolves it through
//! the current declarations: one naming a type variable the redefinition
//! renamed throws `TypeNotPresentException`.

use crate::class_file::{Attribute, ClassFile, ConstantPool, RecordComponentInfo};

use super::{ACC_FINAL, ACC_PRIVATE, ACC_STATIC};

const ACC_NATIVE: u16 = 0x0100;

/// What redefining `old` as `new` changes that JVMTI does not allow, in the
/// words of `java.lang.instrument`'s `UnsupportedOperationException`;
/// `None` if it may change what it changes.
pub(super) fn unsupported_redefinition(old: &ClassFile, new: &ClassFile) -> Option<&'static str> {
    if supertypes(old) != supertypes(new) {
        return Some("change superclass or interfaces");
    }
    if nest_host(old) != nest_host(new)
        || class_set(old, nest_members) != class_set(new, nest_members)
        || record(old) != record(new)
        || class_set(old, permitted_subclasses) != class_set(new, permitted_subclasses)
    {
        return Some("change the class NestHost, NestMembers, Record, or PermittedSubclasses attribute");
    }
    if old.access_flags != new.access_flags {
        return Some("change the class modifiers");
    }
    if fields(old) != fields(new) {
        return Some("change the schema (add/remove fields)");
    }
    // As HotSpot allows by default, a private method that is static or
    // final may be added or deleted.
    let may_come_and_go = |flags: u16| flags & ACC_PRIVATE != 0 && flags & (ACC_STATIC | ACC_FINAL) != 0;
    let (old_methods, new_methods) = (methods(old), methods(new));
    for (key, flags) in &new_methods {
        match old_methods.iter().find(|(k, _)| k == key) {
            // Whether a method is native may change, as HotSpot allows.
            Some((_, old_flags)) if (old_flags ^ flags) & !ACC_NATIVE != 0 => return Some("change method modifiers"),
            None if !may_come_and_go(*flags) => return Some("add a method"),
            _ => {}
        }
    }
    if old_methods.iter().any(|(key, flags)| !new_methods.iter().any(|(k, _)| k == key) && !may_come_and_go(*flags)) {
        return Some("delete a method");
    }
    None
}

/// The superclass, and the superinterfaces in their order.
fn supertypes(class: &ClassFile) -> (Option<&str>, Vec<&str>) {
    let cp = &class.constant_pool;
    let superclass = (class.super_class != 0).then(|| cp.class_name(class.super_class));
    (superclass, class.interfaces.iter().map(|&i| cp.class_name(i)).collect())
}

fn nest_host(class: &ClassFile) -> Option<&str> {
    class.attributes.iter().find_map(|a| match a {
        Attribute::NestHost { host_class_index } => Some(class.constant_pool.class_name(*host_class_index)),
        _ => None,
    })
}

fn nest_members(attribute: &Attribute) -> Option<&[u16]> {
    match attribute {
        Attribute::NestMembers { classes } => Some(classes),
        _ => None,
    }
}

fn permitted_subclasses(attribute: &Attribute) -> Option<&[u16]> {
    match attribute {
        Attribute::PermittedSubclasses { classes } => Some(classes),
        _ => None,
    }
}

/// The classes an attribute `classes_of` finds lists, in no order, as
/// JVMS gives them none; `None` without the attribute.
fn class_set(class: &ClassFile, classes_of: fn(&Attribute) -> Option<&[u16]>) -> Option<Vec<&str>> {
    let classes = class.attributes.iter().find_map(classes_of)?;
    let mut names: Vec<&str> = classes.iter().map(|&i| class.constant_pool.class_name(i)).collect();
    names.sort_unstable();
    Some(names)
}

/// The record components, each its name, descriptor and Signature; their
/// annotations may change.
fn record(class: &ClassFile) -> Option<Vec<(&str, &str, Option<&str>)>> {
    let cp = &class.constant_pool;
    let components: &[RecordComponentInfo] = class.attributes.iter().find_map(|a| match a {
        Attribute::Record { components } => Some(components.as_slice()),
        _ => None,
    })?;
    Some(components.iter().map(|c| (cp.utf8(c.name_index), cp.utf8(c.descriptor_index), signature(cp, &c.attributes))).collect())
}

fn signature<'a>(cp: &'a ConstantPool, attributes: &[Attribute]) -> Option<&'a str> {
    attributes.iter().find_map(|a| match a {
        Attribute::Signature { signature_index } => Some(cp.utf8(*signature_index)),
        _ => None,
    })
}

/// The fields in their order, each its name, descriptor and modifiers.
fn fields(class: &ClassFile) -> Vec<(&str, &str, u16)> {
    let cp = &class.constant_pool;
    class.fields.iter().map(|f| (cp.utf8(f.name_index), cp.utf8(f.descriptor_index), f.access_flags)).collect()
}

/// The methods, each its name and descriptor, and its modifiers.
fn methods(class: &ClassFile) -> Vec<((&str, &str), u16)> {
    let cp = &class.constant_pool;
    class.methods.iter().map(|m| ((cp.utf8(m.name_index), cp.utf8(m.descriptor_index)), m.access_flags)).collect()
}
