//! Methods of loaded classes and how the VM invokes them.
//!
//! Resolution (JVMS 5.4.3.3, 5.4.3.4) and selection (JVMS 5.4.6) both end in
//! an `Rc<Method>`. The cpCache, the method lookup cache and every frame share
//! that one value, so calling a method never copies its code or names.

use std::cell::Cell;
use std::rc::Rc;

use crate::class_file::{Attribute, BootstrapMethod, ConstantPoolEntry, ExceptionTableEntry};
use crate::heap::{JRef, JValue};

use super::class_identity::ClassId;
use super::cp_cache::CpCache;
use super::frame::Frame;
use super::trampoline::FrameInfo;
use super::{MethodLookup, MethodLookupMode, Vm, ACC_ABSTRACT, ACC_PRIVATE, ACC_STATIC};

const ACC_SYNCHRONIZED: u16 = 0x0020;

/// A method declared by a loaded class. The VM builds the methods of a class
/// once, the first time any of them is looked up.
pub(crate) struct Method {
    pub class_id: ClassId,
    pub class_name: String,
    pub name: String,
    pub descriptor: String,
    pub access_flags: u16,
    /// Parameter descriptors, one per argument.
    pub param_types: Vec<String>,
    /// Operand stack slots the arguments take; long and double take two.
    pub arg_slots: usize,
    pub returns_value: bool,
    /// The `Code` attribute; `None` for native and abstract methods.
    pub code: Option<MethodCode>,
    pub cp: Rc<Vec<ConstantPoolEntry>>,
    pub cache: CpCache,
    pub bootstrap_methods: Rc<[BootstrapMethod]>,
    /// Set once the declaring class is initialized, so a cached invokestatic
    /// skips the check (see [`Vm::ensure_initialized`]).
    pub class_initialized: Cell<bool>,
}

pub(crate) struct MethodCode {
    pub max_locals: usize,
    pub bytes: Vec<u8>,
    pub exception_table: Vec<ExceptionTableEntry>,
}

impl Method {
    pub fn is_static(&self) -> bool {
        self.access_flags & ACC_STATIC != 0
    }

    pub fn is_private(&self) -> bool {
        self.access_flags & ACC_PRIVATE != 0
    }

    pub fn is_abstract(&self) -> bool {
        self.access_flags & ACC_ABSTRACT != 0
    }

    /// `Class.name(descriptor)`, as stack traces print a method.
    pub fn signature(&self) -> String {
        format!("{}.{}{}", self.class_name, self.name, self.descriptor)
    }
}

/// What invoking a method produced.
pub(crate) enum Invoked {
    /// A bytecode method: the frame for the trampoline to run.
    Frame(FrameInfo),
    /// A native method: the value it returned.
    Returned(JValue),
}

impl Vm {
    /// The methods declared by `class_id`, in class file order.
    pub(super) fn declared_methods(&mut self, class_id: ClassId) -> Rc<[Rc<Method>]> {
        if let Some(methods) = self.method_tables.get(&class_id) {
            return Rc::clone(methods);
        }
        self.ensure_class_ready_by_id(class_id);
        let Some(class) = self.get_class_by_id(class_id) else {
            return Rc::from([]);
        };
        let cp = &class.constant_pool;
        let class_name = cp.class_name(class.this_class).to_owned();
        let bootstrap_methods: Rc<[BootstrapMethod]> = class
            .attributes
            .iter()
            .find_map(|a| match a {
                Attribute::BootstrapMethods(bms) => Some(Rc::from(bms.as_slice())),
                _ => None,
            })
            .unwrap_or_else(|| Rc::from([]));
        let methods: Rc<[Rc<Method>]> = class
            .methods
            .iter()
            .map(|m| {
                let descriptor = cp.utf8(m.descriptor_index).to_owned();
                let (param_types, return_type) = Self::parse_method_descriptor_tokens(&descriptor);
                let arg_slots = param_types
                    .iter()
                    .map(|t| if t == "J" || t == "D" { 2 } else { 1 })
                    .sum();
                Rc::new(Method {
                    class_id,
                    class_name: class_name.clone(),
                    name: cp.utf8(m.name_index).to_owned(),
                    descriptor,
                    access_flags: m.access_flags,
                    param_types,
                    arg_slots,
                    returns_value: return_type != "V",
                    code: m.code().map(|code| MethodCode {
                        max_locals: code.max_locals as usize,
                        bytes: code.code.clone(),
                        exception_table: code.exception_table.clone(),
                    }),
                    cp: Rc::clone(&cp.entries),
                    cache: Rc::clone(&cp.cache),
                    bootstrap_methods: Rc::clone(&bootstrap_methods),
                    class_initialized: Cell::new(false),
                })
            })
            .collect();
        self.method_tables.insert(class_id, Rc::clone(&methods));
        methods
    }

    /// The method `name descriptor` that `class_id` itself declares.
    pub(super) fn declared_method(
        &mut self,
        class_id: ClassId,
        name: &str,
        descriptor: &str,
    ) -> Option<Rc<Method>> {
        self.declared_methods(class_id)
            .iter()
            .find(|m| m.name == name && m.descriptor == descriptor)
            .cloned()
    }

    /// Method resolution from the class stored under `class_name`, for callers
    /// that only know names: native code, lambdas and entry points.
    pub(super) fn find_method_by_name(
        &mut self,
        class_name: &str,
        name: &str,
        descriptor: &str,
    ) -> Option<Rc<Method>> {
        self.ensure_class_ready(class_name);
        let class_id = self.class_id_for_name(class_name)?;
        self.find_method_owner_by_class_id(class_id, name, descriptor)
    }

    /// Method selection (JVMS 5.4.6) of `resolved` for a receiver whose class
    /// is `receiver_class_id`.
    pub(super) fn select_method(
        &mut self,
        receiver_class_id: ClassId,
        resolved: &Rc<Method>,
    ) -> Result<Rc<Method>, String> {
        if resolved.is_private() {
            return Ok(Rc::clone(resolved));
        }
        let lookup = self.lookup_method(
            receiver_class_id,
            &resolved.name,
            &resolved.descriptor,
            MethodLookupMode::Select,
        );
        match &*lookup {
            MethodLookup::Found(method) => Ok(Rc::clone(method)),
            MethodLookup::Conflict(candidates) => {
                let owners: Vec<&str> = candidates.iter().map(|c| c.class_name.as_str()).collect();
                let detail = format!(
                    "conflicting default methods: {}{} in {}",
                    resolved.name,
                    resolved.descriptor,
                    owners.join(", ")
                );
                Err(self.vm_error("java/lang/IncompatibleClassChangeError", detail))
            }
            MethodLookup::NotFound => {
                Err(self.vm_error("java/lang/AbstractMethodError", resolved.signature()))
            }
        }
    }

    /// The class to select instance methods from for `obj`.
    pub(super) fn receiver_class_id(&mut self, obj: &JRef) -> Option<ClassId> {
        if let Some(class_id) = obj.borrow().class_id {
            return Some(class_id);
        }
        let receiver = obj.borrow();
        // Arrays have the methods of Object (JLS 10.7).
        let class_name = if receiver.class_name.starts_with('[') {
            "java/lang/Object"
        } else {
            receiver.class_name.as_str()
        };
        self.ensure_class_ready(class_name);
        self.class_id_for_name(class_name)
    }

    /// Invoke `method`, which resolution or selection has already chosen:
    /// abstract methods throw `AbstractMethodError`, native methods run their
    /// stub, and bytecode methods get a frame.
    pub(super) fn invoke_method(
        &mut self,
        method: &Rc<Method>,
        receiver: Option<JRef>,
        args: Vec<JValue>,
        push_return: bool,
    ) -> Result<Invoked, String> {
        if method.is_abstract() {
            return Err(self.vm_error("java/lang/AbstractMethodError", method.signature()));
        }
        if method.code.is_some() {
            let frame = self.new_frame(Rc::clone(method), receiver, args, push_return);
            return Ok(Invoked::Frame(frame));
        }
        let returned = match &receiver {
            None => self.native_static(&method.class_name, &method.name, &method.descriptor, &args),
            Some(this) => {
                self.native_virtual(this, &method.class_name, &method.name, &method.descriptor, &args)
            }
        };
        if let Some(err) = self.pending_exception_err() {
            return Err(err);
        }
        returned
            .map(Invoked::Returned)
            .ok_or_else(|| format!("Native stub not found for: {}", method.signature()))
    }

    /// Run an invocation to completion. A frame runs on its own trampoline,
    /// for callers outside the bytecode loop.
    pub(super) fn complete_invocation(&mut self, invoked: Invoked) -> Result<JValue, String> {
        match invoked {
            Invoked::Returned(value) => Ok(value),
            Invoked::Frame(frame) => {
                let method = Rc::clone(&frame.method);
                self.run_trampoline(&mut vec![frame])
                    .map_err(|e| format!("{e}\n  at {}", method.signature()))
            }
        }
    }

    /// A frame for bytecode `method` with `receiver` (instance methods) and
    /// `args` in its locals.
    pub(super) fn new_frame(
        &mut self,
        method: Rc<Method>,
        receiver: Option<JRef>,
        args: Vec<JValue>,
        push_return: bool,
    ) -> FrameInfo {
        let max_locals = method.code.as_ref().map_or(0, |code| code.max_locals);
        let first_arg_slot = usize::from(receiver.is_some());
        let mut locals = vec![JValue::Void; max_locals.max(first_arg_slot + method.arg_slots)];
        if let Some(this) = &receiver {
            locals[0] = JValue::Ref(Some(Rc::clone(this)));
        }
        let mut slot = first_arg_slot;
        for (arg, ty) in args.into_iter().zip(&method.param_types) {
            locals[slot] = self.adapt_value_for_descriptor(ty, arg);
            slot += if ty == "J" || ty == "D" { 2 } else { 1 };
        }
        let synchronized_monitor = (method.access_flags & ACC_SYNCHRONIZED != 0).then(|| {
            let monitor = match &receiver {
                Some(this) => Rc::clone(this),
                None => self.class_object(method.class_name.clone()),
            };
            self.monitor_enter(&monitor);
            monitor
        });
        FrameInfo {
            method,
            frame: Frame { locals, stack: Vec::new(), pc: 0 },
            push_return,
            concat_state: None,
            lambda_return_adapt: None,
            synchronized_monitor,
        }
    }

    /// Initialize `class_name` unless `initialized` records that it already
    /// is. The record is only set when no `<clinit>` is running: until then the
    /// class may still fail and must then throw `NoClassDefFoundError`.
    pub(super) fn ensure_initialized(
        &mut self,
        initialized: &Cell<bool>,
        class_name: &str,
    ) -> Result<(), String> {
        if initialized.get() {
            return Ok(());
        }
        self.ensure_class_init(class_name)?;
        if self.clinit_depth == 0 {
            initialized.set(true);
        }
        Ok(())
    }

    /// Set a pending VM-created exception of `class` and return it as an error.
    pub(super) fn vm_error(&mut self, class: &str, detail: String) -> String {
        let exc = self.new_vm_exception_message(class, detail.clone());
        *self.pending_exception_mut() = Some(exc);
        format!("{class}: {detail}")
    }
}
