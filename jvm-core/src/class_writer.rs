//! Writes class files (JVMS §4) for classes the VM defines itself: the
//! classes its bootstrap methods spin for `invokedynamic` call sites. The
//! bytes go through the same parser as any other class, so a spun class is an
//! ordinary class to the rest of the VM.

use std::collections::HashMap;

#[derive(Hash, PartialEq, Eq)]
enum Constant {
    /// UTF-16 code units, which a string constant may have unpaired.
    Utf8(Vec<u16>),
    Integer(i32),
    Class(u16),
    String(u16),
    NameAndType(u16, u16),
    Fieldref(u16, u16),
    Methodref(u16, u16),
    InterfaceMethodref(u16, u16),
}

/// A constant pool that adds each constant once.
#[derive(Default)]
pub(crate) struct ConstantPoolBuilder {
    bytes: Vec<u8>,
    indices: HashMap<Constant, u16>,
    /// The number of entries.
    next: u16,
}

impl ConstantPoolBuilder {
    fn add(&mut self, constant: Constant) -> u16 {
        if let Some(&index) = self.indices.get(&constant) {
            return index;
        }
        fn u16_operands(bytes: &mut Vec<u8>, tag: u8, operands: &[u16]) {
            bytes.push(tag);
            for operand in operands {
                bytes.extend_from_slice(&operand.to_be_bytes());
            }
        }
        match &constant {
            Constant::Utf8(units) => {
                let encoded = modified_utf8(units);
                self.bytes.push(1);
                self.bytes.extend_from_slice(&(encoded.len() as u16).to_be_bytes());
                self.bytes.extend_from_slice(&encoded);
            }
            Constant::Integer(value) => {
                self.bytes.push(3);
                self.bytes.extend_from_slice(&value.to_be_bytes());
            }
            Constant::Class(name) => u16_operands(&mut self.bytes, 7, &[*name]),
            Constant::String(utf8) => u16_operands(&mut self.bytes, 8, &[*utf8]),
            Constant::NameAndType(name, descriptor) => u16_operands(&mut self.bytes, 12, &[*name, *descriptor]),
            Constant::Fieldref(class, nat) => u16_operands(&mut self.bytes, 9, &[*class, *nat]),
            Constant::Methodref(class, nat) => u16_operands(&mut self.bytes, 10, &[*class, *nat]),
            Constant::InterfaceMethodref(class, nat) => u16_operands(&mut self.bytes, 11, &[*class, *nat]),
        }
        self.next += 1;
        let index = self.next;
        self.indices.insert(constant, index);
        index
    }

    pub(crate) fn utf8(&mut self, s: &str) -> u16 {
        self.add(Constant::Utf8(s.encode_utf16().collect()))
    }

    /// A `CONSTANT_String` with the characters `units`.
    pub(crate) fn string(&mut self, units: &[u16]) -> u16 {
        let utf8 = self.add(Constant::Utf8(units.to_vec()));
        self.add(Constant::String(utf8))
    }

    pub(crate) fn integer(&mut self, value: i32) -> u16 {
        self.add(Constant::Integer(value))
    }

    /// A `CONSTANT_Class` for an internal name or an array descriptor.
    pub(crate) fn class(&mut self, name: &str) -> u16 {
        let name = self.utf8(name);
        self.add(Constant::Class(name))
    }

    fn name_and_type(&mut self, name: &str, descriptor: &str) -> u16 {
        let name = self.utf8(name);
        let descriptor = self.utf8(descriptor);
        self.add(Constant::NameAndType(name, descriptor))
    }

    pub(crate) fn field(&mut self, owner: &str, name: &str, descriptor: &str) -> u16 {
        let class = self.class(owner);
        let nat = self.name_and_type(name, descriptor);
        self.add(Constant::Fieldref(class, nat))
    }

    pub(crate) fn method(&mut self, owner: &str, name: &str, descriptor: &str, is_interface: bool) -> u16 {
        let class = self.class(owner);
        let nat = self.name_and_type(name, descriptor);
        if is_interface {
            self.add(Constant::InterfaceMethodref(class, nat))
        } else {
            self.add(Constant::Methodref(class, nat))
        }
    }
}

/// Modified UTF-8 (JVMS §4.4.7): NUL takes two bytes, and every UTF-16 code
/// unit, a surrogate included, is encoded on its own.
fn modified_utf8(units: &[u16]) -> Vec<u8> {
    let mut encoded = Vec::with_capacity(units.len());
    for &unit in units {
        match unit {
            0x0001..=0x007F => encoded.push(unit as u8),
            0x0000 | 0x0080..=0x07FF => {
                encoded.push(0xC0 | (unit >> 6) as u8);
                encoded.push(0x80 | (unit & 0x3F) as u8);
            }
            _ => {
                encoded.push(0xE0 | (unit >> 12) as u8);
                encoded.push(0x80 | ((unit >> 6) & 0x3F) as u8);
                encoded.push(0x80 | (unit & 0x3F) as u8);
            }
        }
    }
    encoded
}

/// A place in a method's code that a branch jumps to.
#[derive(Clone, Copy)]
pub(crate) struct Label(usize);

/// A method body being written, with the operand stack depth it reaches.
///
/// Every label is reached with the method's parameters as its only locals
/// and an empty operand stack, so the `StackMapTable` is one `same_frame`
/// per label. Code that needs another frame does not use labels.
#[derive(Default)]
pub(crate) struct CodeBuilder {
    bytes: Vec<u8>,
    depth: i32,
    max_stack: i32,
    /// The offset each label is bound to.
    labels: Vec<Option<usize>>,
    /// Where a branch offset is written: (offset of the field, offset of
    /// the instruction it is relative to, label).
    fixups: Vec<(usize, usize, usize)>,
}

impl CodeBuilder {
    pub(crate) fn op(&mut self, opcode: u8, stack_change: i32) {
        self.bytes.push(opcode);
        self.depth += stack_change;
        self.max_stack = self.max_stack.max(self.depth);
    }

    pub(crate) fn op_u8(&mut self, opcode: u8, operand: u8, stack_change: i32) {
        self.op(opcode, stack_change);
        self.bytes.push(operand);
    }

    pub(crate) fn op_u16(&mut self, opcode: u8, operand: u16, stack_change: i32) {
        self.op(opcode, stack_change);
        self.bytes.extend_from_slice(&operand.to_be_bytes());
    }

    pub(crate) fn new_label(&mut self) -> Label {
        self.labels.push(None);
        Label(self.labels.len() - 1)
    }

    /// Bind `label` here. The code before it does not fall through with
    /// anything on the operand stack.
    pub(crate) fn bind(&mut self, label: Label) {
        self.labels[label.0] = Some(self.bytes.len());
        self.depth = 0;
    }

    /// A branch instruction (`if*`, `goto`) to `label`.
    pub(crate) fn jump(&mut self, opcode: u8, label: Label, stack_change: i32) {
        let at = self.bytes.len();
        self.op(opcode, stack_change);
        self.fixups.push((self.bytes.len(), at, label.0));
        self.bytes.extend_from_slice(&[0, 0]);
    }

    /// Push an int constant.
    pub(crate) fn int(&mut self, cp: &mut ConstantPoolBuilder, value: i32) {
        match value {
            -1..=5 => self.op((0x03 + value) as u8, 1),
            -128..=127 => self.op_u8(0x10, value as u8, 1),
            -32768..=32767 => self.op_u16(0x11, value as u16, 1),
            _ => self.ldc(cp.integer(value)),
        }
    }

    /// `ldc` or `ldc_w`.
    pub(crate) fn ldc(&mut self, index: u16) {
        if index <= u8::MAX as u16 {
            self.op_u8(0x12, index as u8, 1);
        } else {
            self.op_u16(0x13, index, 1);
        }
    }

    pub(crate) fn load(&mut self, descriptor: &str, local: u16) {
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

    pub(crate) fn invoke(&mut self, opcode: u8, method: u16, descriptor: &str, has_receiver: bool) {
        let (params, ret) = split_method_type(descriptor);
        let popped: i32 = params.iter().map(|p| slots(p)).sum::<i32>() + i32::from(has_receiver);
        self.op_u16(opcode, method, slots(&ret) - popped);
        if opcode == 0xb9 {
            self.bytes.extend_from_slice(&[popped as u8, 0]);
        }
    }

    /// Return the value on the stack, of type `descriptor`.
    pub(crate) fn return_value(&mut self, descriptor: &str) {
        let opcode = match descriptor {
            "V" => 0xb1,
            "J" => 0xad,
            "F" => 0xae,
            "D" => 0xaf,
            "Z" | "B" | "C" | "S" | "I" => 0xac,
            _ => 0xb0,
        };
        self.op(opcode, -slots(descriptor));
    }

    pub(crate) fn checkcast(&mut self, cp: &mut ConstantPoolBuilder, descriptor: &str) {
        if descriptor != "Ljava/lang/Object;" {
            let index = cp.class(class_of(descriptor));
            self.op_u16(0xc0, index, 0);
        }
    }

    /// Widen (or narrow) between the computational types of two primitives.
    pub(crate) fn widen(&mut self, from: &str, to: &str) {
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

    pub(crate) fn box_primitive(&mut self, cp: &mut ConstantPoolBuilder, primitive: &str) {
        let wrapper = wrapper_of(primitive);
        let method = cp.method(wrapper, "valueOf", &format!("({primitive})L{wrapper};"), false);
        self.op_u16(0xb8, method, 1 - slots(primitive));
    }

    pub(crate) fn unbox(&mut self, cp: &mut ConstantPoolBuilder, primitive: &str) {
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
        let method = cp.method(owner, name, &format!("(){primitive}"), false);
        self.op_u16(0xb6, method, slots(primitive) - 1);
    }

    /// Convert the value on the stack from `arg` to `target`, where
    /// `functional` is the type the functional interface is instantiated with
    /// (JDK 25 `TypeConvertingMethodAdapter.convertType`).
    pub(crate) fn convert(&mut self, cp: &mut ConstantPoolBuilder, arg: &str, target: &str, functional: &str) {
        if (arg == target && arg == functional) || arg == "V" || target == "V" {
            return;
        }
        if is_primitive(arg) {
            if is_primitive(target) {
                self.widen(arg, target);
            } else if let Some(primitive) = primitive_of_wrapper(target) {
                self.widen(arg, primitive);
                self.box_primitive(cp, primitive);
            } else {
                self.box_primitive(cp, arg);
                self.checkcast(cp, target);
            }
            return;
        }
        let source = if arg == functional || is_primitive(functional) {
            arg
        } else {
            self.checkcast(cp, functional);
            functional
        };
        if is_primitive(target) {
            match primitive_of_wrapper(source) {
                Some(primitive) if primitive != "C" && primitive != "Z" => self.unbox(cp, target),
                Some(primitive) => {
                    self.unbox(cp, primitive);
                    self.widen(primitive, target);
                }
                None => {
                    let wrapper = match target {
                        "C" => "Ljava/lang/Character;",
                        "Z" => "Ljava/lang/Boolean;",
                        _ => "Ljava/lang/Number;",
                    };
                    self.checkcast(cp, wrapper);
                    self.unbox(cp, target);
                }
            }
        } else if source != target {
            self.checkcast(cp, target);
        }
    }

    /// The finished code of a method whose parameters take `max_locals` slots.
    pub(crate) fn finish(mut self, max_locals: u16) -> Code {
        for &(at, relative_to, label) in &self.fixups {
            let target = self.labels[label].expect("every label used is bound");
            let offset = target as i64 - relative_to as i64;
            self.bytes[at..at + 2].copy_from_slice(&(offset as i16).to_be_bytes());
        }
        let mut frames: Vec<u16> = self.labels.iter().flatten().map(|&offset| offset as u16).collect();
        frames.sort_unstable();
        frames.dedup();
        Code { max_stack: self.max_stack as u16, max_locals, bytes: self.bytes, frames }
    }
}

/// A method body.
pub(crate) struct Code {
    pub max_stack: u16,
    pub max_locals: u16,
    pub bytes: Vec<u8>,
    /// The offsets that need a `same_frame`, in order.
    pub frames: Vec<u16>,
}

/// A class file being written.
pub(crate) struct ClassWriter {
    pub cp: ConstantPoolBuilder,
    access_flags: u16,
    this_class: u16,
    super_class: u16,
    interfaces: Vec<u16>,
    fields: Vec<u8>,
    field_count: u16,
    methods: Vec<u8>,
    method_count: u16,
}

impl ClassWriter {
    pub(crate) fn new(access_flags: u16, name: &str, super_name: &str, interfaces: &[String]) -> Self {
        let mut cp = ConstantPoolBuilder::default();
        let this_class = cp.class(name);
        let super_class = cp.class(super_name);
        let interfaces = interfaces.iter().map(|i| cp.class(i)).collect();
        ClassWriter {
            cp,
            access_flags,
            this_class,
            super_class,
            interfaces,
            fields: Vec::new(),
            field_count: 0,
            methods: Vec::new(),
            method_count: 0,
        }
    }

    pub(crate) fn field(&mut self, access_flags: u16, name: &str, descriptor: &str) {
        let name = self.cp.utf8(name);
        let descriptor = self.cp.utf8(descriptor);
        for value in [access_flags, name, descriptor, 0] {
            self.fields.extend_from_slice(&value.to_be_bytes());
        }
        self.field_count += 1;
    }

    pub(crate) fn method(&mut self, access_flags: u16, name: &str, descriptor: &str, code: Code) {
        let name = self.cp.utf8(name);
        let descriptor = self.cp.utf8(descriptor);
        let code_name = self.cp.utf8("Code");
        for value in [access_flags, name, descriptor, 1, code_name] {
            self.methods.extend_from_slice(&value.to_be_bytes());
        }
        let stack_map = self.stack_map_table(&code.frames);
        let length = 2 + 2 + 4 + code.bytes.len() + 2 + 2 + stack_map.len();
        self.methods.extend_from_slice(&(length as u32).to_be_bytes());
        self.methods.extend_from_slice(&code.max_stack.to_be_bytes());
        self.methods.extend_from_slice(&code.max_locals.to_be_bytes());
        self.methods.extend_from_slice(&(code.bytes.len() as u32).to_be_bytes());
        self.methods.extend_from_slice(&code.bytes);
        // An empty exception table, then the StackMapTable if there is one.
        self.methods.extend_from_slice(&[0, 0]);
        self.methods.extend_from_slice(&u16::from(!stack_map.is_empty()).to_be_bytes());
        self.methods.extend_from_slice(&stack_map);
        self.method_count += 1;
    }

    /// A `StackMapTable` attribute of `same_frame`s at `offsets`, or nothing.
    fn stack_map_table(&mut self, offsets: &[u16]) -> Vec<u8> {
        if offsets.is_empty() {
            return Vec::new();
        }
        let mut entries = Vec::new();
        let mut previous: Option<u16> = None;
        for &offset in offsets {
            let delta = match previous {
                None => offset,
                Some(previous) => offset - previous - 1,
            };
            if delta <= 63 {
                entries.push(delta as u8); // same_frame
            } else {
                entries.push(251); // same_frame_extended
                entries.extend_from_slice(&delta.to_be_bytes());
            }
            previous = Some(offset);
        }
        let mut attribute = Vec::new();
        attribute.extend_from_slice(&self.cp.utf8("StackMapTable").to_be_bytes());
        attribute.extend_from_slice(&(2 + entries.len() as u32).to_be_bytes());
        attribute.extend_from_slice(&(offsets.len() as u16).to_be_bytes());
        attribute.extend_from_slice(&entries);
        attribute
    }

    pub(crate) fn finish(self) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&0xCAFE_BABE_u32.to_be_bytes());
        // Java 25 (major 69).
        out.extend_from_slice(&[0, 0, 0, 69]);
        out.extend_from_slice(&(self.cp.next + 1).to_be_bytes());
        out.extend_from_slice(&self.cp.bytes);
        for value in [self.access_flags, self.this_class, self.super_class, self.interfaces.len() as u16] {
            out.extend_from_slice(&value.to_be_bytes());
        }
        for interface in &self.interfaces {
            out.extend_from_slice(&interface.to_be_bytes());
        }
        out.extend_from_slice(&self.field_count.to_be_bytes());
        out.extend_from_slice(&self.fields);
        out.extend_from_slice(&self.method_count.to_be_bytes());
        out.extend_from_slice(&self.methods);
        // No class attributes.
        out.extend_from_slice(&[0, 0]);
        out
    }
}

/// The parameter descriptors and the return descriptor of a method type.
pub(crate) fn split_method_type(method_type: &str) -> (Vec<String>, String) {
    crate::interpreter::Vm::parse_method_descriptor_tokens(method_type)
}

pub(crate) fn is_primitive(descriptor: &str) -> bool {
    descriptor.len() == 1 && descriptor != "V"
}

/// The local variable or operand stack slots a value of `descriptor` takes.
pub(crate) fn slots(descriptor: &str) -> i32 {
    match descriptor {
        "V" => 0,
        "J" | "D" => 2,
        _ => 1,
    }
}

/// The class name a `checkcast` or `CONSTANT_Class` uses for a reference descriptor.
pub(crate) fn class_of(descriptor: &str) -> &str {
    descriptor.strip_prefix('L').and_then(|d| d.strip_suffix(';')).unwrap_or(descriptor)
}

pub(crate) fn wrapper_of(primitive: &str) -> &'static str {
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

/// The type a primitive is computed as on the operand stack (JVMS §2.11.1).
fn computational(descriptor: &str) -> char {
    match descriptor {
        "J" => 'J',
        "F" => 'F',
        "D" => 'D',
        _ => 'I',
    }
}

pub(crate) fn primitive_of_wrapper(descriptor: &str) -> Option<&'static str> {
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
