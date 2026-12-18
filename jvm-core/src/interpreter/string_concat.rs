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
    /// its result is its arguments one after another.
    pub(super) fn link_string_concat(&mut self, call: &BootstrapCall, plain: bool) -> Result<CallSite, String> {
        let cp: &[ConstantPoolEntry] = &call.caller.cp;
        let (params, _) = Self::parse_method_descriptor_tokens(call.method_type);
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
        if plain {
            parts.extend(args.by_ref().map(ConcatPart::Arg));
            return Ok(CallSite::Concat(parts.into()));
        }
        let recipe = match call.arguments.first().map(|&index| cp.entry(index)) {
            Some(ConstantPoolEntry::String { string_index }) => cp.string_value(*string_index),
            other => return Err(self.bootstrap_error(format!("the recipe is not a String: {other:?}"))),
        };
        let mut constants = call.arguments[1..].iter();
        let mut text = Vec::new();
        for &unit in recipe.utf16() {
            match unit {
                TAG_ARG => {
                    let Some(kind) = args.next() else {
                        let detail = format!("Mismatched number of concat arguments: recipe wants more than {} arguments", params.len());
                        return Err(self.bootstrap_error(detail));
                    };
                    if !text.is_empty() {
                        parts.push(ConcatPart::Text(std::mem::take(&mut text)));
                    }
                    parts.push(ConcatPart::Arg(kind));
                }
                TAG_CONST => {
                    let Some(&index) = constants.next() else {
                        return Err(self.bootstrap_error("Mismatched number of concat constants".to_owned()));
                    };
                    let constant = self.concat_constant(cp, index)?;
                    text.extend_from_slice(&constant);
                }
                _ => text.push(unit),
            }
        }
        if args.next().is_some() {
            let detail = format!("Mismatched number of concat arguments: recipe has fewer than {} arguments", params.len());
            return Err(self.bootstrap_error(detail));
        }
        if !text.is_empty() {
            parts.push(ConcatPart::Text(text));
        }
        Ok(CallSite::Concat(parts.into()))
    }

    /// A recipe constant, as `String.valueOf` formats it.
    fn concat_constant(&mut self, cp: &[ConstantPoolEntry], index: u16) -> Result<Vec<u16>, String> {
        let value = match cp.entry(index) {
            ConstantPoolEntry::String { string_index } => return Ok(cp.string_value(*string_index).utf16().to_vec()),
            ConstantPoolEntry::Integer(v) => JValue::Int(*v),
            ConstantPoolEntry::Long(v) => JValue::Long(*v),
            ConstantPoolEntry::Float(v) => JValue::Float(*v),
            ConstantPoolEntry::Double(v) => JValue::Double(*v),
            other => return Err(self.bootstrap_error(format!("unsupported concat constant {other:?}"))),
        };
        let kind = match value {
            JValue::Int(_) => ArgKind::Int,
            JValue::Long(_) => ArgKind::Long,
            JValue::Float(_) => ArgKind::Float,
            _ => ArgKind::Double,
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
