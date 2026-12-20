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
//! those references. The objects are those of the thread, of every VM on it:
//! an object of one VM refers to none of another's, so the count is the same.

use std::cell::RefCell;
use std::rc::{Rc, Weak};

use rustc_hash::FxHashMap;

use super::{JObject, JRef, JValue, NativePayload};

/// The fewest allocations of tracked objects between two collections.
const MIN_ALLOCATIONS: usize = 50_000;

/// The fewest allocations between two collections: `MIN_ALLOCATIONS`, or
/// the environment variable `JVM_CYCLE_COLLECTION_INTERVAL`, which a test
/// sets low so that collections run amid everything the VM does.
fn min_allocations() -> usize {
    thread_local! {
        static MIN: usize = std::env::var("JVM_CYCLE_COLLECTION_INTERVAL").ok().and_then(|v| v.parse().ok()).unwrap_or(MIN_ALLOCATIONS);
    }
    MIN.with(|m| *m)
}

struct Tracked {
    /// Every tracked object allocated since the last collection, and those
    /// that outlived it. An entry whose object was freed keeps its memory
    /// until the next collection drops the entry.
    objects: Vec<Weak<RefCell<JObject>>>,
    /// Tracked objects allocated since the last collection.
    allocations: usize,
    /// How many allocations make a collection due: as many as the objects
    /// the last one left, so that each runs in time proportional to the
    /// allocations before it.
    due: usize,
}

thread_local! {
    static TRACKED: RefCell<Tracked> = RefCell::new(Tracked { objects: Vec::new(), allocations: 0, due: min_allocations() });
}

/// Track `object`, which may hold references, and collect if a collection is due.
pub(super) fn track(object: &JRef) {
    let due = TRACKED.with(|t| {
        let mut t = t.borrow_mut();
        t.objects.push(Rc::downgrade(object));
        t.allocations += 1;
        t.allocations >= t.due
    });
    if due {
        collect_cycles();
    }
}

/// Whether an object with payload `native` may hold references, and so be part of a cycle.
pub(super) fn may_refer(native: &NativePayload) -> bool {
    matches!(native, NativePayload::None | NativePayload::Array(_))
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
/// garbage refer to. Returns how many objects it freed.
pub fn collect_cycles() -> usize {
    let objects: Vec<JRef> = TRACKED.with(|t| {
        let mut t = t.borrow_mut();
        let live: Vec<JRef> = t.objects.iter().filter_map(Weak::upgrade).collect();
        t.objects = live.iter().map(Rc::downgrade).collect();
        t.allocations = 0;
        live
    });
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

    // Drop the references of the garbage: once all are taken, dropping them
    // frees it, each object with nothing left to drop in turn.
    let mut dropped: Vec<JValue> = Vec::new();
    let mut freed = 0;
    for (i, object) in objects.iter().enumerate() {
        if live[i] {
            continue;
        }
        let mut o = object.borrow_mut();
        dropped.extend(std::mem::take(&mut o.fields).into_values());
        if let NativePayload::Array(elements) = &mut o.native {
            dropped.append(elements);
        }
        freed += 1;
    }
    TRACKED.with(|t| t.borrow_mut().due = (objects.len() - freed).max(min_allocations()));
    drop(dropped);
    drop(objects);
    freed
}

/// Collects cycles when dropped. The last field of a `Vm`, it runs once the
/// VM has dropped every object it held, so that the cycles among them, such
/// as a class mirror and the generic information it caches, do not outlive
/// the VM.
#[derive(Default)]
pub struct CollectOnDrop;

impl Drop for CollectOnDrop {
    fn drop(&mut self) {
        collect_cycles();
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
        for _ in 0..min_allocations() {
            drop(object());
        }
        assert!(weak.upgrade().is_none(), "allocating made a collection due");
    }
}
