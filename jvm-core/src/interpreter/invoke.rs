use std::rc::Rc;

use crate::heap::{JavaStringValue, JObject, JRef, JValue, NativePayload};

use super::method::Invoked;
use super::descriptors::*;
use super::{MethodLookup, MethodLookupMode, Vm};

impl Vm {
    /// Execute a static method by name and return its result.
    pub fn invoke_static(
        &mut self,
        class_name: &str,
        method_name: &str,
        descriptor: &str,
        args: Vec<JValue>,
    ) -> Result<JValue, String> {
        let Some(method) = self.find_method_by_name(class_name, method_name, descriptor) else {
            return self.undeclared_native_static(class_name, method_name, descriptor, &args);
        };
        self.ensure_initialized(&method.class_initialized, &method.class_name)?;
        let invoked = self.invoke_method(&method, None, args, true)?;
        self.complete_invocation(invoked)
    }

    /// Execute `class_name`'s own instance method, as invokespecial does.
    pub fn invoke_special(
        &mut self,
        this: JRef,
        class_name: &str,
        method_name: &str,
        descriptor: &str,
        args: Vec<JValue>,
    ) -> Result<JValue, String> {
        let method = self
            .find_method_by_name(class_name, method_name, descriptor)
            .ok_or_else(|| format!("Special method not found: {class_name}.{method_name}{descriptor}"))?;
        let invoked = self.invoke_method(&method, Some(this), args, true)?;
        self.complete_invocation(invoked)
    }

    /// Execute an instance method by name with virtual dispatch on `this`.
    pub fn invoke_virtual(
        &mut self,
        this: JRef,
        class_name: &str,
        method_name: &str,
        descriptor: &str,
        args: Vec<JValue>,
    ) -> Result<JValue, String> {
        let invoked = self.invoke_by_name(this, class_name, method_name, descriptor, args, true)?;
        self.complete_invocation(invoked)
    }

    /// Virtual dispatch for callers that only know the method's name: select
    /// from the receiver's class, or from `class_name` for VM-made objects.
    pub(super) fn invoke_by_name(
        &mut self,
        this: JRef,
        class_name: &str,
        method_name: &str,
        descriptor: &str,
        args: Vec<JValue>,
        push_return: bool,
    ) -> Result<Invoked, String> {
        if let Some(receiver) = self.special_receiver(&this, method_name, descriptor) {
            return self.invoke_special_receiver(receiver, &this, descriptor, args, push_return);
        }
        let class_id = match self.receiver_class_id(&this) {
            Some(class_id) => Some(class_id),
            None => {
                self.ensure_class_ready(class_name);
                self.class_id_for_name(class_name)
            }
        };
        let lookup = class_id.map(|class_id| self.lookup_method(class_id, method_name, descriptor, MethodLookupMode::Select));
        match lookup.as_deref() {
            Some(MethodLookup::Found(method)) => {
                let method = Rc::clone(method);
                self.invoke_method(&method, Some(this), args, push_return)
            }
            Some(MethodLookup::Conflict(candidates)) => {
                let owners: Vec<&str> = candidates.iter().map(|c| c.class_name.as_str()).collect();
                let detail = format!("conflicting default methods: {method_name}{descriptor} in {}", owners.join(", "));
                Err(self.vm_error("java/lang/IncompatibleClassChangeError", detail))
            }
            Some(MethodLookup::NotFound) | None => {
                let runtime_class = this.borrow().class_name.clone();
                if let Some(value) = self.native_virtual(&this, &runtime_class, method_name, descriptor, &args) {
                    if let Some(err) = self.pending_exception_err() {
                        return Err(err);
                    }
                    return Ok(Invoked::Returned(value));
                }
                Err(format!("Virtual method not found: {class_name}.{method_name}{descriptor} (runtime={runtime_class})"))
            }
        }
    }

    /// A static method that no loaded class declares but a native stub implements.
    fn undeclared_native_static(
        &mut self,
        class_name: &str,
        method_name: &str,
        descriptor: &str,
        args: &[JValue],
    ) -> Result<JValue, String> {
        let value = self
            .native_static(class_name, method_name, descriptor, args)
            .ok_or_else(|| format!("Method not found: {class_name}.{method_name}{descriptor}"))?;
        match self.pending_exception_err() {
            Some(err) => Err(err),
            None => Ok(value),
        }
    }

    /// toString, equals or hashCode of a record, implemented over its
    /// component getters as `ObjectMethods` specifies.
    pub(super) fn invoke_record_method(&mut self, this: &JRef, args: Vec<JValue>) -> Result<JValue, String> {
        let (rm_method, class_simple_name, component_names, getters) = match &this.borrow().native {
            NativePayload::RecordMethod { method, class_simple_name, component_names, getters } => {
                (method.clone(), class_simple_name.clone(), component_names.clone(), getters.clone())
            }
            _ => return Err("not a record method".to_owned()),
        };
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
            other => Err(format!("unsupported record method: {other}")),
        }
    }

    /// Convert `value`, returned by a method whose descriptor is `callee`, to
    /// the return type of the call site's descriptor `call_site`: box a
    /// primitive as the callee typed it, or unbox and widen a wrapper.
    pub(in crate::interpreter) fn adapt_return(
        &mut self,
        call_site: &str,
        callee: &str,
        value: JValue,
    ) -> Result<JValue, String> {
        let (Some(want), Some(got)) = (method_return_descriptor(call_site), method_return_descriptor(callee)) else {
            return Ok(value);
        };
        match value {
            JValue::Void => Ok(value),
            JValue::Ref(_) if !is_reference_descriptor(want) && want != "V" => {
                Ok(self.adapt_value_for_descriptor(want, value))
            }
            JValue::Ref(_) => Ok(value),
            primitive if is_reference_descriptor(want) => self.box_value(got, primitive),
            primitive => Ok(primitive),
        }
    }

    /// Box `value` into the wrapper class of the primitive descriptor `desc`;
    /// references pass through.
    pub(in crate::interpreter) fn box_value(&mut self, desc: &str, value: JValue) -> Result<JValue, String> {
        let (wrapper, value_of) = match desc {
            "Z" => ("java/lang/Boolean", "(Z)Ljava/lang/Boolean;"),
            "B" => ("java/lang/Byte", "(B)Ljava/lang/Byte;"),
            "S" => ("java/lang/Short", "(S)Ljava/lang/Short;"),
            "C" => ("java/lang/Character", "(C)Ljava/lang/Character;"),
            "I" => ("java/lang/Integer", "(I)Ljava/lang/Integer;"),
            "J" => ("java/lang/Long", "(J)Ljava/lang/Long;"),
            "F" => ("java/lang/Float", "(F)Ljava/lang/Float;"),
            "D" => ("java/lang/Double", "(D)Ljava/lang/Double;"),
            _ => return Ok(value),
        };
        self.invoke_static(wrapper, "valueOf", value_of, vec![value])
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

        let Some(method) = self.find_method_by_name(class_name, method_name, descriptor) else {
            return self.undeclared_native_static(class_name, method_name, descriptor, &args);
        };
        self.ensure_initialized(&method.class_initialized, &method.class_name)?;
        match self.invoke_method(&method, None, args, true)? {
            Invoked::Frame(frame) => {
                // Run on the main thread so spawned threads are scheduled cooperatively.
                self.scheduler.current_thread_mut().call_stack.push(frame);
                self.run_all_threads()
            }
            Invoked::Returned(value) => Ok(value),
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
