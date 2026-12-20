//! What a redefinition may change. `Vm::load_class` redefines a class as
//! JVMTI `RedefineClasses` does, keeping its identity and its state, and
//! here more strictly than HotSpot: only its method bodies may change.
//! Everything else the class file declares, the attributes of the class, its
//! fields, its methods and its record components included, must stay as it
//! was, so that what the VM and the Java code derived from it, such as the
//! generic information a `Class` caches, stays true. As the constant pool
//! may change with the bodies, the declarations are compared by what their
//! constant pool indices refer to.

use std::collections::HashMap;
use std::fmt::Write;

use crate::class_file::{Attribute, ClassFile, ConstantPool, ConstantPoolEntry};

use super::{ACC_FINAL, ACC_PRIVATE, ACC_STATIC};

/// What redefining `old` as `new` changes beyond method bodies, in the words
/// of JVMTI's `UnsupportedOperationException`; `None` if it changes nothing
/// else. As HotSpot allows, a private method that is static or final may be
/// added or deleted.
pub(super) fn unsupported_redefinition(old: &ClassFile, new: &ClassFile) -> Option<&'static str> {
    let (old, new) = (Declarations::of(old), Declarations::of(new));
    if (old.superclass, &old.interfaces) != (new.superclass, &new.interfaces) {
        return Some("change superclass or interfaces");
    }
    if old.access_flags != new.access_flags {
        return Some("change the class modifiers");
    }
    let schema = |o: &Member, n: &Member| (o.name, o.descriptor, o.access_flags) == (n.name, n.descriptor, n.access_flags);
    if old.fields.len() != new.fields.len() || !old.fields.iter().zip(&new.fields).all(|(o, n)| schema(o, n)) {
        return Some("change the schema (add/remove fields)");
    }
    if old.fields.iter().zip(&new.fields).any(|(o, n)| o.attributes != n.attributes) {
        return Some("change the attributes of a field");
    }
    let may_come_and_go = |flags: u16| flags & ACC_PRIVATE != 0 && flags & (ACC_STATIC | ACC_FINAL) != 0;
    for (key, method) in &new.methods {
        match old.methods.get(key) {
            Some(old_method) if old_method.access_flags != method.access_flags => return Some("change method modifiers"),
            Some(old_method) if old_method.attributes != method.attributes => return Some("change the attributes of a method"),
            None if !may_come_and_go(method.access_flags) => return Some("add a method"),
            _ => {}
        }
    }
    if old.methods.iter().any(|(key, m)| !new.methods.contains_key(key) && !may_come_and_go(m.access_flags)) {
        return Some("delete a method");
    }
    if old.attributes != new.attributes {
        return Some("change the attributes of the class");
    }
    if old.version != new.version {
        return Some("change the class file version");
    }
    None
}

/// A class file without its method bodies, its constant pool references
/// replaced by what they refer to.
struct Declarations<'a> {
    version: (u16, u16),
    access_flags: u16,
    superclass: Option<&'a str>,
    interfaces: Vec<&'a str>,
    fields: Vec<Member<'a>>,
    methods: HashMap<(&'a str, &'a str), Member<'a>>,
    attributes: Vec<String>,
}

struct Member<'a> {
    name: &'a str,
    descriptor: &'a str,
    access_flags: u16,
    attributes: Vec<String>,
}

impl<'a> Declarations<'a> {
    fn of(class: &'a ClassFile) -> Self {
        let cp = &class.constant_pool;
        let member = |access_flags, name_index, descriptor_index, attributes: &[Attribute]| Member {
            name: cp.utf8(name_index),
            descriptor: cp.utf8(descriptor_index),
            access_flags,
            attributes: declared_attributes(cp, attributes),
        };
        Declarations {
            version: (class.major_version, class.minor_version),
            access_flags: class.access_flags,
            superclass: (class.super_class != 0).then(|| cp.class_name(class.super_class)),
            interfaces: class.interfaces.iter().map(|&i| cp.class_name(i)).collect(),
            fields: class
                .fields
                .iter()
                .map(|f| member(f.access_flags, f.name_index, f.descriptor_index, &f.attributes))
                .collect(),
            methods: class
                .methods
                .iter()
                .map(|m| member(m.access_flags, m.name_index, m.descriptor_index, &m.attributes))
                .map(|m| ((m.name, m.descriptor), m))
                .collect(),
            attributes: declared_attributes(cp, &class.attributes),
        }
    }
}

/// `attributes` as they read, but for those of method bodies.
fn declared_attributes(cp: &ConstantPool, attributes: &[Attribute]) -> Vec<String> {
    attributes.iter().filter_map(|a| declared_attribute(cp, a)).collect()
}

/// `attribute` as it reads, each constant pool index replaced by what it
/// refers to; `None` for an attribute of a method body.
fn declared_attribute(cp: &ConstantPool, attribute: &Attribute) -> Option<String> {
    let constant = |index: u16| constant(cp, index);
    let constants = |indices: &[u16]| indices.iter().map(|&i| constant(i)).collect::<Vec<_>>().join(", ");
    Some(match attribute {
        // The body of a method, and the bootstrap methods of its
        // invokedynamic instructions and dynamic constants.
        Attribute::Code(_) | Attribute::BootstrapMethods(_) => return None,
        // Attributes of a Code attribute.
        Attribute::LineNumberTable(_) | Attribute::LocalVariableTable(_) => return None,
        Attribute::ConstantValue { constantvalue_index } => format!("ConstantValue {}", constant(*constantvalue_index)),
        Attribute::Exceptions { exception_index_table } => format!("Exceptions {}", constants(exception_index_table)),
        Attribute::SourceFile { sourcefile_index } => format!("SourceFile {}", constant(*sourcefile_index)),
        Attribute::Signature { signature_index } => format!("Signature {}", constant(*signature_index)),
        Attribute::InnerClasses(entries) => {
            let entries = entries.iter().map(|e| {
                format!(
                    "{} in {} as {} {:#06x}",
                    constant(e.inner_class_info_index),
                    constant(e.outer_class_info_index),
                    constant(e.inner_name_index),
                    e.inner_class_access_flags
                )
            });
            format!("InnerClasses {}", entries.collect::<Vec<_>>().join(", "))
        }
        Attribute::EnclosingMethod { class_index, method_index } => {
            format!("EnclosingMethod {} {}", constant(*class_index), constant(*method_index))
        }
        Attribute::NestHost { host_class_index } => format!("NestHost {}", constant(*host_class_index)),
        Attribute::NestMembers { classes } => format!("NestMembers {}", constants(classes)),
        Attribute::PermittedSubclasses { classes } => format!("PermittedSubclasses {}", constants(classes)),
        Attribute::Record { components } => {
            let components = components.iter().map(|c| {
                let attributes = declared_attributes(cp, &c.attributes);
                format!("{} {} [{}]", constant(c.name_index), constant(c.descriptor_index), attributes.join("; "))
            });
            format!("Record {}", components.collect::<Vec<_>>().join(", "))
        }
        Attribute::MethodParameters(entries) => {
            let entries = entries.iter().map(|e| format!("{} {:#06x}", constant(e.name_index), e.access_flags));
            format!("MethodParameters {}", entries.collect::<Vec<_>>().join(", "))
        }
        Attribute::Unknown { name, data } => format!("{name} {}", unparsed_attribute(cp, name, data)),
    })
}

/// The constant at `index`, as it reads; `-` for index 0, which refers to none.
fn constant(cp: &ConstantPool, index: u16) -> String {
    let entries: &[ConstantPoolEntry] = &cp.entries;
    let Some(entry) = entries.get(index as usize).filter(|_| index != 0) else {
        return if index == 0 { "-".to_owned() } else { format!("#{index}") };
    };
    match entry {
        ConstantPoolEntry::Placeholder => format!("#{index}"),
        ConstantPoolEntry::Utf8(s) => format!("{s:?}"),
        ConstantPoolEntry::Utf16(units) => format!("{units:?}"),
        ConstantPoolEntry::Integer(v) => format!("int {v}"),
        ConstantPoolEntry::Float(v) => format!("float {:#x}", v.to_bits()),
        ConstantPoolEntry::Long(v) => format!("long {v}"),
        ConstantPoolEntry::Double(v) => format!("double {:#x}", v.to_bits()),
        ConstantPoolEntry::Class { name_index } => format!("class {}", constant(cp, *name_index)),
        ConstantPoolEntry::String { string_index } => format!("string {}", constant(cp, *string_index)),
        ConstantPoolEntry::Fieldref { class_index, name_and_type_index }
        | ConstantPoolEntry::Methodref { class_index, name_and_type_index }
        | ConstantPoolEntry::InterfaceMethodref { class_index, name_and_type_index } => {
            format!("{}.{}", constant(cp, *class_index), constant(cp, *name_and_type_index))
        }
        ConstantPoolEntry::NameAndType { name_index, descriptor_index } => {
            format!("{}:{}", constant(cp, *name_index), constant(cp, *descriptor_index))
        }
        ConstantPoolEntry::MethodHandle { reference_kind, reference_index } => {
            format!("handle {reference_kind} {}", constant(cp, *reference_index))
        }
        ConstantPoolEntry::MethodType { descriptor_index } => format!("type {}", constant(cp, *descriptor_index)),
        ConstantPoolEntry::Dynamic { bootstrap_method_attr_index, name_and_type_index }
        | ConstantPoolEntry::InvokeDynamic { bootstrap_method_attr_index, name_and_type_index } => {
            format!("dynamic {bootstrap_method_attr_index} {}", constant(cp, *name_and_type_index))
        }
        ConstantPoolEntry::Module { name_index } => format!("module {}", constant(cp, *name_index)),
        ConstantPoolEntry::Package { name_index } => format!("package {}", constant(cp, *name_index)),
    }
}

/// An attribute the class file parser keeps as bytes, as it reads: the
/// annotations of JVMS 4.7.16-4.7.22 with their constants, any other as
/// its bytes, which may hold constant pool indices this does not know of,
/// and so may differ between two class files that declare the same.
fn unparsed_attribute(cp: &ConstantPool, name: &str, data: &[u8]) -> String {
    let mut reader = Reader { cp, data, at: 0, out: String::new() };
    let read = match name {
        "RuntimeVisibleAnnotations" | "RuntimeInvisibleAnnotations" => reader.annotations(),
        "RuntimeVisibleParameterAnnotations" | "RuntimeInvisibleParameterAnnotations" => reader.parameter_annotations(),
        "RuntimeVisibleTypeAnnotations" | "RuntimeInvisibleTypeAnnotations" => reader.type_annotations(),
        "AnnotationDefault" => reader.element_value(),
        _ => None,
    };
    match read {
        Some(()) if reader.at == data.len() => reader.out,
        _ => format!("{data:?}"),
    }
}

/// Reads the annotations of an attribute, writing them with their constants.
struct Reader<'a> {
    cp: &'a ConstantPool,
    data: &'a [u8],
    at: usize,
    out: String,
}

impl Reader<'_> {
    fn u1(&mut self) -> Option<u8> {
        let value = *self.data.get(self.at)?;
        self.at += 1;
        let _ = write!(self.out, "{value} ");
        Some(value)
    }

    fn u2(&mut self) -> Option<u16> {
        let value = u16::from_be_bytes(self.data.get(self.at..self.at + 2)?.try_into().ok()?);
        self.at += 2;
        let _ = write!(self.out, "{value} ");
        Some(value)
    }

    fn constant(&mut self) -> Option<()> {
        let index = u16::from_be_bytes(self.data.get(self.at..self.at + 2)?.try_into().ok()?);
        self.at += 2;
        let _ = write!(self.out, "{} ", constant(self.cp, index));
        Some(())
    }

    fn repeat(&mut self, count: usize, mut read: impl FnMut(&mut Self) -> Option<()>) -> Option<()> {
        (0..count).try_for_each(|_| read(self))
    }

    /// JVMS 4.7.16.1 `element_value`.
    fn element_value(&mut self) -> Option<()> {
        match self.u1()? {
            b'B' | b'C' | b'D' | b'F' | b'I' | b'J' | b'S' | b'Z' | b's' | b'c' => self.constant(),
            b'e' => self.constant().and_then(|()| self.constant()),
            b'@' => self.annotation(),
            b'[' => {
                let count = self.u2()?;
                self.repeat(count as usize, Self::element_value)
            }
            _ => None,
        }
    }

    /// JVMS 4.7.16 `annotation`.
    fn annotation(&mut self) -> Option<()> {
        self.constant()?;
        let pairs = self.u2()?;
        self.repeat(pairs as usize, |r| r.constant().and_then(|()| r.element_value()))
    }

    fn annotations(&mut self) -> Option<()> {
        let count = self.u2()?;
        self.repeat(count as usize, Self::annotation)
    }

    fn parameter_annotations(&mut self) -> Option<()> {
        let parameters = self.u1()?;
        self.repeat(parameters as usize, Self::annotations)
    }

    /// JVMS 4.7.20 `type_annotation`: its target, its path, its annotation.
    fn type_annotation(&mut self) -> Option<()> {
        match self.u1()? {
            0x00 | 0x01 | 0x16 => self.u1().map(drop)?,
            0x10 | 0x17 | 0x42 | 0x43..=0x46 => self.u2().map(drop)?,
            0x11 | 0x12 => self.repeat(2, |r| r.u1().map(drop))?,
            0x13..=0x15 => {}
            0x40 | 0x41 => {
                let count = self.u2()?;
                self.repeat(count as usize * 3, |r| r.u2().map(drop))?
            }
            0x47..=0x4B => self.u2().and_then(|_| self.u1()).map(drop)?,
            _ => return None,
        }
        let path = self.u1()?;
        self.repeat(path as usize * 2, |r| r.u1().map(drop))?;
        self.annotation()
    }

    fn type_annotations(&mut self) -> Option<()> {
        let count = self.u2()?;
        self.repeat(count as usize, Self::type_annotation)
    }
}
