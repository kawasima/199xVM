use std::rc::Rc;

use crate::heap::{JRef, JValue};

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
        let Some(method) = self.find_method_by_name(class_name, method_name, descriptor)? else {
            return self.undeclared_native_static(class_name, method_name, descriptor, &args);
        };
        self.ensure_initialized(&method.class_initialized, method.class_id)?;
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
            .find_method_by_name(class_name, method_name, descriptor)?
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
        let class_id = match self.receiver_class_id(&this) {
            Some(class_id) => Some(class_id),
            None => Some(self.core_class_id(class_name)?),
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

        let Some(method) = self.find_method_by_name(class_name, method_name, descriptor)? else {
            return self.undeclared_native_static(class_name, method_name, descriptor, &args);
        };
        self.initialize_system()?;
        self.ensure_initialized(&method.class_initialized, method.class_id)?;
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
