//! Methods of loaded classes and how the VM invokes them.
//!
//! Resolution (JVMS 5.4.3.3, 5.4.3.4) and selection (JVMS 5.4.6) both end in
//! an `Rc<Method>`. The cpCache, the method lookup cache and every frame share
//! that one value, so calling a method never copies its code or names.

use std::cell::Cell;
use std::rc::Rc;

use crate::class_file::{Attribute, BootstrapMethod, ConstantPool, ExceptionTableEntry};
use crate::heap::{JObject, JRef, JValue};

use super::class_identity::ClassId;
use super::frame::Frame;
use super::trampoline::FrameInfo;
use super::{MethodLookup, MethodLookupMode, Vm, ACC_ABSTRACT, ACC_PRIVATE, ACC_STATIC};

const ACC_SYNCHRONIZED: u16 = 0x0020;
const ACC_VARARGS: u16 = 0x0080;
const ACC_NATIVE: u16 = 0x0100;

/// The classes that may declare signature polymorphic methods (JVMS 2.9.3).
const SIGNATURE_POLYMORPHIC_OWNERS: [&str; 2] = ["java/lang/invoke/MethodHandle", "java/lang/invoke/VarHandle"];

/// What a signature polymorphic invocation runs: the arguments packed into an
/// array, as `MethodHandle.invokeWithArguments` takes them.
const SIGNATURE_POLYMORPHIC_IMPL: (&str, &str) = ("invokeWithArguments", "([Ljava/lang/Object;)Ljava/lang/Object;");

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
    /// The declaring class's constant pool, with what its entries resolved to.
    pub cp: ConstantPool,
    pub bootstrap_methods: Rc<[BootstrapMethod]>,
    /// Set once the declaring class is initialized, so a cached invokestatic
    /// skips the check (see [`Vm::ensure_initialized`]).
    pub class_initialized: Cell<bool>,
    /// The `invokedynamic` call sites of the code, by instruction offset.
    pub call_sites: super::call_site::CallSites,
}

pub(crate) struct MethodCode {
    pub max_stack: usize,
    pub max_locals: usize,
    pub bytes: Vec<u8>,
    pub exception_table: Vec<ExceptionTableEntry>,
}

/// The parts of a `Method` that follow from its descriptor.
struct MethodShape {
    descriptor: String,
    param_types: Vec<String>,
    arg_slots: usize,
    returns_value: bool,
}

impl Method {
    fn shape(descriptor: &str) -> MethodShape {
        let (param_types, return_type) = Vm::parse_method_descriptor_tokens(descriptor);
        let arg_slots = param_types.iter().map(|t| if t == "J" || t == "D" { 2 } else { 1 }).sum();
        MethodShape { descriptor: descriptor.to_owned(), param_types, arg_slots, returns_value: return_type != "V" }
    }

    pub fn is_static(&self) -> bool {
        self.access_flags & ACC_STATIC != 0
    }

    pub fn is_private(&self) -> bool {
        self.access_flags & ACC_PRIVATE != 0
    }

    pub fn is_abstract(&self) -> bool {
        self.access_flags & ACC_ABSTRACT != 0
    }

    /// A signature polymorphic method (JVMS 2.9.3), as declared or as resolved
    /// for one call site's descriptor.
    pub fn is_signature_polymorphic(&self) -> bool {
        self.access_flags & (ACC_NATIVE | ACC_VARARGS) == ACC_NATIVE | ACC_VARARGS
            && SIGNATURE_POLYMORPHIC_OWNERS.contains(&self.class_name.as_str())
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
                let MethodShape { descriptor, param_types, arg_slots, returns_value } =
                    Method::shape(cp.utf8(m.descriptor_index));
                Rc::new(Method {
                    class_id,
                    descriptor,
                    param_types,
                    arg_slots,
                    returns_value,
                    class_name: class_name.clone(),
                    name: cp.utf8(m.name_index).to_owned(),
                    access_flags: m.access_flags,
                    code: m.code().map(|code| MethodCode {
                        max_stack: code.max_stack as usize,
                        max_locals: code.max_locals as usize,
                        bytes: code.code.clone(),
                        exception_table: code.exception_table.clone(),
                    }),
                    cp: cp.clone(),
                    bootstrap_methods: Rc::clone(&bootstrap_methods),
                    class_initialized: Cell::new(false),
                    call_sites: Default::default(),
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

    /// Method resolution from the class an entry point names, loaded as the
    /// system loader does: `Err` when the class cannot be loaded, `None`
    /// when it has no such method.
    pub(super) fn find_method_by_name(
        &mut self,
        class_name: &str,
        name: &str,
        descriptor: &str,
    ) -> Result<Option<Rc<Method>>, String> {
        let class_id = self.entry_class_id(class_name)?;
        Ok(self.find_method_owner_by_class_id(class_id, name, descriptor))
    }

    /// Method lookup step for signature polymorphic methods (JVMS 5.4.3.3): if
    /// `class_id` declares exactly one method `name` and it is signature
    /// polymorphic, it resolves for any `descriptor`. The result carries the
    /// call site's descriptor, which says how to pass arguments and the result.
    pub(super) fn signature_polymorphic_method(
        &mut self,
        class_id: ClassId,
        name: &str,
        descriptor: &str,
    ) -> Option<Rc<Method>> {
        let methods = self.declared_methods(class_id);
        let mut named = methods.iter().filter(|m| m.name == name);
        let declared = named.next()?;
        if named.next().is_some()
            || !declared.is_signature_polymorphic()
            || declared.param_types != ["[Ljava/lang/Object;"]
        {
            return None;
        }
        let MethodShape { descriptor, param_types, arg_slots, returns_value } = Method::shape(descriptor);
        Some(Rc::new(Method {
            class_id,
            class_name: declared.class_name.clone(),
            name: declared.name.clone(),
            descriptor,
            access_flags: declared.access_flags,
            param_types,
            arg_slots,
            returns_value,
            code: None,
            cp: declared.cp.clone(),
            bootstrap_methods: Rc::clone(&declared.bootstrap_methods),
            class_initialized: Cell::new(false),
            call_sites: Default::default(),
        }))
    }

    /// Invoke a signature polymorphic `method`: box the arguments as its call
    /// site typed them, pass them as one array to the Java implementation, and
    /// convert the result to the call site's return type.
    fn invoke_signature_polymorphic(
        &mut self,
        method: &Rc<Method>,
        receiver: Option<JRef>,
        args: Vec<JValue>,
        push_return: bool,
    ) -> Result<Invoked, String> {
        let (impl_name, impl_desc) = SIGNATURE_POLYMORPHIC_IMPL;
        let target = self
            .find_method_owner_by_class_id(method.class_id, impl_name, impl_desc)
            .ok_or_else(|| format!("Native stub not found for: {}", method.signature()))?;
        let mut boxed = Vec::with_capacity(args.len());
        for (arg, ty) in args.into_iter().zip(&method.param_types) {
            boxed.push(self.box_value(ty, arg)?);
        }
        let packed = JValue::Ref(Some(JObject::new_array("[Ljava/lang/Object;", boxed)));
        Ok(match self.invoke_method(&target, receiver, vec![packed], push_return)? {
            Invoked::Frame(mut frame) => {
                frame.return_adapt = Some((method.descriptor.clone(), target.descriptor.clone()));
                Invoked::Frame(frame)
            }
            Invoked::Returned(value) => {
                Invoked::Returned(self.adapt_return(&method.descriptor, &target.descriptor, value)?)
            }
        })
    }

    /// Method selection (JVMS 5.4.6) of `resolved` for a receiver whose class
    /// is `receiver_class_id`.
    pub(super) fn select_method(
        &mut self,
        receiver_class_id: ClassId,
        resolved: &Rc<Method>,
    ) -> Result<Rc<Method>, String> {
        // A private method is not selected; a signature polymorphic one is
        // final and was resolved for its call site.
        if resolved.is_private() || resolved.is_signature_polymorphic() {
            return Ok(Rc::clone(resolved));
        }
        let key = (receiver_class_id, Rc::as_ptr(resolved));
        if let Some((_, selected)) = self.selections.get(&key) {
            return Ok(Rc::clone(selected));
        }
        let selected = self.select_uncached(receiver_class_id, resolved)?;
        self.selections.insert(key, (Rc::clone(resolved), Rc::clone(&selected)));
        Ok(selected)
    }

    fn select_uncached(&mut self, receiver_class_id: ClassId, resolved: &Rc<Method>) -> Result<Rc<Method>, String> {
        let mut start = receiver_class_id;
        loop {
            let lookup = self.lookup_method(start, &resolved.name, &resolved.descriptor, MethodLookupMode::Select);
            let found = match &*lookup {
                MethodLookup::Found(method) => Rc::clone(method),
                _ => return self.selection_failure(&lookup, resolved),
            };
            // A method that does not override the resolved one (a package-private
            // method from another run-time package) is passed over (JVMS 5.4.6).
            if self.method_overrides(&found, resolved) {
                return Ok(found);
            }
            match self.superclass_id(found.class_id) {
                Some(superclass) => start = superclass,
                None => return Err(self.vm_error("java/lang/AbstractMethodError", resolved.signature())),
            }
        }
    }

    fn selection_failure(&mut self, lookup: &MethodLookup, resolved: &Rc<Method>) -> Result<Rc<Method>, String> {
        match lookup {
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

    /// The class to select instance methods from for `obj`: its own class.
    /// An array class has the methods of Object (JLS 10.7) through its
    /// superclass.
    pub(super) fn receiver_class_id(&mut self, obj: &JRef) -> Option<ClassId> {
        self.object_class_id(obj)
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
        if method.is_signature_polymorphic() {
            return self.invoke_signature_polymorphic(method, receiver, args, push_return);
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
        let (max_stack, max_locals) = method.code.as_ref().map_or((0, 0), |code| (code.max_stack, code.max_locals));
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
                None => self.mirror(method.class_id),
            };
            self.monitor_enter(&monitor);
            monitor
        });
        FrameInfo {
            method,
            frame: Frame { locals, stack: Vec::with_capacity(max_stack), pc: 0 },
            push_return,
            return_adapt: None,
            synchronized_monitor,
        }
    }

    /// Initialize the class unless `initialized` records that it already
    /// is. The record is only set once initialization has completed: a class
    /// still being initialized may yet fail and must then throw
    /// `NoClassDefFoundError`.
    pub(super) fn ensure_initialized(
        &mut self,
        initialized: &Cell<bool>,
        class_id: ClassId,
    ) -> Result<(), String> {
        if initialized.get() {
            return Ok(());
        }
        self.ensure_class_init(class_id)?;
        if self.is_initialized(class_id) {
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

#[cfg(test)]
mod tests {
    use crate::class_file::parse;
    use crate::heap::JValue;
    use std::rc::Rc;

    use crate::interpreter::{Vm, ACC_PRIVATE, ACC_PUBLIC, ACC_STATIC};

    /// `RedefineTarget.value()` with its `iconst_1; ireturn` turned into `iconst_2; ireturn`.
    fn redefined_target(v1: &[u8]) -> Vec<u8> {
        let mut v2 = v1.to_vec();
        let at = v2.windows(2).position(|w| w == [0x04, 0xac]).expect("iconst_1; ireturn");
        v2[at] = 0x05;
        v2
    }

    /// SelectCaller calls SelectBase.value() on a SelectSub, whose override is
    /// given `access_flags` here, as a separately compiled class file could have.
    fn select_with_sub_flags(access_flags: u16) -> JValue {
        let mut sub = parse(include_bytes!("../../../test-classes/SelectSub.class")).unwrap();
        let value = sub
            .methods
            .iter_mut()
            .find(|m| sub.constant_pool.utf8(m.name_index) == "value")
            .unwrap();
        value.access_flags = access_flags;
        let mut vm = Vm::new();
        vm.load_boot_jar(include_bytes!("../../../jdk-shim/bundle.bin")).expect("load the shim");
        vm.load_class(parse(include_bytes!("../../../test-classes/SelectBase.class")).unwrap()).unwrap();
        vm.load_class(sub).unwrap();
        vm.load_class(parse(include_bytes!("../../../test-classes/SelectCaller.class")).unwrap()).unwrap();
        vm.invoke_static("SelectCaller", "call", "()I", vec![]).unwrap()
    }

    #[test]
    fn selection_passes_over_private_and_static_methods_of_a_subclass() {
        assert!(matches!(select_with_sub_flags(ACC_PUBLIC), JValue::Int(2)));
        assert!(matches!(select_with_sub_flags(ACC_PRIVATE), JValue::Int(1)));
        assert!(matches!(select_with_sub_flags(ACC_PUBLIC | ACC_STATIC), JValue::Int(1)));
    }

    #[test]
    fn redefining_a_class_drops_resolutions_made_against_it() {
        let target = include_bytes!("../../../test-classes/RedefineTarget.class");
        let caller = include_bytes!("../../../test-classes/RedefineCaller.class");
        let mut vm = Vm::new();
        vm.load_boot_jar(include_bytes!("../../../jdk-shim/bundle.bin")).expect("load the shim");
        vm.load_class(parse(target).unwrap()).unwrap();
        vm.load_class(parse(caller).unwrap()).unwrap();
        let call = |vm: &mut Vm| vm.invoke_static("RedefineCaller", "call", "()I", vec![]).unwrap();
        assert!(matches!(call(&mut vm), JValue::Int(1)));

        vm.load_class(parse(&redefined_target(target)).unwrap()).unwrap();
        assert!(matches!(call(&mut vm), JValue::Int(2)));
        assert!(matches!(vm.invoke_static("RedefineTarget", "value", "()I", vec![]).unwrap(), JValue::Int(2)));
    }

    #[test]
    fn redefinition_keeps_the_methods_of_other_classes() {
        let target = include_bytes!("../../../test-classes/RedefineTarget.class");
        let caller = include_bytes!("../../../test-classes/RedefineCaller.class");
        let mut vm = Vm::new();
        vm.load_boot_jar(include_bytes!("../../../jdk-shim/bundle.bin")).expect("load the shim");
        vm.load_class(parse(target).unwrap()).unwrap();
        vm.load_class(parse(caller).unwrap()).unwrap();
        assert!(matches!(vm.invoke_static("RedefineCaller", "call", "()I", vec![]).unwrap(), JValue::Int(1)));
        let caller_id = vm.entry_class_id("RedefineCaller").unwrap();
        let call = vm.declared_method(caller_id, "call", "()I").unwrap();

        vm.load_class(parse(&redefined_target(target)).unwrap()).unwrap();
        // The caller's Method, and so the call sites it has linked, is the
        // same object; what it resolved against the old target is not.
        assert!(Rc::ptr_eq(&call, &vm.declared_method(caller_id, "call", "()I").unwrap()));
        assert!(matches!(vm.invoke_static("RedefineCaller", "call", "()I", vec![]).unwrap(), JValue::Int(2)));
    }

    #[test]
    fn redefinition_keeps_the_fields_and_methods() {
        let target = || parse(include_bytes!("../../../test-classes/RedefineTarget.class")).unwrap();
        let mut vm = Vm::new();
        vm.load_boot_jar(include_bytes!("../../../jdk-shim/bundle.bin")).expect("load the shim");
        vm.load_class(target()).unwrap();

        let mut with_field = target();
        let value = with_field.methods[0].clone();
        with_field.fields.push(crate::class_file::FieldInfo {
            access_flags: ACC_PRIVATE,
            name_index: value.name_index,
            descriptor_index: value.descriptor_index,
            attributes: Vec::new(),
        });
        let error = vm.load_class(with_field).unwrap_err();
        assert!(error.ends_with("class redefinition failed: attempted to change the schema (add/remove fields)"), "{error}");

        let mut with_method = target();
        // value()V beside value()I.
        let mut added = with_method.methods.iter().find(|m| m.access_flags & ACC_STATIC != 0).unwrap().clone();
        added.descriptor_index = with_method.methods.iter().find(|m| with_method.constant_pool.utf8(m.name_index) == "<init>").unwrap().descriptor_index;
        with_method.methods.push(added.clone());
        let error = vm.load_class(with_method).unwrap_err();
        assert!(error.ends_with("class redefinition failed: attempted to add a method"), "{error}");

        // A private static method may come and go, as HotSpot allows.
        let mut with_private = target();
        added.access_flags = ACC_PRIVATE | ACC_STATIC;
        with_private.methods.push(added);
        vm.load_class(with_private).unwrap();
        assert!(matches!(vm.invoke_static("RedefineTarget", "value", "()I", vec![]).unwrap(), JValue::Int(1)));
    }

    #[test]
    fn redefinition_keeps_the_class_hierarchy() {
        let sub = || parse(include_bytes!("../../../test-classes/SelectSub.class")).unwrap();
        let mut vm = Vm::new();
        vm.load_boot_jar(include_bytes!("../../../jdk-shim/bundle.bin")).expect("load the shim");
        vm.load_class(parse(include_bytes!("../../../test-classes/SelectBase.class")).unwrap()).unwrap();
        vm.load_class(sub()).unwrap();
        vm.load_class(parse(include_bytes!("../../../test-classes/SelectCaller.class")).unwrap()).unwrap();
        assert!(matches!(vm.invoke_static("SelectCaller", "call", "()I", vec![]).unwrap(), JValue::Int(2)));

        // The same class file again is a redefinition that keeps the hierarchy.
        vm.load_class(sub()).unwrap();
        // One that adds an interface (here the class itself) is refused, and
        // the class keeps its old bytes.
        let mut changed = sub();
        changed.interfaces.push(changed.this_class);
        let error = vm.load_class(changed).unwrap_err();
        assert!(error.starts_with("java/lang/UnsupportedOperationException"), "{error}");
        assert!(matches!(vm.invoke_static("SelectCaller", "call", "()I", vec![]).unwrap(), JValue::Int(2)));
    }

    /// RedefineBox, its constant pool changed by `change`.
    fn redefine_box(change: impl FnOnce(&mut Vec<crate::class_file::ConstantPoolEntry>, &mut crate::class_file::ClassFile)) -> crate::class_file::ClassFile {
        let mut class = parse(include_bytes!("../../../test-classes/RedefineBox.class")).unwrap();
        let mut entries = class.constant_pool.entries.to_vec();
        change(&mut entries, &mut class);
        class.constant_pool.entries = Rc::new(entries);
        class
    }

    fn utf8_index(entries: &[crate::class_file::ConstantPoolEntry], value: &str) -> u16 {
        entries.iter().position(|e| matches!(e, crate::class_file::ConstantPoolEntry::Utf8(s) if s == value)).unwrap() as u16
    }

    fn box_vm() -> Vm {
        let mut vm = Vm::new();
        vm.load_boot_jar(include_bytes!("../../../jdk-shim/bundle.bin")).expect("load the shim");
        vm.load_class(redefine_box(|_, _| {})).unwrap();
        vm.load_class(parse(include_bytes!("../../../test-classes/RedefineBox$In.class")).unwrap()).unwrap();
        vm
    }

    /// What the static method `method` of RedefineBox returns.
    fn box_says(vm: &mut Vm, method: &str) -> String {
        let value = vm.invoke_static("RedefineBox", method, "()Ljava/lang/String;", vec![]).unwrap();
        let JValue::Ref(Some(s)) = value else { panic!("{method} returned {value:?}") };
        let text = s.borrow().java_string_to_string_lossy().unwrap();
        text
    }

    fn generics(vm: &mut Vm) -> String {
        box_says(vm, "generics")
    }

    /// RedefineBox with its type parameter renamed from T to U.
    fn renamed_box() -> crate::class_file::ClassFile {
        redefine_box(|entries, _| {
            for entry in entries.iter_mut() {
                if let crate::class_file::ConstantPoolEntry::Utf8(s) = entry {
                    if s.as_str() == "TT;" || s.starts_with("<T:") {
                        *s = s.replace("TT;", "TU;").replace("<T:", "<U:");
                    }
                }
            }
        })
    }

    /// A redefinition may change the Signature attributes, as JVMTI allows:
    /// what the Class cached of the old ones it makes again, so that it
    /// agrees with the Fields it gives.
    #[test]
    fn redefinition_may_change_the_generic_signatures() {
        let mut vm = box_vm();
        assert_eq!(generics(&mut vm), "T T");
        vm.load_class(renamed_box()).unwrap();
        assert_eq!(generics(&mut vm), "U U");
    }

    /// The generic types of a class are resolved through the declarations
    /// of others, as those of an inner class through its outer class's type
    /// parameters: redefining the outer class alone, as javac's output for a
    /// changed bound of them does, changes what they resolve to, for the
    /// Class and for a Field got before.
    #[test]
    fn redefinition_changes_the_generic_types_resolved_through_the_class() {
        let mut vm = box_vm();
        assert_eq!(box_says(&mut vm, "throughIn"), "java.util.List<java.lang.String> java.util.List<java.lang.String>");
        let rebound = redefine_box(|entries, _| {
            let bounds = utf8_index(entries, "<T::Ljava/util/List<Ljava/lang/String;>;>Ljava/lang/Object;") as usize;
            entries[bounds] = crate::class_file::ConstantPoolEntry::Utf8("<T::Ljava/util/List<Ljava/lang/Integer;>;>Ljava/lang/Object;".into());
        });
        vm.load_class(rebound).unwrap();
        assert_eq!(box_says(&mut vm, "throughIn"), "java.util.List<java.lang.Integer> java.util.List<java.lang.Integer>");
    }

    /// A Field got before a redefinition keeps the signature of the class
    /// file it was got from, as the JDK's does, and resolves it through the
    /// current declarations: a type variable the redefinition renamed is
    /// not present.
    #[test]
    fn a_field_got_before_a_redefinition_keeps_its_signature() {
        let mut vm = box_vm();
        assert_eq!(box_says(&mut vm, "kept"), "kept");
        vm.load_class(renamed_box()).unwrap();
        assert_eq!(box_says(&mut vm, "kept"), "java.lang.TypeNotPresentException: Type T not present");
    }

    /// What a method body comes to refer to adds attributes, which may
    /// change: an InnerClasses entry for a nested class it names, the
    /// bootstrap methods of a lambda. So may annotations.
    #[test]
    fn redefinition_may_change_attributes_a_body_adds() {
        use crate::class_file::{Attribute, ConstantPoolEntry, InnerClassEntry};
        let mut vm = box_vm();
        let referring = redefine_box(|entries, class| {
            let mut utf8 = |entries: &mut Vec<ConstantPoolEntry>, s: &str| {
                entries.push(ConstantPoolEntry::Utf8(s.to_owned()));
                entries.len() as u16 - 1
            };
            let (entry, map, simple) = (utf8(entries, "java/util/Map$Entry"), utf8(entries, "java/util/Map"), utf8(entries, "Entry"));
            entries.push(ConstantPoolEntry::Class { name_index: entry });
            entries.push(ConstantPoolEntry::Class { name_index: map });
            let n = entries.len() as u16;
            class.attributes.push(Attribute::InnerClasses(vec![InnerClassEntry {
                inner_class_info_index: n - 2,
                outer_class_info_index: n - 1,
                inner_name_index: simple,
                inner_class_access_flags: 0x0609,
            }]));
            class.attributes.push(Attribute::BootstrapMethods(Vec::new()));
            let other = utf8(entries, "Ljava/lang/FunctionalInterface;");
            for attribute in &mut class.fields[0].attributes {
                if let Attribute::Unknown { name, data } = attribute {
                    if name == "RuntimeVisibleAnnotations" {
                        data[2..4].copy_from_slice(&other.to_be_bytes());
                    }
                }
            }
        });
        vm.load_class(referring).unwrap();
        assert_eq!(generics(&mut vm), "T T");
    }

    /// The nest, the record components and the permitted subclasses may not
    /// change (JVMTI), nor what may be added or removed.
    #[test]
    fn redefinition_keeps_the_nest_record_and_permitted_subclasses() {
        use crate::class_file::Attribute;
        let mut vm = box_vm();
        let this_class = redefine_box(|_, _| {}).this_class;
        let refused = "class redefinition failed: attempted to change the class NestHost, NestMembers, Record, or PermittedSubclasses attribute";
        for attribute in [
            Attribute::NestHost { host_class_index: this_class },
            Attribute::NestMembers { classes: vec![this_class] },
            Attribute::PermittedSubclasses { classes: vec![this_class] },
            Attribute::Record { components: Vec::new() },
        ] {
            let changed = redefine_box(|_, class| {
                class.attributes.retain(|a| std::mem::discriminant(a) != std::mem::discriminant(&attribute));
                class.attributes.push(attribute.clone());
            });
            let error = vm.load_class(changed).unwrap_err();
            assert!(error.ends_with(refused), "{attribute:?}: {error}");
        }
    }
}
