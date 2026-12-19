use std::rc::Rc;
use crate::heap::{JObject, JValue, NativePayload};

impl super::Vm {
    /// `Array.newInstance`: an array of `dims.len()` dimensions whose
    /// innermost component type is the class `component` stands for.
    fn new_reflective_array(&mut self, component: Option<&JValue>, dims: &[i32]) -> JValue {
        let Some(component) = component.and_then(|c| c.as_ref()).and_then(|c| self.class_id_from_class_object(c)) else {
            self.throw_null_pointer("componentType");
            return JValue::Void;
        };
        let is_void = self.class_record(component).is_some_and(|r| r.internal_name == "void");
        if dims.is_empty() || dims.len() > 255 || is_void {
            let _ = self.vm_error("java/lang/IllegalArgumentException", "bad array type or dimensions".to_owned());
            return JValue::Void;
        }
        if let Some(&negative) = dims.iter().find(|&&n| n < 0) {
            let _ = self.vm_error("java/lang/NegativeArraySizeException", negative.to_string());
            return JValue::Void;
        }
        let mut class_id = component;
        for _ in dims {
            class_id = self.array_class_of(class_id);
        }
        let sizes: Vec<usize> = dims.iter().map(|&n| n as usize).collect();
        match self.create_multi_array(class_id, &sizes) {
            Ok(array) => JValue::Ref(Some(array)),
            Err(_) => JValue::Void,
        }
    }

    pub(super) fn native_static(
        &mut self,
        _class_name: &str,
        _method_name: &str,
        _descriptor: &str,
        _args: &[JValue],
    ) -> Option<JValue> {
        match (_class_name, _method_name, _descriptor) {
            ("java/util/Arrays", "hashCode", "([Ljava/lang/Object;)I") => {
                let Some(arr_ref) = _args.first().and_then(|v| v.as_ref()).cloned() else {
                    return Some(JValue::Int(0));
                };
                let elems: Vec<JValue> = match &arr_ref.borrow().native {
                    NativePayload::Array(v) => v.clone(),
                    _ => return Some(JValue::Int(0)),
                };
                let mut result: i32 = 1;
                for e in elems {
                    let h = match e {
                        JValue::Ref(None) => 0,
                        JValue::Ref(Some(r)) => {
                            let cls = r.borrow().class_name.clone();
                            match self.invoke_virtual(r, &cls, "hashCode", "()I", vec![]) {
                                Ok(JValue::Int(i)) => i,
                                Ok(v) => self.adapt_value_for_descriptor("I", v).as_int(),
                                Err(_) => 0,
                            }
                        }
                        JValue::Int(i) => i,
                        JValue::Long(l) => (l ^ (l >> 32)) as i32,
                        JValue::Float(f) => f.to_bits() as i32,
                        JValue::Double(d) => {
                            let bits = d.to_bits();
                            (bits ^ (bits >> 32)) as i32
                        }
                        _ => 0,
                    };
                    result = result.wrapping_mul(31).wrapping_add(h);
                }
                Some(JValue::Int(result))
            }
            ("java/util/Arrays", "hashCode", "([I)I") => {
                let Some(arr_ref) = _args.first().and_then(|v| v.as_ref()).cloned() else {
                    return Some(JValue::Int(0));
                };
                let mut result: i32 = 1;
                match &arr_ref.borrow().native {
                    NativePayload::IntArray(v) => {
                        for &e in v {
                            result = result.wrapping_mul(31).wrapping_add(e);
                        }
                    }
                    NativePayload::Array(v) => {
                        for e in v {
                            result = result.wrapping_mul(31).wrapping_add(e.as_int());
                        }
                    }
                    _ => return Some(JValue::Int(0)),
                }
                Some(JValue::Int(result))
            }
            ("java/util/Arrays", "hashCode", "([J)I") => {
                let Some(arr_ref) = _args.first().and_then(|v| v.as_ref()).cloned() else {
                    return Some(JValue::Int(0));
                };
                let mut result: i32 = 1;
                match &arr_ref.borrow().native {
                    NativePayload::LongArray(v) => {
                        for &e in v {
                            let h = (e ^ (e >> 32)) as i32;
                            result = result.wrapping_mul(31).wrapping_add(h);
                        }
                    }
                    NativePayload::Array(v) => {
                        for e in v {
                            let lv = e.as_long();
                            let h = (lv ^ (lv >> 32)) as i32;
                            result = result.wrapping_mul(31).wrapping_add(h);
                        }
                    }
                    _ => return Some(JValue::Int(0)),
                }
                Some(JValue::Int(result))
            }
            ("java/util/Arrays", "hashCode", "([B)I") => {
                let Some(arr_ref) = _args.first().and_then(|v| v.as_ref()).cloned() else {
                    return Some(JValue::Int(0));
                };
                let mut result: i32 = 1;
                match &arr_ref.borrow().native {
                    NativePayload::ByteArray(v) => {
                        for &e in v {
                            result = result.wrapping_mul(31).wrapping_add((e as i8) as i32);
                        }
                    }
                    NativePayload::Array(v) => {
                        for e in v {
                            let b = e.as_int() as i8 as i32;
                            result = result.wrapping_mul(31).wrapping_add(b);
                        }
                    }
                    _ => return Some(JValue::Int(0)),
                }
                Some(JValue::Int(result))
            }
            ("java/lang/Integer", "numberOfLeadingZeros", "(I)I") => {
                let value = _args.first().map(|v| v.as_int()).unwrap_or(0) as u32;
                Some(JValue::Int(value.leading_zeros() as i32))
            }
            ("java/lang/Integer", "numberOfTrailingZeros", "(I)I") => {
                let value = _args.first().map(|v| v.as_int()).unwrap_or(0) as u32;
                Some(JValue::Int(value.trailing_zeros() as i32))
            }
            ("java/lang/Integer", "bitCount", "(I)I") => {
                let value = _args.first().map(|v| v.as_int()).unwrap_or(0) as u32;
                Some(JValue::Int(value.count_ones() as i32))
            }
            ("java/lang/Integer", "rotateLeft", "(II)I") => {
                let value = _args.first().map(|v| v.as_int()).unwrap_or(0) as u32;
                let distance = _args.get(1).map(|v| v.as_int()).unwrap_or(0) as u32;
                Some(JValue::Int(value.rotate_left(distance) as i32))
            }
            ("java/lang/Integer", "rotateRight", "(II)I") => {
                let value = _args.first().map(|v| v.as_int()).unwrap_or(0) as u32;
                let distance = _args.get(1).map(|v| v.as_int()).unwrap_or(0) as u32;
                Some(JValue::Int(value.rotate_right(distance) as i32))
            }
            ("java/lang/Integer", "reverseBytes", "(I)I") => {
                let value = _args.first().map(|v| v.as_int()).unwrap_or(0) as u32;
                Some(JValue::Int(value.swap_bytes() as i32))
            }
            ("java/lang/Long", "bitCount", "(J)I") => {
                let value = _args.first().map(|v| v.as_long()).unwrap_or(0) as u64;
                Some(JValue::Int(value.count_ones() as i32))
            }
            ("java/lang/Long", "numberOfLeadingZeros", "(J)I") => {
                let value = _args.first().map(|v| v.as_long()).unwrap_or(0) as u64;
                Some(JValue::Int(value.leading_zeros() as i32))
            }
            ("java/lang/Long", "numberOfTrailingZeros", "(J)I") => {
                let value = _args.first().map(|v| v.as_long()).unwrap_or(0) as u64;
                Some(JValue::Int(value.trailing_zeros() as i32))
            }
            ("java/lang/Long", "rotateLeft", "(JI)J") => {
                let value = _args.first().map(|v| v.as_long()).unwrap_or(0) as u64;
                let distance = _args.get(1).map(|v| v.as_int()).unwrap_or(0) as u32;
                Some(JValue::Long(value.rotate_left(distance) as i64))
            }
            ("java/lang/Long", "rotateRight", "(JI)J") => {
                let value = _args.first().map(|v| v.as_long()).unwrap_or(0) as u64;
                let distance = _args.get(1).map(|v| v.as_int()).unwrap_or(0) as u32;
                Some(JValue::Long(value.rotate_right(distance) as i64))
            }
            ("java/lang/Long", "reverseBytes", "(J)J") => {
                let value = _args.first().map(|v| v.as_long()).unwrap_or(0) as u64;
                Some(JValue::Long(value.swap_bytes() as i64))
            }
            ("java/lang/Class", "getPrimitiveClass", "(Ljava/lang/String;)Ljava/lang/Class;") => {
                let name = match _args
                    .first()
                    .and_then(|v| v.as_ref())
                    .and_then(|r| r.borrow().as_java_string().map(|s| s.to_owned()))
                {
                    Some(n) => n,
                    None => {
                        self.throw_null_pointer("Class.getPrimitiveClass: name is null");
                        return Some(JValue::Void);
                    }
                };
                if !matches!(
                    name.as_str(),
                    "boolean" | "byte" | "char" | "short" | "int" | "long" | "float" | "double" | "void"
                ) {
                    let _ = self.vm_error("java/lang/IllegalArgumentException", name);
                    return Some(JValue::Void);
                }
                let class_id = self.primitive_class(&name);
                Some(JValue::Ref(Some(self.mirror(class_id))))
            }
            ("java/lang/Class", "forName1", "(Ljava/lang/String;ZLjava/lang/ClassLoader;)Ljava/lang/Class;") => {
                let runtime_name = match _args
                    .first()
                    .and_then(|v| v.as_ref())
                    .and_then(|r| r.borrow().as_java_string().map(|s| s.to_owned()))
                {
                    Some(n) => n,
                    None => {
                        self.throw_null_pointer("Class.forName: className is null");
                        return Some(JValue::Void);
                    }
                };
                let initialize = _args.get(1).map(|v| v.as_int() != 0).unwrap_or(true);
                let internal = Self::class_internal_name_from_runtime_name(&runtime_name);
                // The class is loaded as if `loader` initiated it; an array
                // class through its component type. A null loader is the
                // bootstrap loader, which has no loader object: it finds the
                // classes the VM itself defined without calling back into
                // ClassLoader.loadClass, which delegates here.
                let initiating_loader = match _args.get(2).and_then(|v| v.as_ref()) {
                    Some(loader) => self.loader_id_for_classloader(loader),
                    None => super::LoaderId::BOOTSTRAP,
                };
                let class_id = match self.load_class_initiated_by(initiating_loader, &internal) {
                    Ok(Some(class_id)) => class_id,
                    Ok(None) => return Some(JValue::Ref(None)), // not found — caller throws
                    Err(_) => return Some(JValue::Void),
                };
                if initialize && self.ensure_class_init(class_id).is_err() {
                    return Some(JValue::Void);
                }
                Some(JValue::Ref(Some(self.mirror(class_id))))
            }
            // CRC32's natives, zlib's crc32 in the JDK. CRC32 checks the
            // bounds before it calls updateBytes0.
            ("java/util/zip/CRC32", "update", "(II)I") => {
                let mut hasher = crc32fast::Hasher::new_with_initial(_args[0].as_int() as u32);
                hasher.update(&[_args[1].as_int() as u8]);
                Some(JValue::Int(hasher.finalize() as i32))
            }
            ("java/util/zip/CRC32", "updateBytes0", "(I[BII)I") => {
                let mut hasher = crc32fast::Hasher::new_with_initial(_args[0].as_int() as u32);
                let (off, len) = (_args[2].as_int() as usize, _args[3].as_int() as usize);
                if let Some(array) = _args[1].as_ref() {
                    match &array.borrow().native {
                        NativePayload::ByteArray(bytes) => hasher.update(&bytes[off..off + len]),
                        NativePayload::Array(values) => {
                            let bytes: Vec<u8> = values[off..off + len].iter().map(|v| v.as_int() as u8).collect();
                            hasher.update(&bytes);
                        }
                        _ => {}
                    }
                }
                Some(JValue::Int(hasher.finalize() as i32))
            }
            ("java/io/FileOutputStream", "writeBytes", "([BIIZ)V") => {
                // FileOutputStream checks the bounds and the descriptor.
                let off = _args.get(1).map_or(0, JValue::as_int) as usize;
                let len = _args.get(2).map_or(0, JValue::as_int) as usize;
                let is_err = _args.get(3).map_or(0, JValue::as_int) != 0;
                let bytes: Vec<u8> = match _args.first().and_then(JValue::as_ref) {
                    Some(array) => match &array.borrow().native {
                        NativePayload::ByteArray(bytes) => bytes[off..off + len].to_vec(),
                        NativePayload::Array(values) => values[off..off + len].iter().map(|v| v.as_int() as u8).collect(),
                        _ => Vec::new(),
                    },
                    None => Vec::new(),
                };
                self.write_printstream_bytes(is_err, &bytes);
                Some(JValue::Void)
            }
            ("java/io/FileOutputStream", "flush0", "(Z)V") => {
                let is_err = _args.first().map_or(0, JValue::as_int) != 0;
                if matches!(if is_err { self.stderr_mode } else { self.stdout_mode }, super::StdioMode::Inherit) {
                    self.flush_printstreams();
                }
                Some(JValue::Void)
            }
            ("java/lang/System", name @ ("setIn0" | "setOut0" | "setErr0"), _) => {
                let field = match name {
                    "setIn0" => "in",
                    "setOut0" => "out",
                    _ => "err",
                };
                match self.core_class_id("java/lang/System") {
                    Ok(system) => {
                        self.set_static_field(system, field, _args.first().cloned().unwrap_or(JValue::Ref(None)));
                        Some(JValue::Void)
                    }
                    Err(_) => Some(JValue::Void),
                }
            }
            ("java/lang/ClassLoader", "getSystemClassLoader", "()Ljava/lang/ClassLoader;") => {
                match self.system_class_loader() {
                    Ok(loader) => Some(JValue::Ref(Some(loader))),
                    Err(_) => Some(JValue::Void),
                }
            }
            ("jdk/internal/loader/VmClassPath", "jarsWith", "(Ljava/lang/String;Ljava/lang/String;)[I") => {
                let (Some(loader), Some(name)) = (string_arg(_args, 0), string_arg(_args, 1)) else {
                    self.throw_null_pointer("name");
                    return Some(JValue::Void);
                };
                let jars = super::builtin_loader_named(&loader)
                    .map(|loader| self.find_resources(loader, &name))
                    .unwrap_or_default();
                let class_id = self.primitive_array_class('I');
                let elements = jars.into_iter().map(|jar| JValue::Int(jar as i32)).collect();
                Some(self.new_array_for_class_id(class_id, elements).map_or(JValue::Void, |a| JValue::Ref(Some(a))))
            }
            ("sun/net/www/protocol/resource/ResourceURLConnection", "attributes", "(Ljava/lang/String;ILjava/lang/String;)[J") => {
                let Some((loader, jar, name)) = resource_args(_args) else {
                    self.throw_null_pointer("name");
                    return Some(JValue::Void);
                };
                let attributes = super::builtin_loader_named(&loader)
                    .zip(usize::try_from(jar).ok())
                    .and_then(|(loader, jar)| self.resource_attributes(loader, jar, &name));
                let Some((size, last_modified)) = attributes else {
                    return Some(JValue::Ref(None));
                };
                let class_id = self.primitive_array_class('J');
                let elements = vec![JValue::Long(size as i64), JValue::Long(last_modified)];
                Some(self.new_array_for_class_id(class_id, elements).map_or(JValue::Void, |a| JValue::Ref(Some(a))))
            }
            ("sun/net/www/protocol/resource/ResourceURLConnection", "read", "(Ljava/lang/String;ILjava/lang/String;)[B") => {
                let Some((loader, jar, name)) = resource_args(_args) else {
                    self.throw_null_pointer("name");
                    return Some(JValue::Void);
                };
                let bytes = match super::builtin_loader_named(&loader).zip(usize::try_from(jar).ok()) {
                    Some((loader, jar)) => self.read_resource(loader, jar, &name),
                    None => Ok(None),
                };
                match bytes {
                    Ok(Some(bytes)) => {
                        let class_id = self.primitive_array_class('B');
                        let elements = bytes.into_iter().map(|b| JValue::Int(i32::from(b as i8))).collect();
                        Some(self.new_array_for_class_id(class_id, elements).map_or(JValue::Void, |a| JValue::Ref(Some(a))))
                    }
                    Ok(None) => Some(JValue::Ref(None)),
                    Err(err) => {
                        let _ = self.vm_error("java/io/IOException", err);
                        Some(JValue::Void)
                    }
                }
            }
            ("java/lang/Double", "doubleToRawLongBits", "(D)J") => {
                let d = _args.first().map(|v| v.as_double()).unwrap_or(0.0);
                Some(JValue::Long(d.to_bits() as i64))
            }
            ("java/lang/Double", "longBitsToDouble", "(J)D") => {
                let l = _args.first().map(|v| v.as_long()).unwrap_or(0);
                Some(JValue::Double(f64::from_bits(l as u64)))
            }
            ("java/lang/Float", "floatToRawIntBits", "(F)I") => {
                let f = _args.first().map(|v| v.as_float()).unwrap_or(0.0);
                Some(JValue::Int(f.to_bits() as i32))
            }
            ("java/lang/Float", "intBitsToFloat", "(I)F") => {
                let i = _args.first().map(|v| v.as_int()).unwrap_or(0);
                Some(JValue::Float(f32::from_bits(i as u32)))
            }
            ("java/lang/System", "currentTimeMillis", "()J") => {
                #[cfg(target_arch = "wasm32")]
                let ms = js_sys::Date::now() as i64;
                #[cfg(not(target_arch = "wasm32"))]
                let ms = std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .ok()
                    .map(|d| d.as_millis() as i64)
                    .unwrap_or(0);
                Some(JValue::Long(ms))
            }
            ("java/lang/System", "nanoTime", "()J") => {
                #[cfg(target_arch = "wasm32")]
                let ns = (js_sys::Date::now() * 1_000_000.0) as i64;
                #[cfg(not(target_arch = "wasm32"))]
                let ns = {
                    use std::sync::OnceLock;
                    static EPOCH: OnceLock<std::time::Instant> = OnceLock::new();
                    let epoch = EPOCH.get_or_init(std::time::Instant::now);
                    epoch.elapsed().as_nanos() as i64
                };
                Some(JValue::Long(ns))
            }
            ("java/lang/System", "initProperties", "(Ljava/util/Properties;)V") => {
                // Populate system properties. The Properties object is passed as first arg.
                let props_ref = _args.first().and_then(|v| v.as_ref()).cloned();
                if let Some(props) = props_ref {
                    let sys_props = [
                        ("os.name", "199xVM"),
                        ("os.arch", "wasm"),
                        ("os.version", "1.0"),
                        ("file.separator", "/"),
                        ("path.separator", ":"),
                        ("line.separator", "\n"),
                        ("file.encoding", "UTF-8"),
                        ("java.version", "25"),
                        ("java.specification.version", "25"),
                        ("java.vm.name", "199xVM"),
                        ("java.vm.specification.version", "25"),
                        ("java.class.path", ""),
                        ("user.dir", "/"),
                        ("user.home", "/"),
                        ("user.name", "user"),
                        ("java.home", "/"),
                        ("java.io.tmpdir", "/tmp"),
                        ("native.encoding", "UTF-8"),
                        ("sun.jnu.encoding", "UTF-8"),
                        // The host environment the VM reports: an en_US locale.
                        ("user.language", "en"),
                        ("user.country", "US"),
                    ];
                    for (key, val) in sys_props {
                        let k = self.intern_string(key);
                        let v = self.intern_string(val);
                        // Call Properties.setProperty(String, String) via bytecode
                        let _ = self.invoke_virtual(
                            props.clone(),
                            "java/util/Properties",
                            "setProperty",
                            "(Ljava/lang/String;Ljava/lang/String;)Ljava/lang/Object;",
                            vec![JValue::Ref(Some(k)), JValue::Ref(Some(v))],
                        );
                    }
                }
                Some(JValue::Void)
            }
            ("java/lang/System", "identityHashCode", "(Ljava/lang/Object;)I") => {
                let hc = _args
                    .first()
                    .and_then(|v| v.as_ref())
                    .map(|r| {
                        let ptr = Rc::as_ptr(r) as usize;
                        (ptr as u64 as u32) as i32
                    })
                    .unwrap_or(0);
                Some(JValue::Int(hc))
            }
            (
                "java/lang/System",
                "arraycopy",
                "(Ljava/lang/Object;ILjava/lang/Object;II)V",
            ) => {
                let src = _args.first().and_then(|v| v.as_ref()).cloned()?;
                let src_pos = _args.get(1).map(|v| v.as_int().max(0) as usize).unwrap_or(0);
                let dst = _args.get(2).and_then(|v| v.as_ref()).cloned()?;
                let dst_pos = _args.get(3).map(|v| v.as_int().max(0) as usize).unwrap_or(0);
                let len = _args.get(4).map(|v| v.as_int().max(0) as usize).unwrap_or(0);

                let src_snapshot = {
                    let src_b = src.borrow();
                    match &src_b.native {
                        NativePayload::Array(v) => Some(v.clone()),
                        NativePayload::ByteArray(v) => {
                            Some(v.iter().map(|b| JValue::Int(*b as i32)).collect())
                        }
                        NativePayload::IntArray(v) => {
                            Some(v.iter().map(|i| JValue::Int(*i)).collect())
                        }
                        NativePayload::LongArray(v) => {
                            Some(v.iter().map(|l| JValue::Long(*l)).collect())
                        }
                        _ => None,
                    }
                };

                if let Some(src_vals) = src_snapshot {
                    let src_end = src_pos.saturating_add(len).min(src_vals.len());
                    let count = src_end.saturating_sub(src_pos);
                    let mut dst_b = dst.borrow_mut();
                    match &mut dst_b.native {
                        NativePayload::Array(v) => {
                            if dst_pos < v.len() && count > 0 {
                                let dst_end = dst_pos.saturating_add(count).min(v.len());
                                let write_count = dst_end.saturating_sub(dst_pos);
                                let copy = &src_vals[src_pos..src_pos + write_count];
                                v[dst_pos..dst_pos + write_count].clone_from_slice(copy);
                            }
                        }
                        NativePayload::ByteArray(v) => {
                            if dst_pos < v.len() && count > 0 {
                                let dst_end = dst_pos.saturating_add(count).min(v.len());
                                let write_count = dst_end.saturating_sub(dst_pos);
                                for i in 0..write_count {
                                    v[dst_pos + i] = src_vals[src_pos + i].as_int() as u8;
                                }
                            }
                        }
                        NativePayload::IntArray(v) => {
                            if dst_pos < v.len() && count > 0 {
                                let dst_end = dst_pos.saturating_add(count).min(v.len());
                                let write_count = dst_end.saturating_sub(dst_pos);
                                for i in 0..write_count {
                                    v[dst_pos + i] = src_vals[src_pos + i].as_int();
                                }
                            }
                        }
                        NativePayload::LongArray(v) => {
                            if dst_pos < v.len() && count > 0 {
                                let dst_end = dst_pos.saturating_add(count).min(v.len());
                                let write_count = dst_end.saturating_sub(dst_pos);
                                for i in 0..write_count {
                                    v[dst_pos + i] = src_vals[src_pos + i].as_long();
                                }
                            }
                        }
                        _ => {}
                    }
                }
                Some(JValue::Void)
            }
            ("java/lang/reflect/Array", "newInstance", "(Ljava/lang/Class;I)Ljava/lang/Object;") => {
                let len = _args.get(1).map(|v| v.as_int()).unwrap_or(0);
                Some(self.new_reflective_array(_args.first(), &[len]))
            }
            ("java/lang/reflect/Array", "newInstance", "(Ljava/lang/Class;[I)Ljava/lang/Object;") => {
                let dims = match _args.get(1).and_then(|v| v.as_ref()) {
                    Some(dims) => match &dims.borrow().native {
                        NativePayload::Array(v) => v.iter().map(|x| x.as_int()).collect::<Vec<_>>(),
                        NativePayload::IntArray(v) => v.clone(),
                        _ => Vec::new(),
                    },
                    None => {
                        self.throw_null_pointer("dimensions");
                        return Some(JValue::Void);
                    }
                };
                Some(self.new_reflective_array(_args.first(), &dims))
            }
            ("java/lang/reflect/Array", "getLength", "(Ljava/lang/Object;)I") => {
                let len = _args
                    .first()
                    .and_then(|v| v.as_ref())
                    .and_then(|r| match &r.borrow().native {
                        NativePayload::Array(v) => Some(v.len() as i32),
                        NativePayload::ByteArray(v) => Some(v.len() as i32),
                        NativePayload::IntArray(v) => Some(v.len() as i32),
                        NativePayload::LongArray(v) => Some(v.len() as i32),
                        _ => None,
                    })
                    .unwrap_or(0);
                Some(JValue::Int(len))
            }
            ("java/lang/reflect/Array", "get", "(Ljava/lang/Object;I)Ljava/lang/Object;") => {
                let idx = _args.get(1).map(|v| v.as_int().max(0) as usize).unwrap_or(0);
                let v = _args
                    .first()
                    .and_then(|x| x.as_ref())
                    .and_then(|r| match &r.borrow().native {
                        NativePayload::Array(v) => v.get(idx).cloned(),
                        NativePayload::ByteArray(v) => v.get(idx).map(|x| JValue::Int(*x as i32)),
                        NativePayload::IntArray(v) => v.get(idx).map(|x| JValue::Int(*x)),
                        NativePayload::LongArray(v) => v.get(idx).map(|x| JValue::Long(*x)),
                        _ => None,
                    })
                    .unwrap_or(JValue::Ref(None));
                Some(self.wrap_primitive_value(v))
            }
            ("java/lang/reflect/Array", "set", "(Ljava/lang/Object;ILjava/lang/Object;)V") => {
                let idx = _args.get(1).map(|v| v.as_int().max(0) as usize).unwrap_or(0);
                let value = _args.get(2).cloned().unwrap_or(JValue::Ref(None));
                if let Some(r) = _args.first().and_then(|x| x.as_ref()) {
                    let mut arr = r.borrow_mut();
                    match &mut arr.native {
                        NativePayload::Array(v) => {
                            if idx < v.len() {
                                v[idx] = value;
                            }
                        }
                        NativePayload::ByteArray(v) => {
                            if idx < v.len() {
                                let iv = self.adapt_value_for_descriptor("B", value).as_int();
                                v[idx] = iv as u8;
                            }
                        }
                        NativePayload::IntArray(v) => {
                            if idx < v.len() {
                                let iv = self.adapt_value_for_descriptor("I", value).as_int();
                                v[idx] = iv;
                            }
                        }
                        NativePayload::LongArray(v) => {
                            if idx < v.len() {
                                let lv = self.adapt_value_for_descriptor("J", value).as_long();
                                v[idx] = lv;
                            }
                        }
                        _ => {}
                    }
                }
                Some(JValue::Void)
            }
            // ----- java.lang.Thread -----
            ("java/lang/Thread", "currentThread", "()Ljava/lang/Thread;") => {
                match self.current_thread_object() {
                    Ok(obj) => Some(JValue::Ref(Some(obj))),
                    Err(_) => Some(JValue::Void),
                }
            }
            ("java/lang/Thread", "holdsLock", "(Ljava/lang/Object;)Z") => {
                match _args.first().and_then(|v| v.as_ref()) {
                    Some(obj) => Some(JValue::Int(self.holds_lock(obj) as i32)),
                    None => {
                        self.throw_null_pointer("holdsLock: obj is null");
                        Some(JValue::Int(0))
                    }
                }
            }
            ("java/lang/Thread", "getThreads", "()[Ljava/lang/Thread;") => {
                match self.live_thread_objects() {
                    Ok(threads) => Some(JValue::Ref(Some(JObject::new_array("[Ljava/lang/Thread;", threads)))),
                    Err(_) => Some(JValue::Void),
                }
            }
            ("java/lang/Thread", "yield", "()V") => {
                // Cooperative yield — force immediate context switch by
                // temporarily marking the thread as non-Runnable. The scheduler
                // loop in run_all_threads will set it back to Runnable after
                // switching to another thread.
                use super::ThreadState;
                if self.scheduler.thread_count() > 1 {
                    self.scheduler.current_thread_mut().state = ThreadState::Yielded;
                }
                Some(JValue::Void)
            }
            ("java/lang/Thread", "sleep", "(J)V") => {
                // Validate: negative durations are illegal per JDK spec.
                let millis = _args.first().map(|v| match v {
                    JValue::Long(l) => *l,
                    JValue::Int(i) => *i as i64,
                    _ => 0,
                }).unwrap_or(0);
                if millis < 0 {
                    let exc = self.new_vm_exception_message("java/lang/IllegalArgumentException", "sleep duration must be >= 0");
                    *self.pending_exception_mut() = Some(exc);
                    return Some(JValue::Void);
                }
                // In our cooperative model, sleep yields to other threads.
                // A full implementation would track wake-up times.
                use super::ThreadState;
                self.scheduler.current_thread_mut().state = ThreadState::Sleeping;
                Some(JValue::Void)
            }
            // ── java.lang.StrictMath ──────────────────────────────────
            ("java/lang/StrictMath", "sin", "(D)D") => {
                let a = _args[0].as_double();
                Some(JValue::Double(a.sin()))
            }
            ("java/lang/StrictMath", "cos", "(D)D") => {
                let a = _args[0].as_double();
                Some(JValue::Double(a.cos()))
            }
            ("java/lang/StrictMath", "tan", "(D)D") => {
                let a = _args[0].as_double();
                Some(JValue::Double(a.tan()))
            }
            ("java/lang/StrictMath", "asin", "(D)D") => {
                let a = _args[0].as_double();
                Some(JValue::Double(a.asin()))
            }
            ("java/lang/StrictMath", "acos", "(D)D") => {
                let a = _args[0].as_double();
                Some(JValue::Double(a.acos()))
            }
            ("java/lang/StrictMath", "atan", "(D)D") => {
                let a = _args[0].as_double();
                Some(JValue::Double(a.atan()))
            }
            ("java/lang/StrictMath", "exp", "(D)D") => {
                let a = _args[0].as_double();
                Some(JValue::Double(a.exp()))
            }
            ("java/lang/StrictMath", "log", "(D)D") => {
                let a = _args[0].as_double();
                Some(JValue::Double(a.ln()))
            }
            ("java/lang/StrictMath", "log10", "(D)D") => {
                let a = _args[0].as_double();
                Some(JValue::Double(a.log10()))
            }
            ("java/lang/StrictMath", "sqrt", "(D)D") => {
                let a = _args[0].as_double();
                Some(JValue::Double(a.sqrt()))
            }
            ("java/lang/StrictMath", "cbrt", "(D)D") => {
                let a = _args[0].as_double();
                Some(JValue::Double(a.cbrt()))
            }
            ("java/lang/StrictMath", "IEEEremainder", "(DD)D") => {
                let f1 = _args[0].as_double();
                let f2 = _args[1].as_double();
                // IEEE 754 remainder: f1 - f2 * rint(f1/f2), not truncated remainder (%)
                let quotient = f1 / f2;
                Some(JValue::Double(f1 - f2 * quotient.round_ties_even()))
            }
            ("java/lang/StrictMath", "ceil", "(D)D") => {
                let a = _args[0].as_double();
                Some(JValue::Double(a.ceil()))
            }
            ("java/lang/StrictMath", "floor", "(D)D") => {
                let a = _args[0].as_double();
                Some(JValue::Double(a.floor()))
            }
            ("java/lang/StrictMath", "rint", "(D)D") => {
                let a = _args[0].as_double();
                Some(JValue::Double(a.round_ties_even()))
            }
            ("java/lang/StrictMath", "atan2", "(DD)D") => {
                let y = _args[0].as_double();
                let x = _args[1].as_double();
                Some(JValue::Double(y.atan2(x)))
            }
            ("java/lang/StrictMath", "pow", "(DD)D") => {
                let a = _args[0].as_double();
                let b = _args[1].as_double();
                Some(JValue::Double(a.powf(b)))
            }
            ("java/lang/StrictMath", "sinh", "(D)D") => {
                let x = _args[0].as_double();
                Some(JValue::Double(x.sinh()))
            }
            ("java/lang/StrictMath", "cosh", "(D)D") => {
                let x = _args[0].as_double();
                Some(JValue::Double(x.cosh()))
            }
            ("java/lang/StrictMath", "tanh", "(D)D") => {
                let x = _args[0].as_double();
                Some(JValue::Double(x.tanh()))
            }
            ("java/lang/StrictMath", "hypot", "(DD)D") => {
                let x = _args[0].as_double();
                let y = _args[1].as_double();
                Some(JValue::Double(x.hypot(y)))
            }
            ("java/lang/StrictMath", "expm1", "(D)D") => {
                let x = _args[0].as_double();
                Some(JValue::Double(x.exp_m1()))
            }
            ("java/lang/StrictMath", "log1p", "(D)D") => {
                let x = _args[0].as_double();
                Some(JValue::Double(x.ln_1p()))
            }
            _ => None,
        }
    }
}

/// The string argument `index` of a native, `None` when it is null.
fn string_arg(args: &[JValue], index: usize) -> Option<String> {
    args.get(index)?.as_ref()?.borrow().java_string_to_string_lossy()
}

/// The arguments `(String loader, int jar, String name)` that name a
/// resource of a built-in class loader in the natives of
/// `ResourceURLConnection`.
fn resource_args(args: &[JValue]) -> Option<(String, i32, String)> {
    Some((string_arg(args, 0)?, args.get(1)?.as_int(), string_arg(args, 2)?))
}
