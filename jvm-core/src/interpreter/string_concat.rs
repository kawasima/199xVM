//! `StringConcatFactory.makeConcatWithConstants` and `makeConcat` (JDK 25).
//! Linking a call site reads its recipe once into the parts of the result;
//! each execution then appends the arguments as `String.valueOf` formats
//! them.

use std::rc::Rc;

use crate::class_file::{ConstantPoolEntry, ConstantPoolRefs};
use crate::heap::{JObject, JValue};

use super::call_site::{BootstrapCall, CallSite};
use super::Vm;

/// The recipe's tag for an argument.
const TAG_ARG: u16 = 1;
/// The recipe's tag for a constant from the bootstrap arguments.
const TAG_CONST: u16 = 2;
/// JDK 25 `StringConcatFactory.MAX_INDY_CONCAT_ARG_SLOTS`.
const MAX_ARG_SLOTS: usize = 200;

/// A part of the string a concatenation call site makes.
pub(crate) enum ConcatPart {
    /// Characters of the recipe or of a constant.
    Text(Vec<u16>),
    /// The next argument, of the type its descriptor names.
    Arg(ArgKind),
}

#[derive(Clone, Copy)]
pub(crate) enum ArgKind {
    Int,
    Boolean,
    Char,
    Long,
    Float,
    Double,
    Reference,
}

impl Vm {
    /// Link a concatenation call site. `makeConcat` (`plain`) has no recipe:
    /// JDK 25 makes it the recipe of one argument tag per parameter. The
    /// checks, in their order, and their messages are those of JDK 25
    /// `makeConcatWithConstants`; each failure is a `StringConcatException`.
    pub(super) fn link_string_concat(&mut self, call: &BootstrapCall, plain: bool) -> Result<CallSite, String> {
        let cp: &[ConstantPoolEntry] = &call.caller.cp;
        let (params, _) = Self::parse_method_descriptor_tokens(call.method_type);
        let (recipe, constant_indices): (Vec<u16>, &[u16]) = if plain {
            (vec![TAG_ARG; params.len()], &[])
        } else {
            match call.arguments.split_first().map(|(&recipe, constants)| (cp.entry(recipe), constants)) {
                Some((ConstantPoolEntry::String { string_index }, constants)) => {
                    (cp.string_value(*string_index).utf16().to_vec(), constants)
                }
                other => {
                    let detail = format!("the recipe is not a String: {:?}", other.map(|(entry, _)| entry));
                    return Err(self.bootstrap_arguments_error(detail));
                }
            }
        };
        // The static arguments are resolved before the bootstrap method runs.
        let mut constants = Vec::with_capacity(constant_indices.len());
        for &index in constant_indices {
            let value = self.loadable_constant(call.caller.class_id, cp, index)?;
            constants.push(self.concat_constant(value)?);
        }

        let mut args = params.iter().map(|p| match p.as_str() {
            "Z" => ArgKind::Boolean,
            "C" => ArgKind::Char,
            "B" | "S" | "I" => ArgKind::Int,
            "J" => ArgKind::Long,
            "F" => ArgKind::Float,
            "D" => ArgKind::Double,
            _ => ArgKind::Reference,
        });
        let mut parts = Vec::new();
        let mut text = Vec::new();
        let (mut arg_count, mut constant_count) = (0usize, 0usize);
        for unit in recipe {
            match unit {
                TAG_CONST => {
                    let Some(constant) = constants.get(constant_count) else {
                        return Err(self.concat_constant_mismatch(constant_count, constants.len()));
                    };
                    text.extend_from_slice(constant);
                    constant_count += 1;
                }
                TAG_ARG => {
                    let Some(kind) = args.next() else {
                        return Err(self.concat_argument_mismatch(arg_count, params.len()));
                    };
                    arg_count += 1;
                    if !text.is_empty() {
                        parts.push(ConcatPart::Text(std::mem::take(&mut text)));
                    }
                    parts.push(ConcatPart::Arg(kind));
                }
                _ => text.push(unit),
            }
        }
        if arg_count != params.len() {
            return Err(self.concat_argument_mismatch(arg_count, params.len()));
        }
        if constant_count < constants.len() {
            return Err(self.concat_constant_mismatch(constant_count, constants.len()));
        }
        if !text.is_empty() {
            parts.push(ConcatPart::Text(text));
        }

        let return_class = *call.invocation_type.last().expect("the invocation type ends with its return type");
        let string = self.core_class_id("java/lang/String")?;
        if !self.is_subtype_of(string, return_class) {
            let mirror = self.mirror(return_class);
            let name = self.invoke_virtual(mirror, "java/lang/Class", "toString", "()Ljava/lang/String;", vec![])?;
            let name = name.as_ref().and_then(|r| r.borrow().java_string_to_string_lossy()).unwrap_or_default();
            let detail = format!("The return type should be compatible with String, but it is {name}");
            return Err(self.vm_error("java/lang/invoke/StringConcatException", detail));
        }
        let slots: usize = params.iter().map(|p| if p == "J" || p == "D" { 2 } else { 1 }).sum();
        if slots > MAX_ARG_SLOTS {
            let detail = format!("Too many concat argument slots: {slots}, can only accept {MAX_ARG_SLOTS}");
            return Err(self.vm_error("java/lang/invoke/StringConcatException", detail));
        }
        Ok(CallSite::Concat(parts.into()))
    }

    fn concat_argument_mismatch(&mut self, wanted: usize, provided: usize) -> String {
        let detail = format!("Mismatched number of concat arguments: recipe wants {wanted} arguments, but signature provides {provided}");
        self.vm_error("java/lang/invoke/StringConcatException", detail)
    }

    fn concat_constant_mismatch(&mut self, wanted: usize, passed: usize) -> String {
        let detail = format!("Mismatched number of concat constants: recipe wants {wanted} constants, but only {passed} are passed");
        self.vm_error("java/lang/invoke/StringConcatException", detail)
    }

    /// A recipe constant, as `StringBuilder.append(Object)` formats it.
    fn concat_constant(&mut self, value: JValue) -> Result<Vec<u16>, String> {
        let kind = match value {
            JValue::Int(_) => ArgKind::Int,
            JValue::Long(_) => ArgKind::Long,
            JValue::Float(_) => ArgKind::Float,
            JValue::Double(_) => ArgKind::Double,
            _ => ArgKind::Reference,
        };
        let mut out = Vec::new();
        self.append_concat_arg(&mut out, kind, value)?;
        Ok(out)
    }

    /// Run a linked concatenation call site on `args`.
    pub(super) fn string_concat(&mut self, parts: &Rc<[ConcatPart]>, args: Vec<JValue>) -> Result<JValue, String> {
        let mut out = Vec::new();
        let mut args = args.into_iter();
        for part in parts.iter() {
            match part {
                ConcatPart::Text(text) => out.extend_from_slice(text),
                ConcatPart::Arg(kind) => {
                    let value = args.next().expect("the call site was linked with as many arguments as it pops");
                    self.append_concat_arg(&mut out, *kind, value)?;
                }
            }
        }
        Ok(JValue::Ref(Some(JObject::new_string_utf16(out))))
    }

    /// Append `value` as `String.valueOf` formats it.
    fn append_concat_arg(&mut self, out: &mut Vec<u16>, kind: ArgKind, value: JValue) -> Result<(), String> {
        let valueof = match kind {
            ArgKind::Int => {
                out.extend(value.as_int().to_string().encode_utf16());
                return Ok(());
            }
            ArgKind::Long => {
                out.extend(value.as_long().to_string().encode_utf16());
                return Ok(());
            }
            ArgKind::Boolean => {
                out.extend((if value.as_int() != 0 { "true" } else { "false" }).encode_utf16());
                return Ok(());
            }
            ArgKind::Char => {
                out.push(value.as_int() as u16);
                return Ok(());
            }
            ArgKind::Reference if value.as_ref().is_some_and(|r| r.borrow().as_java_string_value().is_some()) => value,
            ArgKind::Float => self.invoke_static("java/lang/String", "valueOf", "(F)Ljava/lang/String;", vec![value])?,
            ArgKind::Double => self.invoke_static("java/lang/String", "valueOf", "(D)Ljava/lang/String;", vec![value])?,
            ArgKind::Reference => {
                self.invoke_static("java/lang/String", "valueOf", "(Ljava/lang/Object;)Ljava/lang/String;", vec![value])?
            }
        };
        match valueof {
            JValue::Ref(Some(r)) => match r.borrow().as_java_string_value() {
                Some(s) => out.extend_from_slice(s.utf16()),
                None => return Err(format!("java/lang/InternalError: String.valueOf returned a {}", r.borrow().class_name)),
            },
            // String.valueOf(Object) of an object whose toString returns null.
            _ => out.extend("null".encode_utf16()),
        }
        Ok(())
    }
}
