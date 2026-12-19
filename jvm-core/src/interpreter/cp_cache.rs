//! What the symbolic references of a constant pool resolved to (JVMS 5.4.3),
//! kept per entry as HotSpot's cpCache keeps them. A reference that failed to
//! resolve with a `LinkageError` keeps that error, and every later attempt
//! throws it again; so does a call site, whose link errors are kept the same
//! way (see [`super::call_site`]).

use std::cell::RefCell;
use std::rc::Rc;

use crate::heap::{JRef, JValue};

use super::class_identity::ClassId;
use super::Vm;

/// A resolved field reference. Shared with `Rc` so a cache hit on every
/// getfield/putfield does not copy the owner and field names.
pub(crate) type ResolvedFieldEntry = Rc<super::ResolvedFieldTarget>;

/// What a class, field or method reference resolved to.
#[derive(Clone)]
pub(crate) enum Resolved {
    Class(ClassId),
    Field(ResolvedFieldEntry),
    Method(Rc<super::Method>),
}

/// The resolution of each entry of a constant pool, by index: `None` until
/// the entry is first resolved.
pub(crate) type CpCache = Rc<RefCell<Vec<Option<Result<Resolved, LinkError>>>>>;

/// Create a new empty cpCache of the given size.
pub(crate) fn new_cp_cache(size: usize) -> CpCache {
    Rc::new(RefCell::new((0..size).map(|_| None).collect()))
}

/// The error a resolution failed with, as HotSpot's resolution error table
/// keeps it: its class and message, and for a constant those of its cause.
/// Each later attempt throws a new error made from them.
#[derive(Clone)]
pub(crate) struct LinkError {
    class: ClassId,
    message: Option<JRef>,
    cause: Option<Rc<LinkError>>,
}

impl Vm {
    /// The entry `index` of `cache` resolved by `resolve`, the first time it
    /// is asked for. A failure is kept when it is a `LinkageError` (JVMS
    /// 5.4.3); any other exception leaves the entry to be resolved again.
    pub(super) fn resolve_cached(
        &mut self,
        cache: &CpCache,
        index: u16,
        resolve: impl FnOnce(&mut Self) -> Result<Resolved, String>,
    ) -> Result<Resolved, String> {
        let cached = cache.borrow()[index as usize].clone();
        match cached {
            Some(Ok(resolved)) => Ok(resolved),
            Some(Err(error)) => Err(self.throw_link_error(&error)),
            None => match resolve(self) {
                Ok(resolved) => {
                    cache.borrow_mut()[index as usize] = Some(Ok(resolved.clone()));
                    Ok(resolved)
                }
                Err(err) => {
                    let thrown = self.thrown_exception(&err);
                    let linkage_error = self.core_class_id("java/lang/LinkageError")?;
                    if self.object_is_instance_of(&thrown, linkage_error) {
                        cache.borrow_mut()[index as usize] = Some(Err(self.link_error(&thrown, true)));
                    }
                    Err(self.rethrow(thrown))
                }
            },
        }
    }

    /// What of `error` a later attempt throws again; with `with_cause`, also
    /// what of its cause.
    pub(super) fn link_error(&mut self, error: &JRef, with_cause: bool) -> LinkError {
        let class = self.object_class_id(error).expect("an error object has a class");
        let field = |name: &str| error.borrow().fields.get(name).and_then(|v| v.as_ref().cloned());
        let message = field("detailMessage");
        let cause = field("cause")
            .filter(|cause| with_cause && !Rc::ptr_eq(cause, error))
            .map(|cause| Rc::new(self.link_error(&cause, false)));
        LinkError { class, message, cause }
    }

    /// Throw a new error like the one `error` keeps.
    pub(super) fn throw_link_error(&mut self, error: &LinkError) -> String {
        match self.new_link_error(error) {
            Ok(thrown) => self.rethrow(thrown),
            Err(err) => err,
        }
    }

    fn new_link_error(&mut self, error: &LinkError) -> Result<JRef, String> {
        let thrown = self.instantiate(error.class)?;
        self.init_vm_throwable(&thrown, error.message.clone());
        if let Some(cause) = &error.cause {
            let cause = self.new_link_error(cause)?;
            thrown.borrow_mut().fields.insert("cause".to_owned(), JValue::Ref(Some(cause)));
        }
        Ok(thrown)
    }

    /// Throw `error`: make it the pending exception.
    pub(super) fn rethrow(&mut self, error: JRef) -> String {
        let message = self.format_exception_ref(&error);
        *self.pending_exception_mut() = Some(error);
        message
    }
}

/// Whether `entry` resolved to a method, which redefining its class replaces.
pub(crate) fn is_method(entry: &Option<Result<Resolved, LinkError>>) -> bool {
    matches!(entry, Some(Ok(Resolved::Method(_))))
}
