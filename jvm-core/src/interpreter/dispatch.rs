use std::cell::RefCell;
use std::rc::Rc;

use crate::class_file::{BootstrapMethod, ConstantPoolEntry};
use crate::heap::{JavaStringValue, JObject, JRef, JValue, NativePayload};

use super::Vm;
use super::cp_cache::CpCacheEntry;
use super::descriptors::*;
use super::frame::*;
use super::method::{Invoked, Method};

fn push_utf16_str(out: &mut Vec<u16>, s: &str) {
    out.extend(s.encode_utf16());
}

fn push_java_string_value(out: &mut Vec<u16>, value: &JavaStringValue) {
    out.extend_from_slice(value.utf16());
}

/// A receiver whose invoked method the VM implements itself.
pub(super) enum SpecialReceiver {
    /// A Rust closure standing in for any interface method.
    Closure(Rc<dyn Fn(Vec<JValue>) -> JValue>),
    /// The SAM method of a lambda created by `LambdaMetafactory`.
    Lambda { impl_class: String, impl_method: String, impl_desc: String, ref_kind: u8, captured: Vec<JValue> },
    /// toString, equals or hashCode created by `ObjectMethods`.
    Record,
}

/// Pop the receiver of an instance method call.
fn pop_receiver(frame: &mut Frame, opcode: &str, method: &Method) -> Result<JRef, String> {
    match frame.stack.pop() {
        Some(JValue::Ref(Some(this))) => Ok(this),
        Some(JValue::Ref(None)) => Err(format!("NullPointerException: {opcode} {}", method.signature())),
        other => Err(format!("Expected reference for {opcode} {}, got {other:?}", method.signature())),
    }
}

impl Vm {
    // -----------------------------------------------------------------------
    // invoke* instructions. Each resolves its method reference once per
    // constant pool (JVMS 5.4.3), selects the method to run when dispatch is
    // virtual (JVMS 5.4.6), and either posts a frame for the trampoline or
    // pushes the value a native method returned.
    // -----------------------------------------------------------------------

    pub(super) fn dispatch_static(&mut self, caller: &Method, idx: u16, frame: &mut Frame) -> Result<(), String> {
        let method = self.resolve_invoked_method(caller, idx)?;
        if !method.is_static() {
            return Err(self.vm_error("java/lang/IncompatibleClassChangeError", format!("invokestatic {}", method.signature())));
        }
        self.ensure_initialized(&method.class_initialized, &method.class_name)?;
        let args = pop_args(frame, method.param_types.len());
        let invoked = self.invoke_method(&method, None, args, method.returns_value)?;
        self.post_invocation(invoked, frame);
        Ok(())
    }

    /// invokespecial runs the resolved method itself: constructors, private
    /// methods and super calls.
    pub(super) fn dispatch_special(&mut self, caller: &Method, idx: u16, frame: &mut Frame) -> Result<(), String> {
        let method = self.resolve_invoked_method(caller, idx)?;
        self.require_instance_method(&method, "invokespecial")?;
        let args = pop_args(frame, method.param_types.len());
        let this = pop_receiver(frame, "invokespecial", &method)?;
        if method.name == "<init>" && method.class_name == "java/lang/String" {
            let s = self.string_from_init_args(&method.descriptor, &args, &this);
            this.borrow_mut().native = NativePayload::JavaString(s);
            return Ok(());
        }
        let invoked = self.invoke_method(&method, Some(this), args, method.returns_value)?;
        self.post_invocation(invoked, frame);
        Ok(())
    }

    /// invokevirtual and invokeinterface.
    pub(super) fn dispatch_virtual(
        &mut self,
        caller: &Method,
        idx: u16,
        frame: &mut Frame,
        opcode: &str,
    ) -> Result<(), String> {
        let resolved = self.resolve_invoked_method(caller, idx)?;
        self.require_instance_method(&resolved, opcode)?;
        let args = pop_args(frame, resolved.param_types.len());
        let this = pop_receiver(frame, opcode, &resolved)?;
        let invoked = match self.special_receiver(&this, &resolved.name, &resolved.descriptor) {
            Some(receiver) => self.invoke_special_receiver(receiver, &this, &resolved.descriptor, args, resolved.returns_value)?,
            None => {
                let selected = self.select_for_receiver(&this, &resolved)?;
                self.invoke_method(&selected, Some(this), args, resolved.returns_value)?
            }
        };
        self.post_invocation(invoked, frame);
        Ok(())
    }

    /// The method that the Methodref or InterfaceMethodref at `idx` of
    /// `caller`'s constant pool resolves to. The result is kept in the
    /// cpCache; a failed resolution is not, so it throws again each time.
    fn resolve_invoked_method(&mut self, caller: &Method, idx: u16) -> Result<Rc<Method>, String> {
        if let Some(Some(CpCacheEntry::Method(method))) = caller.cache.borrow().get(idx as usize) {
            return Ok(Rc::clone(method));
        }
        let method = self.resolve_method_reference(caller.class_id, &caller.cp, idx)?;
        caller.cache.borrow_mut()[idx as usize] = Some(CpCacheEntry::Method(Rc::clone(&method)));
        Ok(method)
    }

    /// invokespecial, invokevirtual and invokeinterface require an instance
    /// method (JVMS 6.5): a static one raises IncompatibleClassChangeError.
    fn require_instance_method(&mut self, method: &Method, opcode: &str) -> Result<(), String> {
        if !method.is_static() {
            return Ok(());
        }
        Err(self.vm_error("java/lang/IncompatibleClassChangeError", format!("{opcode} {}", method.signature())))
    }

    /// Select `resolved` for `this`. Objects without a known class (lambdas
    /// and other VM-made objects) select from the resolved method's class.
    pub(super) fn select_for_receiver(&mut self, this: &JRef, resolved: &Rc<Method>) -> Result<Rc<Method>, String> {
        let class_id = self.receiver_class_id(this).unwrap_or(resolved.class_id);
        self.select_method(class_id, resolved)
    }

    /// A frame goes to the trampoline; a native method's value goes on the
    /// caller's operand stack.
    fn post_invocation(&mut self, invoked: Invoked, frame: &mut Frame) {
        match invoked {
            Invoked::Frame(fi) => *self.pending_frame_mut() = Some(fi),
            Invoked::Returned(JValue::Void) => {}
            Invoked::Returned(value) => frame.stack.push(value),
        }
    }

    /// Receivers whose methods the VM implements itself, matched by the name
    /// and arity of the invoked method.
    pub(super) fn special_receiver(&self, this: &JRef, name: &str, descriptor: &str) -> Option<SpecialReceiver> {
        match &this.borrow().native {
            NativePayload::Lambda(f) => Some(SpecialReceiver::Closure(Rc::clone(f))),
            NativePayload::BytecodeLambda { sam_method, sam_desc, impl_class, impl_method, impl_desc, ref_kind, captured }
                if sam_method == name && count_args(sam_desc) == count_args(descriptor) =>
            {
                Some(SpecialReceiver::Lambda {
                    impl_class: impl_class.clone(),
                    impl_method: impl_method.clone(),
                    impl_desc: impl_desc.clone(),
                    ref_kind: *ref_kind,
                    captured: captured.clone(),
                })
            }
            NativePayload::RecordMethod { method, .. } if method == name => Some(SpecialReceiver::Record),
            _ => None,
        }
    }

    pub(super) fn invoke_special_receiver(
        &mut self,
        receiver: SpecialReceiver,
        this: &JRef,
        call_desc: &str,
        args: Vec<JValue>,
        push_return: bool,
    ) -> Result<Invoked, String> {
        match receiver {
            SpecialReceiver::Closure(f) => Ok(Invoked::Returned(f(args))),
            SpecialReceiver::Record => self.invoke_record_method(this, args).map(Invoked::Returned),
            SpecialReceiver::Lambda { impl_class, impl_method, impl_desc, ref_kind, captured } => {
                let mut full_args = captured;
                full_args.extend(args);
                let target = self.find_method_by_name(&impl_class, &impl_method, &impl_desc).ok_or_else(|| {
                    format!("java/lang/NoSuchMethodError: {impl_class}.{impl_method}{impl_desc}")
                })?;
                let invoked = match ref_kind {
                    // REF_newInvokeSpecial: a constructor reference such as Age::new.
                    8 => {
                        self.ensure_class_init(&impl_class)?;
                        let obj = JObject::new(impl_class.as_str());
                        obj.borrow_mut().class_id = Some(target.class_id);
                        let init = self.invoke_method(&target, Some(Rc::clone(&obj)), full_args, false)?;
                        self.complete_invocation(init)?;
                        return Ok(Invoked::Returned(JValue::Ref(Some(obj))));
                    }
                    // REF_invokeVirtual, REF_invokeSpecial, REF_invokeInterface.
                    5 | 7 | 9 => {
                        if full_args.is_empty() {
                            return Err("Lambda SAM dispatch: missing receiver argument".to_owned());
                        }
                        let recv = match full_args.remove(0) {
                            JValue::Ref(Some(recv)) => recv,
                            other => return Err(format!("Lambda SAM dispatch: expected Ref for receiver, got {other:?}")),
                        };
                        let method = if ref_kind == 7 { target } else { self.select_for_receiver(&recv, &target)? };
                        self.invoke_method(&method, Some(recv), full_args, push_return)?
                    }
                    _ => {
                        self.ensure_initialized(&target.class_initialized, &target.class_name)?;
                        self.invoke_method(&target, None, full_args, push_return)?
                    }
                };
                // The implementation's result is boxed or unboxed to the SAM's
                // return type, as LambdaMetafactory adapts it.
                Ok(match invoked {
                    Invoked::Frame(mut fi) => {
                        fi.return_adapt = Some((call_desc.to_owned(), impl_desc));
                        Invoked::Frame(fi)
                    }
                    Invoked::Returned(value) => Invoked::Returned(self.adapt_return(call_desc, &impl_desc, value)?),
                })
            }
        }
    }

    /// Handle `invokedynamic` — currently supports the three bootstrap methods
    /// used by Raoh: LambdaMetafactory, StringConcatFactory, SwitchBootstraps.
    pub(super) fn dispatch_invokedynamic(
        &mut self,
        cp: &[ConstantPoolEntry],
        idx: u16,
        frame: &mut Frame,
        bootstrap_methods: &[BootstrapMethod],
    ) -> Result<JValue, String> {
        let (bm_index, nat_index) = match &cp[idx as usize] {
            ConstantPoolEntry::InvokeDynamic { bootstrap_method_attr_index, name_and_type_index } => {
                (*bootstrap_method_attr_index, *name_and_type_index)
            }
            other => return Err(format!("Expected InvokeDynamic at cp[{idx}], got {other:?}")),
        };

        let (method_name, descriptor) = match &cp[nat_index as usize] {
            ConstantPoolEntry::NameAndType { name_index, descriptor_index } => {
                let n = match &cp[*name_index as usize] { ConstantPoolEntry::Utf8(s) => s.clone(), _ => String::new() };
                let d = match &cp[*descriptor_index as usize] { ConstantPoolEntry::Utf8(s) => s.clone(), _ => String::new() };
                (n, d)
            }
            other => return Err(format!("Expected NameAndType at cp[{nat_index}], got {other:?}")),
        };

        let bm = bootstrap_methods.get(bm_index as usize)
            .ok_or_else(|| format!(
                "Invalid bootstrap method index {bm_index} ({} bootstrap methods available)",
                bootstrap_methods.len()
            ))?;
        let bm_ref_idx = bm.bootstrap_method_ref;
        let bm_class = match &cp[bm_ref_idx as usize] {
            ConstantPoolEntry::MethodHandle { reference_index, .. } => {
                match &cp[*reference_index as usize] {
                    ConstantPoolEntry::Methodref { class_index, .. } => {
                        match &cp[*class_index as usize] {
                            ConstantPoolEntry::Class { name_index } => {
                                match &cp[*name_index as usize] {
                                    ConstantPoolEntry::Utf8(s) => s.clone(),
                                    _ => String::new(),
                                }
                            }
                            _ => String::new(),
                        }
                    }
                    _ => String::new(),
                }
            }
            _ => String::new(),
        };

        match bm_class.as_str() {
            "java/lang/invoke/LambdaMetafactory" => {
                // Capture free variables from the stack (captured args come from descriptor).
                let n_captured = count_args(&descriptor);
                let captured = pop_args(frame, n_captured);

                // Bootstrap argument 1 is the implementation MethodHandle.
                // Resolve it to (ref_kind, class, method, descriptor).
                let impl_info = bm.bootstrap_arguments.get(1).and_then(|&arg_idx| {
                    match cp.get(arg_idx as usize)? {
                        ConstantPoolEntry::MethodHandle { reference_kind, reference_index } => {
                            let rk = *reference_kind;
                            match cp.get(*reference_index as usize)? {
                                ConstantPoolEntry::Methodref { class_index, name_and_type_index }
                                | ConstantPoolEntry::InterfaceMethodref { class_index, name_and_type_index } => {
                                    let cls = match cp.get(*class_index as usize)? {
                                        ConstantPoolEntry::Class { name_index } => {
                                            match cp.get(*name_index as usize)? {
                                                ConstantPoolEntry::Utf8(s) => s.clone(),
                                                _ => return None,
                                            }
                                        }
                                        _ => return None,
                                    };
                                    let (mname, mdesc) = match cp.get(*name_and_type_index as usize)? {
                                        ConstantPoolEntry::NameAndType { name_index, descriptor_index } => {
                                            let n = match cp.get(*name_index as usize)? {
                                                ConstantPoolEntry::Utf8(s) => s.clone(), _ => return None,
                                            };
                                            let d = match cp.get(*descriptor_index as usize)? {
                                                ConstantPoolEntry::Utf8(s) => s.clone(), _ => return None,
                                            };
                                            (n, d)
                                        }
                                        _ => return None,
                                    };
                                    Some((rk, cls, mname, mdesc))
                                }
                                _ => None,
                            }
                        }
                        _ => None,
                    }
                });

                let sam_desc = bm.bootstrap_arguments.first().and_then(|&arg_idx| {
                    match cp.get(arg_idx as usize)? {
                        ConstantPoolEntry::MethodType { descriptor_index } => {
                            match cp.get(*descriptor_index as usize)? {
                                ConstantPoolEntry::Utf8(s) => Some(s.clone()),
                                _ => None,
                            }
                        }
                        _ => None,
                    }
                }).unwrap_or_default();

                let lambda = if let Some((ref_kind, impl_class, impl_method, impl_desc)) = impl_info {
                    let obj = Rc::new(RefCell::new(JObject {
                        class_name: "$$Lambda".to_owned(),
                        fields: std::collections::HashMap::new(),
                        native: NativePayload::BytecodeLambda {
                            sam_method: method_name,
                            sam_desc,
                            impl_class,
                            impl_method,
                            impl_desc,
                            ref_kind,
                            captured,
                        },
                        class_id: None,
                    }));
                    obj
                } else {
                    JObject::new_lambda(|_| JValue::Ref(None))
                };
                Ok(JValue::Ref(Some(lambda)))
            }

            "java/lang/invoke/StringConcatFactory" => {
                // Pop arguments based on dynamic descriptor.
                let n_args = count_args(&descriptor);
                let args = pop_args(frame, n_args);

                // Extract the recipe string from bootstrap arguments.
                // The recipe uses \u0001 as placeholders for arguments.
                let recipe = if !bm.bootstrap_arguments.is_empty() {
                    match &cp[bm.bootstrap_arguments[0] as usize] {
                        ConstantPoolEntry::String { string_index } => {
                            match &cp[*string_index as usize] {
                                ConstantPoolEntry::Utf8(s) => s.clone(),
                                _ => "\x01".repeat(n_args),
                            }
                        }
                        ConstantPoolEntry::Utf8(s) => s.clone(),
                        _ => "\x01".repeat(n_args),
                    }
                } else {
                    "\x01".repeat(n_args)
                };

                let arg_types = arg_type_chars(&descriptor);
                let mut result = Vec::new();
                let mut arg_idx = 0;
                let mut const_idx = 0usize;
                for ch in recipe.chars() {
                    if ch == '\x01' {
                        // Substitute argument — call toString() for objects.
                        if let Some(a) = args.get(arg_idx) {
                            let is_bool = arg_types.get(arg_idx) == Some(&'Z');
                            match a {
                                JValue::Int(v) if is_bool => push_utf16_str(&mut result, if *v != 0 { "true" } else { "false" }),
                                JValue::Int(v) if arg_types.get(arg_idx) == Some(&'C') => {
                                    result.push(*v as u16);
                                }
                                JValue::Int(v) => push_utf16_str(&mut result, &v.to_string()),
                                JValue::Long(v) => push_utf16_str(&mut result, &v.to_string()),
                                JValue::Float(v) => push_utf16_str(&mut result, &v.to_string()),
                                JValue::Double(v) => push_utf16_str(&mut result, &v.to_string()),
                                JValue::Ref(Some(r)) => {
                                    if let Some(s) = r.borrow().as_java_string_value().cloned() {
                                        push_java_string_value(&mut result, &s);
                                    } else {
                                        // Call toString() on the object.
                                        match self.invoke_virtual(r.clone(), &r.borrow().class_name.clone(), "toString", "()Ljava/lang/String;", vec![]) {
                                            Ok(JValue::Ref(Some(sr))) => {
                                                if let Some(s) = sr.borrow().as_java_string_value().cloned() {
                                                    push_java_string_value(&mut result, &s);
                                                } else if let Some(s) = sr.borrow().java_string_to_string_lossy() {
                                                    push_utf16_str(&mut result, &s);
                                                }
                                            }
                                            _ => push_utf16_str(&mut result, &r.borrow().class_name),
                                        }
                                    }
                                }
                                JValue::Ref(None) => push_utf16_str(&mut result, "null"),
                                _ => {}
                            }
                        }
                        arg_idx += 1;
                    } else if ch == '\x02' {
                        // \u0002 = compile-time constant from bootstrap args (index 1+).
                        // bm.bootstrap_arguments[0] is the recipe; constants start at [1].
                        let ba_idx = 1 + const_idx;
                        match bm.bootstrap_arguments.get(ba_idx) {
                            Some(&cp_idx) => match cp.get(cp_idx as usize) {
                                Some(ConstantPoolEntry::String { string_index }) => {
                                    if let Some(ConstantPoolEntry::Utf8(s)) = cp.get(*string_index as usize) {
                                        push_utf16_str(&mut result, s);
                                    }
                                }
                                Some(ConstantPoolEntry::Integer(v)) => push_utf16_str(&mut result, &v.to_string()),
                                Some(ConstantPoolEntry::Long(v)) => push_utf16_str(&mut result, &v.to_string()),
                                Some(ConstantPoolEntry::Float(v)) => {
                                    // Use Java-compatible formatting: finite values via Rust,
                                    // but infinities/NaN must match Java's Float.toString output.
                                    if v.is_infinite() {
                                        push_utf16_str(&mut result, if *v > 0.0 { "Infinity" } else { "-Infinity" });
                                    } else if v.is_nan() {
                                        push_utf16_str(&mut result, "NaN");
                                    } else {
                                        push_utf16_str(&mut result, &v.to_string());
                                    }
                                }
                                Some(ConstantPoolEntry::Double(v)) => {
                                    if v.is_infinite() {
                                        push_utf16_str(&mut result, if *v > 0.0 { "Infinity" } else { "-Infinity" });
                                    } else if v.is_nan() {
                                        push_utf16_str(&mut result, "NaN");
                                    } else {
                                        push_utf16_str(&mut result, &v.to_string());
                                    }
                                }
                                Some(ConstantPoolEntry::Utf8(s)) => push_utf16_str(&mut result, s),
                                Some(ConstantPoolEntry::Class { name_index }) => {
                                    if let Some(ConstantPoolEntry::Utf8(s)) = cp.get(*name_index as usize) {
                                        push_utf16_str(&mut result, s);
                                    }
                                }
                                Some(ConstantPoolEntry::MethodHandle { .. })
                                | Some(ConstantPoolEntry::MethodType { .. }) => {
                                    // Stable debug representation for unsupported handle/type constants.
                                    if let Some(entry) = cp.get(cp_idx as usize) {
                                        push_utf16_str(&mut result, &format!("{entry:?}"));
                                    }
                                }
                                Some(other) => {
                                    let detail = format!("unsupported \\x02 constant in StringConcatFactory recipe: {other:?}");
                                    self.throw_bootstrap_method_error(&detail);
                                    return Err(format!("java/lang/BootstrapMethodError: {detail}"));
                                }
                                None => {
                                    let detail = format!("invalid CP index {cp_idx} in StringConcatFactory recipe");
                                    self.throw_bootstrap_method_error(&detail);
                                    return Err(format!("java/lang/BootstrapMethodError: {detail}"));
                                }
                            },
                            None => {} // no constant at this index — emit nothing
                        }
                        const_idx += 1;
                    } else {
                        let mut buf = [0u16; 2];
                        let encoded = ch.encode_utf16(&mut buf);
                        result.extend_from_slice(encoded);
                    }
                }
                Ok(JValue::Ref(Some(JObject::new_string_utf16(result))))
            }

            "java/lang/runtime/SwitchBootstraps" | "java/lang/invoke/SwitchBootstraps" => {
                // typeSwitch: pop an object and an int index, push matched case index.
                let n_args = count_args(&descriptor);
                let args = pop_args(frame, n_args);
                // args[0] = object to switch on, args[1] = restart index (int)
                let obj = args.first().cloned().unwrap_or(JValue::Ref(None));
                let case_classes: Vec<String> = bm.bootstrap_arguments.iter().map(|&arg_idx| {
                    match &cp[arg_idx as usize] {
                        ConstantPoolEntry::Class { name_index } => {
                            match &cp[*name_index as usize] {
                                ConstantPoolEntry::Utf8(s) => s.clone(),
                                _ => String::new(),
                            }
                        }
                        _ => String::new(),
                    }
                }).collect();

                let matched_idx = match obj.as_ref() {
                    None => -1i32, // null → default case
                    Some(r) => {
                        let runtime_class = r.borrow().class_name.clone();
                        case_classes.iter().position(|c| self.is_instance_of(&runtime_class, c))
                            .map(|i| i as i32)
                            .unwrap_or(-1)
                    }
                };
                Ok(JValue::Int(matched_idx))
            }

            "java/lang/runtime/ObjectMethods" => {
                // ObjectMethods bootstrap — used by Java records for toString/equals/hashCode.
                //
                // Bootstrap arguments layout (JVMS §6.5 + JDK source):
                //   [0] = CONSTANT_Class   — the record class
                //   [1] = CONSTANT_String  — component names, semicolon-separated
                //   [2..] = MethodHandle   — one getter per component (invokeVirtual, ref_kind=5)
                //
                // The dynamic `method_name` is "toString", "equals", or "hashCode".
                // We return a pseudo-lambda (RecordMethod payload) that the VM
                // dispatches when the method is invoked on a record instance.
                let n_args = count_args(&descriptor);
                let _captured = pop_args(frame, n_args);

                // Extract record class name from bootstrap arg[0].
                let record_class = bm.bootstrap_arguments.first().and_then(|&idx| {
                    match cp.get(idx as usize)? {
                        ConstantPoolEntry::Class { name_index } => {
                            match cp.get(*name_index as usize)? {
                                ConstantPoolEntry::Utf8(s) => Some(s.clone()),
                                _ => None,
                            }
                        }
                        _ => None,
                    }
                }).unwrap_or_default();

                // Simple class name (after last '/') for toString output.
                let class_simple_name = record_class.split('/').last().unwrap_or(&record_class).to_owned();

                // Component names from bootstrap arg[1] (semicolon-separated string).
                let component_names: Vec<String> = bm.bootstrap_arguments.get(1).and_then(|&idx| {
                    match cp.get(idx as usize)? {
                        ConstantPoolEntry::String { string_index } => {
                            match cp.get(*string_index as usize)? {
                                ConstantPoolEntry::Utf8(s) => Some(s.clone()),
                                _ => None,
                            }
                        }
                        ConstantPoolEntry::Utf8(s) => Some(s.clone()),
                        _ => None,
                    }
                }).map(|s| if s.is_empty() { vec![] } else { s.split(';').map(|c| c.to_owned()).collect() })
                  .unwrap_or_default();

                // Getter MethodHandles from bootstrap args[2..].
                let getters: Vec<(String, String, String)> = bm.bootstrap_arguments.iter().skip(2).filter_map(|&arg_idx| {
                    match cp.get(arg_idx as usize)? {
                        ConstantPoolEntry::MethodHandle { reference_index, .. } => {
                            match cp.get(*reference_index as usize)? {
                                ConstantPoolEntry::Methodref { class_index, name_and_type_index } => {
                                    let cls = match cp.get(*class_index as usize)? {
                                        ConstantPoolEntry::Class { name_index } => {
                                            match cp.get(*name_index as usize)? {
                                                ConstantPoolEntry::Utf8(s) => s.clone(),
                                                _ => return None,
                                            }
                                        }
                                        _ => return None,
                                    };
                                    let (mname, mdesc) = match cp.get(*name_and_type_index as usize)? {
                                        ConstantPoolEntry::NameAndType { name_index, descriptor_index } => {
                                            let n = match cp.get(*name_index as usize)? {
                                                ConstantPoolEntry::Utf8(s) => s.clone(), _ => return None,
                                            };
                                            let d = match cp.get(*descriptor_index as usize)? {
                                                ConstantPoolEntry::Utf8(s) => s.clone(), _ => return None,
                                            };
                                            (n, d)
                                        }
                                        _ => return None,
                                    };
                                    Some((cls, mname, mdesc))
                                }
                                _ => None,
                            }
                        }
                        _ => None,
                    }
                }).collect();

                let obj = Rc::new(RefCell::new(JObject {
                    class_name: "$$RecordMethod".to_owned(),
                    fields: std::collections::HashMap::new(),
                    native: NativePayload::RecordMethod {
                        method: method_name,
                        class_simple_name,
                        component_names,
                        getters,
                    },
                    class_id: None,
                }));
                Ok(JValue::Ref(Some(obj)))
            }

            _ => {
                // Unknown bootstrap class — throw BootstrapMethodError per JVMS §6.5.
                let detail = format!("unknown bootstrap class: {bm_class}");
                self.throw_bootstrap_method_error(&detail);
                Err(format!("java/lang/BootstrapMethodError: {detail}"))
            }
        }
    }

    // ------------------------------------------------------------------
    // Native method stubs
}
