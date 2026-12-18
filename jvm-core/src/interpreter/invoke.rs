
use crate::heap::{JavaStringValue, JObject, JRef, JValue, NativePayload};

use super::Vm;
use super::descriptors::*;

impl Vm {
    /// Execute a static method and return its result.
    /// Uses the trampoline for bytecode methods, falls back to native for stubs.
    pub fn invoke_static(
        &mut self,
        class_name: &str,
        method_name: &str,
        descriptor: &str,
        args: Vec<JValue>,
    ) -> Result<JValue, String> {
        // Normalize descriptor and args (varargs synthesis) once, shared by
        // both the bytecode (trampoline) and native paths.
        let orig_args = args;
        let (resolved_desc, args) = match self.prepare_static_args(class_name, method_name, descriptor, orig_args.clone()) {
            Some(pair) => pair,
            None => {
                // Method flags not found — try native stubs with original args/descriptor.
                if let Some(v) = self.native_static(class_name, method_name, descriptor, &orig_args) {
                    if let Some(err) = self.pending_exception_err() { return Err(err); }
                    return Ok(v);
                }
                return Err(format!("Method not found: {class_name}.{method_name}{descriptor}"));
            }
        };
        let desc = resolved_desc.as_str();

        match self.build_static_frame(class_name, method_name, desc, args.clone(), true)? {
            Some(fi) => {
                let frame_owner = fi.frame_owner.clone();
                let mut call_stack = vec![fi];
                self.run_trampoline(&mut call_stack)
                    .map_err(|e| format!("{e}\n  at {frame_owner}"))
            }
            None => {
                // Native fallback — args already have varargs synthesis applied.
                if let Some(v) = self.native_static(class_name, method_name, desc, &args) {
                    if let Some(err) = self.pending_exception_err() { return Err(err); }
                    return Ok(v);
                }
                // Try with full locals construction for proper slot mapping.
                let info = match self.resolve_method_exec_info(class_name, method_name, desc) {
                    Some(info) => info,
                    None => return Err(format!("Method not found: {class_name}.{method_name}{desc}")),
                };
                if !info.has_code {
                    let (param_tokens, _) = Self::parse_method_descriptor_tokens(&info.descriptor);
                    let mut native_args = Vec::with_capacity(param_tokens.len());
                    let req: usize = param_tokens.iter().map(|t| if t == "J" || t == "D" { 2 } else { 1 }).sum();
                    let mut locals = vec![JValue::Void; info.max_locals.max(req)];
                    let mut li = 0usize;
                    for (a, t) in args.into_iter().zip(param_tokens.iter()) {
                        if li >= locals.len() { break; }
                        locals[li] = self.adapt_value_for_descriptor(t, a);
                        li += if t == "J" || t == "D" { 2 } else { 1 };
                    }
                    let mut slot = 0usize;
                    for t in &param_tokens {
                        if slot < locals.len() { native_args.push(locals[slot].clone()); }
                        slot += if t == "J" || t == "D" { 2 } else { 1 };
                    }
                    if let Some(v) = self.native_static(&info.class_name, method_name, &info.descriptor, &native_args) {
                        if let Some(err) = self.pending_exception_err() { return Err(err); }
                        return Ok(v);
                    }
                }
                Err(format!(
                    "Native stub not found for: {}.{method_name}{}",
                    info.class_name, info.descriptor
                ))
            }
        }
    }

    /// Execute an instance method with invokespecial semantics.
    pub fn invoke_special(
        &mut self,
        this: JRef,
        class_name: &str,
        method_name: &str,
        descriptor: &str,
        args: Vec<JValue>,
    ) -> Result<JValue, String> {
        // invokespecial runs `class_name`'s method, so look it up from that class,
        // never from the receiver's runtime class.
        let owner_class_id = self.class_id_for_name(class_name);
        match self.build_special_frame_inner(this.clone(), owner_class_id, class_name, method_name, descriptor, args.clone(), true)? {
            Some(fi) => {
                let frame_owner = fi.frame_owner.clone();
                let mut call_stack = vec![fi];
                self.run_trampoline(&mut call_stack)
                    .map_err(|e| format!("{e}\n  at {frame_owner}"))
            }
            None => self.invoke_special_native(this, class_name, method_name, descriptor, args),
        }
    }

    /// Run the native implementation that `class_name` provides for an
    /// invokespecial target. It never re-selects from the receiver's runtime
    /// class: invokespecial must run the resolved owner's method even when a
    /// subclass overrides it.
    pub(super) fn invoke_special_native(
        &mut self,
        this: JRef,
        class_name: &str,
        method_name: &str,
        descriptor: &str,
        args: Vec<JValue>,
    ) -> Result<JValue, String> {
        let resolved = if self.method_exists(class_name, method_name, descriptor) {
            descriptor.to_owned()
        } else {
            self.find_method_real_descriptor(class_name, method_name, descriptor)
                .unwrap_or_else(|| descriptor.to_owned())
        };
        let desc = resolved.as_str();
        if let Some(v) = self.native_virtual(&this, class_name, method_name, desc, &args) {
            if let Some(err) = self.pending_exception_err() { return Err(err); }
            return Ok(v);
        }
        Err(format!("Special method not found: {class_name}.{method_name}{desc}"))
    }

    /// Execute an instance method (virtual dispatch).
    pub fn invoke_virtual(
        &mut self,
        this: JRef,
        class_name: &str,
        method_name: &str,
        descriptor: &str,
        args: Vec<JValue>,
    ) -> Result<JValue, String> {
        let runtime_class = this.borrow().class_name.clone();

        // RecordMethod dispatch — ObjectMethods bootstrap for toString/equals/hashCode.
        let record_method_info = match &this.borrow().native {
            NativePayload::RecordMethod { method, class_simple_name, component_names, getters } => {
                Some((method.clone(), class_simple_name.clone(), component_names.clone(), getters.clone()))
            }
            _ => None,
        };
        if let Some((rm_method, class_simple_name, component_names, getters)) = record_method_info {
            if method_name == rm_method {
                match rm_method.as_str() {
                    "toString" => {
                        // args[0] = the record instance
                        let recv = args.into_iter().next().unwrap_or(JValue::Ref(None));
                        if let JValue::Ref(Some(recv_ref)) = recv {
                            let mut result = Vec::new();
                            result.extend(class_simple_name.encode_utf16());
                            result.push('[' as u16);
                            for ((getter_class, getter_method, getter_desc), comp_name) in getters.iter().zip(component_names.iter()) {
                                let val = self.invoke_virtual(recv_ref.clone(), getter_class, getter_method, getter_desc, vec![])?;
                                let value = self.jvalue_to_java_string_value(val)?;
                                if result.last().copied() != Some('[' as u16) {
                                    result.extend(", ".encode_utf16());
                                }
                                result.extend(comp_name.encode_utf16());
                                result.push('=' as u16);
                                result.extend_from_slice(value.utf16());
                            }
                            result.push(']' as u16);
                            return Ok(JValue::Ref(Some(JObject::new_string_utf16(result))));
                        }
                        return Ok(JValue::Ref(Some(JObject::new_string(format!("{}[]", class_simple_name)))));
                    }
                    "equals" => {
                        // args[0] = this record, args[1] = other object
                        let mut iter = args.into_iter();
                        let recv = iter.next().unwrap_or(JValue::Ref(None));
                        let other = iter.next().unwrap_or(JValue::Ref(None));
                        let (recv_ref, other_ref) = match (recv, other) {
                            (JValue::Ref(Some(a)), JValue::Ref(Some(b))) => (a, b),
                            _ => return Ok(JValue::Int(0)),
                        };
                        // Must be same class.
                        if recv_ref.borrow().class_name != other_ref.borrow().class_name {
                            return Ok(JValue::Int(0));
                        }
                        for (getter_class, getter_method, getter_desc) in &getters {
                            let v1 = self.invoke_virtual(recv_ref.clone(), getter_class, getter_method, getter_desc, vec![])?;
                            let v2 = self.invoke_virtual(other_ref.clone(), getter_class, getter_method, getter_desc, vec![])?;
                            if !self.jvalue_equals(&v1, &v2)? {
                                return Ok(JValue::Int(0));
                            }
                        }
                        return Ok(JValue::Int(1));
                    }
                    "hashCode" => {
                        // args[0] = the record instance
                        let recv = args.into_iter().next().unwrap_or(JValue::Ref(None));
                        if let JValue::Ref(Some(recv_ref)) = recv {
                            let mut hash: i32 = 0;
                            for (getter_class, getter_method, getter_desc) in &getters {
                                let val = self.invoke_virtual(recv_ref.clone(), getter_class, getter_method, getter_desc, vec![])?;
                                let comp_hash = self.jvalue_hash(&val)?;
                                hash = hash.wrapping_mul(31).wrapping_add(comp_hash);
                            }
                            return Ok(JValue::Int(hash));
                        }
                        return Ok(JValue::Int(0));
                    }
                    _ => {}
                }
            }
        }

        // Lambda dispatch — handle inline.
        let lambda_info = match &this.borrow().native {
            NativePayload::BytecodeLambda { sam_method, sam_desc, impl_class, impl_method, impl_desc, ref_kind, captured } => {
                Some((sam_method.clone(), sam_desc.clone(), impl_class.clone(), impl_method.clone(), impl_desc.clone(), *ref_kind, captured.clone()))
            }
            NativePayload::Lambda(f) => {
                return Ok(f(args));
            }
            _ => None,
        };
        if let Some((sam_method, sam_desc_str, impl_class, impl_method, impl_desc, ref_kind, captured)) = lambda_info {
            let sam_arg_count = count_args(&sam_desc_str);
            let call_arg_count = count_args(descriptor);
            if method_name == sam_method && call_arg_count == sam_arg_count {
                let mut full_args = captured;
                full_args.extend(args);
                let invoked = if ref_kind == 5 || ref_kind == 7 || ref_kind == 9 {
                    if full_args.is_empty() {
                        return Err("Lambda invoke_virtual: missing receiver argument".to_owned());
                    }
                    let recv = full_args.remove(0);
                    let direct = self.lambda_impl_is_direct(&impl_class, &impl_method, &impl_desc, ref_kind);
                    match recv {
                        JValue::Ref(Some(r)) if direct => self.invoke_special(r, &impl_class, &impl_method, &impl_desc, full_args),
                        JValue::Ref(Some(r)) => self.invoke_virtual(r, &impl_class, &impl_method, &impl_desc, full_args),
                        _ => Err(format!("Lambda invoke_virtual: expected Ref for this, got {recv:?}")),
                    }
                } else if ref_kind == 8 {
                    // newinvokespecial — constructor reference (e.g. Age::new)
                    self.ensure_class_init(&impl_class)?;
                    let obj = JObject::new(&impl_class);
                    self.invoke_special(obj.clone(), &impl_class, &impl_method, &impl_desc, full_args)?;
                    Ok(JValue::Ref(Some(obj)))
                } else {
                    self.invoke_static(&impl_class, &impl_method, &impl_desc, full_args)
                }?;
                return self.adapt_lambda_return(descriptor, &impl_desc, invoked);
            }
        }

        // Try to build a bytecode frame.
        match self.build_virtual_frame_inner(this.clone(), class_name, method_name, descriptor, args.clone(), true)? {
            Some(fi) => {
                let frame_owner = fi.frame_owner.clone();
                let mut call_stack = vec![fi];
                self.run_trampoline(&mut call_stack)
                    .map_err(|e| format!("{e}\n  at {frame_owner}"))
            }
            None => {
                // Native fallback.
                let resolve_class = if self.classes.contains_key(&runtime_class) {
                    runtime_class.clone()
                } else {
                    class_name.to_owned()
                };
                let resolved = if self.method_exists(&resolve_class, method_name, descriptor) {
                    descriptor.to_owned()
                } else {
                    self.find_method_real_descriptor(&resolve_class, method_name, descriptor)
                        .unwrap_or_else(|| descriptor.to_owned())
                };
                let desc = resolved.as_str();
                if let Some(v) = self.native_virtual(&this, &runtime_class, method_name, desc, &args) {
                    if let Some(err) = self.pending_exception_err() { return Err(err); }
                    return Ok(v);
                }
                Err(format!("Virtual method not found: {resolve_class}.{method_name}{desc} (runtime={runtime_class})"))
            }
        }
    }

    /// Whether a lambda's instance implementation method runs without virtual
    /// selection: `REF_invokeSpecial`, or a private method (private methods are
    /// not inherited, so the resolved method is the one that runs).
    pub(in crate::interpreter) fn lambda_impl_is_direct(
        &mut self,
        impl_class: &str,
        impl_method: &str,
        impl_desc: &str,
        ref_kind: u8,
    ) -> bool {
        ref_kind == 7
            || self
                .find_method_flags(impl_class, impl_method, impl_desc)
                .is_some_and(|flags| flags & 0x0002 != 0)
    }

    pub(in crate::interpreter) fn adapt_lambda_return(
        &mut self,
        sam_descriptor: &str,
        impl_descriptor: &str,
        value: JValue,
    ) -> Result<JValue, String> {
        let Some(sam_ret) = method_return_descriptor(sam_descriptor) else {
            return Ok(value);
        };
        if !is_reference_descriptor(sam_ret) || matches!(value, JValue::Ref(_) | JValue::Void) {
            return Ok(value);
        }
        let Some(impl_ret) = method_return_descriptor(impl_descriptor) else {
            return Ok(value);
        };
        self.box_primitive_for_lambda(impl_ret, value)
    }

    fn box_primitive_for_lambda(&mut self, impl_return_desc: &str, value: JValue) -> Result<JValue, String> {
        match impl_return_desc {
            "Z" => self.invoke_static("java/lang/Boolean", "valueOf", "(Z)Ljava/lang/Boolean;", vec![value]),
            "B" => self.invoke_static("java/lang/Byte", "valueOf", "(B)Ljava/lang/Byte;", vec![value]),
            "S" => self.invoke_static("java/lang/Short", "valueOf", "(S)Ljava/lang/Short;", vec![value]),
            "C" => self.invoke_static("java/lang/Character", "valueOf", "(C)Ljava/lang/Character;", vec![value]),
            "I" => self.invoke_static("java/lang/Integer", "valueOf", "(I)Ljava/lang/Integer;", vec![value]),
            "J" => self.invoke_static("java/lang/Long", "valueOf", "(J)Ljava/lang/Long;", vec![value]),
            "F" => self.invoke_static("java/lang/Float", "valueOf", "(F)Ljava/lang/Float;", vec![value]),
            "D" => self.invoke_static("java/lang/Double", "valueOf", "(D)Ljava/lang/Double;", vec![value]),
            _ => Ok(value),
        }
    }

    // ------------------------------------------------------------------
    // Record method helpers
    // ------------------------------------------------------------------

    /// Convert a JValue to its Java string representation while preserving UTF-16 content.
    pub(in crate::interpreter) fn jvalue_to_java_string_value(
        &mut self,
        val: JValue,
    ) -> Result<JavaStringValue, String> {
        match val {
            JValue::Void => Ok(JavaStringValue::new("null")),
            JValue::Int(v) => Ok(JavaStringValue::new(v.to_string())),
            JValue::Long(v) => Ok(JavaStringValue::new(v.to_string())),
            JValue::Float(v) => Ok(JavaStringValue::new(v.to_string())),
            JValue::Double(v) => Ok(JavaStringValue::new(v.to_string())),
            JValue::Ref(None) => Ok(JavaStringValue::new("null")),
            JValue::Ref(Some(r)) => {
                if let Some(s) = r.borrow().as_java_string_value().cloned() {
                    return Ok(s);
                }
                let class_name = r.borrow().class_name.clone();
                match self.invoke_virtual(r, &class_name, "toString", "()Ljava/lang/String;", vec![])? {
                    JValue::Ref(Some(sr)) => {
                        let value = {
                            let sb = sr.borrow();
                            sb.as_java_string_value()
                                .cloned()
                                .or_else(|| sb.java_string_to_string_lossy().map(JavaStringValue::new))
                        };
                        Ok(value.unwrap_or_else(|| JavaStringValue::new("null")))
                    }
                    _ => Ok(JavaStringValue::new("null")),
                }
            }
            JValue::ReturnAddress(_) => Ok(JavaStringValue::new("?")),
        }
    }

    /// Check structural equality of two JValues (for record equals).
    pub(in crate::interpreter) fn jvalue_equals(&mut self, a: &JValue, b: &JValue) -> Result<bool, String> {
        match (a, b) {
            (JValue::Int(x), JValue::Int(y)) => Ok(x == y),
            (JValue::Long(x), JValue::Long(y)) => Ok(x == y),
            (JValue::Float(x), JValue::Float(y)) => Ok(x == y),
            (JValue::Double(x), JValue::Double(y)) => Ok(x == y),
            (JValue::Ref(None), JValue::Ref(None)) => Ok(true),
            (JValue::Ref(Some(ra)), JValue::Ref(Some(rb))) => {
                // Try string equality first.
                let sa = ra.borrow().as_java_string_value().cloned();
                let sb = rb.borrow().as_java_string_value().cloned();
                if let (Some(sa), Some(sb)) = (sa, sb) {
                    return Ok(sa == sb);
                }
                // Fall back to invoking equals().
                let result = self.invoke_virtual(ra.clone(), &ra.borrow().class_name.clone(), "equals", "(Ljava/lang/Object;)Z", vec![JValue::Ref(Some(rb.clone()))])?;
                Ok(matches!(result, JValue::Int(1)))
            }
            _ => Ok(false),
        }
    }

    /// Compute a hash code for a JValue (for record hashCode).
    pub(in crate::interpreter) fn jvalue_hash(&mut self, val: &JValue) -> Result<i32, String> {
        match val {
            JValue::Int(v) => Ok(*v),
            JValue::Long(v) => Ok((v ^ (v >> 32)) as i32),
            JValue::Float(v) => Ok(v.to_bits() as i32),
            JValue::Double(v) => Ok((v.to_bits() ^ (v.to_bits() >> 32)) as i32),
            JValue::Ref(None) => Ok(0),
            JValue::Ref(Some(r)) => {
                if let Some(s) = r.borrow().as_java_string_value() {
                    return Ok(s.hash_code());
                }
                let class_name = r.borrow().class_name.clone();
                match self.invoke_virtual(r.clone(), &class_name, "hashCode", "()I", vec![])? {
                    JValue::Int(h) => Ok(h),
                    _ => Ok(0),
                }
            }
            _ => Ok(0),
        }
    }

    // ------------------------------------------------------------------
    // Top-level entry point with green thread scheduling
    // ------------------------------------------------------------------

    /// Execute a static method as the top-level entry point with green thread support.
    /// The initial method runs on the main thread. If Thread.start() is called during
    /// execution, spawned threads are scheduled cooperatively.
    pub fn invoke_static_threaded(
        &mut self,
        class_name: &str,
        method_name: &str,
        descriptor: &str,
        args: Vec<JValue>,
    ) -> Result<JValue, String> {
        // Reset scheduler to a clean single-main-thread state so that
        // invoke_static_threaded can be called multiple times on the same Vm.
        // Also clear monitor/lock state tied to previous threads to avoid
        // stale owners/waiters referring to dead thread IDs between runs.
        self.scheduler = super::Scheduler::new();
        self.monitors.clear();

        let orig_args = args;
        let (resolved_desc, args) = match self.prepare_static_args(class_name, method_name, descriptor, orig_args.clone()) {
            Some(pair) => pair,
            None => {
                if let Some(v) = self.native_static(class_name, method_name, descriptor, &orig_args) {
                    if let Some(err) = self.pending_exception_err() { return Err(err); }
                    return Ok(v);
                }
                return Err(format!("Method not found: {class_name}.{method_name}{descriptor}"));
            }
        };
        let desc = resolved_desc.as_str();

        match self.build_static_frame(class_name, method_name, desc, args.clone(), true)? {
            Some(fi) => {
                // Push onto main thread's call_stack and run via scheduler.
                self.scheduler.current_thread_mut().call_stack.push(fi);
                self.run_all_threads()
            }
            None => {
                // Native method — no threading needed.
                if let Some(v) = self.native_static(class_name, method_name, desc, &args) {
                    if let Some(err) = self.pending_exception_err() { return Err(err); }
                    return Ok(v);
                }
                Err(format!(
                    "Native stub not found for: {class_name}.{method_name}{desc}"
                ))
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn jvalue_hash_uses_utf16_code_units_for_strings() {
        let mut vm = Vm::new();
        let emoji = JValue::Ref(Some(JObject::new_string("😀")));
        let high_surrogate = JValue::Ref(Some(JObject::new_string_utf16(vec![0xD83D])));

        assert_eq!(vm.jvalue_hash(&emoji).expect("emoji hash"), 1_772_899);
        assert_eq!(
            vm.jvalue_hash(&high_surrogate).expect("surrogate hash"),
            55_357,
        );
    }

    #[test]
    fn jvalue_equals_compares_utf16_backed_strings() {
        let mut vm = Vm::new();
        let left = JValue::Ref(Some(JObject::new_string_utf16(vec![0xD83D])));
        let same = JValue::Ref(Some(JObject::new_string_utf16(vec![0xD83D])));
        let different = JValue::Ref(Some(JObject::new_string_utf16(vec![0xDE00])));

        assert!(vm.jvalue_equals(&left, &same).expect("same surrogate"));
        assert!(!vm
            .jvalue_equals(&left, &different)
            .expect("different surrogate"));
    }

    #[test]
    fn jvalue_to_java_string_value_preserves_surrogate_halves() {
        let mut vm = Vm::new();
        let high_surrogate = JValue::Ref(Some(JObject::new_string_utf16(vec![0xD83D])));

        let rendered = vm
            .jvalue_to_java_string_value(high_surrogate)
            .expect("string value");
        assert_eq!(rendered.utf16(), &[0xD83D]);
    }
}
