//! The JDK shim refers only to classes it defines, apart from the ones that
//! `jdk-shim/missing-classes.txt` lists.

use std::collections::BTreeSet;

use crate::class_file::{parse, ConstantPoolEntry};

/// The internal class names that the class files of the JAR `bundle`
/// define, and the ones their constant pools name (array element types
/// included).
fn defined_and_referenced(bundle: &[u8]) -> (BTreeSet<String>, BTreeSet<String>) {
    let mut defined = BTreeSet::new();
    let mut referenced = BTreeSet::new();
    let mut archive = zip::ZipArchive::new(std::io::Cursor::new(bundle)).expect("the shim bundle is a JAR");
    for i in 0..archive.len() {
        let mut entry = archive.by_index(i).expect("JAR entry");
        if !entry.name().ends_with(".class") {
            continue;
        }
        let mut bytes = Vec::new();
        std::io::Read::read_to_end(&mut entry, &mut bytes).expect("read class bytes");
        let class = parse(&bytes).expect("shim class parses");
        defined.insert(class.constant_pool.class_name(class.this_class).to_owned());
        for entry in class.constant_pool.entries.iter() {
            if let ConstantPoolEntry::Class { name_index } = entry {
                let name = class.constant_pool.utf8(*name_index).trim_start_matches('[');
                let name = name.strip_prefix('L').and_then(|n| n.strip_suffix(';')).unwrap_or(name);
                if name.len() > 1 {
                    referenced.insert(name.to_owned());
                }
            }
        }
    }
    (defined, referenced)
}

#[test]
fn shim_refers_only_to_defined_classes() {
    let (defined, referenced) = defined_and_referenced(include_bytes!("../../jdk-shim/bundle.bin"));
    let listed: BTreeSet<String> = include_str!("../../jdk-shim/missing-classes.txt")
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .map(str::to_owned)
        .collect();
    let missing: BTreeSet<String> = referenced.difference(&defined).cloned().collect();
    let unlisted: Vec<_> = missing.difference(&listed).collect();
    let defined_now: Vec<_> = listed.difference(&missing).collect();
    assert!(unlisted.is_empty(), "shim classes refer to classes the shim does not define: {unlisted:?}");
    assert!(defined_now.is_empty(), "remove from jdk-shim/missing-classes.txt, now defined or unused: {defined_now:?}");
}
