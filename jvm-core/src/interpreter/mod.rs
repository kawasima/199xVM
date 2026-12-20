//! Java bytecode interpreter.
//!
//! Implements a stack-based interpreter over the JVM instruction set.
//! The focus is on the subset needed to run Raoh:
//! - Core stack / local-variable operations
//! - Object creation and field access
//! - Method invocation (all four flavours + `invokedynamic`)
//! - Integer / long / reference comparisons and control flow
//! - Native stubs for `java.lang.*` and `java.util.*`

use std::collections::{HashMap, HashSet, VecDeque};
use std::rc::Rc;

#[cfg(target_arch = "wasm32")]
use wasm_bindgen::prelude::*;

use crate::class_file::{
    self, ClassFile, ConstantPool, ConstantPoolEntry, ConstantPoolRefs,
};
use cp_cache::{Resolved, ResolvedFieldEntry};
use crate::heap::{JavaStringValue, JObject, JRef, JValue};
use rustc_hash::{FxHashMap, FxHashSet};
use class_identity::{ClassId, ClassIdentityRegistry, ClassKind, ClassRecord, DefineClassError};
pub use class_identity::LoaderId;
pub(crate) use method::Method;

type OwnedJarArchive = zip::ZipArchive<std::io::Cursor<Vec<u8>>>;

const ACC_PUBLIC: u16 = 0x0001;
const ACC_PRIVATE: u16 = 0x0002;
const ACC_PROTECTED: u16 = 0x0004;
const ACC_STATIC: u16 = 0x0008;
const ACC_FINAL: u16 = 0x0010;
const ACC_INTERFACE: u16 = 0x0200;
const ACC_ABSTRACT: u16 = 0x0400;

/// Loader-aware field resolution result for bytecode Fieldref entries.
pub(super) struct ResolvedFieldTarget {
    /// The class that declares the field, which holds a static field's value.
    pub owner_class_id: ClassId,
    pub owner_class: String,
    pub name: String,
    /// Where an object holds the value of this instance field (see
    /// [`Vm::instance_field_key`]).
    pub key: String,
    pub descriptor: String,
    pub access_flags: u16,
    /// Set once the owner class has been initialized for a static access,
    /// so a cached getstatic/putstatic skips the initialization check.
    pub owner_initialized: std::cell::Cell<bool>,
}

/// ClassId → method name → descriptor → result per [`MethodLookupMode`].
/// Nested so that a hit is found with `&str` keys, without allocating.
type MethodLookupCache =
    FxHashMap<ClassId, FxHashMap<String, FxHashMap<String, [Option<Rc<MethodLookup>>; 2]>>>;

/// Whether a method lookup implements resolution (JVMS 5.4.3.3) or
/// selection (JVMS 5.4.6).
#[derive(Clone, Copy, Debug, Eq, Hash, PartialEq)]
pub(super) enum MethodLookupMode {
    Resolve,
    Select,
}

impl MethodLookupMode {
    fn cache_slot(self) -> usize {
        match self {
            MethodLookupMode::Resolve => 0,
            MethodLookupMode::Select => 1,
        }
    }
}

#[derive(Clone)]
pub(super) enum MethodLookup {
    Found(Rc<Method>),
    /// Two or more non-abstract maximally-specific superinterface methods.
    Conflict(Vec<Rc<Method>>),
    NotFound,
}

#[cfg(test)]
mod tests {
    use super::{LazyClass, LoaderId, Vm};
    use std::io::{Cursor, Write};

    /// The class file entry of the class the system loader defines as `name`.
    fn lazy_class<'a>(vm: &'a Vm, name: &str) -> Option<&'a LazyClass> {
        let class_id = vm.class_id_for_defined(LoaderId::SYSTEM, name)?;
        vm.classes_by_id.get(&class_id)
    }

    fn parse_system_class(vm: &mut Vm, name: &str) {
        if let Some(class_id) = vm.class_id_for_defined(LoaderId::SYSTEM, name) {
            vm.ensure_class_ready_by_id(class_id);
        }
    }

    fn build_misnamed_jar() -> Vec<u8> {
        let mut archive = zip::ZipArchive::new(Cursor::new(include_bytes!("../../tests/test.jar").as_slice()))
            .expect("open test jar");
        let mut class_file = archive.by_name("JarTestEntry.class").expect("JarTestEntry.class");
        let mut class_bytes = Vec::new();
        std::io::Read::read_to_end(&mut class_file, &mut class_bytes).expect("read class bytes");

        let mut jar_bytes = Vec::new();
        {
            let cursor = Cursor::new(&mut jar_bytes);
            let mut writer = zip::ZipWriter::new(cursor);
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            writer.start_file("wrong/Path.class", options).expect("start class entry");
            writer.write_all(&class_bytes).expect("write class entry");
            writer.finish().expect("finish jar");
        }
        jar_bytes
    }

    fn class_entries_in_test_jar() -> Vec<(String, Vec<u8>)> {
        let mut archive = zip::ZipArchive::new(Cursor::new(include_bytes!("../../tests/test.jar").as_slice()))
            .expect("open test jar");
        let mut classes = Vec::new();
        for i in 0..archive.len() {
            let mut file = archive.by_index(i).expect("test jar entry");
            let name = file.name().to_owned();
            let Some(class_name) = name.strip_suffix(".class") else {
                continue;
            };
            if class_name.is_empty() {
                continue;
            }
            let mut bytes = Vec::new();
            std::io::Read::read_to_end(&mut file, &mut bytes).expect("read class bytes");
            classes.push((class_name.to_owned(), bytes));
        }
        classes
    }

    #[test]
    fn jar_classes_stay_pending_until_first_access() {
        let mut vm = Vm::new();
        let count = vm.load_jar(include_bytes!("../../tests/test.jar")).expect("load_jar failed");
        assert!(count > 0, "expected at least one class in test JAR");
        assert!(matches!(lazy_class(&vm, "JarTestEntry"), Some(LazyClass::PendingJarEntry(_))));

        parse_system_class(&mut vm, "JarTestEntry");

        assert!(matches!(lazy_class(&vm, "JarTestEntry"), Some(LazyClass::Ready(_))));
    }

    #[test]
    fn misnamed_jar_class_uses_entry_path_and_fails_on_parse() {
        let mut vm = Vm::new();
        let count = vm.load_jar(&build_misnamed_jar()).expect("load_jar failed");
        assert_eq!(count, 1, "expected one class in misnamed jar");
        assert!(matches!(lazy_class(&vm, "wrong/Path"), Some(LazyClass::PendingJarEntry(_))));
        assert!(vm.class("JarTestEntry").unwrap().is_none(), "must not recover by internal name");

        parse_system_class(&mut vm, "wrong/Path");

        match lazy_class(&vm, "wrong/Path") {
            Some(LazyClass::ParseError(err)) => {
                assert!(err.contains("Class name mismatch"), "unexpected error: {err}");
                assert!(err.contains("wrong/Path"), "unexpected error: {err}");
                assert!(err.contains("JarTestEntry"), "unexpected error: {err}");
            }
            _ => panic!("expected ParseError for misnamed JAR entry"),
        }
    }

    #[test]
    fn missing_packaged_lookup_leaves_pending_jar_entries_untouched() {
        let class_names: Vec<String> = class_entries_in_test_jar()
            .into_iter()
            .map(|(name, _)| name)
            .collect();
        let mut vm = Vm::new();
        vm.load_jar(include_bytes!("../../tests/test.jar")).expect("load test jar");

        for class_name in &class_names {
            assert!(
                matches!(lazy_class(&vm, class_name), Some(LazyClass::PendingJarEntry(_))),
                "expected pending jar entry before miss: {class_name}"
            );
        }

        vm.load_system_class("missing/Type").expect("a missing class is no error");

        for class_name in &class_names {
            assert!(
                matches!(lazy_class(&vm, class_name), Some(LazyClass::PendingJarEntry(_))),
                "packaged miss must not parse or rewrite pending entry: {class_name}"
            );
        }
        assert!(vm.class("missing/Type").unwrap().is_none(), "missing class must remain unresolved");
    }

}

/// A class entry in the VM's class registry.
///
/// `PendingBytes` and `PendingJarEntry` are promoted to `Ready` on first access,
/// implementing standard ClassLoader lazy-loading semantics for both flat bundles
/// and JAR-backed classes.
#[derive(Debug, Clone)]
pub(in crate::interpreter) struct JarEntryRef {
    pub jar_id: usize,
    pub entry_index: usize,
    pub entry_name: String,
}

pub(in crate::interpreter) enum LazyClass {
    /// Raw bytes not yet parsed.
    PendingBytes(Vec<u8>),
    /// JAR entry that should be decompressed only when first accessed.
    PendingJarEntry(JarEntryRef),
    /// Fully parsed class file, shared so that code holding it may still
    /// borrow the VM mutably, as reflection does to make objects from it.
    Ready(Rc<ClassFile>),
    /// Bytes were present but could not be parsed (malformed class).
    /// The entry is preserved so callers can distinguish "never registered"
    /// from "registered but broken", and to avoid repeated parse attempts.
    /// The inner `String` holds the original parse error message.
    ParseError(String),
}

mod annotations;
mod bytecode;
mod call_site;
pub(crate) mod class_identity;
pub(crate) mod cp_cache;
mod descriptors;
mod dispatch;
mod frame;
mod invoke;
mod lambda;
mod method;
pub(crate) mod launcher;
mod native_static;
mod native_virtual;
mod object_methods;
mod reflection;
mod string_concat;
mod switch;
pub(crate) mod trampoline;


#[cfg(target_arch = "wasm32")]
#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = console, js_name = log)]
    fn console_log(s: &str);
    #[wasm_bindgen(js_namespace = console, js_name = error)]
    fn console_error(s: &str);
}

// ---------------------------------------------------------------------------
// Thread types
// ---------------------------------------------------------------------------

pub type ThreadId = u64;

/// Process-style stdio handling exposed by the launcher layer.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum StdioMode {
    Pipe,
    Ignore,
    Inherit,
}

impl StdioMode {
    pub fn from_spec(spec: &str) -> Result<Self, String> {
        match spec {
            "pipe" => Ok(Self::Pipe),
            "ignore" => Ok(Self::Ignore),
            "inherit" => Ok(Self::Inherit),
            _ => Err(format!("Unsupported stdio mode: {spec}")),
        }
    }
}

/// The initialization state of a class (JVMS §5.5); a class not yet
/// initialized has none.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ClassInit {
    /// Its `<clinit>` (or a supertype's) is running on the current thread.
    InProgress,
    Done,
    /// Initialization failed; the class is erroneous.
    Failed,
}

/// The run-time state of one class: whether it has been initialized and
/// the values of its static fields. Both belong to the class identity, so
/// two classes of the same name under different loaders never share them.
#[derive(Default)]
struct ClassRuntimeState {
    init: Option<ClassInit>,
    static_fields: HashMap<String, JValue>,
    /// How many instance fields the class and its superclasses declare,
    /// counted at the first instantiation: a new object's field map is
    /// allocated with room for them.
    instance_field_count: Option<usize>,
}

/// The direct supertypes of a class, resolved when the class was loaded
/// (JVMS 5.3.5): a class that has a ClassId has them, or failed to load.
#[derive(Default)]
struct ClassLinks {
    superclass: Option<ClassId>,
    interfaces: Rc<[ClassId]>,
}

/// The execution state of a green thread.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
#[allow(dead_code)]
pub(crate) enum ThreadState {
    /// Ready to run (or currently running).
    Runnable,
    /// Blocked waiting to acquire an object monitor.
    WaitingOnMonitor(usize),
    /// Waiting on Object.wait() condition.
    WaitingOnCondition(usize),
    /// Waiting for another thread to terminate (Thread.join).
    Joining(ThreadId),
    /// Sleeping (Thread.sleep).
    Sleeping,
    /// Yielded — Thread.yield() requested a voluntary context switch.
    /// The scheduler sets this back to Runnable after switching.
    Yielded,
    /// Terminated — run() method returned or threw.
    Terminated,
}

/// A reentrant object monitor (JVMS §5.4.2.1).
///
/// Each Java object has an associated monitor. A thread can lock the monitor
/// multiple times (reentrant); the monitor is released only when the count
/// drops to zero.
#[allow(dead_code)]
pub(crate) struct Monitor {
    /// The thread that currently owns this monitor, or `None` if unlocked.
    pub owner: Option<ThreadId>,
    /// Reentrant lock count (0 when unlocked).
    pub count: usize,
    /// Threads blocked on `monitorenter` waiting to acquire this monitor.
    pub entry_queue: VecDeque<ThreadId>,
    /// Threads blocked on `Object.wait()`.
    pub wait_queue: VecDeque<ThreadId>,
}

/// Per-thread execution context.
#[allow(dead_code)]
pub(crate) struct ThreadContext {
    pub id: ThreadId,
    pub state: ThreadState,
    /// Pending exception object — set by athrow, consumed by exception handler.
    pub pending_exception: Option<JRef>,
    /// Pending frame to be pushed by the trampoline after an invoke opcode.
    pub pending_frame: Option<trampoline::FrameInfo>,
    /// The thread's own call stack (for green thread scheduling).
    pub call_stack: Vec<trampoline::FrameInfo>,
    /// The java.lang.Thread object associated with this thread.
    pub thread_object: Option<JRef>,
    /// Number of instructions executed in the current time slice.
    pub instruction_count: usize,
    /// Saved monitor reentrant count for Object.wait() — restored after notify.
    pub saved_monitor_count: usize,
}

impl ThreadContext {
    fn new(id: ThreadId) -> Self {
        ThreadContext {
            id,
            state: ThreadState::Runnable,
            pending_exception: None,
            pending_frame: None,
            call_stack: Vec::new(),
            thread_object: None,
            instruction_count: 0,
            saved_monitor_count: 0,
        }
    }
}

/// Round-robin scheduler managing all green threads.
#[allow(dead_code)]
pub(crate) struct Scheduler {
    threads: Vec<ThreadContext>,
    current_thread_idx: usize,
    next_thread_id: ThreadId,
}

/// Maximum instructions per thread before yielding to the next runnable thread.
const TIME_SLICE: usize = 1000;

impl Scheduler {
    pub(in crate::interpreter) fn new() -> Self {
        let main_thread = ThreadContext::new(0);
        Scheduler {
            threads: vec![main_thread],
            current_thread_idx: 0,
            next_thread_id: 1,
        }
    }

    /// Get a mutable reference to the currently running thread.
    #[inline]
    pub fn current_thread_mut(&mut self) -> &mut ThreadContext {
        &mut self.threads[self.current_thread_idx]
    }

    /// Get an immutable reference to the currently running thread.
    #[inline]
    pub fn current_thread(&self) -> &ThreadContext {
        &self.threads[self.current_thread_idx]
    }

    /// Spawn a new green thread and return its ID.
    pub fn spawn(&mut self, thread_object: Option<JRef>) -> ThreadId {
        let id = self.next_thread_id;
        self.next_thread_id += 1;
        let mut ctx = ThreadContext::new(id);
        ctx.thread_object = thread_object;
        self.threads.push(ctx);
        id
    }

    /// Get a mutable reference to a thread by ID.
    pub fn thread_mut(&mut self, id: ThreadId) -> Option<&mut ThreadContext> {
        self.threads.iter_mut().find(|t| t.id == id)
    }

    /// Get an immutable reference to a thread by ID.
    pub fn thread(&self, id: ThreadId) -> Option<&ThreadContext> {
        self.threads.iter().find(|t| t.id == id)
    }

    /// Returns true if all threads are terminated.
    pub fn all_terminated(&self) -> bool {
        self.threads.iter().all(|t| t.state == ThreadState::Terminated)
    }

    /// Returns true if only the main thread (id=0) is alive.
    pub fn only_main_alive(&self) -> bool {
        self.threads.iter().all(|t| t.id == 0 || t.state == ThreadState::Terminated)
    }

    /// Advance to the next runnable thread (round-robin).
    /// Returns true if a runnable thread was found.
    pub fn advance(&mut self) -> bool {
        let n = self.threads.len();
        for i in 1..=n {
            let idx = (self.current_thread_idx + i) % n;
            if self.threads[idx].state == ThreadState::Runnable {
                self.current_thread_idx = idx;
                return true;
            }
        }
        false
    }

    /// Check if any Joining threads should be woken because their target terminated.
    pub fn wake_joiners(&mut self) {
        // Collect terminated thread IDs into a HashSet for O(1) lookup.
        let terminated: HashSet<ThreadId> = self.threads.iter()
            .filter(|t| t.state == ThreadState::Terminated)
            .map(|t| t.id)
            .collect();
        // Wake any thread that was Joining on a terminated thread.
        for t in &mut self.threads {
            if let ThreadState::Joining(target_id) = t.state {
                if terminated.contains(&target_id) {
                    t.state = ThreadState::Runnable;
                }
            }
        }
    }

    /// Return the number of runnable threads.
    pub fn runnable_count(&self) -> usize {
        self.threads.iter().filter(|t| t.state == ThreadState::Runnable).count()
    }

    /// Return the total number of threads.
    pub fn thread_count(&self) -> usize {
        self.threads.len()
    }

    /// Reset the current thread index to the main thread (id=0, idx=0).
    pub fn reset_to_main(&mut self) {
        self.current_thread_idx = 0;
    }

    /// Find the thread ID associated with a java.lang.Thread object (by pointer identity).
    pub fn find_thread_id_by_object(&self, thread_obj: &JRef) -> Option<ThreadId> {
        let target_ptr = Rc::as_ptr(thread_obj) as usize;
        self.threads.iter().find_map(|t| {
            if let Some(ref obj) = t.thread_object {
                if Rc::as_ptr(obj) as usize == target_ptr {
                    return Some(t.id);
                }
            }
            None
        })
    }

    /// Return a summary of non-terminated thread states (for error diagnostics).
    pub fn alive_thread_summary(&self) -> String {
        self.threads.iter()
            .filter(|t| t.state != ThreadState::Terminated)
            .map(|t| format!("thread {}={:?}", t.id, t.state))
            .collect::<Vec<_>>()
            .join(", ")
    }
}

// ---------------------------------------------------------------------------
// VM state
// ---------------------------------------------------------------------------

/// The central virtual machine that holds loaded classes and drives execution.
pub struct Vm {
    /// The class file of each class or interface, by identity. Entries start
    /// as `LazyClass::PendingBytes`/`PendingJarEntry` and become
    /// `LazyClass::Ready` when the class is loaded.
    pub(in crate::interpreter) classes_by_id: FxHashMap<ClassId, LazyClass>,
    /// The methods each class declares, built on first lookup.
    method_tables: FxHashMap<ClassId, Rc<[Rc<Method>]>>,
    /// Positive method lookup results keyed by loader-scoped class identity.
    method_lookup_cache: MethodLookupCache,
    /// The method selected (JVMS 5.4.6) for a receiver class and a resolved
    /// method, by the resolved method's identity. Each entry holds the
    /// resolved method too, so its address names no other method while the
    /// entry exists.
    selections: FxHashMap<(ClassId, *const Method), Selection>,
    /// Every superclass and superinterface of a class, built on its first
    /// subtype check.
    supertypes: FxHashMap<ClassId, Rc<FxHashSet<ClassId>>>,
    /// The direct supertypes of each loaded class.
    class_links: FxHashMap<ClassId, Rc<ClassLinks>>,
    /// Classes whose supertypes are being loaded, to detect a class that is
    /// its own supertype (ClassCircularityError).
    linking: FxHashSet<ClassId>,
    /// Number of times a class whose bytes were replaced could not be linked
    /// again. A lookup that saw such a failure is not cached.
    /// How many classes call sites have spun, for their display names.
    pub(in crate::interpreter) spun_classes: u64,
    /// Loader-owned class identity records for defining and initiating loaders.
    class_identities: ClassIdentityRegistry,
    /// Java ClassLoader object identity to VM LoaderId side table.
    classloader_ids: FxHashMap<usize, LoaderId>,
    /// VM LoaderId to Java ClassLoader object side table for Java-visible mirrors.
    classloader_objects: FxHashMap<LoaderId, JRef>,
    /// Next dynamically assigned LoaderId. Built-in ids occupy 0 and 1.
    next_loader_id: u64,
    /// Interned strings cache keyed by UTF-16 content.
    pub(in crate::interpreter) string_pool: FxHashMap<JavaStringValue, JRef>,
    /// Initialization state and static fields of each class (JVMS §5.5).
    class_runtime: FxHashMap<ClassId, ClassRuntimeState>,
    /// Canonical Class objects keyed by loader-scoped class identity.
    pub(in crate::interpreter) class_pool: FxHashMap<ClassId, JRef>,
    /// The class each mirror in `class_pool` stands for, keyed by the
    /// mirror's address; `class_pool` keeps every mirror alive.
    class_ids_by_mirror: FxHashMap<usize, ClassId>,
    /// Buffered `System.out.print` content until newline/println.
    pub(in crate::interpreter) stdout_buffer: String,
    /// Buffered `System.err.print` content until newline/println.
    pub(in crate::interpreter) stderr_buffer: String,
    /// Process stdin mode.
    pub(in crate::interpreter) stdin_mode: StdioMode,
    /// Process stdout mode.
    pub(in crate::interpreter) stdout_mode: StdioMode,
    /// Process stderr mode.
    pub(in crate::interpreter) stderr_mode: StdioMode,
    /// Pending bytes for `System.out` when stdout is piped.
    pub(in crate::interpreter) stdout_chunks: VecDeque<Vec<u8>>,
    /// Pending bytes for `System.err` when stderr is piped.
    pub(in crate::interpreter) stderr_chunks: VecDeque<Vec<u8>>,
    /// Buffered bytes supplied to the process stdin pipe.
    pub(in crate::interpreter) stdin_bytes: VecDeque<u8>,
    /// Whether the process stdin pipe has reached EOF.
    pub(in crate::interpreter) stdin_closed: bool,
    /// Cached `System.in` object for host-side wakeups.
    pub(in crate::interpreter) system_stdin: Option<JRef>,
    /// Singleton system ClassLoader instance (created on first access).
    pub(in crate::interpreter) system_classloader: Option<JRef>,
    /// Green thread scheduler.
    pub(in crate::interpreter) scheduler: Scheduler,
    /// Object monitors keyed by object identity (Rc pointer address).
    monitors: FxHashMap<usize, Monitor>,
    /// Parsed ZIP archives kept alive so lazy entry reads do not re-scan the central directory.
    jar_archives: Vec<OwnedJarArchive>,
    /// The class path of each built-in class loader: the JARs loaded for it,
    /// as indices into `jar_archives`, in the order they were loaded. A
    /// loader's resources are the entries of these JARs.
    class_paths: FxHashMap<LoaderId, Vec<usize>>,
    /// Last, so that it runs once every other field has let go of its objects:
    /// frees the cycles among them as the VM is dropped.
    _cycles: crate::heap::CollectOnDrop,
}

/// The built-in class loader a `resource:` URL names
/// (`sun.net.www.protocol.resource.Handler`): `boot` for the bootstrap
/// loader, `app` for the system (application) loader.
pub(in crate::interpreter) fn builtin_loader_named(name: &str) -> Option<LoaderId> {
    match name {
        "boot" => Some(LoaderId::BOOTSTRAP),
        "app" => Some(LoaderId::SYSTEM),
        _ => None,
    }
}

/// A method selection: the resolved method, then the method selected for it.
type Selection = (Rc<Method>, Rc<Method>);

/// The time a JAR entry was last modified, in milliseconds since the epoch,
/// as `ZipEntry.getTime` gives it: the modification time of its extended
/// timestamp field (`extended`, in seconds) if it has one, else its MS-DOS
/// date and time, which `ZipEntry` reads in the default time zone, UTC in
/// this VM. 0 when the entry has neither.
fn jar_entry_time(extended: Option<u32>, dos: Option<zip::DateTime>) -> i64 {
    if let Some(seconds) = extended {
        return i64::from(seconds) * 1000;
    }
    let Some(time) = dos else {
        return 0;
    };
    // Days from 1970-01-01 to the date in the proleptic Gregorian calendar
    // (the days_from_civil algorithm of Howard Hinnant).
    let (month, day) = (i64::from(time.month()), i64::from(time.day()));
    let year = i64::from(time.year()) - i64::from(month <= 2);
    let era = year.div_euclid(400);
    let year_of_era = year - era * 400;
    let day_of_year = (153 * (month + if month > 2 { -3 } else { 9 }) + 2) / 5 + day - 1;
    let day_of_era = year_of_era * 365 + year_of_era / 4 - year_of_era / 100 + day_of_year;
    let days = era * 146_097 + day_of_era - 719_468;
    let seconds = i64::from(time.hour()) * 3600 + i64::from(time.minute()) * 60 + i64::from(time.second());
    (days * 86_400 + seconds) * 1000
}

impl Vm {
    /// Create an empty VM with a main thread.
    pub fn new() -> Self {
        Vm {
            classes_by_id: FxHashMap::default(),
            method_tables: FxHashMap::default(),
            method_lookup_cache: FxHashMap::default(),
            selections: FxHashMap::default(),
            supertypes: FxHashMap::default(),
            class_links: FxHashMap::default(),
            linking: FxHashSet::default(),
            spun_classes: 0,
            class_identities: ClassIdentityRegistry::new(),
            classloader_ids: FxHashMap::default(),
            classloader_objects: FxHashMap::default(),
            next_loader_id: 2,
            string_pool: FxHashMap::default(),
            class_runtime: FxHashMap::default(),
            class_pool: FxHashMap::default(),
            class_ids_by_mirror: FxHashMap::default(),
            stdout_buffer: String::new(),
            stderr_buffer: String::new(),
            stdin_mode: StdioMode::Pipe,
            stdout_mode: StdioMode::Inherit,
            stderr_mode: StdioMode::Inherit,
            stdout_chunks: VecDeque::new(),
            stderr_chunks: VecDeque::new(),
            stdin_bytes: VecDeque::new(),
            stdin_closed: false,
            system_stdin: None,
            system_classloader: None,
            scheduler: Scheduler::new(),
            monitors: FxHashMap::default(),
            jar_archives: Vec::new(),
            class_paths: FxHashMap::default(),
            _cycles: crate::heap::CollectOnDrop,
        }
    }

    fn read_jar_entry(&mut self, entry: &JarEntryRef) -> Result<Vec<u8>, String> {
        let archive = self.jar_archives.get_mut(entry.jar_id)
            .ok_or_else(|| format!("Missing JAR backing store for {}", entry.entry_name))?;
        let mut file = archive.by_index(entry.entry_index)
            .map_err(|e| format!("ZIP entry error for {}: {e}", entry.entry_name))?;
        if file.name() != entry.entry_name {
            return Err(format!(
                "ZIP entry mismatch at index {}: expected {}, found {}",
                entry.entry_index,
                entry.entry_name,
                file.name()
            ));
        }
        let mut buf = Vec::with_capacity(file.size() as usize);
        std::io::Read::read_to_end(&mut file, &mut buf)
            .map_err(|e| format!("Read error for {}: {e}", entry.entry_name))?;
        Ok(buf)
    }

    /// Get the object identity key for monitor operations.
    ///
    /// Uses the `Rc` pointer address as a stable identity. This is safe as long
    /// as the `Rc` is alive — which is guaranteed because the caller holds a
    /// reference. In Phase 4+, we may switch to a per-object unique ID to avoid
    /// address reuse after deallocation.
    fn object_id(obj: &JRef) -> usize {
        Rc::as_ptr(obj) as *const () as usize
    }

    /// Acquire the monitor for the given object (monitorenter).
    /// In a single-threaded context, this always succeeds immediately.
    /// With multiple threads, the current thread may block.
    pub(in crate::interpreter) fn monitor_enter(&mut self, obj: &JRef) {
        let id = Self::object_id(obj);
        let thread_id = self.scheduler.current_thread().id;
        let monitor = self.monitors.entry(id).or_insert(Monitor {
            owner: None,
            count: 0,
            entry_queue: VecDeque::new(),
            wait_queue: VecDeque::new(),
        });
        match monitor.owner {
            None => {
                // Unlocked — acquire.
                monitor.owner = Some(thread_id);
                monitor.count = 1;
            }
            Some(owner) if owner == thread_id => {
                // Reentrant — increment count.
                monitor.count += 1;
            }
            Some(_) => {
                // Owned by another thread — block until released.
                monitor.entry_queue.push_back(thread_id);
                // Transition current thread to WaitingOnMonitor so the
                // scheduler yields and switches to another thread.
                self.scheduler.current_thread_mut().state = ThreadState::WaitingOnMonitor(id);
            }
        }
    }

    /// Release the monitor for the given object (monitorexit).
    /// Returns Err if the current thread does not own the monitor.
    pub(in crate::interpreter) fn monitor_exit(&mut self, obj: &JRef) -> Result<(), String> {
        let id = Self::object_id(obj);
        let thread_id = self.scheduler.current_thread().id;
        let mut remove_monitor = false;
        let mut wake_thread: Option<ThreadId> = None;
        {
            let monitor = match self.monitors.get_mut(&id) {
                Some(m) => m,
                None => return Err("java/lang/IllegalMonitorStateException: monitor not entered".to_owned()),
            };
            if monitor.owner != Some(thread_id) {
                return Err("java/lang/IllegalMonitorStateException: current thread is not owner".to_owned());
            }
            monitor.count -= 1;
            if monitor.count == 0 {
                let has_waiters = !monitor.entry_queue.is_empty() || !monitor.wait_queue.is_empty();
                if !has_waiters {
                    monitor.owner = None;
                    // Fully unlocked with no waiters — remove to avoid unbounded growth
                    // and stale monitor state from address reuse.
                    remove_monitor = true;
                } else if let Some(waiting_id) = monitor.entry_queue.pop_front() {
                    // Transfer ownership directly to the next waiter.
                    monitor.owner = Some(waiting_id);
                    // Default count = 1 for normal monitorenter waiters.
                    // Overridden below for wait()-woken threads.
                    monitor.count = 1;
                    wake_thread = Some(waiting_id);
                } else {
                    monitor.owner = None;
                }
            }
        }
        if remove_monitor {
            self.monitors.remove(&id);
        }
        // Set the woken thread to Runnable (outside the monitor borrow).
        if let Some(wid) = wake_thread {
            // Check if the woken thread needs saved_monitor_count restored.
            let restore_count = self.scheduler.thread(wid).and_then(|t| {
                if matches!(t.state, ThreadState::WaitingOnCondition(_)) && t.saved_monitor_count > 0 {
                    Some(t.saved_monitor_count)
                } else {
                    None
                }
            });
            if let Some(count) = restore_count {
                if let Some(m) = self.monitors.get_mut(&id) {
                    m.count = count;
                }
                if let Some(t) = self.scheduler.thread_mut(wid) {
                    t.saved_monitor_count = 0;
                }
            }
            if let Some(t) = self.scheduler.thread_mut(wid) {
                t.state = ThreadState::Runnable;
            }
        }
        Ok(())
    }

    /// Object.wait() — release monitor, add to wait_queue, block.
    ///
    /// JVMS semantics: the current thread must own the monitor. The reentrant
    /// count is saved, the monitor is fully released, and the thread is added
    /// to the wait_queue. After notify, the thread re-enters the entry_queue
    /// and must re-acquire the monitor before resuming.
    pub(in crate::interpreter) fn monitor_wait(&mut self, obj: &JRef) -> Result<(), String> {
        let id = Self::object_id(obj);
        let thread_id = self.scheduler.current_thread().id;

        let saved_count = {
            let monitor = match self.monitors.get_mut(&id) {
                Some(m) => m,
                None => return Err("java/lang/IllegalMonitorStateException: object not locked".to_owned()),
            };
            if monitor.owner != Some(thread_id) {
                return Err("java/lang/IllegalMonitorStateException: current thread is not owner".to_owned());
            }
            // Save reentrant count and fully release.
            let saved = monitor.count;
            monitor.count = 0;
            monitor.owner = None;
            monitor.wait_queue.push_back(thread_id);

            // If there are threads blocked on entry, transfer ownership to the first one.
            // If the waiter was previously wait()-woken, restore its saved reentrant count.
            if let Some(waiting_id) = monitor.entry_queue.pop_front() {
                if let Some(t) = self.scheduler.thread_mut(waiting_id) {
                    if let ThreadState::WaitingOnCondition(wait_obj_id) = t.state {
                        if wait_obj_id == id && t.saved_monitor_count > 0 {
                            monitor.count = t.saved_monitor_count;
                            t.saved_monitor_count = 0;
                        } else {
                            monitor.count = 1;
                        }
                    } else {
                        monitor.count = 1;
                    }
                    monitor.owner = Some(waiting_id);
                    t.state = ThreadState::Runnable;
                }
            }

            saved
        };

        // Save the reentrant count and block the current thread.
        let current = self.scheduler.current_thread_mut();
        current.saved_monitor_count = saved_count;
        current.state = ThreadState::WaitingOnCondition(id);
        Ok(())
    }

    /// Object.notify() — move one thread from wait_queue to entry_queue.
    pub(in crate::interpreter) fn monitor_notify(&mut self, obj: &JRef) -> Result<(), String> {
        let id = Self::object_id(obj);
        let thread_id = self.scheduler.current_thread().id;

        let monitor = match self.monitors.get_mut(&id) {
            Some(m) => m,
            None => return Err("java/lang/IllegalMonitorStateException: object not locked".to_owned()),
        };
        if monitor.owner != Some(thread_id) {
            return Err("java/lang/IllegalMonitorStateException: current thread is not owner".to_owned());
        }
        // Move one waiter from wait_queue to entry_queue.
        if let Some(waiter_id) = monitor.wait_queue.pop_front() {
            monitor.entry_queue.push_back(waiter_id);
        }
        Ok(())
    }

    /// Object.notifyAll() — move all threads from wait_queue to entry_queue.
    pub(in crate::interpreter) fn monitor_notify_all(&mut self, obj: &JRef) -> Result<(), String> {
        let id = Self::object_id(obj);
        let thread_id = self.scheduler.current_thread().id;

        let monitor = match self.monitors.get_mut(&id) {
            Some(m) => m,
            None => return Err("java/lang/IllegalMonitorStateException: object not locked".to_owned()),
        };
        if monitor.owner != Some(thread_id) {
            return Err("java/lang/IllegalMonitorStateException: current thread is not owner".to_owned());
        }
        // Move all waiters to entry_queue.
        while let Some(waiter_id) = monitor.wait_queue.pop_front() {
            monitor.entry_queue.push_back(waiter_id);
        }
        Ok(())
    }

    /// Host-side notifyAll for process pipes.
    ///
    /// Unlike `Object.notifyAll()`, this has no Java monitor ownership check.
    /// It exists so the host can wake `System.in` readers after appending bytes
    /// or closing stdin.
    pub(in crate::interpreter) fn host_notify_all(&mut self, obj: &JRef) {
        let id = Self::object_id(obj);
        let mut wake_thread: Option<ThreadId> = None;
        if let Some(monitor) = self.monitors.get_mut(&id) {
            while let Some(waiter_id) = monitor.wait_queue.pop_front() {
                monitor.entry_queue.push_back(waiter_id);
            }
            if monitor.owner.is_none() {
                if let Some(waiting_id) = monitor.entry_queue.pop_front() {
                    monitor.owner = Some(waiting_id);
                    let restore_count = self.scheduler.thread(waiting_id).and_then(|t| match t.state {
                        ThreadState::WaitingOnCondition(wait_obj_id)
                            if wait_obj_id == id && t.saved_monitor_count > 0 =>
                        {
                            Some(t.saved_monitor_count)
                        }
                        _ => None,
                    });
                    monitor.count = restore_count.unwrap_or(1);
                    wake_thread = Some(waiting_id);
                }
            }
        }
        if let Some(wid) = wake_thread {
            if let Some(t) = self.scheduler.thread_mut(wid) {
                t.saved_monitor_count = 0;
                t.state = ThreadState::Runnable;
            }
        }
    }

    /// Initialize the inherited Throwable state for VM-created exceptions.
    ///
    /// These exceptions are allocated directly by the VM without running Java
    /// constructors, so we must populate the fields that Throwable methods
    /// assume are always initialized.
    pub(in crate::interpreter) fn init_vm_throwable(&mut self, exc: &JRef, detail_message: Option<JRef>) {
        let stack_trace = JObject::new_array("[Ljava/lang/StackTraceElement;", vec![]);
        let mut obj = exc.borrow_mut();
        obj.fields.insert("detailMessage".to_owned(), JValue::Ref(detail_message));
        obj.fields.insert("cause".to_owned(), JValue::Ref(Some(Rc::clone(exc))));
        obj.fields.insert("stackTrace".to_owned(), JValue::Ref(Some(stack_trace)));
        obj.fields.insert("suppressedExceptions".to_owned(), JValue::Ref(None));
    }

    pub(in crate::interpreter) fn new_vm_exception(&mut self, class_name: &str, detail_message: Option<JRef>) -> JRef {
        let exc = JObject::new(class_name);
        self.init_vm_throwable(&exc, detail_message);
        exc
    }

    pub(in crate::interpreter) fn new_vm_exception_message(
        &mut self,
        class_name: &str,
        detail_message: impl Into<String>,
    ) -> JRef {
        let msg = self.intern_string(detail_message);
        self.new_vm_exception(class_name, Some(msg))
    }

    /// Set a pending IllegalMonitorStateException from an error message.
    /// `err_msg` is a monitor operation's error, which names the exception class.
    pub(in crate::interpreter) fn throw_illegal_monitor_state(&mut self, err_msg: &str) {
        let class = "java/lang/IllegalMonitorStateException";
        let detail = err_msg.strip_prefix(class).and_then(|d| d.strip_prefix(": ")).unwrap_or(err_msg);
        let exc = self.new_vm_exception_message(class, detail);
        *self.pending_exception_mut() = Some(exc);
    }

    /// Mutable access to the current thread's pending exception.
    #[inline]
    pub(in crate::interpreter) fn pending_exception_mut(&mut self) -> &mut Option<JRef> {
        &mut self.scheduler.current_thread_mut().pending_exception
    }

    /// Mutable access to the current thread's pending frame.
    #[inline]
    pub(crate) fn pending_frame_mut(&mut self) -> &mut Option<trampoline::FrameInfo> {
        &mut self.scheduler.current_thread_mut().pending_frame
    }

    /// Spawn a new green thread that will execute the `run()` method of the
    /// given java.lang.Thread object. Returns the new thread's ID.
    pub(in crate::interpreter) fn thread_start(&mut self, thread_obj: JRef) -> Result<ThreadId, String> {
        // Reject double-start: check if a ThreadContext already exists for this object.
        if self.find_thread_id_by_object(&thread_obj).is_some() {
            return Err("java/lang/IllegalThreadStateException: thread already started".to_owned());
        }

        // The thread runs Thread.runThread(), which runs run() and handles
        // what the VM handles around it in the JDK.
        let thread = self.core_class_id("java/lang/Thread")?;
        let body = self
            .find_method_owner_by_class_id(thread, "runThread", "()V")
            .ok_or_else(|| "java/lang/NoSuchMethodError: java.lang.Thread.runThread()V".to_owned())?;
        let id = self.scheduler.spawn(Some(Rc::clone(&thread_obj)));
        match self.invoke_method(&body, Some(thread_obj), vec![], false)? {
            method::Invoked::Frame(frame_info) => {
                self.scheduler.thread_mut(id).unwrap().call_stack.push(frame_info);
            }
            method::Invoked::Returned(_) => unreachable!("Thread.runThread() is bytecode"),
        }
        Ok(id)
    }

    /// Block the current thread until the target thread terminates.
    pub(in crate::interpreter) fn thread_join(&mut self, target_id: ThreadId) {
        // If target is already terminated, no-op.
        if let Some(target) = self.scheduler.thread(target_id) {
            if target.state == ThreadState::Terminated {
                return;
            }
        }
        let current = self.scheduler.current_thread_mut();
        current.state = ThreadState::Joining(target_id);
    }

    /// Get the java.lang.Thread object for the current thread.
    pub(in crate::interpreter) fn current_thread_object(&mut self) -> Result<JRef, String> {
        if let Some(ref obj) = self.scheduler.current_thread().thread_object {
            return Ok(Rc::clone(obj));
        }
        self.main_thread_object()
    }

    /// The main thread's java.lang.Thread object, made on first use: the VM
    /// starts the main thread without one. Every other thread is started
    /// from its object. As HotSpot's `create_initial_thread` does, the object
    /// is the main thread's before `Thread(ThreadGroup, String)` constructs
    /// it in the main thread group, so the constructor's parent thread is
    /// itself; then, as `System.initPhase3` does, its context class loader
    /// is set to the system class loader.
    fn main_thread_object(&mut self) -> Result<JRef, String> {
        if let Some(obj) = self.scheduler.thread(0).and_then(|t| t.thread_object.clone()) {
            return Ok(obj);
        }
        let thread_class = self.core_class_id("java/lang/Thread")?;
        let obj = self.instantiate(thread_class)?;
        self.scheduler.thread_mut(0).expect("the main thread exists").thread_object = Some(Rc::clone(&obj));
        let constructed = self.construct_main_thread(thread_class, &obj);
        if constructed.is_err() {
            self.scheduler.thread_mut(0).expect("the main thread exists").thread_object = None;
        }
        constructed.map(|()| obj)
    }

    fn construct_main_thread(&mut self, thread_class: ClassId, obj: &JRef) -> Result<(), String> {
        let group_class = self.core_class_id("java/lang/ThreadGroup")?;
        self.ensure_class_init(group_class)?;
        let main_group = self.static_field(group_class, "MAIN").cloned().unwrap_or(JValue::Ref(None));
        let name = JValue::Ref(Some(self.intern_string("main")));
        let constructor = self
            .declared_method(thread_class, "<init>", "(Ljava/lang/ThreadGroup;Ljava/lang/String;)V")
            .ok_or_else(|| "java/lang/NoSuchMethodError: java.lang.Thread.<init>(ThreadGroup, String)".to_owned())?;
        let invoked = self.invoke_method(&constructor, Some(Rc::clone(obj)), vec![main_group, name], true)?;
        self.complete_invocation(invoked)?;
        let loader = self.system_class_loader()?;
        self.invoke_virtual(
            Rc::clone(obj),
            "java/lang/Thread",
            "setContextClassLoader",
            "(Ljava/lang/ClassLoader;)V",
            vec![JValue::Ref(Some(loader))],
        )?;
        Ok(())
    }

    /// Find the thread ID associated with a java.lang.Thread object.
    pub(in crate::interpreter) fn find_thread_id_by_object(&self, thread_obj: &JRef) -> Option<ThreadId> {
        self.scheduler.find_thread_id_by_object(thread_obj)
    }

    /// The ordinal of the `Thread.State` of a thread.
    pub(in crate::interpreter) fn thread_status(&self, thread_obj: &JRef) -> i32 {
        // Thread.State: NEW, RUNNABLE, BLOCKED, WAITING, TIMED_WAITING, TERMINATED.
        let Some(id) = self.find_thread_id_by_object(thread_obj) else { return 0 };
        match self.scheduler.thread(id).map(|t| t.state) {
            Some(ThreadState::Runnable | ThreadState::Yielded) => 1,
            Some(ThreadState::WaitingOnMonitor(_)) => 2,
            Some(ThreadState::WaitingOnCondition(_) | ThreadState::Joining(_)) => 3,
            Some(ThreadState::Sleeping) => 4,
            Some(ThreadState::Terminated) | None => 5,
        }
    }

    /// The java.lang.Thread objects of the threads that have not terminated.
    pub(in crate::interpreter) fn live_thread_objects(&mut self) -> Result<Vec<JValue>, String> {
        self.main_thread_object()?;
        Ok(self.scheduler
            .threads
            .iter()
            .filter(|t| t.state != ThreadState::Terminated)
            .filter_map(|t| t.thread_object.clone())
            .map(|t| JValue::Ref(Some(t)))
            .collect())
    }

    /// Whether the current thread holds the monitor of `obj`.
    pub(in crate::interpreter) fn holds_lock(&self, obj: &JRef) -> bool {
        let thread_id = self.scheduler.current_thread().id;
        self.monitors.get(&Self::object_id(obj)).is_some_and(|m| m.owner == Some(thread_id))
    }

    /// Check if a thread (identified by its java.lang.Thread object) is alive.
    pub(in crate::interpreter) fn thread_is_alive(&self, thread_obj: &JRef) -> bool {
        if let Some(id) = self.find_thread_id_by_object(thread_obj) {
            self.scheduler.thread(id)
                .map(|t| t.state != ThreadState::Terminated)
                .unwrap_or(false)
        } else {
            false
        }
    }

    pub(crate) fn register_defined_class(
        &mut self,
        defining_loader: LoaderId,
        internal_name: impl Into<String>,
    ) -> ClassId {
        self.class_identities.register_defined_class(defining_loader, internal_name)
    }

    pub(crate) fn try_register_defined_class(
        &mut self,
        defining_loader: LoaderId,
        internal_name: impl Into<String>,
    ) -> Result<ClassId, DefineClassError> {
        self.class_identities
            .try_register_defined_class(defining_loader, internal_name)
    }

    pub(crate) fn record_initiating_loader(
        &mut self,
        initiating_loader: LoaderId,
        lookup_name: impl Into<String>,
        class_id: ClassId,
    ) {
        self.class_identities.record_initiating_loader(initiating_loader, lookup_name, class_id);
    }

    pub(crate) fn class_id_for_defined(
        &self,
        defining_loader: LoaderId,
        internal_name: &str,
    ) -> Option<ClassId> {
        self.class_identities.class_id_for_defined(defining_loader, internal_name)
    }

    pub(crate) fn class_id_for_initiating(
        &self,
        initiating_loader: LoaderId,
        lookup_name: &str,
    ) -> Option<ClassId> {
        self.class_identities.class_id_for_initiating(initiating_loader, lookup_name)
    }

    pub(crate) fn class_record(&self, class_id: ClassId) -> Option<&ClassRecord> {
        self.class_identities.class_record(class_id)
    }

    pub(crate) fn loader_id_for_classloader(&mut self, classloader: &JRef) -> LoaderId {
        let object_id = Self::object_id(classloader);
        if let Some(loader_id) = self.classloader_ids.get(&object_id) {
            return *loader_id;
        }
        let loader_id = LoaderId::new(self.next_loader_id);
        self.next_loader_id += 1;
        self.classloader_ids.insert(object_id, loader_id);
        self.classloader_objects.insert(loader_id, Rc::clone(classloader));
        loader_id
    }

    /// Register a pre-parsed class file with the system loader. A class of
    /// that name that is already parsed is redefined, as JVMTI
    /// `RedefineClasses` redefines a class: only its method bodies may
    /// change, so it keeps its identity, its place in the hierarchy, its
    /// fields and its static state, and every Method object of every other
    /// class (with the call sites it has linked) stays as it is.
    pub fn load_class(&mut self, class_file: ClassFile) -> Result<(), String> {
        let name = class_file.constant_pool.class_name(class_file.this_class).to_owned();
        let class_id = self.register_defined_class(LoaderId::SYSTEM, name);
        if let Some(LazyClass::Ready(old)) = self.classes_by_id.get(&class_id) {
            if let Some(change) = unsupported_redefinition(old, &class_file) {
                let detail = format!("class redefinition failed: attempted to {change}");
                return Err(self.vm_error("java/lang/UnsupportedOperationException", detail));
            }
            self.forget_resolutions_against(class_id);
        }
        self.classes_by_id.insert(class_id, LazyClass::Ready(Rc::new(class_file)));
        Ok(())
    }

    /// Drop what was derived from the bytes of `class_id`, which is being
    /// redefined: its own methods, and the resolutions that may point at
    /// them, which are rebuilt on demand. The hierarchy, field layouts and
    /// other classes' methods do not depend on a method body.
    fn forget_resolutions_against(&mut self, class_id: ClassId) {
        self.method_tables.remove(&class_id);
        self.method_lookup_cache.clear();
        self.selections.clear();
        for class in self.classes_by_id.values() {
            if let LazyClass::Ready(cf) = class {
                cf.constant_pool.cache.borrow_mut().iter_mut().filter(|entry| cp_cache::is_method(entry)).for_each(|entry| *entry = None);
            }
        }
    }

    /// Register class bytes the system (application) class loader defines.
    pub fn load_lazy(&mut self, name: String, bytes: Vec<u8>) {
        self.load_lazy_with_loader(LoaderId::SYSTEM, name, bytes);
    }

    pub(crate) fn load_lazy_with_loader(
        &mut self,
        defining_loader: LoaderId,
        name: String,
        bytes: Vec<u8>,
    ) -> ClassId {
        let class_id = self.register_defined_class(defining_loader, name);
        self.classes_by_id
            .entry(class_id)
            .or_insert_with(|| LazyClass::PendingBytes(bytes));
        class_id
    }

    fn load_lazy_jar_entry(&mut self, defining_loader: LoaderId, name: String, entry: JarEntryRef) {
        let class_id = self.register_defined_class(defining_loader, name);
        self.classes_by_id
            .entry(class_id)
            .or_insert_with(|| LazyClass::PendingJarEntry(entry));
    }

    /// Load classes and resources of the class path from a JAR: the system
    /// (application) class loader defines its classes.
    /// Returns the number of classes loaded.
    pub fn load_jar(&mut self, jar_bytes: &[u8]) -> Result<usize, String> {
        self.load_jar_with_loader(LoaderId::SYSTEM, jar_bytes)
    }

    /// Load the JDK shim, a JAR of the Java SE platform's classes and
    /// resources: the bootstrap class loader defines its classes, whose
    /// `getClassLoader()` is null.
    /// Returns the number of classes loaded.
    pub fn load_boot_jar(&mut self, jar_bytes: &[u8]) -> Result<usize, String> {
        self.load_jar_with_loader(LoaderId::BOOTSTRAP, jar_bytes)
    }

    /// Load classes and resources from a JAR (ZIP) byte array.
    /// `.class` entries are registered lazily from their ZIP entry metadata.
    /// The JAR goes at the end of the class path of `defining_loader`, whose
    /// resources are then its entries too; an entry is decompressed only
    /// when it is read.
    ///
    /// The ZIP entry path is treated as the canonical class name (`pkg/Foo.class` -> `pkg/Foo`).
    /// We intentionally do not scan class bodies to recover mismatched internal names:
    /// such JARs are nonstandard, and keeping that fallback would add decompression and
    /// parsing work to ordinary lazy-loading paths.
    fn load_jar_with_loader(&mut self, defining_loader: LoaderId, jar_bytes: &[u8]) -> Result<usize, String> {
        use std::io::Cursor;
        let reader = Cursor::new(jar_bytes.to_vec());
        let archive = zip::ZipArchive::new(reader)
            .map_err(|e| format!("Invalid JAR/ZIP: {e}"))?;
        let jar_id = self.jar_archives.len();
        let mut class_entries = Vec::new();
        let mut count = 0;
        for i in 0..archive.len() {
            // The name is in the central directory: opening the entry
            // would read its local header and set up a decompressor.
            let name = archive.name_for_index(i)
                .ok_or_else(|| format!("ZIP entry error: no entry {i}"))?
                .to_owned();
            let entry = JarEntryRef { jar_id, entry_index: i, entry_name: name.clone() };
            if let Some(class_name) = name.strip_suffix(".class") {
                if !class_name.is_empty() {
                    class_entries.push((class_name.to_owned(), entry));
                    count += 1;
                }
            }
        }
        self.jar_archives.push(archive);
        self.class_paths.entry(defining_loader).or_default().push(jar_id);
        for (class_name, entry) in class_entries {
            self.load_lazy_jar_entry(defining_loader, class_name, entry);
        }
        Ok(count)
    }

    /// The positions on the class path of the built-in `loader` of the JARs
    /// that hold a resource named `name`, first one first. A name is
    /// looked up as `ZipFile.getEntry` looks it up: a directory entry is
    /// found also by its name without the trailing slash.
    pub fn find_resources(&self, loader: LoaderId, name: &str) -> Vec<usize> {
        let Some(class_path) = self.class_paths.get(&loader) else {
            return Vec::new();
        };
        (0..class_path.len())
            .filter(|&jar| self.resource_entry(loader, jar, name).is_some())
            .collect()
    }

    /// The JAR (an index into `jar_archives`) and the index of the entry of
    /// the resource `name` of the JAR at position `jar` of the class path of
    /// `loader`.
    fn resource_entry(&self, loader: LoaderId, jar: usize, name: &str) -> Option<JarEntryRef> {
        let jar_id = *self.class_paths.get(&loader)?.get(jar)?;
        let archive = &self.jar_archives[jar_id];
        let (entry_index, entry_name) = match archive.index_for_name(name) {
            Some(index) => (index, name.to_owned()),
            None if !name.is_empty() && !name.ends_with('/') => {
                let directory = format!("{name}/");
                (archive.index_for_name(&directory)?, directory)
            }
            None => return None,
        };
        Some(JarEntryRef { jar_id, entry_index, entry_name })
    }

    /// The bytes of the resource `name` of the JAR at position `jar` of the
    /// class path of `loader`, decompressed now: `None` when that JAR holds
    /// no such resource.
    pub fn read_resource(&mut self, loader: LoaderId, jar: usize, name: &str) -> Result<Option<Vec<u8>>, String> {
        match self.resource_entry(loader, jar, name) {
            Some(entry) => self.read_jar_entry(&entry).map(Some),
            None => Ok(None),
        }
    }

    /// The size of the resource `name` of the JAR at position `jar` of the
    /// class path of `loader`, and the time it was last modified in
    /// milliseconds since the epoch, as `ZipEntry.getSize` and
    /// `ZipEntry.getTime` give them: `None` when that JAR holds no such
    /// resource.
    pub fn resource_attributes(&mut self, loader: LoaderId, jar: usize, name: &str) -> Option<(u64, i64)> {
        let entry = self.resource_entry(loader, jar, name)?;
        let file = self.jar_archives[entry.jar_id].by_index_raw(entry.entry_index).ok()?;
        let extended = file.extra_data_fields().find_map(|field| match field {
            zip::extra_fields::ExtraField::ExtendedTimestamp(timestamp) => timestamp.mod_time(),
            _ => None,
        });
        Some((file.size(), jar_entry_time(extended, file.last_modified())))
    }

    /// Parse the class file of `class_id` if it is still pending. A class
    /// file that cannot be parsed, or that names another class than the one
    /// it was registered as, is recorded as a `ParseError`.
    pub(in crate::interpreter) fn ensure_class_ready_by_id(&mut self, class_id: ClassId) {
        if !matches!(
            self.classes_by_id.get(&class_id),
            Some(LazyClass::PendingBytes(_) | LazyClass::PendingJarEntry(_))
        ) {
            return;
        }
        let pending = self.classes_by_id.remove(&class_id);
        let expected_name = self
            .class_record(class_id)
            .map(|record| record.internal_name.clone())
            .unwrap_or_default();
        let parsed = match pending {
            Some(LazyClass::PendingBytes(bytes)) => Ok(bytes),
            Some(LazyClass::PendingJarEntry(entry)) => self.read_jar_entry(&entry),
            _ => unreachable!("checked above"),
        }
        .and_then(|bytes| class_file::parse(&bytes).map_err(|e| e.to_string()))
        .and_then(|cf| {
            let actual_name = cf.constant_pool.class_name(cf.this_class);
            // A class whose internal name disagrees with the name it was
            // registered under (a misplaced JAR entry) is rejected, not
            // recovered: recovering would need a scan of every class.
            if actual_name == expected_name {
                Ok(cf)
            } else {
                Err(format!("Class name mismatch: expected {expected_name}, found {actual_name}"))
            }
        });
        let entry = match parsed {
            Ok(cf) => LazyClass::Ready(Rc::new(cf)),
            Err(e) => LazyClass::ParseError(e),
        };
        self.classes_by_id.insert(class_id, entry);
    }

    pub(in crate::interpreter) fn get_class_by_id(&self, class_id: ClassId) -> Option<&ClassFile> {
        match self.classes_by_id.get(&class_id)? {
            LazyClass::Ready(cf) => Some(cf),
            LazyClass::PendingBytes(_) | LazyClass::PendingJarEntry(_) | LazyClass::ParseError(_) => None,
        }
    }

    pub(in crate::interpreter) fn resolve_class_by_id(&mut self, class_id: ClassId) -> Option<&ClassFile> {
        self.ensure_class_ready_by_id(class_id);
        self.get_class_by_id(class_id)
    }

    /// The class file of `class_id`, parsed if it is not yet, as a handle
    /// that leaves the VM free to borrow mutably while it is read.
    pub(in crate::interpreter) fn class_file(&mut self, class_id: ClassId) -> Option<Rc<ClassFile>> {
        self.ensure_class_ready_by_id(class_id);
        match self.classes_by_id.get(&class_id)? {
            LazyClass::Ready(cf) => Some(Rc::clone(cf)),
            LazyClass::PendingBytes(_) | LazyClass::PendingJarEntry(_) | LazyClass::ParseError(_) => None,
        }
    }

    /// The class file of the class a `Class` object stands for; `None` for a
    /// primitive type or an array class.
    pub(in crate::interpreter) fn class_file_of_mirror(&mut self, mirror: &JRef) -> Option<&ClassFile> {
        let class_id = self.class_id_from_class_object(mirror)?;
        self.resolve_class_by_id(class_id)
    }

    /// Flush buffered PrintStream output (`print` without trailing `println`).
    pub fn flush_printstreams(&mut self) {
        if self.stdout_mode == StdioMode::Inherit && !self.stdout_buffer.is_empty() {
            Self::emit_host_line(false, &self.stdout_buffer);
            self.stdout_buffer.clear();
        }
        if self.stderr_mode == StdioMode::Inherit && !self.stderr_buffer.is_empty() {
            Self::emit_host_line(true, &self.stderr_buffer);
            self.stderr_buffer.clear();
        }
    }

    pub fn set_stdio_modes(&mut self, stdin: StdioMode, stdout: StdioMode, stderr: StdioMode) {
        self.stdin_mode = stdin;
        self.stdout_mode = stdout;
        self.stderr_mode = stderr;
        self.stdin_closed = matches!(stdin, StdioMode::Ignore);
        self.stdin_bytes.clear();
        self.stdout_chunks.clear();
        self.stderr_chunks.clear();
        self.stdout_buffer.clear();
        self.stderr_buffer.clear();
    }

    pub fn write_stdin(&mut self, bytes: &[u8]) {
        if matches!(self.stdin_mode, StdioMode::Ignore) || self.stdin_closed {
            return;
        }
        self.stdin_bytes.extend(bytes.iter().copied());
        if let Some(stdin) = self.system_stdin.clone() {
            self.host_notify_all(&stdin);
        }
    }

    pub fn close_stdin(&mut self) {
        self.stdin_closed = true;
        if let Some(stdin) = self.system_stdin.clone() {
            self.host_notify_all(&stdin);
        }
    }

    pub fn take_stdout(&mut self) -> Vec<u8> {
        let total: usize = self.stdout_chunks.iter().map(|chunk| chunk.len()).sum();
        let mut out = Vec::with_capacity(total);
        while let Some(chunk) = self.stdout_chunks.pop_front() {
            out.extend_from_slice(&chunk);
        }
        out
    }

    pub fn take_stderr(&mut self) -> Vec<u8> {
        let total: usize = self.stderr_chunks.iter().map(|chunk| chunk.len()).sum();
        let mut out = Vec::with_capacity(total);
        while let Some(chunk) = self.stderr_chunks.pop_front() {
            out.extend_from_slice(&chunk);
        }
        out
    }

    pub(in crate::interpreter) fn stdin_read_byte(&mut self) -> i32 {
        if let Some(byte) = self.stdin_bytes.pop_front() {
            return i32::from(byte);
        }
        if self.stdin_closed {
            -1
        } else {
            -2
        }
    }

    pub(in crate::interpreter) fn stdin_available(&self) -> i32 {
        self.stdin_bytes.len().min(i32::MAX as usize) as i32
    }

    pub(in crate::interpreter) fn is_waiting_on_stdin(&self) -> bool {
        let Some(stdin) = &self.system_stdin else {
            return false;
        };
        let stdin_id = Self::object_id(stdin);
        self.scheduler
            .threads
            .iter()
            .any(|t| matches!(t.state, ThreadState::WaitingOnCondition(id) if id == stdin_id))
    }

    /// Intern a Java string (returns same `JRef` for equal UTF-16 content).
    pub fn intern_string(&mut self, s: impl Into<String>) -> JRef {
        self.intern_string_value(JavaStringValue::new(s))
    }

    /// The interned string of the CONSTANT_Utf8 at `index`, which a
    /// CONSTANT_String refers to; it may hold unpaired surrogates.
    pub(crate) fn string_constant(&mut self, cp: &[ConstantPoolEntry], index: u16) -> JRef {
        self.intern_string_value(cp.string_value(index))
    }

    pub fn intern_string_utf16(&mut self, utf16: Vec<u16>) -> JRef {
        self.intern_string_value(JavaStringValue::from_utf16(utf16))
    }

    pub fn intern_string_value(&mut self, value: JavaStringValue) -> JRef {
        use std::collections::hash_map::Entry;
        match self.string_pool.entry(value.clone()) {
            Entry::Occupied(e) => Rc::clone(e.get()),
            Entry::Vacant(e) => {
                let jobj = JObject::new_string_value(value);
                Rc::clone(e.insert(jobj))
            }
        }
    }

    pub fn intern_existing_string_ref(&mut self, string_ref: &JRef) -> Option<JRef> {
        use std::collections::hash_map::Entry;

        let value = string_ref.borrow().as_java_string_value().cloned()?;
        match self.string_pool.entry(value) {
            Entry::Occupied(e) => Some(Rc::clone(e.get())),
            Entry::Vacant(e) => {
                e.insert(Rc::clone(string_ref));
                Some(Rc::clone(string_ref))
            }
        }
    }

    pub(in crate::interpreter) fn format_exception_ref(&self, r: &JRef) -> String {
        fn format_exception_chain(r: &JRef, seen: &mut Vec<usize>, depth: usize) -> String {
            let ptr = Rc::as_ptr(r) as usize;
            if seen.contains(&ptr) {
                return "<cycle>".to_owned();
            }
            seen.push(ptr);

            let (mut s, next) = {
                let b = r.borrow();
                let mut s = format!("Exception: {}", b.class_name);
                if let Some(JValue::Ref(Some(msg_ref))) = b.fields.get("detailMessage") {
                    if let Some(msg) = msg_ref.borrow().java_string_to_string_lossy() {
                        if !msg.is_empty() {
                            s.push_str(": ");
                            s.push_str(&msg);
                        }
                    }
                }
                let next = if depth < 8 {
                    b.fields.get("cause")
                        .and_then(|v| v.as_ref())
                        .filter(|cause| !Rc::ptr_eq(cause, r))
                        .cloned()
                        .or_else(|| {
                            b.fields.get("target")
                                .and_then(|v| v.as_ref())
                                .filter(|target| !Rc::ptr_eq(target, r))
                                .cloned()
                        })
                } else {
                    None
                };
                (s, next)
            };

            if let Some(next_ref) = next {
                s.push_str(" | cause: ");
                s.push_str(&format_exception_chain(&next_ref, seen, depth + 1));
            }
            s
        }

        format_exception_chain(r, &mut Vec::new(), 0)
    }

    pub(in crate::interpreter) fn pending_exception_err(&self) -> Option<String> {
        self.scheduler.current_thread().pending_exception.as_ref().map(|r| self.format_exception_ref(r))
    }

    /// Return (or lazily create) the singleton system ClassLoader instance.
    /// The system class loader, the Java object of `LoaderId::SYSTEM`: JDK
    /// `ClassLoaders.appClassLoader()`, made by running that class's
    /// initialization on first use.
    pub(in crate::interpreter) fn system_class_loader(&mut self) -> Result<JRef, String> {
        if let Some(loader) = &self.system_classloader {
            return Ok(Rc::clone(loader));
        }
        let loaders = self.core_class_id("jdk/internal/loader/ClassLoaders")?;
        let app_loader = self
            .find_method_owner_by_class_id(loaders, "appClassLoader", "()Ljava/lang/ClassLoader;")
            .ok_or_else(|| "java/lang/NoSuchMethodError: jdk.internal.loader.ClassLoaders.appClassLoader()".to_owned())?;
        self.ensure_initialized(&app_loader.class_initialized, app_loader.class_id)?;
        let invoked = self.invoke_method(&app_loader, None, vec![], true)?;
        let Some(loader) = self.complete_invocation(invoked)?.as_ref().cloned() else {
            return Err(self.vm_error("java/lang/InternalError", "no application class loader".to_owned()));
        };
        self.classloader_ids.insert(Self::object_id(&loader), LoaderId::SYSTEM);
        self.classloader_objects.insert(LoaderId::SYSTEM, Rc::clone(&loader));
        self.system_classloader = Some(Rc::clone(&loader));
        Ok(loader)
    }

    /// The Java object of `loader`: null for the bootstrap loader.
    pub(in crate::interpreter) fn class_loader_object(&mut self, loader: LoaderId) -> Result<Option<JRef>, String> {
        match loader {
            LoaderId::BOOTSTRAP => Ok(None),
            LoaderId::SYSTEM => self.system_class_loader().map(Some),
            _ => Ok(self.classloader_objects.get(&loader).cloned()),
        }
    }

    /// Set `pending_exception` to a `NoClassDefFoundError` for `name`.
    /// `name` should be the internal (slash-separated) class name.
    pub(in crate::interpreter) fn throw_no_class_def_found(&mut self, name: &str) {
        let exc = self.new_vm_exception_message("java/lang/NoClassDefFoundError", name.replace('/', "."));
        *self.pending_exception_mut() = Some(exc);
    }

    pub(in crate::interpreter) fn throw_no_such_field_error(&mut self, detail: &str) {
        let exc = self.new_vm_exception_message("java/lang/NoSuchFieldError", detail);
        *self.pending_exception_mut() = Some(exc);
    }

    pub(in crate::interpreter) fn throw_no_such_method_error(&mut self, detail: &str) {
        let exc = self.new_vm_exception_message("java/lang/NoSuchMethodError", detail);
        *self.pending_exception_mut() = Some(exc);
    }

    pub(in crate::interpreter) fn throw_incompatible_class_change_error(&mut self, detail: &str) {
        let exc = self.new_vm_exception_message("java/lang/IncompatibleClassChangeError", detail);
        *self.pending_exception_mut() = Some(exc);
    }

    /// Set `pending_exception` to a new `ClassNotFoundException` for `name`.
    /// `name` should be the runtime (dot-separated) class name.
    pub(in crate::interpreter) fn throw_class_not_found(&mut self, name: &str) {
        let exc = self.new_vm_exception_message("java/lang/ClassNotFoundException", name);
        *self.pending_exception_mut() = Some(exc);
    }

    /// Set `pending_exception` to a `NullPointerException` with an optional detail message.
    pub(in crate::interpreter) fn throw_null_pointer(&mut self, detail: &str) {
        let exc = self.new_vm_exception_message("java/lang/NullPointerException", detail);
        *self.pending_exception_mut() = Some(exc);
    }

    /// Set `pending_exception` to a `ClassFormatError` carrying the parse error message.
    /// Used when a class entry exists as `LazyClass::ParseError` (malformed bytecode).
    pub(in crate::interpreter) fn throw_class_format_error(&mut self, parse_msg: &str) {
        let exc = self.new_vm_exception_message("java/lang/ClassFormatError", parse_msg);
        *self.pending_exception_mut() = Some(exc);
    }

    pub(crate) fn class_object_for_id(&mut self, class_id: ClassId) -> Option<JRef> {
        if let Some(r) = self.class_pool.get(&class_id) {
            return Some(Rc::clone(r));
        }
        let record = self.class_record(class_id)?.clone();
        let internal_name = self.intern_string(record.internal_name);
        let binary_name = self.intern_string(record.binary_name);
        let obj = JObject::new("java/lang/Class");
        {
            let mut obj_ref = obj.borrow_mut();
            obj_ref
                .fields
                .insert("__name_internal".to_owned(), JValue::Ref(Some(internal_name)));
            obj_ref
                .fields
                .insert("__name".to_owned(), JValue::Ref(Some(binary_name)));
        }
        self.class_ids_by_mirror.insert(Self::object_id(&obj), class_id);
        self.class_pool.insert(class_id, Rc::clone(&obj));
        Some(obj)
    }

    pub(crate) fn class_id_from_class_object(&self, class_object: &JRef) -> Option<ClassId> {
        self.class_ids_by_mirror.get(&Self::object_id(class_object)).copied()
    }

    /// The `Class` object of `class_id`.
    pub(in crate::interpreter) fn mirror(&mut self, class_id: ClassId) -> JRef {
        self.class_object_for_id(class_id).expect("every ClassId has a class record")
    }

    /// The class of `obj`. An object the VM made by naming one of the
    /// platform classes (a String, an exception it throws) carries no
    /// ClassId: its class is the one the bootstrap loader finds under that
    /// name, recorded on the object the first time it is asked for. If the
    /// bootstrap loader has no such class, the object has none.
    pub(in crate::interpreter) fn object_class_id(&mut self, obj: &JRef) -> Option<ClassId> {
        if let Some(class_id) = obj.borrow().class_id {
            return Some(class_id);
        }
        let class_name = obj.borrow().class_name.clone();
        let saved = self.pending_exception_mut().take();
        let class_id = self.core_class_id(&class_name);
        *self.pending_exception_mut() = saved;
        let class_id = class_id.ok()?;
        obj.borrow_mut().class_id = Some(class_id);
        Some(class_id)
    }

    /// Resolve the class `internal_name` that `caller_class_id` names (JVMS
    /// 5.4.3.1): a class names itself, and every other class is loaded with
    /// the caller's defining loader as the initiating loader.
    pub(crate) fn resolve_symbolic_class(
        &mut self,
        caller_class_id: ClassId,
        cp: &ConstantPool,
        idx: u16,
    ) -> Result<ClassId, String> {
        let resolved = self.resolve_cached(&cp.cache, idx, |vm| {
            vm.resolve_symbolic_class_name(caller_class_id, cp.class_name(idx)).map(Resolved::Class)
        })?;
        let Resolved::Class(class_id) = resolved else { unreachable!("a Class entry resolves to a class") };
        Ok(class_id)
    }

    pub(crate) fn resolve_symbolic_class_name(
        &mut self,
        caller_class_id: ClassId,
        internal_name: &str,
    ) -> Result<ClassId, String> {
        let record = self
            .class_record(caller_class_id)
            .ok_or_else(|| "java/lang/NoClassDefFoundError: invalid resolving class".to_owned())?;
        // A hidden class is found by no loader, so its references to itself
        // are resolved here. Every other class is found through its loader,
        // which is how a class that names itself as a supertype fails.
        if record.internal_name == internal_name && self.class_identities.is_hidden(caller_class_id) {
            return Ok(caller_class_id);
        }
        let initiating_loader = record.defining_loader;
        match self.load_class_initiated_by(initiating_loader, internal_name)? {
            Some(class_id) => Ok(class_id),
            None => Err(self.no_class_def_found(internal_name)),
        }
    }

    /// The error of resolving a class that its loader does not find, as
    /// HotSpot reports it: a `NoClassDefFoundError` naming the class by its
    /// internal name, caused by the loader's `ClassNotFoundException`.
    pub(in crate::interpreter) fn no_class_def_found(&mut self, internal_name: &str) -> String {
        let cause = self.new_vm_exception_message("java/lang/ClassNotFoundException", internal_name.replace('/', "."));
        let error = self.new_vm_exception_message("java/lang/NoClassDefFoundError", internal_name.to_owned());
        error.borrow_mut().fields.insert("cause".to_owned(), JValue::Ref(Some(cause)));
        *self.pending_exception_mut() = Some(error);
        format!("java/lang/NoClassDefFoundError: {internal_name}")
    }

    /// The class of a field descriptor (`I`, `Ljava/lang/String;`, `[J`, or
    /// `V` for a return type), named from the class `context`.
    pub(in crate::interpreter) fn resolve_descriptor_class(
        &mut self,
        context: ClassId,
        descriptor: &str,
    ) -> Result<ClassId, String> {
        match descriptor.as_bytes().first() {
            Some(b'L') => {
                let name = descriptor
                    .strip_prefix('L')
                    .and_then(|d| d.strip_suffix(';'))
                    .ok_or_else(|| format!("java/lang/ClassFormatError: bad descriptor {descriptor}"))?;
                self.resolve_symbolic_class_name(context, name)
            }
            Some(b'[') => self.resolve_symbolic_class_name(context, descriptor),
            _ => descriptor
                .chars()
                .next()
                .filter(|_| descriptor.len() == 1)
                .and_then(class_identity::primitive_name)
                .map(|name| self.primitive_class(name))
                .ok_or_else(|| format!("java/lang/ClassFormatError: bad descriptor {descriptor}")),
        }
    }

    /// Load the class `internal_name` with `initiating_loader` (JVMS 5.3): a
    /// class loader object is asked through its `loadClass`, the VM's own
    /// loaders find the classes defined to them, and an array class is made
    /// from its component type (JVMS 5.3.3). `None` when no such class
    /// exists; `Err` when one exists but cannot be loaded.
    pub(crate) fn load_class_initiated_by(
        &mut self,
        initiating_loader: LoaderId,
        internal_name: &str,
    ) -> Result<Option<ClassId>, String> {
        if let Some(class_id) = self.class_id_for_initiating(initiating_loader, internal_name) {
            return Ok(Some(class_id));
        }
        let class_id = if let Some(component) = internal_name.strip_prefix('[') {
            match self.load_array_class(initiating_loader, component)? {
                Some(class_id) => class_id,
                None => return Ok(None),
            }
        } else if initiating_loader.is_builtin() {
            // The system loader delegates to the bootstrap loader first; the
            // bootstrap loader finds only its own classes.
            let search: &[LoaderId] = if initiating_loader == LoaderId::BOOTSTRAP {
                &[LoaderId::BOOTSTRAP]
            } else {
                &[LoaderId::BOOTSTRAP, initiating_loader]
            };
            let defined = search.iter().find_map(|&loader| self.class_id_for_defined(loader, internal_name));
            let Some(class_id) = defined else {
                return Ok(None);
            };
            self.ensure_class_ready_by_id(class_id);
            if let Some(LazyClass::ParseError(msg)) = self.classes_by_id.get(&class_id) {
                let detail = format!("{internal_name}: {msg}");
                return Err(self.vm_error("java/lang/ClassFormatError", detail));
            }
            self.link_class(class_id)?;
            class_id
        } else {
            let Some(loader_object) = self.classloader_objects.get(&initiating_loader).cloned() else {
                return Ok(None);
            };
            let binary_name_ref = self.intern_string(internal_name.replace('/', "."));
            let loader_class_name = loader_object.borrow().class_name.clone();
            let loaded = self.invoke_virtual(
                loader_object,
                &loader_class_name,
                "loadClass",
                "(Ljava/lang/String;)Ljava/lang/Class;",
                vec![JValue::Ref(Some(binary_name_ref))],
            );
            match loaded {
                Ok(JValue::Ref(Some(class_object))) => {
                    match self.class_id_from_class_object(&class_object) {
                        Some(class_id) => class_id,
                        None => return Ok(None),
                    }
                }
                Ok(_) => return Ok(None),
                Err(err) => {
                    // A ClassNotFoundException means the loader has no such
                    // class; anything else it throws is the error of loading.
                    let thrown = self.thrown_exception(&err);
                    let not_found = self.core_class_id("java/lang/ClassNotFoundException")?;
                    if self.object_is_instance_of(&thrown, not_found) {
                        return Ok(None);
                    }
                    *self.pending_exception_mut() = Some(thrown);
                    return Err(err);
                }
            }
        };
        self.record_initiating_loader(initiating_loader, internal_name.to_owned(), class_id);
        Ok(Some(class_id))
    }

    /// The array class whose component type has the field descriptor
    /// `component`, loaded with `initiating_loader`.
    fn load_array_class(
        &mut self,
        initiating_loader: LoaderId,
        component: &str,
    ) -> Result<Option<ClassId>, String> {
        let component_id = match component.as_bytes().first() {
            Some(b'L') => {
                let Some(name) = component.strip_prefix('L').and_then(|c| c.strip_suffix(';')) else {
                    return Ok(None);
                };
                self.load_class_initiated_by(initiating_loader, name)?
            }
            Some(b'[') => self.load_class_initiated_by(initiating_loader, component)?,
            _ => component
                .chars()
                .next()
                .filter(|&c| component.len() == 1 && c != 'V')
                .and_then(class_identity::primitive_name)
                .map(|name| self.primitive_class(name)),
        };
        Ok(component_id.map(|component_id| self.array_class_of(component_id)))
    }

    /// Load `internal_name` as the system class loader does.
    pub(crate) fn load_system_class(&mut self, internal_name: &str) -> Result<Option<ClassId>, String> {
        self.load_class_initiated_by(LoaderId::SYSTEM, internal_name)
    }

    /// The class an entry point names (a main class, a class the embedder
    /// calls), loaded as the system class loader does. A class that cannot
    /// be found throws `NoClassDefFoundError`, and one that fails to load
    /// throws its own error.
    pub(crate) fn entry_class_id(&mut self, internal_name: &str) -> Result<ClassId, String> {
        match self.load_system_class(internal_name)? {
            Some(class_id) => Ok(class_id),
            None => Err(self.no_class_def_found(internal_name)),
        }
    }

    /// A class of the Java SE platform that the VM itself uses, such as
    /// `java/lang/Number`, which the bootstrap loader defines. A class that
    /// cannot be found throws
    /// `NoClassDefFoundError`, and one that fails to load throws its error.
    pub(in crate::interpreter) fn core_class_id(&mut self, internal_name: &str) -> Result<ClassId, String> {
        if let Some(class_id) = self.class_id_for_initiating(LoaderId::BOOTSTRAP, internal_name) {
            return Ok(class_id);
        }
        match self.load_class_initiated_by(LoaderId::BOOTSTRAP, internal_name)? {
            Some(class_id) => Ok(class_id),
            None => Err(self.no_class_def_found(internal_name)),
        }
    }

    /// The class of the primitive type or `void` named `name`.
    pub(in crate::interpreter) fn primitive_class(&mut self, name: &str) -> ClassId {
        self.class_identities.primitive_class(name)
    }

    /// The array class whose component type is `component`.
    pub(in crate::interpreter) fn array_class_of(&mut self, component: ClassId) -> ClassId {
        self.class_identities
            .array_class(component)
            .expect("every ClassId has a class record")
    }

    /// The array class of the primitive type with field descriptor `descriptor`.
    pub(in crate::interpreter) fn primitive_array_class(&mut self, descriptor: char) -> ClassId {
        let name = class_identity::primitive_name(descriptor).expect("a primitive field descriptor");
        let component = self.primitive_class(name);
        self.array_class_of(component)
    }

    /// Load the direct supertypes of a class (JVMS 5.3.5 steps 3 and 4)
    /// with its defining loader. A class that is its own supertype, directly
    /// or not, is a ClassCircularityError; a class extending an interface,
    /// or implementing a class, is an IncompatibleClassChangeError. A class
    /// is linked once and a redefinition keeps its supertypes, so the
    /// hierarchy every lookup walks has no cycles.
    fn link_class(&mut self, class_id: ClassId) -> Result<Rc<ClassLinks>, String> {
        if let Some(links) = self.class_links.get(&class_id) {
            return Ok(Rc::clone(links));
        }
        let kind = self
            .class_record(class_id)
            .map(|record| record.kind)
            .ok_or_else(|| "java/lang/NoClassDefFoundError: invalid class".to_owned())?;
        let links = match kind {
            ClassKind::Primitive => ClassLinks::default(),
            // JLS 10.8: an array class extends Object and implements
            // Cloneable and Serializable.
            ClassKind::Array { .. } => ClassLinks {
                superclass: Some(self.core_class_id("java/lang/Object")?),
                interfaces: Rc::from([self.core_class_id("java/lang/Cloneable")?, self.core_class_id("java/io/Serializable")?]),
            },
            ClassKind::Class => {
                if !self.linking.insert(class_id) {
                    return Err(self.class_circularity_error(class_id));
                }
                let links = self.resolve_direct_supertypes(class_id);
                self.linking.remove(&class_id);
                links?
            }
        };
        let links = Rc::new(links);
        self.class_links.insert(class_id, Rc::clone(&links));
        Ok(links)
    }

    /// Load the supertype `name` of the class `class_id`, which is being
    /// linked. A supertype that is being linked itself, or that the same
    /// loader is to load while it links a class of that name, makes the
    /// hierarchy circular, as HotSpot's placeholder table detects.
    fn resolve_supertype(&mut self, class_id: ClassId, name: &str) -> Result<ClassId, String> {
        let loader = self.class_record(class_id).map(|record| record.defining_loader);
        let pending = self.linking.iter().copied().find(|&linking| {
            self.class_record(linking)
                .is_some_and(|record| Some(record.defining_loader) == loader && record.internal_name == name)
        });
        if let Some(pending) = pending {
            return Err(self.class_circularity_error(pending));
        }
        let supertype = self.resolve_symbolic_class_name(class_id, name)?;
        if self.linking.contains(&supertype) {
            return Err(self.class_circularity_error(supertype));
        }
        Ok(supertype)
    }

    /// HotSpot names the supertype that closes the cycle, by its internal name.
    fn class_circularity_error(&mut self, class_id: ClassId) -> String {
        let name = self.class_record(class_id).map(|r| r.internal_name.clone()).unwrap_or_default();
        self.vm_error("java/lang/ClassCircularityError", name)
    }

    fn resolve_direct_supertypes(&mut self, class_id: ClassId) -> Result<ClassLinks, String> {
        self.ensure_class_ready_by_id(class_id);
        let Some(class) = self.get_class_by_id(class_id) else {
            let name = self.class_record(class_id).map(|r| r.binary_name.clone()).unwrap_or_default();
            return Err(self.vm_error("java/lang/NoClassDefFoundError", name));
        };
        let cp = Rc::clone(&class.constant_pool.entries);
        let super_index = class.super_class;
        let interface_indices = class.interfaces.clone();
        let class_name = cp_class_display_name(&cp, class.this_class);
        let superclass = if super_index == 0 {
            None
        } else {
            let superclass = self.resolve_supertype(class_id, cp.class_name(super_index))?;
            if self.class_is_interface_by_id(superclass) {
                let detail = format!("class {class_name} has interface {} as super class", cp_class_display_name(&cp, super_index));
                return Err(self.vm_error("java/lang/IncompatibleClassChangeError", detail));
            }
            Some(superclass)
        };
        let mut interfaces = Vec::with_capacity(interface_indices.len());
        for index in interface_indices {
            let interface = self.resolve_supertype(class_id, cp.class_name(index))?;
            if !self.class_is_interface_by_id(interface) {
                let detail = format!("class {class_name} can not implement {}, because it is not an interface", cp_class_display_name(&cp, index));
                return Err(self.vm_error("java/lang/IncompatibleClassChangeError", detail));
            }
            interfaces.push(interface);
        }
        Ok(ClassLinks { superclass, interfaces: interfaces.into() })
    }

    /// The direct supertypes of a class. A class is linked before any code
    /// gets its ClassId, so only an array or primitive class can be without
    /// them yet; those are linked here.
    fn links(&mut self, class_id: ClassId) -> Rc<ClassLinks> {
        if let Some(links) = self.class_links.get(&class_id) {
            return Rc::clone(links);
        }
        self.link_class(class_id)
            .unwrap_or_else(|e| panic!("class {class_id:?} was used before it was linked: {e}"))
    }

    /// Define a hidden class (JDK 25 `Lookup.defineHiddenClass`) from the
    /// class file `bytes`: it gets its own identity, its name is only for
    /// display, and no loader finds it by that name.
    pub(in crate::interpreter) fn define_hidden_class(
        &mut self,
        defining_loader: LoaderId,
        bytes: &[u8],
    ) -> Result<ClassId, String> {
        let class_file = class_file::parse(bytes)
            .map_err(|e| self.vm_error("java/lang/ClassFormatError", e.to_string()))?;
        let name = class_file.constant_pool.class_name(class_file.this_class).to_owned();
        let class_id = self.class_identities.register_hidden_class(defining_loader, name);
        self.classes_by_id.insert(class_id, LazyClass::Ready(Rc::new(class_file)));
        self.link_class(class_id)?;
        Ok(class_id)
    }

    /// Define a class from `class_file` for `ClassLoader.defineClass`: a
    /// second definition of the same name is a LinkageError, and the class
    /// is loaded before it is returned, so a missing supertype throws here.
    pub(in crate::interpreter) fn define_class(
        &mut self,
        defining_loader: LoaderId,
        class_file: ClassFile,
    ) -> Result<ClassId, String> {
        let name = class_file.constant_pool.class_name(class_file.this_class).to_owned();
        let class_id = match self.try_register_defined_class(defining_loader, name.clone()) {
            Ok(class_id) => class_id,
            Err(DefineClassError::Duplicate(_)) => {
                let detail = format!("duplicate class definition: {name}");
                return Err(self.vm_error("java/lang/LinkageError", detail));
            }
        };
        self.classes_by_id.insert(class_id, LazyClass::Ready(Rc::new(class_file)));
        if let Err(e) = self.link_class(class_id) {
            self.classes_by_id.remove(&class_id);
            self.class_identities.forget_defined_class(class_id);
            return Err(e);
        }
        self.record_initiating_loader(defining_loader, name, class_id);
        Ok(class_id)
    }

    /// A new instance of `class_id` (JVMS 6.5 `new`): the class is
    /// initialized first, and an interface or abstract class has no
    /// instances. Every object of a loaded class is made here.
    pub(in crate::interpreter) fn instantiate(&mut self, class_id: ClassId) -> Result<JRef, String> {
        let kind = self
            .class_record(class_id)
            .map(|record| record.kind)
            .ok_or_else(|| "java/lang/NoClassDefFoundError: invalid resolved class".to_owned())?;
        let flags = self.resolve_class_by_id(class_id).map(|class| class.access_flags);
        if kind != ClassKind::Class || flags.is_none_or(|flags| flags & (ACC_INTERFACE | ACC_ABSTRACT) != 0) {
            let binary_name = self.class_record(class_id).map(|record| record.binary_name.clone()).unwrap_or_default();
            return Err(self.vm_error("java/lang/InstantiationError", binary_name));
        }
        self.ensure_class_init(class_id)?;
        let field_count = self.instance_field_count(class_id);
        let internal_name = self.class_record(class_id).map(|record| record.internal_name.clone()).unwrap_or_default();
        let obj = JObject::with_field_capacity(internal_name, field_count);
        obj.borrow_mut().class_id = Some(class_id);
        Ok(obj)
    }

    /// Where an object holds the instance field `name` that `owner`
    /// declares. An object holds every instance field of its class and
    /// superclasses, and a field that hides a superclass's field of the same
    /// name is another field (JLS 8.3), so such a field is held under its
    /// declaring class's name too; every other field under its own name,
    /// which is how the VM reads the fields of platform classes.
    pub(in crate::interpreter) fn instance_field_key(&mut self, owner: ClassId, name: &str) -> String {
        let mut current = self.superclass_id(owner);
        while let Some(id) = current {
            let declares = self.get_class_by_id(id).is_some_and(|class| {
                class.fields.iter().any(|field| {
                    field.access_flags & ACC_STATIC == 0 && class.constant_pool.utf8(field.name_index) == name
                })
            });
            if declares {
                let owner_name = self.class_record(owner).map(|record| record.internal_name.as_str()).unwrap_or_default();
                return format!("{owner_name}.{name}");
            }
            current = self.superclass_id(id);
        }
        name.to_owned()
    }

    fn instance_field_count(&mut self, class_id: ClassId) -> usize {
        if let Some(count) = self.class_runtime.get(&class_id).and_then(|state| state.instance_field_count) {
            return count;
        }
        let mut count = 0;
        let mut current = Some(class_id);
        while let Some(id) = current {
            count += self
                .get_class_by_id(id)
                .map_or(0, |class| class.fields.iter().filter(|field| field.access_flags & ACC_STATIC == 0).count());
            current = self.superclass_id(id);
        }
        self.class_runtime.entry(class_id).or_default().instance_field_count = Some(count);
        count
    }

    pub(in crate::interpreter) fn new_array_for_class_id(
        &mut self,
        class_id: ClassId,
        elements: Vec<JValue>,
    ) -> Result<JRef, String> {
        let class_name = self
            .class_record(class_id)
            .map(|record| record.internal_name.clone())
            .ok_or_else(|| "java/lang/NoClassDefFoundError: invalid array class".to_owned())?;
        let obj = JObject::new_array(class_name, elements);
        obj.borrow_mut().class_id = Some(class_id);
        Ok(obj)
    }

    /// The class file of the class the system loader finds as `name`:
    /// `None` when there is no such class, `Err` when it fails to load.
    pub fn class(&mut self, name: &str) -> Result<Option<&ClassFile>, String> {
        match self.load_system_class(name)? {
            Some(class_id) => Ok(self.get_class_by_id(class_id)),
            None => Ok(None),
        }
    }

    fn class_is_interface_by_id(&mut self, class_id: ClassId) -> bool {
        self.ensure_class_ready_by_id(class_id);
        self.get_class_by_id(class_id)
            .map(|class| class.access_flags & ACC_INTERFACE != 0)
            .unwrap_or(false)
    }

    /// The field the Fieldref at `idx` of `cp` resolves to (JVMS 5.4.3.2).
    pub(super) fn resolve_field_reference(
        &mut self,
        caller_class_id: ClassId,
        cp: &ConstantPool,
        idx: u16,
    ) -> Result<ResolvedFieldEntry, String> {
        let resolved = self.resolve_cached(&cp.cache, idx, |vm| {
            vm.resolve_field(caller_class_id, cp, idx).map(|field| Resolved::Field(Rc::new(field)))
        })?;
        let Resolved::Field(field) = resolved else { unreachable!("a Fieldref resolves to a field") };
        Ok(field)
    }

    fn resolve_field(&mut self, caller_class_id: ClassId, cp: &ConstantPool, idx: u16) -> Result<ResolvedFieldTarget, String> {
        let (class_index, name_and_type_index) = match cp.get(idx as usize) {
            Some(ConstantPoolEntry::Fieldref { class_index, name_and_type_index }) => {
                (*class_index, *name_and_type_index)
            }
            _ => return Err(format!("java/lang/NoSuchFieldError: invalid field reference #{idx}")),
        };
        let (name, descriptor) = cp.name_and_type(name_and_type_index);
        let referenced_class_id = self.resolve_symbolic_class(caller_class_id, cp, class_index)?;
        self.find_field_owner_by_class_id(referenced_class_id, name, descriptor)
            .ok_or_else(|| {
                let referenced_class = self
                    .class_record(referenced_class_id)
                    .map(|record| record.internal_name.clone())
                    .unwrap_or_else(|| "<invalid>".to_owned());
                let detail = format!("{referenced_class}.{name}:{descriptor}");
                self.throw_no_such_field_error(&detail);
                format!("java/lang/NoSuchFieldError: {detail}")
            })
    }

    /// The method the Methodref or InterfaceMethodref at `idx` of `cp`
    /// resolves to (JVMS 5.4.3.3, 5.4.3.4).
    pub(super) fn resolve_method_reference(
        &mut self,
        caller_class_id: ClassId,
        cp: &ConstantPool,
        idx: u16,
    ) -> Result<Rc<Method>, String> {
        let resolved = self.resolve_cached(&cp.cache, idx, |vm| {
            vm.resolve_method(caller_class_id, cp, idx).map(Resolved::Method)
        })?;
        let Resolved::Method(method) = resolved else { unreachable!("a Methodref resolves to a method") };
        Ok(method)
    }

    fn resolve_method(&mut self, caller_class_id: ClassId, cp: &ConstantPool, idx: u16) -> Result<Rc<Method>, String> {
        let (class_index, name_and_type_index, is_interface_ref) = match cp.get(idx as usize) {
            Some(ConstantPoolEntry::Methodref { class_index, name_and_type_index }) => {
                (*class_index, *name_and_type_index, false)
            }
            Some(ConstantPoolEntry::InterfaceMethodref { class_index, name_and_type_index }) => {
                (*class_index, *name_and_type_index, true)
            }
            _ => return Err(format!("java/lang/NoSuchMethodError: invalid method reference #{idx}")),
        };
        let (name, descriptor) = cp.name_and_type(name_and_type_index);
        let referenced_class_id = self.resolve_symbolic_class(caller_class_id, cp, class_index)?;
        let is_interface = self.class_is_interface_by_id(referenced_class_id);
        if is_interface_ref != is_interface {
            let referenced_class = self
                .class_record(referenced_class_id)
                .map(|record| record.internal_name.clone())
                .unwrap_or_else(|| "<invalid>".to_owned());
            let detail = if is_interface_ref {
                format!("InterfaceMethodref resolved to non-interface {referenced_class}")
            } else {
                format!("Methodref resolved to interface {referenced_class}")
            };
            self.throw_incompatible_class_change_error(&detail);
            return Err(format!("java/lang/IncompatibleClassChangeError: {detail}"));
        }

        let target = if is_interface_ref {
            self.find_interface_method_owner_by_class_id(referenced_class_id, name, descriptor)
        } else {
            self.signature_polymorphic_method(referenced_class_id, name, descriptor)
                .or_else(|| self.find_method_owner_by_class_id(referenced_class_id, name, descriptor))
        };
        target.ok_or_else(|| {
            let referenced_class = self
                .class_record(referenced_class_id)
                .map(|record| record.internal_name.clone())
                .unwrap_or_else(|| "<invalid>".to_owned());
            let detail = format!("{referenced_class}.{name}{descriptor}");
            self.throw_no_such_method_error(&detail);
            format!("java/lang/NoSuchMethodError: {detail}")
        })
    }

    pub(super) fn find_field_owner_by_class_id(
        &mut self,
        class_id: ClassId,
        field_name: &str,
        descriptor: &str,
    ) -> Option<ResolvedFieldTarget> {
        self.ensure_class_ready_by_id(class_id);
        let class = self.get_class_by_id(class_id)?;
        for field in &class.fields {
            let name = class.constant_pool.utf8(field.name_index);
            let desc = class.constant_pool.utf8(field.descriptor_index);
            if name == field_name && desc == descriptor {
                let owner_class = class.constant_pool.class_name(class.this_class).to_owned();
                let (name, descriptor, access_flags) = (name.to_owned(), desc.to_owned(), field.access_flags);
                let key = self.instance_field_key(class_id, &name);
                return Some(ResolvedFieldTarget {
                    owner_class_id: class_id,
                    owner_class,
                    name,
                    key,
                    descriptor,
                    access_flags,
                    owner_initialized: std::cell::Cell::new(false),
                });
            }
        }
        // JVMS 5.4.3.2: the direct superinterfaces, then the superclass.
        let links = self.links(class_id);
        links
            .interfaces
            .iter()
            .chain(links.superclass.as_ref())
            .find_map(|&supertype| self.find_field_owner_by_class_id(supertype, field_name, descriptor))
    }

    /// Method resolution for a `Methodref` whose symbolic class is a class
    /// (JVMS 5.4.3.3).
    pub(super) fn find_method_owner_by_class_id(
        &mut self,
        class_id: ClassId,
        method_name: &str,
        descriptor: &str,
    ) -> Option<Rc<Method>> {
        match &*self.lookup_method(class_id, method_name, descriptor, MethodLookupMode::Resolve) {
            MethodLookup::Found(target) => Some(Rc::clone(target)),
            MethodLookup::Conflict(_) | MethodLookup::NotFound => None,
        }
    }

    /// Shared lookup for resolution and selection:
    ///
    /// 1. the methods declared by C and then by each superclass of C;
    /// 2. otherwise the maximally-specific superinterface methods of C, gathered
    ///    from the superinterfaces of C and of all its superclasses.
    ///
    /// Step 2 only runs after the whole superclass chain has been searched, so a
    /// default method inherited through a superclass's interface never hides a
    /// more specific one declared by a subinterface that C implements.
    pub(super) fn lookup_method(
        &mut self,
        class_id: ClassId,
        method_name: &str,
        descriptor: &str,
        mode: MethodLookupMode,
    ) -> Rc<MethodLookup> {
        if let Some(cached) = self
            .method_lookup_cache
            .get(&class_id)
            .and_then(|by_name| by_name.get(method_name))
            .and_then(|by_desc| by_desc.get(descriptor))
            .and_then(|slots| slots[mode.cache_slot()].as_ref())
        {
            return Rc::clone(cached);
        }
        let result = Rc::new(self.lookup_method_uncached(class_id, method_name, descriptor, mode));
        // The class and its supertypes are linked, so the answer stays the
        // same until a redefinition drops the cache.
        self.method_lookup_cache
            .entry(class_id)
            .or_default()
            .entry(method_name.to_owned())
            .or_default()
            .entry(descriptor.to_owned())
            .or_default()[mode.cache_slot()] = Some(Rc::clone(&result));
        result
    }

    fn lookup_method_uncached(
        &mut self,
        class_id: ClassId,
        method_name: &str,
        descriptor: &str,
        mode: MethodLookupMode,
    ) -> MethodLookup {
        let mut chain = Vec::new();
        let mut current = Some(class_id);
        while let Some(id) = current {
            if chain.contains(&id) {
                break;
            }
            if let Some(target) = self.declared_method(id, method_name, descriptor) {
                // Selection (JVMS 5.4.6) only takes an instance method that can
                // override; a private or static method of the same name and
                // descriptor in a subclass is passed over.
                if mode == MethodLookupMode::Resolve || !(target.is_static() || target.is_private()) {
                    return MethodLookup::Found(target);
                }
            }
            chain.push(id);
            current = self.superclass_id(id);
        }

        let mut candidates = Vec::new();
        let mut seen = HashSet::new();
        for id in chain {
            for &interface_id in self.direct_interface_ids(id).iter() {
                self.collect_interface_method_candidates(
                    interface_id,
                    method_name,
                    descriptor,
                    &mut seen,
                    &mut candidates,
                );
            }
        }
        self.choose_superinterface_method_candidate(candidates, mode)
    }

    /// The run-time package of a class (JVMS 5.3): its defining loader and package name.
    fn runtime_package(&self, class_id: ClassId) -> Option<(LoaderId, String)> {
        let record = self.class_record(class_id)?;
        let package = record.internal_name.rsplit_once('/').map_or("", |(package, _)| package);
        Some((record.defining_loader, package.to_owned()))
    }

    /// Whether instance method `m_c` overrides `m_a` (JVMS 5.4.5); both have the
    /// same name and descriptor and `m_c` is neither private nor static. A
    /// package-private `m_a` is overridden only from its run-time package, or
    /// through a method in between that overrides it and that `m_c` overrides.
    pub(super) fn method_overrides(&mut self, m_c: &Method, m_a: &Method) -> bool {
        if m_c.class_id == m_a.class_id || m_a.access_flags & (ACC_PUBLIC | ACC_PROTECTED) != 0 {
            return true;
        }
        if self.runtime_package(m_c.class_id) == self.runtime_package(m_a.class_id) {
            return true;
        }
        let mut current = self.superclass_id(m_c.class_id);
        let mut seen = Vec::new();
        while let Some(id) = current {
            if id == m_a.class_id || seen.contains(&id) {
                break;
            }
            seen.push(id);
            if let Some(m_b) = self.declared_method(id, &m_a.name, &m_a.descriptor) {
                if !m_b.is_static() && !m_b.is_private()
                    && self.method_overrides(&m_b, m_a)
                    && self.method_overrides(m_c, &m_b)
                {
                    return true;
                }
            }
            current = self.superclass_id(id);
        }
        false
    }

    fn superclass_id(&mut self, class_id: ClassId) -> Option<ClassId> {
        self.links(class_id).superclass
    }

    /// Interface method resolution for an `InterfaceMethodref` (JVMS 5.4.3.4).
    fn find_interface_method_owner_by_class_id(
        &mut self,
        interface_id: ClassId,
        method_name: &str,
        descriptor: &str,
    ) -> Option<Rc<Method>> {
        if let Some(target) = self.declared_method(interface_id, method_name, descriptor) {
            return Some(target);
        }
        if let Some(target) = self.object_public_instance_method(method_name, descriptor) {
            return Some(target);
        }

        let candidates =
            self.superinterface_method_candidates(interface_id, method_name, descriptor);
        match self.choose_superinterface_method_candidate(candidates, MethodLookupMode::Resolve) {
            MethodLookup::Found(target) => Some(target),
            MethodLookup::Conflict(_) | MethodLookup::NotFound => None,
        }
    }

    /// Choose among superinterface methods. Only maximally-specific candidates
    /// (those not overridden by a candidate from a subinterface) are eligible.
    ///
    /// Exactly one non-abstract maximally-specific method is chosen in both
    /// modes. Otherwise resolution may pick any maximally-specific method
    /// (JVMS 5.4.3.3 step 3), so an abstract one is returned and dispatch raises
    /// `AbstractMethodError`; selection reports two or more non-abstract
    /// candidates as a conflict.
    fn choose_superinterface_method_candidate(
        &mut self,
        candidates: Vec<Rc<Method>>,
        mode: MethodLookupMode,
    ) -> MethodLookup {
        let mut maximally_specific = Vec::new();
        for (index, candidate) in candidates.iter().enumerate() {
            let shadowed_by_subinterface = candidates.iter().any(|other| {
                other.class_id != candidate.class_id
                    && self.interface_extends_by_id(other.class_id, candidate.class_id)
            });
            if !shadowed_by_subinterface {
                maximally_specific.push(index);
            }
        }
        let concrete: Vec<usize> = maximally_specific
            .iter()
            .copied()
            .filter(|&index| candidates[index].access_flags & ACC_ABSTRACT == 0)
            .collect();
        let chosen = match concrete.len() {
            1 => concrete[0],
            0 => match maximally_specific.first() {
                Some(&index) => index,
                None => return MethodLookup::NotFound,
            },
            _ if mode == MethodLookupMode::Resolve => concrete[0],
            _ => {
                let mut candidates = candidates;
                let conflicting = concrete
                    .iter()
                    .rev()
                    .map(|&index| candidates.swap_remove(index))
                    .collect();
                return MethodLookup::Conflict(conflicting);
            }
        };
        MethodLookup::Found(candidates.into_iter().nth(chosen).expect("candidate index"))
    }

    fn object_public_instance_method(
        &mut self,
        method_name: &str,
        descriptor: &str,
    ) -> Option<Rc<Method>> {
        let object_id = self.core_class_id("java/lang/Object").ok()?;
        let target = self.declared_method(object_id, method_name, descriptor)?;
        if Self::is_public_instance_method(target.access_flags) {
            Some(target)
        } else {
            None
        }
    }

    fn superinterface_method_candidates(
        &mut self,
        class_or_interface_id: ClassId,
        method_name: &str,
        descriptor: &str,
    ) -> Vec<Rc<Method>> {
        let mut candidates = Vec::new();
        let mut seen = HashSet::new();
        for &direct_interface_id in self.direct_interface_ids(class_or_interface_id).iter() {
            self.collect_interface_method_candidates(
                direct_interface_id,
                method_name,
                descriptor,
                &mut seen,
                &mut candidates,
            );
        }
        candidates
    }

    fn collect_interface_method_candidates(
        &mut self,
        interface_id: ClassId,
        method_name: &str,
        descriptor: &str,
        seen: &mut HashSet<ClassId>,
        candidates: &mut Vec<Rc<Method>>,
    ) {
        if !seen.insert(interface_id) {
            return;
        }
        if let Some(target) = self.declared_method(interface_id, method_name, descriptor) {
            if Self::is_inherited_interface_method_candidate(target.access_flags) {
                candidates.push(target);
            }
        }
        for &superinterface_id in self.direct_interface_ids(interface_id).iter() {
            self.collect_interface_method_candidates(
                superinterface_id,
                method_name,
                descriptor,
                seen,
                candidates,
            );
        }
    }

    fn interface_extends_by_id(
        &mut self,
        child_interface_id: ClassId,
        ancestor_interface_id: ClassId,
    ) -> bool {
        let mut seen = HashSet::new();
        self.interface_extends_by_id_inner(child_interface_id, ancestor_interface_id, &mut seen)
    }

    fn interface_extends_by_id_inner(
        &mut self,
        child_interface_id: ClassId,
        ancestor_interface_id: ClassId,
        seen: &mut HashSet<ClassId>,
    ) -> bool {
        if !seen.insert(child_interface_id) {
            return false;
        }
        for &direct_interface_id in self.direct_interface_ids(child_interface_id).iter() {
            if direct_interface_id == ancestor_interface_id
                || self.interface_extends_by_id_inner(
                    direct_interface_id,
                    ancestor_interface_id,
                    seen,
                )
            {
                return true;
            }
        }
        false
    }

    fn direct_interface_ids(&mut self, class_id: ClassId) -> Rc<[ClassId]> {
        Rc::clone(&self.links(class_id).interfaces)
    }

    fn is_public_instance_method(access_flags: u16) -> bool {
        access_flags & ACC_PUBLIC != 0 && access_flags & ACC_STATIC == 0
    }

    fn is_inherited_interface_method_candidate(access_flags: u16) -> bool {
        access_flags & (ACC_PRIVATE | ACC_STATIC) == 0
    }

    // ------------------------------------------------------------------

    /// Initialize `java.lang.System` before a program starts, as the JVM does
    /// when it is created (HotSpot's `create_vm` runs `System.initPhase1`).
    /// JDK classes such as `StaticProperty` and `Locale` read what System
    /// sets up, so System must not first be initialized from inside one of
    /// their initializers.
    pub(in crate::interpreter) fn initialize_system(&mut self) -> Result<(), String> {
        let system = self.core_class_id("java/lang/System")?;
        self.ensure_class_init(system)
    }

    /// Initialize a class or interface (JVMS §5.5). <clinit> runs to completion
    /// on the current thread, so "being initialized" is only ever seen by a
    /// recursive request from that same thread, which returns at once.
    pub(in crate::interpreter) fn ensure_class_init(&mut self, class_id: ClassId) -> Result<(), String> {
        match self.class_runtime.get(&class_id).and_then(|state| state.init) {
            Some(ClassInit::InProgress | ClassInit::Done) => return Ok(()),
            Some(ClassInit::Failed) => {
                let class_name = self.class_record(class_id).map(|r| r.binary_name.clone()).unwrap_or_default();
                let detail = format!("Could not initialize class {class_name}");
                return Err(self.vm_error("java/lang/NoClassDefFoundError", detail));
            }
            None => {}
        }
        self.set_class_init(class_id, ClassInit::InProgress);
        self.initialize_constant_fields(class_id);
        // Step 7: a class initializes its superclass, then the superinterfaces
        // that declare default methods. An interface initializes neither.
        for supertype in self.supertypes_initialized_first(class_id) {
            if let Err(e) = self.ensure_class_init(supertype) {
                self.set_class_init(class_id, ClassInit::Failed);
                return Err(e);
            }
        }
        // Steps 9-12. <clinit> is not inherited: only this class's own runs.
        if let Some(clinit) = self.declared_method(class_id, "<clinit>", "()V") {
            let result = self
                .invoke_method(&clinit, None, vec![], true)
                .and_then(|invoked| self.complete_invocation(invoked));
            if let Err(e) = result {
                self.set_class_init(class_id, ClassInit::Failed);
                // An Error propagates as it is; any other exception is wrapped
                // in an ExceptionInInitializerError.
                let thrown = self.thrown_exception(&e);
                let error_class = self.core_class_id("java/lang/Error")?;
                let is_error = self.object_is_instance_of(&thrown, error_class);
                let error = if is_error {
                    thrown
                } else {
                    let eiie = self.new_vm_exception("java/lang/ExceptionInInitializerError", None);
                    eiie.borrow_mut().fields.insert("cause".to_owned(), JValue::Ref(Some(thrown)));
                    eiie
                };
                let err = self.format_exception_ref(&error);
                *self.pending_exception_mut() = Some(error);
                return Err(err);
            }
        }
        self.set_class_init(class_id, ClassInit::Done);
        Ok(())
    }

    /// Step 6: each static field with a ConstantValue attribute takes its
    /// value (JVMS 4.7.2) before any initializer runs.
    fn initialize_constant_fields(&mut self, class_id: ClassId) {
        let Some(class) = self.get_class_by_id(class_id) else { return };
        let cp = &class.constant_pool;
        let constants: Vec<(String, Result<JValue, JavaStringValue>)> = class
            .fields
            .iter()
            .filter(|field| field.access_flags & ACC_STATIC != 0)
            .filter_map(|field| {
                let index = field.attributes.iter().find_map(|attribute| match attribute {
                    class_file::Attribute::ConstantValue { constantvalue_index } => Some(*constantvalue_index),
                    _ => None,
                })?;
                let value = match cp.entry(index) {
                    ConstantPoolEntry::Integer(v) => Ok(JValue::Int(*v)),
                    ConstantPoolEntry::Float(v) => Ok(JValue::Float(*v)),
                    ConstantPoolEntry::Long(v) => Ok(JValue::Long(*v)),
                    ConstantPoolEntry::Double(v) => Ok(JValue::Double(*v)),
                    ConstantPoolEntry::String { string_index } => Err(cp.string_value(*string_index)),
                    _ => return None,
                };
                Some((cp.utf8(field.name_index).to_owned(), value))
            })
            .collect();
        for (name, value) in constants {
            let value = value.unwrap_or_else(|string| JValue::Ref(Some(self.intern_string_value(string))));
            self.set_static_field(class_id, &name, value);
        }
    }

    fn set_class_init(&mut self, class_id: ClassId, init: ClassInit) {
        self.class_runtime.entry(class_id).or_default().init = Some(init);
    }

    /// Whether the class has been initialized successfully.
    pub(in crate::interpreter) fn is_initialized(&self, class_id: ClassId) -> bool {
        matches!(self.class_runtime.get(&class_id).and_then(|state| state.init), Some(ClassInit::Done))
    }

    /// The value of the static field `name` of `class_id`, if it was set.
    pub(in crate::interpreter) fn static_field(&self, class_id: ClassId, name: &str) -> Option<&JValue> {
        self.class_runtime.get(&class_id)?.static_fields.get(name)
    }

    pub(in crate::interpreter) fn set_static_field(&mut self, class_id: ClassId, name: &str, value: JValue) {
        let fields = &mut self.class_runtime.entry(class_id).or_default().static_fields;
        // Update in place when the field exists, so a write copies no names.
        match fields.get_mut(name) {
            Some(slot) => *slot = value,
            None => {
                fields.insert(name.to_owned(), value);
            }
        }
    }

    /// The supertypes a class initializes before itself (JVMS §5.5 step 7):
    /// its superclass, then every superinterface, direct or indirect, that
    /// declares a non-abstract, non-static method, each interface after its
    /// own superinterfaces. An interface, an array class and a primitive
    /// type have none.
    fn supertypes_initialized_first(&mut self, class_id: ClassId) -> Vec<ClassId> {
        let is_class = self.class_record(class_id).is_some_and(|record| record.kind == ClassKind::Class);
        if !is_class || self.class_is_interface_by_id(class_id) {
            return Vec::new();
        }
        let mut supertypes: Vec<ClassId> = self.superclass_id(class_id).into_iter().collect();
        let mut visited = HashSet::new();
        for &interface in self.direct_interface_ids(class_id).iter() {
            self.collect_interfaces_with_defaults(interface, &mut visited, &mut supertypes);
        }
        supertypes
    }

    fn collect_interfaces_with_defaults(
        &mut self,
        interface: ClassId,
        visited: &mut HashSet<ClassId>,
        out: &mut Vec<ClassId>,
    ) {
        if !visited.insert(interface) {
            return;
        }
        for &super_interface in self.direct_interface_ids(interface).iter() {
            self.collect_interfaces_with_defaults(super_interface, visited, out);
        }
        let declares_default = self.resolve_class_by_id(interface).is_some_and(|class| {
            class.methods.iter().any(|m| m.access_flags & (ACC_ABSTRACT | ACC_STATIC) == 0)
        });
        if declares_default {
            out.push(interface);
        }
    }

    /// A multi-dimensional array of the array class `class_id`, with
    /// `sizes[i]` elements at depth `i` (`multianewarray`,
    /// `Array.newInstance`). Dimensions past `sizes` are left null.
    pub(in crate::interpreter) fn create_multi_array(
        &mut self,
        class_id: ClassId,
        sizes: &[usize],
    ) -> Result<JRef, String> {
        let Some(ClassKind::Array { component }) = self.class_record(class_id).map(|record| record.kind) else {
            return Err("java/lang/NoClassDefFoundError: not an array class".to_owned());
        };
        let count = sizes[0];
        let elements = if sizes.len() > 1 {
            let mut elements = Vec::with_capacity(count);
            for _ in 0..count {
                elements.push(JValue::Ref(Some(self.create_multi_array(component, &sizes[1..])?)));
            }
            elements
        } else {
            let descriptor = self.class_record(component).map(|record| record.internal_name.as_str());
            let element = match descriptor.and_then(class_identity::primitive_descriptor) {
                Some('J') => JValue::Long(0),
                Some('F') => JValue::Float(0.0),
                Some('D') => JValue::Double(0.0),
                Some(_) => JValue::Int(0),
                None => JValue::Ref(None),
            };
            vec![element; count]
        };
        self.new_array_for_class_id(class_id, elements)
    }

    /// Whether `obj` is an instance of the class `target` (JVMS 6.5 checkcast,
    /// instanceof).
    pub(super) fn object_is_instance_of(&mut self, obj: &JRef, target: ClassId) -> bool {
        self.object_class_id(obj).is_some_and(|class_id| self.is_subtype_of(class_id, target))
    }

    /// Whether class `s` can be assigned to class `t` (JVMS 6.5 checkcast):
    /// `t` is `s`, a superclass or a superinterface of `s`, or for arrays,
    /// an array whose component type `s`'s component type can be assigned
    /// to. A primitive type is assignable only to itself.
    pub(super) fn is_subtype_of(&mut self, s: ClassId, t: ClassId) -> bool {
        if s == t {
            return true;
        }
        let kinds = (
            self.class_record(s).map(|record| record.kind),
            self.class_record(t).map(|record| record.kind),
        );
        if let (Some(ClassKind::Array { component: sc }), Some(ClassKind::Array { component: tc })) = kinds {
            let primitive = |vm: &Self, c: ClassId| vm.class_record(c).is_some_and(|r| r.kind == ClassKind::Primitive);
            // Components of primitive type must be the same type: sc == tc
            // would have made s == t.
            return !primitive(self, sc) && !primitive(self, tc) && self.is_subtype_of(sc, tc);
        }
        self.supertypes_of(s).contains(&t)
    }

    /// The superclasses and superinterfaces of a class, direct or not.
    fn supertypes_of(&mut self, class_id: ClassId) -> Rc<FxHashSet<ClassId>> {
        if let Some(supertypes) = self.supertypes.get(&class_id) {
            return Rc::clone(supertypes);
        }
        let mut supertypes = FxHashSet::default();
        let mut pending = vec![class_id];
        while let Some(id) = pending.pop() {
            let links = self.links(id);
            for &supertype in links.superclass.iter().chain(links.interfaces.iter()) {
                if supertypes.insert(supertype) {
                    pending.push(supertype);
                }
            }
        }
        let supertypes = Rc::new(supertypes);
        self.supertypes.insert(class_id, Rc::clone(&supertypes));
        supertypes
    }
}

/// What redefining `old` as `new` changes beyond method bodies, which
/// JVMTI `RedefineClasses` refuses, in the words of its
/// `UnsupportedOperationException`; `None` if it changes nothing else.
/// As HotSpot allows, a private method that is static or final may be
/// added or deleted.
fn unsupported_redefinition(old: &ClassFile, new: &ClassFile) -> Option<&'static str> {
    fn supertypes(class: &ClassFile) -> (Option<&str>, Vec<&str>) {
        let cp = &class.constant_pool;
        let superclass = (class.super_class != 0).then(|| cp.class_name(class.super_class));
        (superclass, class.interfaces.iter().map(|&i| cp.class_name(i)).collect())
    }
    fn fields(class: &ClassFile) -> Vec<(&str, &str, u16)> {
        let cp = &class.constant_pool;
        class.fields.iter().map(|f| (cp.utf8(f.name_index), cp.utf8(f.descriptor_index), f.access_flags)).collect()
    }
    fn methods(class: &ClassFile) -> HashMap<(&str, &str), u16> {
        let cp = &class.constant_pool;
        class.methods.iter().map(|m| ((cp.utf8(m.name_index), cp.utf8(m.descriptor_index)), m.access_flags)).collect()
    }
    let may_come_and_go = |flags: u16| flags & ACC_PRIVATE != 0 && flags & (ACC_STATIC | ACC_FINAL) != 0;
    if supertypes(old) != supertypes(new) {
        return Some("change superclass or interfaces");
    }
    if old.access_flags != new.access_flags {
        return Some("change the class modifiers");
    }
    if fields(old) != fields(new) {
        return Some("change the schema (add/remove fields)");
    }
    let (old_methods, new_methods) = (methods(old), methods(new));
    for (key, &flags) in &new_methods {
        match old_methods.get(key) {
            Some(&old_flags) if old_flags != flags => return Some("change method modifiers"),
            None if !may_come_and_go(flags) => return Some("add a method"),
            _ => {}
        }
    }
    if old_methods.iter().any(|(key, &flags)| !new_methods.contains_key(key) && !may_come_and_go(flags)) {
        return Some("delete a method");
    }
    None
}

/// The name a `CONSTANT_Class` entry names, as Java displays it.
fn cp_class_display_name(cp: &[ConstantPoolEntry], idx: u16) -> String {
    cp.class_name(idx).replace('/', ".")
}
