
use std::rc::Rc;

use crate::class_file::{Attribute, ConstantPool, InnerClassEntry};
use crate::heap::{JObject, JRef, JValue, NativePayload};

use super::class_identity::ClassId;
use super::Vm;

/// A field, method, constructor or record component of a class, read from its class file.
pub(super) struct DeclaredMember {
    pub name: String,
    pub descriptor: String,
    pub access_flags: u16,
    /// The classes its `Exceptions` attribute names.
    pub exceptions: Vec<String>,
    /// Its `Signature` attribute (JVMS 4.7.9), which reflection reads its generic types from.
    pub signature: Option<String>,
}

impl DeclaredMember {
    fn new(cp: &ConstantPool, name_index: u16, descriptor_index: u16, access_flags: u16, attributes: &[Attribute]) -> Self {
        DeclaredMember {
            name: cp.utf8(name_index).to_owned(),
            descriptor: cp.utf8(descriptor_index).to_owned(),
            access_flags,
            exceptions: attributes
                .iter()
                .find_map(|a| match a {
                    Attribute::Exceptions { exception_index_table } => Some(
                        exception_index_table.iter().map(|&i| cp.class_name(i).to_owned()).collect(),
                    ),
                    _ => None,
                })
                .unwrap_or_default(),
            signature: signature_of(cp, attributes),
        }
    }
}

/// The value of the `Signature` attribute among `attributes` (JVMS 4.7.9), if there is one.
pub(super) fn signature_of(cp: &ConstantPool, attributes: &[Attribute]) -> Option<String> {
    attributes.iter().find_map(|a| match a {
        Attribute::Signature { signature_index } => Some(cp.utf8(*signature_index).to_owned()),
        _ => None,
    })
}

impl Vm {
    pub(super) fn collect_reflection_args(&self, args_array: Option<&JRef>) -> Vec<JValue> {
        if let Some(arr) = args_array {
            if let NativePayload::Array(v) = &arr.borrow().native {
                return v.clone();
            }
        }
        Vec::new()
    }

    /// The value a reflection native returns for `build`: the object it
    /// built, or no value with the exception that building threw pending.
    pub(super) fn reflection_result(&mut self, build: impl FnOnce(&mut Self) -> Result<JRef, String>) -> Option<JValue> {
        Some(match build(self) {
            Ok(obj) => JValue::Ref(Some(obj)),
            Err(_) => JValue::Void,
        })
    }

    /// The arguments of `Method.invoke` or `Constructor.newInstance`,
    /// converted to the parameter types of `descriptor`; `None` with an
    /// IllegalArgumentException pending when their number is wrong.
    pub(super) fn reflection_call_args(&mut self, descriptor: &str, args: Option<&JValue>) -> Option<Vec<JValue>> {
        let raw_args = self.collect_reflection_args(args.and_then(|a| a.as_ref()));
        let (params, _) = Self::parse_method_descriptor_tokens(descriptor);
        if raw_args.len() != params.len() {
            let detail = format!("wrong number of arguments: {} expected: {}", raw_args.len(), params.len());
            let _ = self.vm_error("java/lang/IllegalArgumentException", detail);
            return None;
        }
        Some(
            params
                .iter()
                .zip(raw_args)
                .map(|(param, arg)| self.adapt_value_for_descriptor(param, arg))
                .collect(),
        )
    }

    /// Throw an InvocationTargetException whose target is the exception that
    /// the invoked method threw, which `err` describes.
    pub(super) fn raise_invocation_target_exception(&mut self, err: &str) {
        let cause = self.pending_exception_mut().take().unwrap_or_else(|| {
            self.new_vm_exception("java/lang/RuntimeException", Some(JObject::new_string(err)))
        });
        let ite = self.new_vm_exception("java/lang/reflect/InvocationTargetException", None);
        ite.borrow_mut().fields.insert("cause".to_owned(), JValue::Ref(None));
        ite.borrow_mut().fields.insert("target".to_owned(), JValue::Ref(Some(cause)));
        *self.pending_exception_mut() = Some(ite);
    }

    /// The fields (`methods == false`) or methods of `class_id`, in class
    /// file order.
    pub(super) fn declared_members(&mut self, class_id: ClassId, methods: bool) -> Vec<DeclaredMember> {
        let Some(class) = self.resolve_class_by_id(class_id) else {
            return Vec::new();
        };
        let cp = &class.constant_pool;
        if methods {
            class.methods.iter().map(|m| DeclaredMember::new(cp, m.name_index, m.descriptor_index, m.access_flags, &m.attributes)).collect()
        } else {
            class.fields.iter().map(|f| DeclaredMember::new(cp, f.name_index, f.descriptor_index, f.access_flags, &f.attributes)).collect()
        }
    }

    /// The components of record class `class_id` in the order of its
    /// `Record` attribute (JVMS 4.7.30); `None` when it is not a record class.
    pub(super) fn declared_record_components(&mut self, class_id: ClassId) -> Option<Vec<DeclaredMember>> {
        let class = self.resolve_class_by_id(class_id)?;
        let cp = &class.constant_pool;
        class.attributes.iter().find_map(|attr| match attr {
            Attribute::Record { components } => Some(
                components.iter().map(|c| DeclaredMember::new(cp, c.name_index, c.descriptor_index, 0, &c.attributes)).collect(),
            ),
            _ => None,
        })
    }

    /// The attributes of the method or constructor that the reflected
    /// executable `executable` (a Method or Constructor object) represents,
    /// with the class that declares it and its constant pool.
    pub(super) fn executable_attributes(&mut self, executable: &JRef) -> Option<(ClassId, Vec<Attribute>, ConstantPool)> {
        let owner = self.member_owner(executable)?;
        let name = if executable.borrow().class_name == "java/lang/reflect/Method" {
            Self::member_string(executable, "name")
        } else {
            "<init>".to_owned()
        };
        let descriptor = Self::member_string(executable, "__descriptor");
        let class = self.resolve_class_by_id(owner)?;
        let cp = &class.constant_pool;
        let method = class.methods.iter().find(|m| cp.utf8(m.name_index) == name && cp.utf8(m.descriptor_index) == descriptor)?;
        Some((owner, method.attributes.clone(), cp.clone()))
    }

    /// The parameters of the reflected executable `executable` that its
    /// `MethodParameters` attribute gives (JVMS 4.7.24), as
    /// `Executable.getParameters0` returns them: null when it has none.
    pub(super) fn executable_parameters(&mut self, executable: &JRef) -> Result<Option<JRef>, String> {
        let Some((_, attributes, cp)) = self.executable_attributes(executable) else {
            return Ok(None);
        };
        let Some(entries) = attributes.iter().find_map(|a| match a {
            Attribute::MethodParameters(entries) => Some(entries),
            _ => None,
        }) else {
            return Ok(None);
        };
        let mut parameters = Vec::with_capacity(entries.len());
        for (index, entry) in entries.iter().enumerate() {
            let name = (entry.name_index != 0).then(|| self.intern_string(cp.utf8(entry.name_index).to_owned()));
            let parameter = JObject::new("java/lang/reflect/Parameter");
            {
                let mut p = parameter.borrow_mut();
                p.fields.insert("name".to_owned(), JValue::Ref(name));
                p.fields.insert("modifiers".to_owned(), JValue::Int(i32::from(entry.access_flags)));
                p.fields.insert("executable".to_owned(), JValue::Ref(Some(Rc::clone(executable))));
                p.fields.insert("index".to_owned(), JValue::Int(index as i32));
            }
            parameters.push(parameter);
        }
        self.reflect_array("java/lang/reflect/Parameter", parameters).map(Some)
    }

    /// A `Class[]` of the field descriptors `descriptors`, each resolved
    /// from `owner` as the JVM resolves the types of a member of `owner`.
    fn class_array(&mut self, owner: ClassId, descriptors: &[String]) -> Result<JRef, String> {
        let mut classes = Vec::with_capacity(descriptors.len());
        for descriptor in descriptors {
            let class_id = self.resolve_descriptor_class(owner, descriptor)?;
            classes.push(self.mirror(class_id));
        }
        self.reflect_array("java/lang/Class", classes)
    }

    fn exception_array(&mut self, owner: ClassId, exceptions: &[String]) -> Result<JRef, String> {
        let descriptors: Vec<String> = exceptions.iter().map(|name| format!("L{name};")).collect();
        self.class_array(owner, &descriptors)
    }

    /// A reflected member of `owner`, as HotSpot makes one: the fields its
    /// constructor would set, the descriptor it has besides, and the
    /// signature, from which its Java code reads its generic types.
    fn new_reflect_object(&mut self, class_name: &str, owner: ClassId, member: &DeclaredMember, fields: Vec<(&str, JValue)>) -> JRef {
        let owner_mirror = self.mirror(owner);
        let descriptor = self.intern_string(member.descriptor.clone());
        let signature = member.signature.clone().map(|s| self.intern_string(s));
        let obj = JObject::new(class_name);
        {
            let mut o = obj.borrow_mut();
            o.fields.insert("clazz".to_owned(), JValue::Ref(Some(owner_mirror)));
            o.fields.insert("__descriptor".to_owned(), JValue::Ref(Some(descriptor)));
            if signature.is_some() {
                o.fields.insert("signature".to_owned(), JValue::Ref(signature));
            }
            for (name, value) in fields {
                o.fields.insert(name.to_owned(), value);
            }
        }
        obj
    }

    pub(super) fn build_reflect_field(&mut self, owner: ClassId, member: &DeclaredMember) -> Result<JRef, String> {
        let field_type = self.resolve_descriptor_class(owner, &member.descriptor)?;
        let fields = vec![
            ("name", JValue::Ref(Some(self.intern_string(member.name.clone())))),
            ("type", JValue::Ref(Some(self.mirror(field_type)))),
            ("modifiers", JValue::Int(i32::from(member.access_flags))),
        ];
        Ok(self.new_reflect_object("java/lang/reflect/Field", owner, member, fields))
    }

    pub(super) fn build_reflect_method(&mut self, owner: ClassId, member: &DeclaredMember) -> Result<JRef, String> {
        let (params, return_type) = Self::parse_method_descriptor_tokens(&member.descriptor);
        let param_array = self.class_array(owner, &params)?;
        let return_class = self.resolve_descriptor_class(owner, &return_type)?;
        let ex_array = self.exception_array(owner, &member.exceptions)?;
        let fields = vec![
            ("name", JValue::Ref(Some(self.intern_string(member.name.clone())))),
            ("returnType", JValue::Ref(Some(self.mirror(return_class)))),
            ("parameterTypes", JValue::Ref(Some(param_array))),
            ("exceptionTypes", JValue::Ref(Some(ex_array))),
            ("modifiers", JValue::Int(i32::from(member.access_flags))),
        ];
        Ok(self.new_reflect_object("java/lang/reflect/Method", owner, member, fields))
    }

    pub(super) fn build_reflect_constructor(&mut self, owner: ClassId, member: &DeclaredMember) -> Result<JRef, String> {
        let (params, _) = Self::parse_method_descriptor_tokens(&member.descriptor);
        let param_array = self.class_array(owner, &params)?;
        let ex_array = self.exception_array(owner, &member.exceptions)?;
        let fields = vec![
            ("parameterTypes", JValue::Ref(Some(param_array))),
            ("exceptionTypes", JValue::Ref(Some(ex_array))),
            ("modifiers", JValue::Int(i32::from(member.access_flags))),
        ];
        Ok(self.new_reflect_object("java/lang/reflect/Constructor", owner, member, fields))
    }

    /// A RecordComponent for `component` of record class `owner`, with the
    /// Method of its accessor, which a record class declares (JLS 8.10.3).
    pub(super) fn build_reflect_record_component(&mut self, owner: ClassId, component: &DeclaredMember) -> Result<JRef, String> {
        let component_type = self.resolve_descriptor_class(owner, &component.descriptor)?;
        let accessor_descriptor = format!("(){}", component.descriptor);
        let accessor = match self
            .declared_members(owner, true)
            .iter()
            .find(|m| m.name == component.name && m.descriptor == accessor_descriptor)
        {
            Some(m) => Some(self.build_reflect_method(owner, m)?),
            None => None,
        };
        let fields = vec![
            ("name", JValue::Ref(Some(self.intern_string(component.name.clone())))),
            ("type", JValue::Ref(Some(self.mirror(component_type)))),
            ("accessor", JValue::Ref(accessor)),
        ];
        Ok(self.new_reflect_object("java/lang/reflect/RecordComponent", owner, component, fields))
    }

    /// An array of class `element_class[]` holding `elements`.
    pub(super) fn reflect_array(&mut self, element_class: &str, elements: Vec<JRef>) -> Result<JRef, String> {
        let element = self.core_class_id(element_class)?;
        let array_class = self.array_class_of(element);
        self.new_array_for_class_id(array_class, elements.into_iter().map(|e| JValue::Ref(Some(e))).collect())
    }

    /// The class that declares the reflected member `member` (a Field,
    /// Method, Constructor or RecordComponent object).
    pub(super) fn member_owner(&self, member: &JRef) -> Option<ClassId> {
        let clazz = member.borrow().fields.get("clazz").and_then(|v| v.as_ref().cloned())?;
        self.class_id_from_class_object(&clazz)
    }

    /// The string the reflected member `member` holds in `field`.
    pub(super) fn member_string(member: &JRef, field: &str) -> String {
        member
            .borrow()
            .fields
            .get(field)
            .and_then(|v| v.as_ref())
            .and_then(|s| s.borrow().as_java_string().map(|x| x.to_owned()))
            .unwrap_or_default()
    }

    /// The modifiers `Class.getModifiers` reports: a class's access flags;
    /// for a primitive type, public, abstract and final; for an array class,
    /// its component's access with abstract and final.
    pub(super) fn class_modifiers(&mut self, class_id: ClassId) -> i32 {
        const ACC_FINAL: i32 = 0x0010;
        const ACC_ABSTRACT: i32 = 0x0400;
        const ACCESS: i32 = 0x0007;
        match self.class_record(class_id).map(|record| record.kind) {
            Some(super::ClassKind::Primitive) => 0x0001 | ACC_ABSTRACT | ACC_FINAL,
            Some(super::ClassKind::Array { component }) => {
                (self.class_modifiers(component) & ACCESS) | ACC_ABSTRACT | ACC_FINAL
            }
            _ => self.resolve_class_by_id(class_id).map(|cf| i32::from(cf.access_flags)).unwrap_or(0),
        }
    }

    /// The runtime-visible annotations that the class file of `owner` gives
    /// the member `(name, descriptor, is_field)`, or the class itself.
    pub(super) fn declared_annotations(
        &mut self,
        owner: ClassId,
        member: Option<(&str, &str, bool)>,
    ) -> Vec<JRef> {
        let Some(class) = self.resolve_class_by_id(owner) else {
            return Vec::new();
        };
        let cp = class.constant_pool.clone();
        let attrs = match member {
            None => Some(class.attributes.clone()),
            Some((name, desc, true)) => class
                .fields
                .iter()
                .find(|f| cp.utf8(f.name_index) == name && cp.utf8(f.descriptor_index) == desc)
                .map(|f| f.attributes.clone()),
            Some((name, desc, false)) => class
                .methods
                .iter()
                .find(|m| cp.utf8(m.name_index) == name && cp.utf8(m.descriptor_index) == desc)
                .map(|m| m.attributes.clone()),
        };
        match attrs {
            Some(attrs) => self.parse_runtime_visible_annotations(&attrs, &cp, owner),
            None => Vec::new(),
        }
    }

    /// The InnerClasses entry (JVMS 4.7.6) of a class's own class file that
    /// describes the class itself, with that class file's constant pool;
    /// `None` for a top-level class, an array class or a primitive type.
    fn own_inner_class_entry(&mut self, class_id: ClassId) -> Option<(ConstantPool, InnerClassEntry)> {
        let cf = self.resolve_class_by_id(class_id)?;
        let own_name = cf.constant_pool.class_name(cf.this_class);
        let entry = cf.attributes.iter().find_map(|attr| match attr {
            Attribute::InnerClasses(entries) => entries
                .iter()
                .find(|e| cf.constant_pool.class_name(e.inner_class_info_index) == own_name)
                .cloned(),
            _ => None,
        })?;
        Some((cf.constant_pool.clone(), entry))
    }

    /// `Class.getDeclaringClass0` (HotSpot `JVM_GetDeclaringClass`): the
    /// class of which this class is a member, resolved from its own
    /// InnerClasses entry; the outer class must list it the same way.
    pub(super) fn declaring_class(&mut self, class_id: ClassId) -> Result<Option<ClassId>, String> {
        let Some((cp, entry)) = self.own_inner_class_entry(class_id) else {
            return Ok(None);
        };
        if entry.outer_class_info_index == 0 {
            return Ok(None);
        }
        let outer = self.resolve_symbolic_class(class_id, &cp, entry.outer_class_info_index)?;
        let agrees = self
            .own_inner_class_listing(outer, class_id)
            .is_some_and(|listed_outer| listed_outer == Some(outer));
        if !agrees {
            let outer_name = self.class_record(outer).map(|r| r.binary_name.clone()).unwrap_or_default();
            let inner_name = self.class_record(class_id).map(|r| r.binary_name.clone()).unwrap_or_default();
            return Err(self.vm_error(
                "java/lang/IncompatibleClassChangeError",
                format!("{outer_name} and {inner_name} disagree on InnerClasses attribute"),
            ));
        }
        Ok(Some(outer))
    }

    /// The outer class that `outer`'s InnerClasses attribute gives for
    /// `inner` (HotSpot `Reflection::check_for_inner_class`): `None` when it
    /// does not list `inner`.
    fn own_inner_class_listing(&mut self, outer: ClassId, inner: ClassId) -> Option<Option<ClassId>> {
        let inner_name = self.class_record(inner)?.internal_name.clone();
        let (cp, entries) = {
            let cf = self.resolve_class_by_id(outer)?;
            let entries: Vec<InnerClassEntry> = cf
                .attributes
                .iter()
                .filter_map(|attr| match attr {
                    Attribute::InnerClasses(entries) => Some(entries.clone()),
                    _ => None,
                })
                .flatten()
                .filter(|e| cf.constant_pool.class_name(e.inner_class_info_index) == inner_name)
                .collect();
            (cf.constant_pool.clone(), entries)
        };
        let entry = entries.into_iter().next()?;
        if entry.outer_class_info_index == 0 {
            return Some(None);
        }
        Some(self.resolve_symbolic_class(outer, &cp, entry.outer_class_info_index).ok())
    }

    /// `Class.getSimpleBinaryName0` (HotSpot `JVM_GetSimpleBinaryName`): the
    /// simple name in the class's own InnerClasses entry; null for a
    /// top-level or an anonymous class.
    pub(super) fn simple_binary_name(&mut self, class_id: ClassId) -> Option<String> {
        let (cp, entry) = self.own_inner_class_entry(class_id)?;
        (entry.inner_name_index != 0).then(|| cp.utf8(entry.inner_name_index).to_owned())
    }

    /// `Class.getEnclosingMethod0` (HotSpot `JVM_GetEnclosingMethodInfo`):
    /// for a local or anonymous class, its EnclosingMethod attribute as
    /// `[enclosing class, method name or null, descriptor or null]`.
    pub(super) fn enclosing_method_info(&mut self, class_id: ClassId) -> Result<Option<JRef>, String> {
        let Some((cp, class_index, method_index)) = self.resolve_class_by_id(class_id).and_then(|cf| {
            cf.attributes.iter().find_map(|attr| match attr {
                Attribute::EnclosingMethod { class_index, method_index } => {
                    Some((cf.constant_pool.clone(), *class_index, *method_index))
                }
                _ => None,
            })
        }) else {
            return Ok(None);
        };
        let enclosing = self.resolve_symbolic_class(class_id, &cp, class_index)?;
        let (name, descriptor) = if method_index == 0 {
            (None, None)
        } else {
            let (name, descriptor) = cp.name_and_type(method_index);
            (Some(JObject::new_string(name)), Some(JObject::new_string(descriptor)))
        };
        let object = self.core_class_id("java/lang/Object")?;
        let array_class = self.array_class_of(object);
        let values = vec![JValue::Ref(Some(self.mirror(enclosing))), JValue::Ref(name), JValue::Ref(descriptor)];
        self.new_array_for_class_id(array_class, values).map(Some)
    }
}
