//! Java class file parser.
//!
//! Parses the binary `.class` format as specified in JVMS §4.
//! Supports class file versions up to 69 (Java 25).

use std::rc::Rc;

use crate::interpreter::cp_cache::{self, CpCache};

/// Magic number that starts every `.class` file.
const MAGIC: u32 = 0xCAFE_BABE;

/// The UTF-16 code units of a Modified UTF-8 byte sequence (JVMS 4.4.7),
/// which may hold unpaired surrogates.
fn decode_modified_utf8(bytes: &[u8]) -> Result<Vec<u16>, String> {
    let mut utf16 = Vec::with_capacity(bytes.len());
    let mut i = 0usize;
    while i < bytes.len() {
        let b0 = bytes[i];
        if b0 & 0x80 == 0 {
            if b0 == 0 {
                return Err("Modified UTF-8 contains raw NUL byte".to_owned());
            }
            utf16.push(u16::from(b0));
            i += 1;
            continue;
        }
        if b0 & 0xE0 == 0xC0 {
            if i + 1 >= bytes.len() {
                return Err("Truncated Modified UTF-8 two-byte sequence".to_owned());
            }
            let b1 = bytes[i + 1];
            if b1 & 0xC0 != 0x80 {
                return Err("Invalid Modified UTF-8 continuation byte".to_owned());
            }
            let value = (u16::from(b0 & 0x1F) << 6) | u16::from(b1 & 0x3F);
            utf16.push(value);
            i += 2;
            continue;
        }
        if b0 & 0xF0 == 0xE0 {
            if i + 2 >= bytes.len() {
                return Err("Truncated Modified UTF-8 three-byte sequence".to_owned());
            }
            let b1 = bytes[i + 1];
            let b2 = bytes[i + 2];
            if (b1 & 0xC0 != 0x80) || (b2 & 0xC0 != 0x80) {
                return Err("Invalid Modified UTF-8 continuation byte".to_owned());
            }
            let value = (u16::from(b0 & 0x0F) << 12)
                | (u16::from(b1 & 0x3F) << 6)
                | u16::from(b2 & 0x3F);
            utf16.push(value);
            i += 3;
            continue;
        }
        return Err(format!("Unsupported Modified UTF-8 leading byte: 0x{b0:02X}"));
    }
    Ok(utf16)
}

/// A parsed Java class file.
#[derive(Debug, Clone)]
pub struct ClassFile {
    pub minor_version: u16,
    pub major_version: u16,
    pub constant_pool: ConstantPool,
    pub access_flags: u16,
    pub this_class: u16,
    pub super_class: u16,
    pub interfaces: Vec<u16>,
    pub fields: Vec<FieldInfo>,
    pub methods: Vec<MethodInfo>,
    pub attributes: Vec<Attribute>,
}

/// Constant pool wrapper with 1-based indexing (index 0 is unused per spec).
///
/// `entries` is wrapped in `Rc` so cloning the constant pool (e.g. when
/// passing it to `run_frame`) is O(1) instead of O(n).
pub struct ConstantPool {
    pub(crate) entries: Rc<Vec<ConstantPoolEntry>>,
    /// Per-constant-pool resolution cache (HotSpot cpCache pattern).
    /// Lazily populated on first use of each entry.
    pub(crate) cache: CpCache,
}

impl std::fmt::Debug for ConstantPool {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ConstantPool")
            .field("entries", &self.entries)
            .field("cache_len", &self.cache.borrow().len())
            .finish()
    }
}

impl Clone for ConstantPool {
    fn clone(&self) -> Self {
        Self {
            entries: Rc::clone(&self.entries),
            cache: Rc::clone(&self.cache),
        }
    }
}

impl std::ops::Deref for ConstantPool {
    type Target = [ConstantPoolEntry];

    fn deref(&self) -> &[ConstantPoolEntry] {
        &self.entries
    }
}

impl ConstantPool {
    fn new(entries: Vec<ConstantPoolEntry>) -> Self {
        let len = entries.len();
        Self {
            entries: Rc::new(entries),
            cache: cp_cache::new_cp_cache(len),
        }
    }

    /// The name or descriptor at `index`.
    pub fn utf8(&self, index: u16) -> &str {
        self.entries.utf8(index)
    }

    /// The name of the class at `index`.
    pub fn class_name(&self, index: u16) -> &str {
        self.entries.class_name(index)
    }

    /// The name and descriptor of the NameAndType at `index`.
    pub fn name_and_type(&self, index: u16) -> (&str, &str) {
        self.entries.name_and_type(index)
    }
}

/// Reading a constant pool that `parse` checked. Every index the class file
/// uses as a reference of some kind (a class name, a NameAndType, the member
/// of a method handle, ...) refers to an entry of that kind, and every name
/// and descriptor is a `Utf8`, so these accessors find what they look for.
/// Only the operands of instructions and the static arguments of bootstrap
/// methods may be any loadable constant; their users match on the entry.
pub(crate) trait ConstantPoolRefs {
    fn entry(&self, index: u16) -> &ConstantPoolEntry;

    /// The name or descriptor at `index`.
    fn utf8(&self, index: u16) -> &str {
        match self.entry(index) {
            ConstantPoolEntry::Utf8(s) => s,
            other => unreachable!("checked: cp[{index}] is a name, not {other:?}"),
        }
    }

    /// The name of the class at `index`.
    fn class_name(&self, index: u16) -> &str {
        match self.entry(index) {
            ConstantPoolEntry::Class { name_index } => self.utf8(*name_index),
            other => unreachable!("checked: cp[{index}] is a class, not {other:?}"),
        }
    }

    /// The name and descriptor of the NameAndType at `index`.
    fn name_and_type(&self, index: u16) -> (&str, &str) {
        match self.entry(index) {
            ConstantPoolEntry::NameAndType { name_index, descriptor_index } => {
                (self.utf8(*name_index), self.utf8(*descriptor_index))
            }
            other => unreachable!("checked: cp[{index}] is a NameAndType, not {other:?}"),
        }
    }

    /// The class, name and descriptor of the Fieldref, Methodref or
    /// InterfaceMethodref at `index`.
    fn member_ref(&self, index: u16) -> (&str, &str, &str) {
        match self.entry(index) {
            ConstantPoolEntry::Fieldref { class_index, name_and_type_index }
            | ConstantPoolEntry::Methodref { class_index, name_and_type_index }
            | ConstantPoolEntry::InterfaceMethodref { class_index, name_and_type_index } => {
                let (name, descriptor) = self.name_and_type(*name_and_type_index);
                (self.class_name(*class_index), name, descriptor)
            }
            other => unreachable!("checked: cp[{index}] is a member reference, not {other:?}"),
        }
    }

    /// The kind and the member of the MethodHandle at `index`.
    fn method_handle(&self, index: u16) -> (u8, &str, &str, &str) {
        match self.entry(index) {
            ConstantPoolEntry::MethodHandle { reference_kind, reference_index } => {
                let (class, name, descriptor) = self.member_ref(*reference_index);
                (*reference_kind, class, name, descriptor)
            }
            other => unreachable!("checked: cp[{index}] is a MethodHandle, not {other:?}"),
        }
    }

    /// The characters of the `Utf8` at `index`, as a Java string: the
    /// contents of a CONSTANT_String or of a string in an annotation, which
    /// may hold unpaired surrogates.
    fn string_value(&self, index: u16) -> crate::heap::JavaStringValue {
        match self.entry(index) {
            ConstantPoolEntry::Utf8(s) => crate::heap::JavaStringValue::new(s.as_str()),
            ConstantPoolEntry::Utf16(units) => crate::heap::JavaStringValue::from_utf16(units.to_vec()),
            other => unreachable!("checked: cp[{index}] is a string, not {other:?}"),
        }
    }
}

impl ConstantPoolRefs for [ConstantPoolEntry] {
    fn entry(&self, index: u16) -> &ConstantPoolEntry {
        &self[index as usize]
    }
}

fn is_name(entry: &ConstantPoolEntry) -> bool {
    matches!(entry, ConstantPoolEntry::Utf8(_))
}

fn is_string(entry: &ConstantPoolEntry) -> bool {
    matches!(entry, ConstantPoolEntry::Utf8(_) | ConstantPoolEntry::Utf16(_))
}

fn is_class(entry: &ConstantPoolEntry) -> bool {
    matches!(entry, ConstantPoolEntry::Class { .. })
}

fn is_name_and_type(entry: &ConstantPoolEntry) -> bool {
    matches!(entry, ConstantPoolEntry::NameAndType { .. })
}

/// An entry `ldc`, `ConstantValue` or a bootstrap argument may load (JVMS 4.4).
fn is_loadable(entry: &ConstantPoolEntry) -> bool {
    use ConstantPoolEntry::*;
    matches!(
        entry,
        Integer(_) | Float(_) | Long(_) | Double(_) | Class { .. } | String { .. } | MethodHandle { .. } | MethodType { .. } | Dynamic { .. }
    )
}

/// `cp[index]` exists and is what `what` must refer to. A `Utf8` with
/// unpaired surrogates is a string, never a name: names are kept as Rust
/// strings, so a class naming something with one is rejected here.
fn check_ref(cp: &[ConstantPoolEntry], index: u16, what: &str, kind: fn(&ConstantPoolEntry) -> bool) -> Result<(), String> {
    match cp.get(index as usize) {
        Some(entry) if index != 0 && kind(entry) => Ok(()),
        Some(ConstantPoolEntry::Utf16(_)) => Err(format!("Illegal {what} at constant pool index {index}: unpaired surrogate")),
        entry => Err(format!("Invalid {what} reference to constant pool index {index}: {entry:?}")),
    }
}

/// The references between constant pool entries (JVMS 4.4).
fn check_constant_pool(cp: &[ConstantPoolEntry]) -> Result<(), String> {
    use ConstantPoolEntry::*;
    for entry in cp {
        match entry {
            Class { name_index } => check_ref(cp, *name_index, "class name", is_name)?,
            String { string_index } => check_ref(cp, *string_index, "string", is_string)?,
            Fieldref { class_index, name_and_type_index }
            | Methodref { class_index, name_and_type_index }
            | InterfaceMethodref { class_index, name_and_type_index } => {
                check_ref(cp, *class_index, "member class", is_class)?;
                check_ref(cp, *name_and_type_index, "member NameAndType", is_name_and_type)?;
            }
            NameAndType { name_index, descriptor_index } => {
                check_ref(cp, *name_index, "name", is_name)?;
                check_ref(cp, *descriptor_index, "descriptor", is_name)?;
            }
            MethodHandle { reference_kind, reference_index } => {
                let kind: fn(&ConstantPoolEntry) -> bool = match reference_kind {
                    1..=4 => |e| matches!(e, Fieldref { .. }),
                    5 | 8 => |e| matches!(e, Methodref { .. }),
                    6 | 7 => |e| matches!(e, Methodref { .. } | InterfaceMethodref { .. }),
                    9 => |e| matches!(e, InterfaceMethodref { .. }),
                    _ => return Err(format!("Invalid method handle kind {reference_kind}")),
                };
                check_ref(cp, *reference_index, "method handle member", kind)?;
            }
            MethodType { descriptor_index } => check_ref(cp, *descriptor_index, "method type", is_name)?,
            Dynamic { name_and_type_index, .. } | InvokeDynamic { name_and_type_index, .. } => {
                check_ref(cp, *name_and_type_index, "dynamic NameAndType", is_name_and_type)?;
            }
            Module { name_index } | Package { name_index } => check_ref(cp, *name_index, "module or package name", is_name)?,
            Placeholder | Utf8(_) | Utf16(_) | Integer(_) | Float(_) | Long(_) | Double(_) => {}
        }
    }
    Ok(())
}

/// What the attributes `parse` reads refer to. Optional references are 0.
fn check_attribute_references(cp: &[ConstantPoolEntry], attribute: &Attribute) -> Result<(), String> {
    let optional = |index: u16, what: &str, kind: fn(&ConstantPoolEntry) -> bool| {
        if index == 0 { Ok(()) } else { check_ref(cp, index, what, kind) }
    };
    match attribute {
        Attribute::Code(code) => {
            for entry in &code.exception_table {
                optional(entry.catch_type, "catch type", is_class)?;
            }
        }
        Attribute::ConstantValue { constantvalue_index } => {
            check_ref(cp, *constantvalue_index, "constant value", |e| {
                matches!(e, ConstantPoolEntry::Integer(_) | ConstantPoolEntry::Float(_) | ConstantPoolEntry::Long(_) | ConstantPoolEntry::Double(_) | ConstantPoolEntry::String { .. })
            })?;
        }
        Attribute::BootstrapMethods(methods) => {
            for method in methods {
                check_ref(cp, method.bootstrap_method_ref, "bootstrap method", |e| matches!(e, ConstantPoolEntry::MethodHandle { .. }))?;
                for &argument in &method.bootstrap_arguments {
                    check_ref(cp, argument, "bootstrap argument", is_loadable)?;
                }
            }
        }
        Attribute::Exceptions { exception_index_table } => {
            for &index in exception_index_table {
                check_ref(cp, index, "exception", is_class)?;
            }
        }
        Attribute::LocalVariableTable(entries) => {
            for entry in entries {
                check_ref(cp, entry.name_index, "local variable name", is_name)?;
                check_ref(cp, entry.descriptor_index, "local variable descriptor", is_name)?;
            }
        }
        Attribute::SourceFile { sourcefile_index: index } | Attribute::Signature { signature_index: index } => {
            check_ref(cp, *index, "attribute name", is_name)?;
        }
        Attribute::InnerClasses(entries) => {
            for entry in entries {
                check_ref(cp, entry.inner_class_info_index, "inner class", is_class)?;
                optional(entry.outer_class_info_index, "outer class", is_class)?;
                optional(entry.inner_name_index, "inner class name", is_name)?;
            }
        }
        Attribute::EnclosingMethod { class_index, method_index } => {
            check_ref(cp, *class_index, "enclosing class", is_class)?;
            optional(*method_index, "enclosing method", is_name_and_type)?;
        }
        Attribute::NestHost { host_class_index } => check_ref(cp, *host_class_index, "nest host", is_class)?,
        Attribute::NestMembers { classes } | Attribute::PermittedSubclasses { classes } => {
            for &index in classes {
                check_ref(cp, index, "class", is_class)?;
            }
        }
        Attribute::Record { components } => {
            for component in components {
                check_ref(cp, component.name_index, "record component name", is_name)?;
                check_ref(cp, component.descriptor_index, "record component descriptor", is_name)?;
            }
        }
        Attribute::MethodParameters(parameters) => {
            for parameter in parameters {
                optional(parameter.name_index, "parameter name", is_name)?;
            }
        }
        Attribute::LineNumberTable(_) | Attribute::Unknown { .. } => {}
    }
    Ok(())
}

/// Each `CONSTANT_Dynamic` and `CONSTANT_InvokeDynamic` names a bootstrap
/// method of the class's `BootstrapMethods` attribute (JVMS 4.4.10).
fn check_bootstrap_references(cp: &[ConstantPoolEntry], attributes: &[Attribute]) -> Result<(), String> {
    let count = attributes
        .iter()
        .find_map(|a| if let Attribute::BootstrapMethods(methods) = a { Some(methods.len()) } else { None })
        .unwrap_or(0);
    for (index, entry) in cp.iter().enumerate() {
        if let ConstantPoolEntry::Dynamic { bootstrap_method_attr_index, .. }
        | ConstantPoolEntry::InvokeDynamic { bootstrap_method_attr_index, .. } = entry
        {
            if *bootstrap_method_attr_index as usize >= count {
                return Err(format!("Constant pool index {index} names bootstrap method {bootstrap_method_attr_index}, of {count}"));
            }
        }
    }
    Ok(())
}

/// A single constant pool entry (JVMS §4.4).
#[derive(Debug, Clone)]
pub enum ConstantPoolEntry {
    /// Placeholder for the second slot of Long/Double (spec §4.4.5).
    Placeholder,
    Utf8(String),
    /// A CONSTANT_Utf8 whose characters are not valid UTF-16: a string
    /// constant with an unpaired surrogate. It names no class or member.
    Utf16(Rc<[u16]>),
    Integer(i32),
    Float(f32),
    Long(i64),
    Double(f64),
    Class { name_index: u16 },
    String { string_index: u16 },
    Fieldref { class_index: u16, name_and_type_index: u16 },
    Methodref { class_index: u16, name_and_type_index: u16 },
    InterfaceMethodref { class_index: u16, name_and_type_index: u16 },
    NameAndType { name_index: u16, descriptor_index: u16 },
    MethodHandle { reference_kind: u8, reference_index: u16 },
    MethodType { descriptor_index: u16 },
    Dynamic { bootstrap_method_attr_index: u16, name_and_type_index: u16 },
    InvokeDynamic { bootstrap_method_attr_index: u16, name_and_type_index: u16 },
    Module { name_index: u16 },
    Package { name_index: u16 },
}

/// Field metadata.
#[derive(Debug, Clone)]
pub struct FieldInfo {
    pub access_flags: u16,
    pub name_index: u16,
    pub descriptor_index: u16,
    pub attributes: Vec<Attribute>,
}

/// Method metadata including bytecode.
#[derive(Debug, Clone)]
pub struct MethodInfo {
    pub access_flags: u16,
    pub name_index: u16,
    pub descriptor_index: u16,
    pub attributes: Vec<Attribute>,
}

impl MethodInfo {
    /// Extract the `Code` attribute if present.
    pub fn code(&self) -> Option<&CodeAttribute> {
        self.attributes.iter().find_map(|a| {
            if let Attribute::Code(code) = a {
                Some(code)
            } else {
                None
            }
        })
    }
}

/// A class/method/field attribute (JVMS §4.7).
#[derive(Debug, Clone)]
pub enum Attribute {
    Code(CodeAttribute),
    ConstantValue { constantvalue_index: u16 },
    BootstrapMethods(Vec<BootstrapMethod>),
    Exceptions { exception_index_table: Vec<u16> },
    LineNumberTable(Vec<LineNumberEntry>),
    LocalVariableTable(Vec<LocalVariableEntry>),
    SourceFile { sourcefile_index: u16 },
    Signature { signature_index: u16 },
    InnerClasses(Vec<InnerClassEntry>),
    EnclosingMethod { class_index: u16, method_index: u16 },
    NestHost { host_class_index: u16 },
    NestMembers { classes: Vec<u16> },
    PermittedSubclasses { classes: Vec<u16> },
    Record { components: Vec<RecordComponentInfo> },
    MethodParameters(Vec<MethodParameterEntry>),
    Unknown { name: String, data: Vec<u8> },
}

/// The `Code` attribute containing bytecode and exception table.
#[derive(Debug, Clone)]
pub struct CodeAttribute {
    pub max_stack: u16,
    pub max_locals: u16,
    pub code: Vec<u8>,
    pub exception_table: Vec<ExceptionTableEntry>,
    pub attributes: Vec<Attribute>,
}

/// One entry in an exception table.
#[derive(Debug, Clone)]
pub struct ExceptionTableEntry {
    pub start_pc: u16,
    pub end_pc: u16,
    pub handler_pc: u16,
    pub catch_type: u16,
}

/// One bootstrap method referenced by `invokedynamic`.
#[derive(Debug, Clone)]
pub struct BootstrapMethod {
    pub bootstrap_method_ref: u16,
    pub bootstrap_arguments: Vec<u16>,
}

#[derive(Debug, Clone)]
pub struct LineNumberEntry {
    pub start_pc: u16,
    pub line_number: u16,
}

#[derive(Debug, Clone)]
pub struct LocalVariableEntry {
    pub start_pc: u16,
    pub length: u16,
    pub name_index: u16,
    pub descriptor_index: u16,
    pub index: u16,
}

#[derive(Debug, Clone)]
pub struct InnerClassEntry {
    pub inner_class_info_index: u16,
    pub outer_class_info_index: u16,
    pub inner_name_index: u16,
    pub inner_class_access_flags: u16,
}

/// A parameter of a `MethodParameters` attribute (JVMS 4.7.24); a
/// `name_index` of 0 is a parameter without a name.
#[derive(Debug, Clone)]
pub struct MethodParameterEntry {
    pub name_index: u16,
    pub access_flags: u16,
}

#[derive(Debug, Clone)]
pub struct RecordComponentInfo {
    pub name_index: u16,
    pub descriptor_index: u16,
    pub attributes: Vec<Attribute>,
}

// ---------------------------------------------------------------------------
// Parser
// ---------------------------------------------------------------------------

/// Reads the class file. A read past the end yields zeros and marks the
/// class file truncated, which `parse` reports once it has read everything.
struct Reader<'a> {
    data: &'a [u8],
    pos: usize,
    truncated: bool,
}

impl<'a> Reader<'a> {
    fn new(data: &'a [u8]) -> Self {
        Self { data, pos: 0, truncated: false }
    }

    fn u8(&mut self) -> u8 {
        match self.data.get(self.pos) {
            Some(&b) => {
                self.pos += 1;
                b
            }
            None => {
                self.truncated = true;
                0
            }
        }
    }

    fn u16(&mut self) -> u16 {
        let hi = self.u8() as u16;
        let lo = self.u8() as u16;
        (hi << 8) | lo
    }

    fn u32(&mut self) -> u32 {
        let a = self.u16() as u32;
        let b = self.u16() as u32;
        (a << 16) | b
    }

    fn i32(&mut self) -> i32 {
        self.u32() as i32
    }

    fn i64(&mut self) -> i64 {
        let hi = self.u32() as i64;
        let lo = self.u32() as i64;
        (hi << 32) | lo
    }

    fn f32(&mut self) -> f32 {
        f32::from_bits(self.u32())
    }

    fn f64(&mut self) -> f64 {
        f64::from_bits((self.i64()) as u64)
    }

    fn bytes(&mut self, n: usize) -> Vec<u8> {
        match self.pos.checked_add(n).and_then(|end| self.data.get(self.pos..end)) {
            Some(slice) => {
                self.pos += n;
                slice.to_vec()
            }
            None => {
                self.truncated = true;
                self.pos = self.data.len();
                Vec::new()
            }
        }
    }
}

/// Extract only the internal class name from raw `.class` bytes without a full parse.
///
/// Reads: magic(4) + minor(2) + major(2) + cp_count(2), scans the constant pool,
/// then reads `this_class` to find the `Class` entry whose `name_index` points to
/// the `Utf8` entry containing the internal class name.
///
/// Utf8 entries are recorded as `(offset, length)` byte-range pointers into `data`
/// rather than decoded `String`s, so only the single target entry is ever decoded.
///
/// Returns `None` if the bytes are too short or malformed.
pub fn parse_class_name(data: &[u8]) -> Option<String> {
    // Bounds-checked read helpers.
    let read_u8 = |pos: &mut usize| -> Option<u8> {
        let b = *data.get(*pos)?;
        *pos += 1;
        Some(b)
    };
    let read_u16 = |pos: &mut usize| -> Option<u16> {
        let hi = *data.get(*pos)? as u16;
        let lo = *data.get(*pos + 1)? as u16;
        *pos += 2;
        Some((hi << 8) | lo)
    };
    let read_u32 = |pos: &mut usize| -> Option<u32> {
        let a = *data.get(*pos)? as u32;
        let b = *data.get(*pos + 1)? as u32;
        let c = *data.get(*pos + 2)? as u32;
        let d = *data.get(*pos + 3)? as u32;
        *pos += 4;
        Some((a << 24) | (b << 16) | (c << 8) | d)
    };

    let pos = &mut 0usize;

    // magic
    if read_u32(pos)? != 0xCAFEBABE { return None; }
    // minor + major
    read_u16(pos)?;
    read_u16(pos)?;
    // constant pool count
    let cp_count = read_u16(pos)? as usize;
    // Sanity-check cp_count before allocating: the JVMS maximum is 65535, but a
    // realistic class file needs at least ~10 bytes per entry.  Reject anything
    // that would require more entries than the remaining bytes can possibly hold,
    // preventing large allocations from malformed/adversarial input.
    if cp_count > data.len() / 3 + 2 { return None; }

    // Scan the constant pool.
    // Utf8 entries: record (byte_offset, byte_len) — no String allocation yet.
    // Class entries: record name_index.
    let mut utf8_spans: Vec<Option<(usize, usize)>> = vec![None; cp_count];
    let mut class_name_indices: Vec<Option<u16>> = vec![None; cp_count];
    let mut i = 1usize;
    while i < cp_count {
        let tag = read_u8(pos)?;
        match tag {
            1 => {
                // Utf8 — record span, skip bytes
                let len = read_u16(pos)? as usize;
                let start = *pos;
                let end = start.checked_add(len)?;
                if end > data.len() { return None; }
                utf8_spans[i] = Some((start, len));
                *pos = end;
                i += 1;
            }
            7 => {
                // Class — name_index
                class_name_indices[i] = Some(read_u16(pos)?);
                i += 1;
            }
            8 | 16 | 19 | 20 => {
                // String, MethodType, Module, Package — 2-byte index
                read_u16(pos)?;
                i += 1;
            }
            3 | 4 => {
                // Integer, Float — 4 bytes
                read_u32(pos)?;
                i += 1;
            }
            5 | 6 => {
                // Long, Double — 8 bytes; next slot is unusable (JVMS §4.4.5)
                read_u32(pos)?;
                read_u32(pos)?;
                i += 2;
            }
            9 | 10 | 11 | 12 => {
                // Fieldref, Methodref, InterfaceMethodref, NameAndType — 4 bytes
                read_u32(pos)?;
                i += 1;
            }
            15 => {
                // MethodHandle — 3 bytes
                read_u8(pos)?;
                read_u16(pos)?;
                i += 1;
            }
            17 | 18 => {
                // Dynamic, InvokeDynamic — 4 bytes
                read_u32(pos)?;
                i += 1;
            }
            _ => return None,
        }
    }

    // access_flags(2) + this_class(2)
    read_u16(pos)?; // access_flags
    let this_class = read_u16(pos)? as usize;
    if this_class >= cp_count { return None; }
    let name_index = class_name_indices[this_class]? as usize;
    if name_index >= cp_count { return None; }

    // Decode only the single target Utf8 entry.
    let (start, len) = utf8_spans[name_index]?;
    decode_modified_utf8(&data[start..start + len]).ok().and_then(|units| String::from_utf16(&units).ok())
}

/// Parse a `.class` file from raw bytes.
pub fn parse(data: &[u8]) -> Result<ClassFile, String> {
    let mut r = Reader::new(data);

    let magic = r.u32();
    if magic != MAGIC {
        return Err(format!("Invalid magic: 0x{magic:08X}"));
    }

    let minor_version = r.u16();
    let major_version = r.u16();

    // Constant pool: count includes index 0 which is unused.
    let cp_count = r.u16();
    let constant_pool = parse_constant_pool(&mut r, cp_count)?;
    if r.truncated {
        return Err("Truncated class file".to_owned());
    }
    check_constant_pool(&constant_pool.entries)?;
    let cp: &[ConstantPoolEntry] = &constant_pool.entries;

    let access_flags = r.u16();
    let this_class = r.u16();
    let super_class = r.u16();

    let interfaces_count = r.u16();
    let interfaces: Vec<u16> = (0..interfaces_count).map(|_| r.u16()).collect();
    check_ref(cp, this_class, "this_class", is_class)?;
    if super_class != 0 {
        check_ref(cp, super_class, "super_class", is_class)?;
    }
    for &interface in &interfaces {
        check_ref(cp, interface, "interface", is_class)?;
    }

    let fields_count = r.u16();
    let fields = (0..fields_count)
        .map(|_| parse_field(&mut r, &constant_pool))
        .collect::<Result<Vec<_>, _>>()?;

    let methods_count = r.u16();
    let methods = (0..methods_count)
        .map(|_| parse_method(&mut r, &constant_pool))
        .collect::<Result<Vec<_>, _>>()?;

    let attributes_count = r.u16();
    let attributes = (0..attributes_count)
        .map(|_| parse_attribute(&mut r, &constant_pool))
        .collect::<Result<Vec<_>, _>>()?;
    if r.truncated {
        return Err("Truncated class file".to_owned());
    }
    if r.pos != data.len() {
        return Err("Extra bytes at the end of the class file".to_owned());
    }
    check_bootstrap_references(cp, &attributes)?;

    Ok(ClassFile {
        minor_version,
        major_version,
        constant_pool,
        access_flags,
        this_class,
        super_class,
        interfaces,
        fields,
        methods,
        attributes,
    })
}

fn parse_constant_pool(r: &mut Reader, count: u16) -> Result<ConstantPool, String> {
    // Index 0 is unused; fill with Placeholder.
    let mut entries = vec![ConstantPoolEntry::Placeholder];
    let mut i = 1u16;
    while i < count {
        let tag = r.u8();
        let entry = match tag {
            1 => {
                let length = r.u16() as usize;
                let bytes = r.bytes(length);
                if bytes.iter().all(|&b| b != 0 && b < 0x80) {
                    // ASCII without NUL is the same in modified UTF-8 and
                    // in UTF-8.
                    ConstantPoolEntry::Utf8(String::from_utf8(bytes).expect("ASCII"))
                } else {
                    let units = decode_modified_utf8(&bytes)?;
                    match String::from_utf16(&units) {
                        Ok(s) => ConstantPoolEntry::Utf8(s),
                        Err(_) => ConstantPoolEntry::Utf16(units.into()),
                    }
                }
            }
            3 => ConstantPoolEntry::Integer(r.i32()),
            4 => ConstantPoolEntry::Float(r.f32()),
            5 => {
                let v = ConstantPoolEntry::Long(r.i64());
                entries.push(v);
                entries.push(ConstantPoolEntry::Placeholder);
                i += 2;
                continue;
            }
            6 => {
                let v = ConstantPoolEntry::Double(r.f64());
                entries.push(v);
                entries.push(ConstantPoolEntry::Placeholder);
                i += 2;
                continue;
            }
            7 => ConstantPoolEntry::Class { name_index: r.u16() },
            8 => ConstantPoolEntry::String { string_index: r.u16() },
            9 => ConstantPoolEntry::Fieldref {
                class_index: r.u16(),
                name_and_type_index: r.u16(),
            },
            10 => ConstantPoolEntry::Methodref {
                class_index: r.u16(),
                name_and_type_index: r.u16(),
            },
            11 => ConstantPoolEntry::InterfaceMethodref {
                class_index: r.u16(),
                name_and_type_index: r.u16(),
            },
            12 => ConstantPoolEntry::NameAndType {
                name_index: r.u16(),
                descriptor_index: r.u16(),
            },
            15 => ConstantPoolEntry::MethodHandle {
                reference_kind: r.u8(),
                reference_index: r.u16(),
            },
            16 => ConstantPoolEntry::MethodType { descriptor_index: r.u16() },
            17 => ConstantPoolEntry::Dynamic {
                bootstrap_method_attr_index: r.u16(),
                name_and_type_index: r.u16(),
            },
            18 => ConstantPoolEntry::InvokeDynamic {
                bootstrap_method_attr_index: r.u16(),
                name_and_type_index: r.u16(),
            },
            19 => ConstantPoolEntry::Module { name_index: r.u16() },
            20 => ConstantPoolEntry::Package { name_index: r.u16() },
            other => return Err(format!("Unknown constant pool tag: {other} at index {i}")),
        };
        entries.push(entry);
        i += 1;
    }
    Ok(ConstantPool::new(entries))
}

fn parse_field(r: &mut Reader, cp: &ConstantPool) -> Result<FieldInfo, String> {
    let access_flags = r.u16();
    let name_index = r.u16();
    let descriptor_index = r.u16();
    check_ref(&cp.entries, name_index, "field name", is_name)?;
    check_ref(&cp.entries, descriptor_index, "field descriptor", is_name)?;
    let attr_count = r.u16();
    let attributes = (0..attr_count)
        .map(|_| parse_attribute(r, cp))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(FieldInfo { access_flags, name_index, descriptor_index, attributes })
}

fn parse_method(r: &mut Reader, cp: &ConstantPool) -> Result<MethodInfo, String> {
    let access_flags = r.u16();
    let name_index = r.u16();
    let descriptor_index = r.u16();
    check_ref(&cp.entries, name_index, "method name", is_name)?;
    check_ref(&cp.entries, descriptor_index, "method descriptor", is_name)?;
    let attr_count = r.u16();
    let attributes = (0..attr_count)
        .map(|_| parse_attribute(r, cp))
        .collect::<Result<Vec<_>, _>>()?;
    Ok(MethodInfo { access_flags, name_index, descriptor_index, attributes })
}

/// One attribute (JVMS 4.7). Its body is read from exactly the `attribute_length`
/// bytes it declares, and the constant pool entries it refers to are checked.
fn parse_attribute(r: &mut Reader, cp: &ConstantPool) -> Result<Attribute, String> {
    let name_index = r.u16();
    let length = r.u32() as usize;
    check_ref(&cp.entries, name_index, "attribute name", is_name)?;
    let body = r.bytes(length);
    if r.truncated {
        return Err("Truncated class file".to_owned());
    }
    let mut body_reader = Reader::new(&body);
    let attribute = parse_attribute_body(&mut body_reader, cp, cp.utf8(name_index), length)?;
    if body_reader.truncated || body_reader.pos != body.len() {
        return Err(format!("Attribute {} has length {length}, not the length of its contents", cp.utf8(name_index)));
    }
    check_attribute_references(&cp.entries, &attribute)?;
    Ok(attribute)
}

fn parse_attribute_body(r: &mut Reader, cp: &ConstantPool, name: &str, length: usize) -> Result<Attribute, String> {
    match name {
        "Code" => {
            let max_stack = r.u16();
            let max_locals = r.u16();
            let code_length = r.u32() as usize;
            let code = r.bytes(code_length);
            let exception_count = r.u16();
            let exception_table = (0..exception_count)
                .map(|_| ExceptionTableEntry {
                    start_pc: r.u16(),
                    end_pc: r.u16(),
                    handler_pc: r.u16(),
                    catch_type: r.u16(),
                })
                .collect();
            let attr_count = r.u16();
            let attributes = (0..attr_count)
                .map(|_| parse_attribute(r, cp))
                .collect::<Result<Vec<_>, _>>()?;
            Ok(Attribute::Code(CodeAttribute {
                max_stack,
                max_locals,
                code,
                exception_table,
                attributes,
            }))
        }
        "ConstantValue" => Ok(Attribute::ConstantValue { constantvalue_index: r.u16() }),
        "BootstrapMethods" => {
            let num_bootstrap_methods = r.u16();
            let methods = (0..num_bootstrap_methods)
                .map(|_| {
                    let bootstrap_method_ref = r.u16();
                    let num_bootstrap_arguments = r.u16();
                    let bootstrap_arguments = (0..num_bootstrap_arguments).map(|_| r.u16()).collect();
                    BootstrapMethod { bootstrap_method_ref, bootstrap_arguments }
                })
                .collect();
            Ok(Attribute::BootstrapMethods(methods))
        }
        "Exceptions" => {
            let number_of_exceptions = r.u16();
            let exception_index_table = (0..number_of_exceptions).map(|_| r.u16()).collect();
            Ok(Attribute::Exceptions { exception_index_table })
        }
        "LineNumberTable" => {
            let len = r.u16();
            let entries = (0..len)
                .map(|_| LineNumberEntry { start_pc: r.u16(), line_number: r.u16() })
                .collect();
            Ok(Attribute::LineNumberTable(entries))
        }
        "LocalVariableTable" => {
            let len = r.u16();
            let entries = (0..len)
                .map(|_| LocalVariableEntry {
                    start_pc: r.u16(),
                    length: r.u16(),
                    name_index: r.u16(),
                    descriptor_index: r.u16(),
                    index: r.u16(),
                })
                .collect();
            Ok(Attribute::LocalVariableTable(entries))
        }
        "SourceFile" => Ok(Attribute::SourceFile { sourcefile_index: r.u16() }),
        "Signature" => Ok(Attribute::Signature { signature_index: r.u16() }),
        "InnerClasses" => {
            let number_of_classes = r.u16();
            let classes = (0..number_of_classes)
                .map(|_| InnerClassEntry {
                    inner_class_info_index: r.u16(),
                    outer_class_info_index: r.u16(),
                    inner_name_index: r.u16(),
                    inner_class_access_flags: r.u16(),
                })
                .collect();
            Ok(Attribute::InnerClasses(classes))
        }
        "EnclosingMethod" => Ok(Attribute::EnclosingMethod {
            class_index: r.u16(),
            method_index: r.u16(),
        }),
        "NestHost" => Ok(Attribute::NestHost { host_class_index: r.u16() }),
        "NestMembers" => {
            let number_of_classes = r.u16();
            let classes = (0..number_of_classes).map(|_| r.u16()).collect();
            Ok(Attribute::NestMembers { classes })
        }
        "PermittedSubclasses" => {
            let number_of_classes = r.u16();
            let classes = (0..number_of_classes).map(|_| r.u16()).collect();
            Ok(Attribute::PermittedSubclasses { classes })
        }
        "Record" => {
            let component_count = r.u16();
            let components = (0..component_count)
                .map(|_| {
                    let name_index = r.u16();
                    let descriptor_index = r.u16();
                    let attr_count = r.u16();
                    let attributes = (0..attr_count)
                        .map(|_| parse_attribute(r, cp))
                        .collect::<Result<Vec<_>, _>>()?;
                    Ok::<RecordComponentInfo, String>(RecordComponentInfo { name_index, descriptor_index, attributes })
                })
                .collect::<Result<Vec<_>, _>>()?;
            Ok(Attribute::Record { components })
        }
        "MethodParameters" => {
            let parameters_count = r.u8();
            let parameters = (0..parameters_count)
                .map(|_| MethodParameterEntry { name_index: r.u16(), access_flags: r.u16() })
                .collect();
            Ok(Attribute::MethodParameters(parameters))
        }
        _ => {
            let data = r.bytes(length);
            Ok(Attribute::Unknown { name: name.to_owned(), data })
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_invalid_magic() {
        let data = [0xDE, 0xAD, 0xBE, 0xEF];
        assert!(parse(&data).is_err());
    }

    /// Build a minimal valid `.class` byte sequence whose `this_class` name is `class_name`.
    /// Constant pool layout (1-based):
    ///   #1 = Utf8  <class_name>
    ///   #2 = Utf8  "java/lang/Object"
    ///   #3 = Class #1  (this_class)
    ///   #4 = Class #2  (super_class)
    fn minimal_class_bytes(class_name: &str) -> Vec<u8> {
        let mut b: Vec<u8> = Vec::new();
        // magic
        b.extend_from_slice(&[0xCA, 0xFE, 0xBA, 0xBE]);
        // minor, major (Java 17)
        b.extend_from_slice(&[0x00, 0x00, 0x00, 0x3D]);
        // cp_count = 5 (indices 1..=4)
        b.extend_from_slice(&[0x00, 0x05]);
        // #1 Utf8 <class_name>
        let cn = class_name.as_bytes();
        b.push(1);
        b.push((cn.len() >> 8) as u8);
        b.push(cn.len() as u8);
        b.extend_from_slice(cn);
        // #2 Utf8 "java/lang/Object"
        let obj = b"java/lang/Object";
        b.push(1);
        b.push(0); b.push(obj.len() as u8);
        b.extend_from_slice(obj);
        // #3 Class -> #1
        b.push(7); b.push(0); b.push(1);
        // #4 Class -> #2
        b.push(7); b.push(0); b.push(2);
        // access_flags = ACC_PUBLIC | ACC_SUPER
        b.extend_from_slice(&[0x00, 0x21]);
        // this_class = #3
        b.extend_from_slice(&[0x00, 0x03]);
        // super_class = #4
        b.extend_from_slice(&[0x00, 0x04]);
        // interfaces_count = 0, fields_count = 0, methods_count = 0, attributes_count = 0
        b.extend_from_slice(&[0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
        b
    }

    #[test]
    fn test_parse_class_name_simple() {
        let bytes = minimal_class_bytes("com/example/Hello");
        assert_eq!(parse_class_name(&bytes), Some("com/example/Hello".to_owned()));
    }

    #[test]
    fn test_parse_class_name_truncated() {
        // Too short to contain a valid class file.
        assert_eq!(parse_class_name(&[0xCA, 0xFE, 0xBA, 0xBE, 0x00]), None);
    }

    #[test]
    fn test_parse_class_name_wrong_magic() {
        let mut bytes = minimal_class_bytes("Foo");
        bytes[0] = 0xDE; // corrupt magic
        assert_eq!(parse_class_name(&bytes), None);
    }

    #[test]
    fn test_parse_class_name_long_double_slots() {
        // A class whose CP contains a Long constant (tag 5) occupying two slots.
        // cp_count = 6: #1=Long, (slot #2 unusable), #3=Utf8 name, #4=Utf8 Object, #5=Class#3
        let class_name = "pkg/LongSlot";
        let cn = class_name.as_bytes();
        let obj = b"java/lang/Object";
        let mut b: Vec<u8> = Vec::new();
        b.extend_from_slice(&[0xCA, 0xFE, 0xBA, 0xBE, 0x00, 0x00, 0x00, 0x3D]);
        // cp_count = 7 (indices 1..=6)
        b.extend_from_slice(&[0x00, 0x07]);
        // #1 Long (8 bytes) — occupies slots 1 and 2
        b.push(5);
        b.extend_from_slice(&[0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x01]);
        // #3 Utf8 class_name
        b.push(1); b.push(0); b.push(cn.len() as u8); b.extend_from_slice(cn);
        // #4 Utf8 "java/lang/Object"
        b.push(1); b.push(0); b.push(obj.len() as u8); b.extend_from_slice(obj);
        // #5 Class -> #3
        b.push(7); b.push(0); b.push(3);
        // #6 Class -> #4
        b.push(7); b.push(0); b.push(4);
        // access, this_class=#5, super=#6, counts
        b.extend_from_slice(&[0x00, 0x21, 0x00, 0x05, 0x00, 0x06,
                               0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00, 0x00]);
        assert_eq!(parse_class_name(&b), Some(class_name.to_owned()));
    }

    #[test]
    fn test_parse_class_name_large_cp_count_rejected() {
        // cp_count = 60000 on a tiny byte slice must not cause a large allocation.
        let mut b: Vec<u8> = vec![0xCA, 0xFE, 0xBA, 0xBE, 0x00, 0x00, 0x00, 0x3D];
        b.push(0xEA); b.push(0x60); // cp_count = 60000
        assert_eq!(parse_class_name(&b), None);
    }

    #[test]
    fn test_decode_modified_utf8_supplementary_scalar() {
        let bytes = [0xED, 0xA0, 0xBD, 0xED, 0xB8, 0x80];
        assert_eq!(decode_modified_utf8(&bytes), Ok("😀".encode_utf16().collect()));
    }

    // JVMS 4.4.7: a string constant may hold an unpaired surrogate.
    #[test]
    fn test_decode_modified_utf8_keeps_unpaired_surrogate() {
        let bytes = [0xED, 0xA0, 0xBD, b'x'];
        assert_eq!(decode_modified_utf8(&bytes), Ok(vec![0xD83D, u16::from(b'x')]));
    }
}
