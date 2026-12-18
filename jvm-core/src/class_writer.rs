//! Writes class files (JVMS §4) for classes the VM defines itself, such as the
//! classes `LambdaMetafactory` spins. The bytes go through the same parser as
//! any other class, so a spun class is an ordinary class to the rest of the VM.

use std::collections::HashMap;

#[derive(Hash, PartialEq, Eq)]
enum Constant {
    Utf8(String),
    Class(u16),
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
}

impl ConstantPoolBuilder {
    fn add(&mut self, constant: Constant) -> u16 {
        if let Some(&index) = self.indices.get(&constant) {
            return index;
        }
        match &constant {
            Constant::Utf8(s) => {
                // Modified UTF-8 (JVMS §4.4.7): NUL and supplementary characters
                // are encoded differently from standard UTF-8.
                let mut encoded = Vec::with_capacity(s.len());
                for unit in s.encode_utf16() {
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
                self.bytes.push(1);
                self.bytes.extend_from_slice(&(encoded.len() as u16).to_be_bytes());
                self.bytes.extend_from_slice(&encoded);
            }
            Constant::Class(name) => {
                self.bytes.push(7);
                self.bytes.extend_from_slice(&name.to_be_bytes());
            }
            Constant::NameAndType(name, descriptor) => {
                self.bytes.push(12);
                self.bytes.extend_from_slice(&name.to_be_bytes());
                self.bytes.extend_from_slice(&descriptor.to_be_bytes());
            }
            Constant::Fieldref(class, nat) | Constant::Methodref(class, nat) | Constant::InterfaceMethodref(class, nat) => {
                self.bytes.push(match constant {
                    Constant::Fieldref(..) => 9,
                    Constant::Methodref(..) => 10,
                    _ => 11,
                });
                self.bytes.extend_from_slice(&class.to_be_bytes());
                self.bytes.extend_from_slice(&nat.to_be_bytes());
            }
        }
        let index = self.indices.len() as u16 + 1;
        self.indices.insert(constant, index);
        index
    }

    pub(crate) fn utf8(&mut self, s: &str) -> u16 {
        self.add(Constant::Utf8(s.to_owned()))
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

/// A method body: bytecode with no branches or exception handlers, so it
/// needs no `StackMapTable`.
pub(crate) struct Code {
    pub max_stack: u16,
    pub max_locals: u16,
    pub bytes: Vec<u8>,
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
        // max_stack, max_locals, code_length, code, an empty exception table
        // and no attributes.
        let length = 2 + 2 + 4 + code.bytes.len() + 2 + 2;
        self.methods.extend_from_slice(&(length as u32).to_be_bytes());
        self.methods.extend_from_slice(&code.max_stack.to_be_bytes());
        self.methods.extend_from_slice(&code.max_locals.to_be_bytes());
        self.methods.extend_from_slice(&(code.bytes.len() as u32).to_be_bytes());
        self.methods.extend_from_slice(&code.bytes);
        self.methods.extend_from_slice(&[0, 0, 0, 0]);
        self.method_count += 1;
    }

    pub(crate) fn finish(self) -> Vec<u8> {
        let mut out = Vec::new();
        out.extend_from_slice(&0xCAFE_BABE_u32.to_be_bytes());
        // Java 25 (major 69).
        out.extend_from_slice(&[0, 0, 0, 69]);
        out.extend_from_slice(&(self.cp.indices.len() as u16 + 1).to_be_bytes());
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
