use rustc_hash::FxHashMap as HashMap;

/// VM-internal identity for a defining or initiating class loader.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub struct LoaderId(u64);

impl LoaderId {
    /// The bootstrap class loader, which defines the JDK shim's classes.
    pub const BOOTSTRAP: Self = Self(0);
    /// The system (application) class loader, which defines the class
    /// path's classes.
    pub const SYSTEM: Self = Self(1);

    pub(crate) fn new(id: u64) -> Self {
        Self(id)
    }

    /// Whether this is one of the loaders the VM implements itself, rather
    /// than a `ClassLoader` object whose `loadClass` finds classes.
    pub(crate) fn is_builtin(self) -> bool {
        self == Self::BOOTSTRAP || self == Self::SYSTEM
    }
}

/// VM-internal handle for a class identity record.
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub(crate) struct ClassId(u64);

impl ClassId {
    fn new(id: u64) -> Self {
        Self(id)
    }
}

/// What a class identity denotes. Only an ordinary class or interface has a
/// class file; primitive types and arrays are created by the VM.
#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum ClassKind {
    /// A class or interface defined from a class file.
    Class,
    /// A primitive type or `void`.
    Primitive,
    /// An array class, with its component type.
    Array { component: ClassId },
}

#[derive(Clone, Debug, Eq, PartialEq)]
pub(crate) struct ClassRecord {
    pub(crate) internal_name: String,
    pub(crate) binary_name: String,
    pub(crate) defining_loader: LoaderId,
    pub(crate) kind: ClassKind,
}

/// Class identities (JVMS 5.3): an ordinary class is its binary name and
/// defining loader, a hidden class has only its ClassId, a primitive type
/// has its name, and an array class is its component type.
#[derive(Debug)]
pub(crate) struct ClassIdentityRegistry {
    defined_classes: HashMap<(LoaderId, String), ClassId>,
    primitive_classes: HashMap<String, ClassId>,
    array_classes: HashMap<ClassId, ClassId>,
    class_records: HashMap<ClassId, ClassRecord>,
    initiating_classes: HashMap<(LoaderId, String), ClassId>,
    next_class_id: u64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub(crate) enum DefineClassError {
    Duplicate(ClassId),
}

impl ClassIdentityRegistry {
    pub(crate) fn new() -> Self {
        Self {
            defined_classes: HashMap::default(),
            primitive_classes: HashMap::default(),
            array_classes: HashMap::default(),
            class_records: HashMap::default(),
            initiating_classes: HashMap::default(),
            next_class_id: 0,
        }
    }

    fn new_record(&mut self, internal_name: String, defining_loader: LoaderId, kind: ClassKind) -> ClassId {
        let class_id = ClassId::new(self.next_class_id);
        self.next_class_id += 1;
        let record = ClassRecord {
            binary_name: binary_name_from_internal_name(&internal_name),
            internal_name,
            defining_loader,
            kind,
        };
        self.class_records.insert(class_id, record);
        class_id
    }

    /// Register class identity for normal load paths.
    ///
    /// This is intentionally idempotent: repeated loads of the same binary name
    /// by the same defining loader must reuse the existing ClassId. Use
    /// `try_register_defined_class` for `ClassLoader#defineClass`, where a
    /// duplicate definition is a Java-visible LinkageError.
    pub(crate) fn register_defined_class(
        &mut self,
        defining_loader: LoaderId,
        internal_name: impl Into<String>,
    ) -> ClassId {
        let internal_name = internal_name.into();
        let key = (defining_loader, internal_name.clone());
        if let Some(class_id) = self.defined_classes.get(&key) {
            return *class_id;
        }
        let class_id = self.new_record(internal_name, defining_loader, ClassKind::Class);
        self.defined_classes.insert(key, class_id);
        class_id
    }

    pub(crate) fn try_register_defined_class(
        &mut self,
        defining_loader: LoaderId,
        internal_name: impl Into<String>,
    ) -> Result<ClassId, DefineClassError> {
        let internal_name = internal_name.into();
        let key = (defining_loader, internal_name.clone());
        if let Some(class_id) = self.defined_classes.get(&key) {
            return Err(DefineClassError::Duplicate(*class_id));
        }
        let class_id = self.new_record(internal_name, defining_loader, ClassKind::Class);
        self.defined_classes.insert(key, class_id);
        Ok(class_id)
    }

    /// Undo a definition whose class could not be created, so that the
    /// loader may define the name again.
    pub(crate) fn forget_defined_class(&mut self, class_id: ClassId) {
        if let Some(record) = self.class_records.remove(&class_id) {
            self.defined_classes.remove(&(record.defining_loader, record.internal_name));
        }
        self.initiating_classes.retain(|_, id| *id != class_id);
    }

    /// A hidden class: it has a name for display, but no loader finds it by
    /// that name, so it never stands for, or is mistaken for, another class.
    pub(crate) fn register_hidden_class(
        &mut self,
        defining_loader: LoaderId,
        internal_name: impl Into<String>,
    ) -> ClassId {
        self.new_record(internal_name.into(), defining_loader, ClassKind::Class)
    }

    /// Whether `class_id` is a hidden class: a class that its defining loader
    /// does not know by its name.
    pub(crate) fn is_hidden(&self, class_id: ClassId) -> bool {
        self.class_records.get(&class_id).is_some_and(|record| {
            record.kind == ClassKind::Class
                && self.defined_classes.get(&(record.defining_loader, record.internal_name.clone())) != Some(&class_id)
        })
    }

    /// The class of the primitive type or `void` named `name` (`int`, ...).
    pub(crate) fn primitive_class(&mut self, name: &str) -> ClassId {
        if let Some(class_id) = self.primitive_classes.get(name) {
            return *class_id;
        }
        let class_id = self.new_record(name.to_owned(), LoaderId::BOOTSTRAP, ClassKind::Primitive);
        self.primitive_classes.insert(name.to_owned(), class_id);
        class_id
    }

    /// The array class whose component type is `component` (JVMS 5.3.3): its
    /// defining loader is the component's, or bootstrap for a primitive.
    pub(crate) fn array_class(&mut self, component: ClassId) -> Option<ClassId> {
        if let Some(class_id) = self.array_classes.get(&component) {
            return Some(*class_id);
        }
        let component_record = self.class_records.get(&component)?;
        let (name, defining_loader) = match component_record.kind {
            ClassKind::Primitive => {
                let descriptor = primitive_descriptor(&component_record.internal_name)?;
                (format!("[{descriptor}"), LoaderId::BOOTSTRAP)
            }
            ClassKind::Array { .. } => {
                (format!("[{}", component_record.internal_name), component_record.defining_loader)
            }
            ClassKind::Class => {
                (format!("[L{};", component_record.internal_name), component_record.defining_loader)
            }
        };
        let class_id = self.new_record(name, defining_loader, ClassKind::Array { component });
        self.array_classes.insert(component, class_id);
        Some(class_id)
    }

    pub(crate) fn record_initiating_loader(
        &mut self,
        initiating_loader: LoaderId,
        lookup_name: impl Into<String>,
        class_id: ClassId,
    ) {
        self.initiating_classes
            .insert((initiating_loader, lookup_name.into()), class_id);
    }

    pub(crate) fn class_id_for_defined(
        &self,
        defining_loader: LoaderId,
        internal_name: &str,
    ) -> Option<ClassId> {
        self.defined_classes
            .get(&(defining_loader, internal_name.to_owned()))
            .copied()
    }

    pub(crate) fn class_id_for_initiating(
        &self,
        initiating_loader: LoaderId,
        lookup_name: &str,
    ) -> Option<ClassId> {
        self.initiating_classes
            .get(&(initiating_loader, lookup_name.to_owned()))
            .copied()
    }

    pub(crate) fn class_record(&self, class_id: ClassId) -> Option<&ClassRecord> {
        self.class_records.get(&class_id)
    }
}

/// The field descriptor of the primitive type named `name`; `None` for `void`
/// and any other name, which have no array type.
pub(crate) fn primitive_descriptor(name: &str) -> Option<char> {
    Some(match name {
        "boolean" => 'Z',
        "byte" => 'B',
        "char" => 'C',
        "short" => 'S',
        "int" => 'I',
        "long" => 'J',
        "float" => 'F',
        "double" => 'D',
        _ => return None,
    })
}

/// The name of the primitive type that field descriptor `descriptor` denotes.
pub(crate) fn primitive_name(descriptor: char) -> Option<&'static str> {
    Some(match descriptor {
        'Z' => "boolean",
        'B' => "byte",
        'C' => "char",
        'S' => "short",
        'I' => "int",
        'J' => "long",
        'F' => "float",
        'D' => "double",
        'V' => "void",
        _ => return None,
    })
}

fn binary_name_from_internal_name(internal_name: &str) -> String {
    if !internal_name.starts_with('[') {
        return internal_name.replace('/', ".");
    }

    let mut out = String::with_capacity(internal_name.len());
    let mut chars = internal_name.chars().peekable();
    while let Some(ch) = chars.next() {
        out.push(ch);
        if ch == 'L' {
            for component_ch in chars.by_ref() {
                if component_ch == ';' {
                    out.push(';');
                    break;
                }
                out.push(if component_ch == '/' { '.' } else { component_ch });
            }
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::{ClassIdentityRegistry, LoaderId};

    #[test]
    fn same_name_and_defining_loader_reuses_class_id() {
        let mut registry = ClassIdentityRegistry::new();

        let first = registry.register_defined_class(LoaderId::BOOTSTRAP, "pkg/Thing");
        let second = registry.register_defined_class(LoaderId::BOOTSTRAP, "pkg/Thing");

        assert_eq!(first, second);
    }

    #[test]
    fn same_name_under_distinct_defining_loaders_gets_distinct_class_ids() {
        let mut registry = ClassIdentityRegistry::new();

        let bootstrap = registry.register_defined_class(LoaderId::BOOTSTRAP, "pkg/Thing");
        let system = registry.register_defined_class(LoaderId::SYSTEM, "pkg/Thing");

        assert_ne!(bootstrap, system);
        assert_ne!(LoaderId::BOOTSTRAP, LoaderId::SYSTEM);
        assert_eq!(
            registry.class_id_for_defined(LoaderId::BOOTSTRAP, "pkg/Thing"),
            Some(bootstrap),
        );
        assert_eq!(
            registry.class_id_for_defined(LoaderId::SYSTEM, "pkg/Thing"),
            Some(system),
        );
    }

    #[test]
    fn initiating_loader_record_does_not_change_defining_loader_identity() {
        let mut registry = ClassIdentityRegistry::new();

        let class_id = registry.register_defined_class(LoaderId::BOOTSTRAP, "pkg/Thing");
        registry.record_initiating_loader(LoaderId::SYSTEM, "pkg/Thing", class_id);

        assert_eq!(
            registry.class_id_for_initiating(LoaderId::SYSTEM, "pkg/Thing"),
            Some(class_id),
        );
        assert_eq!(
            registry
                .class_record(class_id)
                .map(|record| record.defining_loader),
            Some(LoaderId::BOOTSTRAP),
        );
    }

    #[test]
    fn duplicate_define_reports_existing_class_id() {
        let mut registry = ClassIdentityRegistry::new();

        let first = registry
            .try_register_defined_class(LoaderId::BOOTSTRAP, "pkg/Thing")
            .expect("first definition");
        let duplicate = registry.try_register_defined_class(LoaderId::BOOTSTRAP, "pkg/Thing");

        assert!(matches!(
            duplicate,
            Err(super::DefineClassError::Duplicate(existing)) if existing == first
        ));
    }

    #[test]
    fn array_class_records_use_java_visible_names() {
        let mut registry = ClassIdentityRegistry::new();

        let thing = registry.register_defined_class(LoaderId::SYSTEM, "pkg/Thing");
        let array = registry.array_class(thing).expect("array of Thing");
        let array2 = registry.array_class(array).expect("array of Thing[]");

        assert_eq!(
            registry.class_record(array2).map(|record| record.binary_name.as_str()),
            Some("[[Lpkg.Thing;"),
        );
        assert_eq!(registry.array_class(thing), Some(array), "an array class is its component's");
        assert_eq!(
            registry.class_record(array2).map(|record| record.defining_loader),
            Some(LoaderId::SYSTEM),
        );
    }

    #[test]
    fn hidden_classes_are_not_found_by_name() {
        let mut registry = ClassIdentityRegistry::new();

        let hidden = registry.register_hidden_class(LoaderId::SYSTEM, "pkg/Thing$$Lambda$1");
        let named = registry.register_defined_class(LoaderId::SYSTEM, "pkg/Thing$$Lambda$1");

        assert_ne!(hidden, named);
        assert_eq!(registry.class_id_for_defined(LoaderId::SYSTEM, "pkg/Thing$$Lambda$1"), Some(named));
        assert!(registry.is_hidden(hidden));
        assert!(!registry.is_hidden(named));
    }
}
