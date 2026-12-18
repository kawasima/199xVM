//! `invokedynamic` (JVMS 6.5). Each instruction is its own call site (JVMS
//! 5.4.3): the first execution links it through its bootstrap method, and
//! later executions run what it was linked to. Two instructions naming the
//! same `CONSTANT_InvokeDynamic` are linked separately.
//!
//! A bootstrap method returns a `CallSite` whose target the instruction then
//! invokes. The VM runs the bootstrap methods it knows itself, and each of
//! them spins a hidden class whose static method does what the JDK's target
//! method handle does, or makes a constant:
//!
//! - `LambdaMetafactory` ([`super::lambda`]): the lambda class's factory, or
//!   the one instance of a lambda that captures nothing;
//! - `StringConcatFactory` ([`super::string_concat`]);
//! - `ObjectMethods` ([`super::object_methods`]);
//! - `SwitchBootstraps` ([`super::switch`]).

use std::cell::RefCell;
use std::collections::HashMap;
use std::rc::Rc;

use crate::class_file::{ConstantPoolEntry, ConstantPoolRefs};
use crate::heap::{JRef, JValue};

use super::Vm;
use super::frame::{pop_args, Frame};
use super::method::Method;
use super::string_concat::ConcatPart;
use super::switch::SwitchSite;

/// The target an `invokedynamic` instruction is linked to.
#[derive(Clone)]
pub(crate) enum CallSite {
    /// A static method of a spun class, invoked with the instruction's arguments.
    Invoke(Rc<Method>),
    /// The value every execution returns.
    Constant(JValue),
    /// A string concatenation of the arguments.
    Concat(Rc<[ConcatPart]>),
    /// A pattern switch on the selector and restart index.
    Switch(Rc<SwitchSite>),
}

/// The call sites of a method, by the offset of their instruction. A site
/// whose linking failed keeps the error it threw, which every later
/// execution throws again (JVMS 5.4.3).
pub(crate) type CallSites = RefCell<HashMap<usize, Result<CallSite, JRef>>>;

/// What a bootstrap method is called with.
pub(super) struct BootstrapCall<'a> {
    pub caller: &'a Method,
    /// The invocation name.
    pub name: &'a str,
    /// The invocation type, a method descriptor.
    pub method_type: &'a str,
    /// The static arguments, as constant pool indices.
    pub arguments: &'a [u16],
}

impl Vm {
    /// Execute the `invokedynamic` at offset `pc` of `caller`, naming the
    /// `CONSTANT_InvokeDynamic` at `index`.
    pub(super) fn invokedynamic(&mut self, caller: &Method, pc: usize, index: u16, frame: &mut Frame) -> Result<(), String> {
        let linked = caller.call_sites.borrow().get(&pc).cloned();
        let site = match linked {
            Some(Ok(site)) => site,
            Some(Err(error)) => return Err(self.rethrow(error)),
            None => match self.link_call_site(caller, index) {
                Ok(site) => {
                    caller.call_sites.borrow_mut().insert(pc, Ok(site.clone()));
                    site
                }
                Err(detail) => {
                    let error = match self.pending_exception_mut().clone() {
                        Some(error) => error,
                        None => {
                            self.vm_error("java/lang/BootstrapMethodError", detail);
                            self.pending_exception_mut().clone().expect("vm_error sets the pending exception")
                        }
                    };
                    caller.call_sites.borrow_mut().insert(pc, Err(error.clone()));
                    return Err(self.rethrow(error));
                }
            },
        };
        match site {
            CallSite::Constant(value) => {
                frame.stack.push(value);
                Ok(())
            }
            CallSite::Concat(parts) => {
                let args = pop_args(frame, count_args(&parts));
                let value = self.string_concat(&parts, args)?;
                frame.stack.push(value);
                Ok(())
            }
            CallSite::Switch(site) => {
                let args = pop_args(frame, 2);
                let value = self.switch_index(&site, &args)?;
                frame.stack.push(value);
                Ok(())
            }
            CallSite::Invoke(target) => {
                self.ensure_initialized(&target.class_initialized, target.class_id)?;
                let args = pop_args(frame, target.param_types.len());
                let invoked = self.invoke_method(&target, None, args, target.returns_value)?;
                self.post_invocation(invoked, frame);
                Ok(())
            }
        }
    }

    fn rethrow(&mut self, error: JRef) -> String {
        let message = self.format_exception_ref(&error);
        *self.pending_exception_mut() = Some(error);
        message
    }

    /// Run the bootstrap method of the call site at `index` (JVMS 5.4.3.6).
    fn link_call_site(&mut self, caller: &Method, index: u16) -> Result<CallSite, String> {
        let cp: &[ConstantPoolEntry] = &caller.cp;
        let ConstantPoolEntry::InvokeDynamic { bootstrap_method_attr_index, name_and_type_index } = cp.entry(index) else {
            let detail = format!("invokedynamic names constant pool index {index}, which is not a CONSTANT_InvokeDynamic");
            return Err(self.vm_error("java/lang/IncompatibleClassChangeError", detail));
        };
        let (name, method_type) = cp.name_and_type(*name_and_type_index);
        let bootstrap = &caller.bootstrap_methods[*bootstrap_method_attr_index as usize];
        let (_, owner, bootstrap_name, _) = cp.method_handle(bootstrap.bootstrap_method_ref);
        let call = BootstrapCall { caller, name, method_type, arguments: &bootstrap.bootstrap_arguments };
        match (owner, bootstrap_name) {
            ("java/lang/invoke/LambdaMetafactory", "metafactory" | "altMetafactory") => self.link_lambda(&call),
            ("java/lang/invoke/StringConcatFactory", "makeConcatWithConstants") => self.link_string_concat(&call, false),
            ("java/lang/invoke/StringConcatFactory", "makeConcat") => self.link_string_concat(&call, true),
            ("java/lang/runtime/ObjectMethods", "bootstrap") => self.link_object_method(&call),
            ("java/lang/runtime/SwitchBootstraps", "typeSwitch") => self.link_switch(&call, false),
            ("java/lang/runtime/SwitchBootstraps", "enumSwitch") => self.link_switch(&call, true),
            _ => {
                let detail = format!("bootstrap method {owner}.{bootstrap_name} is not supported");
                Err(self.vm_error("java/lang/BootstrapMethodError", detail))
            }
        }
    }

    /// A name for a class spun for a call site of `caller`. It is a hidden
    /// class, so the name is only for display.
    pub(super) fn spun_class_name(&mut self, caller: &Method, kind: &str) -> String {
        self.spun_classes += 1;
        format!("{}$${kind}${}", caller.class_name, self.spun_classes)
    }

    /// Define the spun class `bytes` as a hidden class of `caller`'s loader
    /// and return its static method `name descriptor`.
    pub(super) fn define_call_site_target(
        &mut self,
        caller: &Method,
        bytes: &[u8],
        name: &str,
        descriptor: &str,
    ) -> Result<Rc<Method>, String> {
        let loader = self
            .class_record(caller.class_id)
            .map(|record| record.defining_loader)
            .ok_or_else(|| format!("java/lang/InternalError: no class record for {}", caller.class_name))?;
        let class_id = self.define_hidden_class(loader, bytes)?;
        self.declared_method(class_id, name, descriptor)
            .ok_or_else(|| format!("java/lang/InternalError: spun class lacks {name}{descriptor}"))
    }

    /// `BootstrapMethodError` for a bootstrap method that rejects its arguments.
    pub(super) fn bootstrap_error(&mut self, detail: String) -> String {
        self.vm_error("java/lang/BootstrapMethodError", detail)
    }
}

/// The number of arguments a concatenation pops.
fn count_args(parts: &[ConcatPart]) -> usize {
    parts.iter().filter(|part| matches!(part, ConcatPart::Arg(_))).count()
}
