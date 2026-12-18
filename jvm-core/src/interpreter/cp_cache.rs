use std::cell::RefCell;
use std::rc::Rc;

/// A resolved field entry for field access bytecodes. Shared with `Rc` so a
/// cache hit on every getfield/putfield does not copy the owner and field names.
pub(crate) type ResolvedFieldEntry = Rc<super::ResolvedFieldTarget>;

/// A cpCache entry: what a member reference or invokedynamic call site resolved to.
pub(crate) enum CpCacheEntry {
    Method(Rc<super::Method>),
    Field(ResolvedFieldEntry),
    /// The class `LambdaMetafactory` defined for an invokedynamic call site.
    Class(super::class_identity::ClassId),
    /// The resolved labels of a `typeSwitch` or `enumSwitch` call site.
    SwitchLabels(Rc<[super::switch::SwitchLabel]>),
}

/// Per-constant-pool cache, indexed by cp entry index.
/// `None` means not yet resolved; `Some` means resolved and ready.
pub(crate) type CpCache = Rc<RefCell<Vec<Option<CpCacheEntry>>>>;

/// Create a new empty cpCache of the given size.
pub(crate) fn new_cp_cache(size: usize) -> CpCache {
    Rc::new(RefCell::new((0..size).map(|_| None).collect()))
}
