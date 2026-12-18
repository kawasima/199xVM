use crate::class_file::{Attribute, ConstantPoolEntry};
use crate::heap::{JObject, JRef, JValue};

use super::Vm;
use super::class_identity::ClassId;

impl Vm {
    fn read_u8(data: &[u8], p: &mut usize) -> Option<u8> {
        let b = *data.get(*p)?;
        *p += 1;
        Some(b)
    }

    fn read_u16_checked(data: &[u8], p: &mut usize) -> Option<u16> {
        let hi = *data.get(*p)? as u16;
        let lo = *data.get(*p + 1)? as u16;
        *p += 2;
        Some((hi << 8) | lo)
    }

    pub(super) fn cp_const_to_jvalue(&mut self, cp: &crate::class_file::ConstantPool, idx: u16) -> Option<JValue> {
        match cp.get(idx) {
            ConstantPoolEntry::Integer(v) => Some(JValue::Int(*v)),
            ConstantPoolEntry::Long(v) => Some(JValue::Long(*v)),
            ConstantPoolEntry::Float(v) => Some(JValue::Float(*v)),
            ConstantPoolEntry::Double(v) => Some(JValue::Double(*v)),
            ConstantPoolEntry::String { string_index } => {
                let s = cp.utf8(*string_index).to_owned();
                Some(JValue::Ref(Some(self.intern_string(s))))
            }
            ConstantPoolEntry::Utf8(s) => Some(JValue::Ref(Some(self.intern_string(s.clone())))),
            _ => None,
        }
    }

    pub(super) fn parse_annotation_element_value(
        &mut self,
        data: &[u8],
        p: &mut usize,
        cp: &crate::class_file::ConstantPool,
        context: ClassId,
    ) -> Option<JValue> {
        let tag = Self::read_u8(data, p)? as char;
        match tag {
            'B' | 'C' | 'D' | 'F' | 'I' | 'J' | 'S' | 'Z' | 's' => {
                let const_idx = Self::read_u16_checked(data, p)?;
                self.cp_const_to_jvalue(cp, const_idx)
            }
            'e' => {
                let type_name_index = Self::read_u16_checked(data, p)?;
                let const_name_index = Self::read_u16_checked(data, p)?;
                let t = cp.utf8(type_name_index);
                let c = cp.utf8(const_name_index);
                Some(JValue::Ref(Some(self.intern_string(format!("{t}.{c}")))))
            }
            'c' => {
                let class_info_index = Self::read_u16_checked(data, p)?;
                let desc = cp.utf8(class_info_index).to_owned();
                // A class that cannot be found reads as null (JDK 25 throws
                // TypeNotPresentException when the element is read).
                let class = self.resolve_descriptor_class_quietly(context, &desc);
                Some(JValue::Ref(class.map(|class_id| self.mirror(class_id))))
            }
            '@' => {
                let ann = self.parse_one_runtime_visible_annotation(data, p, cp, context)?;
                Some(JValue::Ref(ann))
            }
            '[' => {
                let n = Self::read_u16_checked(data, p)? as usize;
                let mut vals = Vec::with_capacity(n);
                for _ in 0..n {
                    vals.push(self.parse_annotation_element_value(data, p, cp, context).unwrap_or(JValue::Ref(None)));
                }
                Some(JValue::Ref(Some(JObject::new_array("[Ljava/lang/Object;", vals))))
            }
            _ => None,
        }
    }

    /// One annotation, of an annotation interface that `context` names. An
    /// annotation whose interface cannot be found is read and dropped, as
    /// JDK 25 drops it (`AnnotationParser`); `None` only for malformed data.
    pub(super) fn parse_one_runtime_visible_annotation(
        &mut self,
        data: &[u8],
        p: &mut usize,
        cp: &crate::class_file::ConstantPool,
        context: ClassId,
    ) -> Option<Option<JRef>> {
        let type_index = Self::read_u16_checked(data, p)?;
        let desc = cp.utf8(type_index).to_owned();
        let ann_type = self.resolve_descriptor_class_quietly(context, &desc);
        let pairs = Self::read_u16_checked(data, p)? as usize;
        let mut values = Vec::with_capacity(pairs);
        for _ in 0..pairs {
            let name_index = Self::read_u16_checked(data, p)?;
            let name = cp.utf8(name_index).to_owned();
            let value = self
                .parse_annotation_element_value(data, p, cp, context)
                .unwrap_or(JValue::Ref(None));
            values.push((name, value));
        }
        let Some(ann_type) = ann_type else {
            return Some(None);
        };
        let ann_class = self.class_record(ann_type)?.internal_name.clone();
        let ann_obj = JObject::new(ann_class);
        let type_mirror = self.mirror(ann_type);
        {
            let mut o = ann_obj.borrow_mut();
            o.class_id = Some(ann_type);
            o.fields.insert("__ann_type".to_owned(), JValue::Ref(Some(type_mirror)));
            for (name, value) in values {
                o.fields.insert(format!("__ann_{name}"), value);
            }
        }
        Some(Some(ann_obj))
    }

    /// The class of `descriptor` named from `context`, or `None`, leaving no
    /// exception pending, when it cannot be loaded.
    fn resolve_descriptor_class_quietly(&mut self, context: ClassId, descriptor: &str) -> Option<ClassId> {
        let saved = self.pending_exception_mut().take();
        let class_id = self.resolve_descriptor_class(context, descriptor).ok();
        *self.pending_exception_mut() = saved;
        class_id
    }

    pub(super) fn parse_runtime_visible_annotations(
        &mut self,
        attrs: &[Attribute],
        cp: &crate::class_file::ConstantPool,
        context: ClassId,
    ) -> Vec<JRef> {
        let mut anns = Vec::new();
        for attr in attrs {
            let (name, data) = match attr {
                Attribute::Unknown { name, data } => (name, data),
                _ => continue,
            };
            if name != "RuntimeVisibleAnnotations" {
                continue;
            }
            let mut p = 0usize;
            let n = match Self::read_u16_checked(data, &mut p) {
                Some(v) => v as usize,
                None => continue,
            };
            for _ in 0..n {
                match self.parse_one_runtime_visible_annotation(data, &mut p, cp, context) {
                    Some(ann) => anns.extend(ann),
                    None => break,
                }
            }
        }
        anns
    }

    pub(super) fn parse_runtime_visible_parameter_annotations(
        &mut self,
        attrs: &[Attribute],
        cp: &crate::class_file::ConstantPool,
        param_count: usize,
        context: ClassId,
    ) -> Vec<Vec<JRef>> {
        let mut out = vec![Vec::new(); param_count];
        for attr in attrs {
            let (name, data) = match attr {
                Attribute::Unknown { name, data } => (name, data),
                _ => continue,
            };
            if name != "RuntimeVisibleParameterAnnotations" {
                continue;
            }
            let mut p = 0usize;
            let declared = match Self::read_u8(data, &mut p) {
                Some(v) => v as usize,
                None => continue,
            };
            for i in 0..declared {
                let n = match Self::read_u16_checked(data, &mut p) {
                    Some(v) => v as usize,
                    None => break,
                };
                let mut anns = Vec::new();
                for _ in 0..n {
                    match self.parse_one_runtime_visible_annotation(data, &mut p, cp, context) {
                        Some(ann) => anns.extend(ann),
                        None => break,
                    }
                }
                if i < out.len() {
                    out[i] = anns;
                }
            }
        }
        out
    }

    pub(super) fn build_annotation_ref_array(&self, annotation_refs: Vec<JRef>) -> JValue {
        let vals = annotation_refs
            .into_iter()
            .map(|ann| JValue::Ref(Some(ann)))
            .collect();
        JValue::Ref(Some(JObject::new_array(
            "[Ljava/lang/annotation/Annotation;",
            vals,
        )))
    }
}
