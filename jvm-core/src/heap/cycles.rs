//! Cycle collection. A [`JRef`] frees its object once nothing refers to it,
//! but objects that refer to each other keep each other alive: a `Throwable`,
//! whose `cause` starts as itself, the nodes of a `LinkedList`, a `Method` and
//! the `Parameter`s it caches. The collector frees those, as CPython's does,
//! without knowing the VM's roots: an object holding a reference is tracked,
//! and of the tracked objects, those referred to more often than the tracked
//! objects refer to them are referred to from outside, by the VM or by its
//! embedder. What they refer to, directly or not, is live; the rest is
//! garbage, whose references the collector drops, which frees it.
//!
//! An object Rust code has borrowed mutably while a collection runs has
//! references the collector cannot read: it counts as referred to from
//! outside, and so does what it refers to, as the collector cannot subtract
//! those references.
//!
//! The objects tracked are those of the thread, of every VM on it, as an
//! object belongs to no VM: it lives as long as something refers to it,
//! within a VM or outside it, and a VM may be dropped before the objects it
//! handed out. A collection runs once the bytes allocated since the last
//! one reach the bytes the tracked objects it left take, so that its cost,
//! in proportion to those objects, stays in proportion to the allocations
//! before it, and garbage holding large arrays does not wait for many
//! smaller allocations. A collection also runs when a VM is dropped.
//!
//! The tracked objects are kept by the thread's storage and by each VM on
//! the thread, and the last of those to go runs a last collection. A thread
//! drops its storage in an order Rust does not set, so a VM held in
//! thread-local storage may be dropped after the thread's own handle: its
//! handle still collects the cycles it leaves. What remains are cycles
//! released after the thread's handle and every VM on the thread are gone,
//! which nothing collects, and objects allocated then, which are not
//! tracked: reference counting alone frees those.

use std::cell::RefCell;
use std::rc::{Rc, Weak};
use std::sync::OnceLock;

use rustc_hash::FxHashMap;

use super::{JObject, JRef, JValue, NativePayload};

/// The fewest bytes allocated between two collections.
const MIN_BYTES: usize = 16 << 20;

/// `JVM_CYCLE_COLLECTION_BYTES`: when set, a collection runs each time that
/// many bytes have been allocated, however many the tracked objects take,
/// so that a test can make collections run amid everything the VM does.
fn fixed_interval() -> Option<usize> {
    static FIXED: OnceLock<Option<usize>> = OnceLock::new();
    *FIXED.get_or_init(|| std::env::var("JVM_CYCLE_COLLECTION_BYTES").ok().and_then(|v| v.parse().ok()))
}

/// The tracked objects of a thread.
struct Heap {
    /// Every tracked object allocated since the last collection, and those
    /// that outlived it. An entry whose object was freed keeps its memory
    /// until the next collection drops the entry.
    objects: Vec<Weak<RefCell<JObject>>>,
    /// Bytes allocated since the last collection.
    allocated: usize,
    /// How many bytes allocated make a collection due.
    due: usize,
}

impl Heap {
    /// Account for `object`, newly allocated, and collect if a collection is due.
    fn allocated(&mut self, object: &JRef, size: usize, may_refer: bool) {
        if may_refer {
            self.objects.push(Rc::downgrade(object));
        }
        self.allocated += size;
        if self.allocated >= self.due {
            self.collect();
        }
    }

    /// Free the tracked objects that only objects that are themselves
    /// garbage refer to. Returns how many objects it freed.
    fn collect(&mut self) -> usize {
        let objects: Vec<JRef> = self.objects.iter().filter_map(Weak::upgrade).collect();
        let index: FxHashMap<*const RefCell<JObject>, usize> =
            objects.iter().enumerate().map(|(i, o)| (Rc::as_ptr(o), i)).collect();

        // The references to each object from outside the tracked objects: its
        // count, less the handle this collection holds and the references the
        // tracked objects hold.
        let mut outside: Vec<isize> = objects.iter().map(|o| Rc::strong_count(o) as isize - 1).collect();
        let mut readable = vec![true; objects.len()];
        for (i, object) in objects.iter().enumerate() {
            match object.try_borrow() {
                Ok(o) => for_each_reference(&o, |r| {
                    if let Some(&j) = index.get(&Rc::as_ptr(r)) {
                        outside[j] -= 1;
                    }
                }),
                Err(_) => readable[i] = false,
            }
        }

        // What an object referred to from outside refers to, directly or not, is live.
        let mut live: Vec<bool> = (0..objects.len()).map(|i| outside[i] > 0 || !readable[i]).collect();
        let mut pending: Vec<usize> = (0..objects.len()).filter(|&i| live[i] && readable[i]).collect();
        while let Some(i) = pending.pop() {
            for_each_reference(&objects[i].borrow(), |r| {
                if let Some(&j) = index.get(&Rc::as_ptr(r)) {
                    if !live[j] {
                        live[j] = true;
                        if readable[j] {
                            pending.push(j);
                        }
                    }
                }
            });
        }

        // Drop the references of the garbage: once all are taken, dropping
        // them frees it, each object with nothing left to drop in turn.
        let mut dropped: Vec<(super::Fields, Vec<JValue>)> = Vec::new();
        let mut left = Vec::new();
        let mut left_bytes = 0;
        for (i, object) in objects.iter().enumerate() {
            if live[i] {
                left.push(Rc::downgrade(object));
                left_bytes += object.try_borrow().map_or(0, |o| size_of_object(&o));
                continue;
            }
            let mut o = object.borrow_mut();
            let elements = match &mut o.native {
                NativePayload::Array(elements) => std::mem::take(elements),
                _ => Vec::new(),
            };
            dropped.push((std::mem::take(&mut o.fields), elements));
        }
        let freed = objects.len() - left.len();
        self.objects = left;
        self.allocated = 0;
        self.due = fixed_interval().unwrap_or(left_bytes.max(MIN_BYTES));
        drop(dropped);
        freed
    }
}

impl Drop for Heap {
    /// The last handle goes: free the garbage left.
    fn drop(&mut self) {
        self.collect();
    }
}

thread_local! {
    static HEAP: Rc<RefCell<Heap>> = Rc::new(RefCell::new(Heap {
        objects: Vec::new(),
        allocated: 0,
        due: fixed_interval().unwrap_or(MIN_BYTES),
    }));
}

/// Account for `object`, newly allocated, tracking it if it may hold
/// references, and collect if a collection is due.
pub(super) fn allocated(object: &JRef) {
    let (size, may_refer) = {
        let o = object.borrow();
        (size_of_object(&o), matches!(o.native, NativePayload::None | NativePayload::Array(_)))
    };
    let _ = HEAP.try_with(|heap| heap.borrow_mut().allocated(object, size, may_refer));
}

/// The bytes `object` takes, roughly.
fn size_of_object(object: &JObject) -> usize {
    use std::mem::size_of;
    let payload = match &object.native {
        NativePayload::None => 0,
        NativePayload::JavaString(s) => s.utf16().len() * 2,
        NativePayload::Array(v) => v.len() * size_of::<JValue>(),
        NativePayload::ByteArray(v) => v.len(),
        NativePayload::IntArray(v) => v.len() * 4,
        NativePayload::LongArray(v) => v.len() * 8,
    };
    size_of::<RefCell<JObject>>() + object.fields.capacity() * size_of::<(String, JValue)>() + payload
}

/// Call `f` with each object `object` refers to.
fn for_each_reference(object: &JObject, mut f: impl FnMut(&JRef)) {
    let references = object.fields.values();
    let elements = match &object.native {
        NativePayload::Array(elements) => elements.as_slice(),
        _ => &[],
    };
    for value in references.chain(elements) {
        if let JValue::Ref(Some(r)) = value {
            f(r);
        }
    }
}

/// Free the objects of this thread that only objects that are themselves
/// garbage refer to. Returns how many objects it freed; none once the
/// thread's heap is gone, as it ends.
pub fn collect_cycles() -> usize {
    HEAP.try_with(|heap| heap.borrow_mut().collect()).unwrap_or(0)
}

/// A VM's handle on the tracked objects of its thread, which collects
/// cycles when dropped. The last field of a `Vm`, it runs once the VM has
/// dropped every object it held, so that the cycles among them, such as a
/// class mirror and the generic information it caches, are freed without
/// waiting for the next collection, even after the thread's storage is gone.
pub struct CollectOnDrop(Option<Rc<RefCell<Heap>>>);

impl CollectOnDrop {
    /// A handle on the current thread's tracked objects; none once the
    /// thread's storage is gone.
    pub fn new() -> Self {
        CollectOnDrop(HEAP.try_with(Rc::clone).ok())
    }
}

impl Default for CollectOnDrop {
    fn default() -> Self {
        Self::new()
    }
}

impl Drop for CollectOnDrop {
    fn drop(&mut self) {
        if let Some(mut heap) = self.0.as_ref().and_then(|heap| heap.try_borrow_mut().ok()) {
            heap.collect();
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn object() -> JRef {
        JObject::new("Node")
    }

    fn refer(from: &JRef, field: &str, to: &JRef) {
        from.borrow_mut().fields.insert(field.to_owned(), JValue::Ref(Some(Rc::clone(to))));
    }

    #[test]
    fn frees_an_object_that_refers_to_itself() {
        let a = object();
        refer(&a, "cause", &a);
        let weak = Rc::downgrade(&a);
        drop(a);
        assert!(weak.upgrade().is_some(), "reference counting leaves a cycle");
        collect_cycles();
        assert!(weak.upgrade().is_none());
    }

    #[test]
    fn frees_a_cycle_and_what_only_it_refers_to() {
        let (a, b, c) = (object(), object(), object());
        refer(&a, "next", &b);
        refer(&b, "prev", &a);
        refer(&b, "value", &c);
        let weak = [Rc::downgrade(&a), Rc::downgrade(&b), Rc::downgrade(&c)];
        drop((a, b, c));
        collect_cycles();
        assert!(weak.iter().all(|w| w.upgrade().is_none()));
    }

    #[test]
    fn frees_a_cycle_through_an_array() {
        let a = object();
        let array = JObject::new_array("[Ljava/lang/Object;", vec![JValue::Ref(Some(Rc::clone(&a)))]);
        refer(&a, "elements", &array);
        let weak = (Rc::downgrade(&a), Rc::downgrade(&array));
        drop((a, array));
        collect_cycles();
        assert!(weak.0.upgrade().is_none() && weak.1.upgrade().is_none());
    }

    #[test]
    fn keeps_a_cycle_referred_to_from_outside() {
        let (a, b) = (object(), object());
        refer(&a, "next", &b);
        refer(&b, "prev", &a);
        let held = JValue::Ref(Some(Rc::clone(&b)));
        let weak = Rc::downgrade(&a);
        drop((a, b));
        collect_cycles();
        assert!(weak.upgrade().is_some());
        assert!(held.as_ref().unwrap().borrow().fields.contains_key("prev"), "a live object keeps its references");
        drop(held);
        collect_cycles();
        assert!(weak.upgrade().is_none());
    }

    #[test]
    fn keeps_what_an_object_borrowed_mutably_refers_to() {
        let (a, b) = (object(), object());
        refer(&a, "next", &b);
        refer(&b, "prev", &a);
        let weak = Rc::downgrade(&b);
        let borrowed = Rc::clone(&a);
        drop((a, b));
        {
            let _writing = borrowed.borrow_mut();
            collect_cycles();
            assert!(weak.upgrade().is_some());
        }
        drop(borrowed);
        collect_cycles();
        assert!(weak.upgrade().is_none());
    }

    #[test]
    fn collects_once_allocations_reach_what_the_last_collection_left() {
        collect_cycles();
        let weak = {
            let a = object();
            refer(&a, "cause", &a);
            Rc::downgrade(&a)
        };
        let due = HEAP.with(|heap| heap.borrow().due);
        drop(JObject::new_array("[I", vec![JValue::Int(0); due / std::mem::size_of::<JValue>()]));
        assert!(weak.upgrade().is_none(), "allocating made a collection due");
    }
}
