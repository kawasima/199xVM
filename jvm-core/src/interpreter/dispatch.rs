use std::rc::Rc;

use crate::heap::{JRef, JValue, NativePayload};

use super::Vm;
use super::cp_cache::CpCacheEntry;
use super::frame::*;
use super::method::{Invoked, Method};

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
        self.ensure_initialized(&method.class_initialized, method.class_id)?;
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
        if method.class_name == "java/lang/String" && method.name == "<init>" && method.descriptor == "([CIILjava/lang/Void;)V" {
            this.borrow_mut().native = NativePayload::JavaString(Self::string_from_chars(&args));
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
        let selected = self.select_for_receiver(&this, &resolved)?;
        let invoked = self.invoke_method(&selected, Some(this), args, resolved.returns_value)?;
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
    pub(super) fn post_invocation(&mut self, invoked: Invoked, frame: &mut Frame) {
        match invoked {
            Invoked::Frame(fi) => *self.pending_frame_mut() = Some(fi),
            Invoked::Returned(JValue::Void) => {}
            Invoked::Returned(value) => frame.stack.push(value),
        }
    }

    // ------------------------------------------------------------------
    // Native method stubs
}
