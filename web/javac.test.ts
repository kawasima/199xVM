// Tests for the Java subset compiler (javac.ts)
// Run with: npm test
//
// These tests verify:
// 1. Lexer produces correct tokens
// 2. Parser produces correct AST
// 3. Code generator produces valid .class bytes (magic number, version, structure)
// 4. End-to-end: compile → parse back using class_file structure inspection

import { test, describe, before } from "node:test";
import * as assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { existsSync, mkdtempSync, readFileSync, renameSync, rmSync } from "node:fs";
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { execFileSync, spawnSync } from "node:child_process";
import { join } from "node:path";
import initJvm, { run_static } from "../jvm-core/pkg/jvm_core.js";
import { lex, parseAll, bindUnit, compile as compileSource, compileToClassFiles, TokenKind, parseClassMeta, parseBundleMeta, parseJarMeta, buildMethodRegistry, buildClassInfo, disassemble, addKnownClasses } from "./javac.js";
import type { KnownClassInfo, MethodSig } from "./javac/method-registry.js";

// Pre-load shim method registry so compiler tests work without bundle.bin being
// explicitly set up (mirrors index.html loadClassBundle). A test that needs
// classes of its own adds them with addKnownClasses and takes them back.
// Note: bundle.bin must exist before running tests — run `make shim` first.
// If it is missing, all suites fail immediately with a clear message rather than
// failing silently on individual "unknown method" errors later.
// Keep the raw bytes so ensureRuntimeReady() can reuse them for shimBundle without re-reading.
let _shimBundleBytes: Uint8Array | null = null;

{
  const shimPath = new URL("../jdk-shim/bundle.bin", import.meta.url);
  try {
    _shimBundleBytes = new Uint8Array(await readFile(shimPath));
    const metas = await parseJarMeta(_shimBundleBytes);
    addKnownClasses(buildMethodRegistry(metas), buildClassInfo(metas), metas.map((meta) => meta.name));
  } catch (e: unknown) {
    throw new Error(
      `Failed to load jdk-shim/bundle.bin — run \`make shim\` before running tests.\n` +
      `Cause: ${(e as Error).message}`
    );
  }
}

// Minimal Raoh method registry for tests that reference Raoh classes.
// In production these are built dynamically from loaded JARs via buildMethodRegistry().
const RAOH_TEST_CLASS_INFO = new Map<string, KnownClassInfo>(
  ([
    ["net/unit8/raoh/builtin/StringDecoder", "net/unit8/raoh/Decoder"],
    ["net/unit8/raoh/builtin/IntDecoder", "net/unit8/raoh/Decoder"],
    ["net/unit8/raoh/builtin/DecimalDecoder", "net/unit8/raoh/Decoder"],
    ["net/unit8/raoh/FieldDecoder", "net/unit8/raoh/Decoder"],
    ["net/unit8/raoh/Ok", "net/unit8/raoh/Result"],
    ["net/unit8/raoh/Err", "net/unit8/raoh/Result"],
  ] as const).map(([cls, iface]) => [
    cls,
    { isInterface: false, isPublic: true, superClass: "java/lang/Object", interfaces: [iface], fields: new Map() },
  ]),
);

const RAOH_TEST_REGISTRY: Record<string, MethodSig> = {
  "net/unit8/raoh/ObjectDecoders.string()": { isPublic: true, owner: "net/unit8/raoh/ObjectDecoders", returnType: { className: "net/unit8/raoh/builtin/StringDecoder" }, paramTypes: [], isStatic: true },
  "net/unit8/raoh/ObjectDecoders.int_()": { isPublic: true, owner: "net/unit8/raoh/ObjectDecoders", returnType: { className: "net/unit8/raoh/builtin/IntDecoder" }, paramTypes: [], isStatic: true },
  "net/unit8/raoh/builtin/StringDecoder.nonBlank()": { isPublic: true, owner: "net/unit8/raoh/builtin/StringDecoder", returnType: { className: "net/unit8/raoh/builtin/StringDecoder" }, paramTypes: [] },
  "net/unit8/raoh/builtin/StringDecoder.trim()": { isPublic: true, owner: "net/unit8/raoh/builtin/StringDecoder", returnType: { className: "net/unit8/raoh/builtin/StringDecoder" }, paramTypes: [] },
  "net/unit8/raoh/builtin/StringDecoder.toLowerCase()": { isPublic: true, owner: "net/unit8/raoh/builtin/StringDecoder", returnType: { className: "net/unit8/raoh/builtin/StringDecoder" }, paramTypes: [] },
  "net/unit8/raoh/builtin/StringDecoder.email()": { isPublic: true, owner: "net/unit8/raoh/builtin/StringDecoder", returnType: { className: "net/unit8/raoh/builtin/StringDecoder" }, paramTypes: [] },
  "net/unit8/raoh/builtin/StringDecoder.map(Ljava/util/function/Function;)": { isPublic: true, owner: "net/unit8/raoh/builtin/StringDecoder", returnType: { className: "net/unit8/raoh/Decoder" }, paramTypes: [{ className: "java/util/function/Function", typeArgs: ["String", { className: "java/lang/Object" }] }] },
  "net/unit8/raoh/builtin/IntDecoder.range(II)": { isPublic: true, owner: "net/unit8/raoh/builtin/IntDecoder", returnType: { className: "net/unit8/raoh/builtin/IntDecoder" }, paramTypes: ["int", "int"] },
  "net/unit8/raoh/builtin/IntDecoder.map(Ljava/util/function/Function;)": { isPublic: true, owner: "net/unit8/raoh/builtin/IntDecoder", returnType: { className: "net/unit8/raoh/Decoder" }, paramTypes: [{ className: "java/util/function/Function" }] },
  "net/unit8/raoh/map/MapDecoders.field(Ljava/lang/String;Lnet/unit8/raoh/Decoder;)": { isPublic: true, owner: "net/unit8/raoh/map/MapDecoders", returnType: { className: "net/unit8/raoh/FieldDecoder" }, paramTypes: ["String", { className: "net/unit8/raoh/Decoder" }], isStatic: true },
  "net/unit8/raoh/map/MapDecoders.combine(Lnet/unit8/raoh/Decoder;Lnet/unit8/raoh/Decoder;)": { isPublic: true, owner: "net/unit8/raoh/map/MapDecoders", returnType: { className: "net/unit8/raoh/combinator/Combiner2" }, paramTypes: [{ className: "net/unit8/raoh/Decoder" }, { className: "net/unit8/raoh/Decoder" }], isStatic: true },
  "net/unit8/raoh/combinator/Combiner2.map(Ljava/util/function/BiFunction;)": { isPublic: true, owner: "net/unit8/raoh/combinator/Combiner2", returnType: { className: "net/unit8/raoh/Decoder" }, paramTypes: [{ className: "java/util/function/BiFunction" }] },
  "net/unit8/raoh/Decoder.decode(Ljava/lang/Object;)": { isPublic: true, owner: "net/unit8/raoh/Decoder", returnType: { className: "net/unit8/raoh/Result" }, paramTypes: [{ className: "java/lang/Object" }], isInterface: true },
  "net/unit8/raoh/Result.getOrThrow()": { isPublic: true, owner: "net/unit8/raoh/Result", returnType: { className: "java/lang/Object" }, paramTypes: [], isInterface: true },
};

// Helper: parse single class (convenience wrapper)
function parse(tokens: ReturnType<typeof lex>) {
  return parseAll(tokens)[0];
}

/** The first class of a compilation unit, with its names resolved (JLS 6.5). */
function parseBound(tokens: ReturnType<typeof lex>) {
  const tops = parseAll(tokens);
  bindUnit(tops);
  return tops[0];
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Read u16 big-endian from Uint8Array */
function u16(buf: Uint8Array, offset: number): number {
  return (buf[offset] << 8) | buf[offset + 1];
}

/** Read u32 big-endian from Uint8Array */
function u32(buf: Uint8Array, offset: number): number {
  return ((buf[offset] << 24) | (buf[offset + 1] << 16) | (buf[offset + 2] << 8) | buf[offset + 3]) >>> 0;
}

/** Check .class magic and version */
// Every compilation's class files, checked by the JDK's verifier at the end.
const compilations: Uint8Array[][] = [];
// What `run()` of a compilation returned on 199xVM, which HotSpot is to return too, by the compilation's index.
const runs = new Map<number, { className: string; result: string }>();

function compile(source: string, implicitClassName?: string): Uint8Array {
  const out = compileSource(source, implicitClassName);
  compilations.push(classFilesOf(out));
  return out;
}

function classFilesOf(out: Uint8Array): Uint8Array[] {
  if (u32(out, 0) === 0xcafebabe) return [out];
  const files: Uint8Array[] = [];
  for (let off = 0; off < out.length; off += 4 + u32(out, off)) files.push(out.subarray(off + 4, off + 4 + u32(out, off)));
  return files;
}

function assertValidClassFile(bytes: Uint8Array) {
  assert.equal(u32(bytes, 0), 0xcafebabe, "magic number");
  const major = u16(bytes, 6);
  assert.ok(major >= 45 && major <= 70, `class file major version in range: ${major}`);
}

/** Extract the class name from a .class binary (best-effort) */
function readClassName(bytes: Uint8Array): string {
  // Skip magic(4) + minor(2) + major(2) = 8 bytes
  // Then parse constant pool count
  const cpCount = u16(bytes, 8);
  let pos = 10;
  const utf8Strings: Map<number, string> = new Map();
  const classEntries: Map<number, number> = new Map(); // classIdx -> nameIdx

  for (let i = 1; i < cpCount; i++) {
    const tag = bytes[pos++];
    if (tag === 1) {
      // Utf8
      const len = u16(bytes, pos); pos += 2;
      const str = new TextDecoder().decode(bytes.slice(pos, pos + len));
      utf8Strings.set(i, str);
      pos += len;
    } else if (tag === 7) {
      // Class
      const nameIdx = u16(bytes, pos); pos += 2;
      classEntries.set(i, nameIdx);
    } else if (tag === 8) {
      pos += 2; // String -> utf8 ref
    } else if (tag === 9 || tag === 10 || tag === 11 || tag === 12) {
      pos += 4; // two u16s
    } else if (tag === 3 || tag === 4) {
      pos += 4; // int/float
    } else if (tag === 5 || tag === 6) {
      pos += 8; i++; // long/double take two slots
    } else if (tag === 15) {
      pos += 3;
    } else if (tag === 16) {
      pos += 2;
    } else if (tag === 17 || tag === 18) {
      pos += 4;
    } else if (tag === 19 || tag === 20) {
      pos += 2;
    }
  }

  // After CP: access_flags(2), this_class(2)
  const thisClassIdx = u16(bytes, pos + 2);
  const nameIdx = classEntries.get(thisClassIdx);
  if (nameIdx !== undefined) return utf8Strings.get(nameIdx) ?? "";
  return "";
}

/**
 * Read a class file as JVMS 4.1 lays it out, independently of the compiler's
 * own reader: its access flags, constant pool, and every attribute at each
 * place one may be (JVMS 4.7, table 4.7-C), the class, a field, a method and a
 * record component, by where it is: `C` for the class, `C.f` for a field or a
 * record component (`C.f` of kind "component"), and `C.m(D)R` for a method.
 */
function parseClassFile(bytes: Uint8Array) {
  const cpCount = u16(bytes, 8);
  let pos = 10;
  const utf8Strings: Map<number, string> = new Map();
  const classEntries: Map<number, number> = new Map();
  const decoder = new TextDecoder();
  for (let i = 1; i < cpCount; i++) {
    const tag = bytes[pos++];
    if (tag === 1) {
      const len = u16(bytes, pos); pos += 2;
      utf8Strings.set(i, decoder.decode(bytes.subarray(pos, pos + len)));
      pos += len;
    } else if (tag === 7) {
      classEntries.set(i, u16(bytes, pos)); pos += 2;
    } else if (tag === 8) { pos += 2;
    } else if (tag === 9 || tag === 10 || tag === 11 || tag === 12) { pos += 4;
    } else if (tag === 3 || tag === 4) { pos += 4;
    } else if (tag === 5 || tag === 6) { pos += 8; i++;
    } else if (tag === 15) { pos += 3;
    } else if (tag === 16) { pos += 2;
    } else if (tag === 17 || tag === 18) { pos += 4;
    } else if (tag === 19 || tag === 20) { pos += 2;
    } else { throw new Error(`unknown CP tag ${tag} at pos ${pos - 1}`);
    }
  }

  const utf8 = (i: number) => utf8Strings.get(i) ?? "";
  const classAccessFlags = u16(bytes, pos);
  const name = utf8(classEntries.get(u16(bytes, pos + 2)) ?? 0);
  pos += 6; // access_flags, this_class, super_class
  pos += 2 + u16(bytes, pos) * 2; // interfaces
  const attributes: { kind: "class" | "field" | "method" | "component"; location: string; name: string; data: Uint8Array }[] = [];
  /** The attributes at `pos`, of the place `location` of kind `kind`. */
  const readAttributes = (kind: (typeof attributes)[number]["kind"], location: string) => {
    const count = u16(bytes, pos); pos += 2;
    for (let a = 0; a < count; a++) {
      const attrName = utf8(u16(bytes, pos));
      const length = u32(bytes, pos + 2);
      attributes.push({ kind, location, name: attrName, data: bytes.subarray(pos + 6, pos + 6 + length) });
      pos += 6 + length;
    }
  };
  const fieldFlags: Map<string, number> = new Map();
  const methodFlags: Map<string, number> = new Map();
  for (const [kind, flags] of [["field", fieldFlags], ["method", methodFlags]] as const) {
    const count = u16(bytes, pos); pos += 2;
    for (let i = 0; i < count; i++) {
      const af = u16(bytes, pos), memberName = utf8(u16(bytes, pos + 2)), descriptor = utf8(u16(bytes, pos + 4));
      pos += 6;
      flags.set(memberName, af);
      readAttributes(kind, kind === "field" ? `${name}.${memberName}` : `${name}.${memberName}${descriptor}`);
    }
  }
  readAttributes("class", name);
  // A record component has attributes of its own, in the Record attribute (JVMS 4.7.30).
  const record = attributes.find(a => a.kind === "class" && a.name === "Record");
  if (record) {
    const end = pos;
    pos = record.data.byteOffset - bytes.byteOffset;
    const count = u16(bytes, pos); pos += 2;
    for (let i = 0; i < count; i++) {
      const componentName = utf8(u16(bytes, pos));
      pos += 4; // name_index, descriptor_index
      readAttributes("component", `${name}.${componentName}`);
    }
    pos = end;
  }
  const classAttrs = new Map(attributes.filter(a => a.kind === "class").map(a => [a.name, a.data]));
  return { name, classAccessFlags, fieldFlags, methodFlags, classAttrs, attributes, utf8Strings, classEntries };
}

let runtimeReady: Promise<void> | null = null;
let shimBundle: Uint8Array | null = null;

async function ensureRuntimeReady(): Promise<void> {
  if (!runtimeReady) {
    runtimeReady = (async () => {
      const wasmBytes = await readFile(new URL("../jvm-core/pkg/jvm_core_bg.wasm", import.meta.url));
      await initJvm({ module_or_path: wasmBytes });
      // Reuse bytes already loaded at module init; avoids a second read of bundle.bin.
      shimBundle = _shimBundleBytes ?? new Uint8Array(await readFile(new URL("../jdk-shim/bundle.bin", import.meta.url)));
    })();
  }
  await runtimeReady;
}

function toBundle(classBytes: Uint8Array): Uint8Array {
  if (classBytes.length >= 4 &&
      classBytes[0] === 0xca && classBytes[1] === 0xfe &&
      classBytes[2] === 0xba && classBytes[3] === 0xbe) {
    const out = new Uint8Array(4 + classBytes.length);
    const n = classBytes.length;
    out[0] = (n >> 24) & 0xff;
    out[1] = (n >> 16) & 0xff;
    out[2] = (n >> 8) & 0xff;
    out[3] = n & 0xff;
    out.set(classBytes, 4);
    return out;
  }
  return classBytes;
}

async function runSnippet(source: string, className: string): Promise<string> {
  await ensureRuntimeReady();
  const user = toBundle(compile(source));
  const result = run_static(shimBundle!, user, className, "run", "()Ljava/lang/String;");
  runs.set(compilations.length - 1, { className: className.replaceAll("/", "."), result });
  return result;
}

/**
 * Compile `source` and expect `className.run()` to return `result` on
 * HotSpot, which the class-file checks run it on (see "Class files"), without
 * running it on this VM: for what the compiler decides, not what the VM does.
 */
function expectOnHotSpot(source: string, className: string, result: string): void {
  compile(source);
  runs.set(compilations.length - 1, { className, result });
}

/**
 * Run `fn` with the classes the compilation units `library` compile to known
 * to the compiler, as classes of other compilations are: each unit is
 * compiled against the ones before it. `fn` gets their class files.
 */
async function withLibrary<T>(library: string[], fn: (files: Uint8Array[]) => T | Promise<T>): Promise<T> {
  const files: Uint8Array[] = [];
  const restores: (() => void)[] = [];
  try {
    for (const unit of library) {
      const metas = compileToClassFiles(unit).map(c => (files.push(c.bytes), parseClassMeta(c.bytes)));
      restores.push(addKnownClasses(buildMethodRegistry(metas), buildClassInfo(metas), metas.map(m => m.name)));
    }
    return await fn(files);
  } finally {
    for (const restore of restores.reverse()) restore();
  }
}

/** `run()` of class `className` that `source` declares, compiled against `library` (see withLibrary), on 199xVM with the library's classes. */
async function runWithLibrary(library: string[], source: string, className: string): Promise<string> {
  await ensureRuntimeReady();
  return withLibrary(library, files => {
    const all = [...files, ...classFilesOf(compileSource(source))];
    compilations.push(all);
    const bundle = new Uint8Array(all.reduce((n, f) => n + 4 + f.length, 0));
    let off = 0;
    for (const f of all) { bundle.set(toBundle(f), off); off += 4 + f.length; }
    const result = run_static(shimBundle!, bundle, className, "run", "()Ljava/lang/String;");
    runs.set(compilations.length - 1, { className: className.replaceAll("/", "."), result });
    return result;
  });
}

// ---------------------------------------------------------------------------
// Lexer tests
// ---------------------------------------------------------------------------

describe("Lexer", () => {
  test("empty source produces EOF", () => {
    const tokens = lex("");
    assert.equal(tokens.length, 1);
    assert.equal(tokens[0].kind, TokenKind.EOF);
  });

  test("keywords", () => {
    const tokens = lex("public class static return assert synchronized");
    assert.equal(tokens[0].kind, TokenKind.KwPublic);
    assert.equal(tokens[1].kind, TokenKind.KwClass);
    assert.equal(tokens[2].kind, TokenKind.KwStatic);
    assert.equal(tokens[3].kind, TokenKind.KwReturn);
    assert.equal(tokens[4].kind, TokenKind.KwAssert);
    assert.equal(tokens[5].kind, TokenKind.KwSynchronized);
  });

  test("integer literals", () => {
    const tokens = lex("0 42 -1");
    assert.equal(tokens[0].kind, TokenKind.IntLiteral);
    assert.equal(tokens[0].value, "0");
    assert.equal(tokens[1].kind, TokenKind.IntLiteral);
    assert.equal(tokens[1].value, "42");
    assert.equal(tokens[2].kind, TokenKind.Minus);
    assert.equal(tokens[3].kind, TokenKind.IntLiteral);
    assert.equal(tokens[3].value, "1");
  });

  test("string literals", () => {
    const tokens = lex('"Hello, World!"');
    assert.equal(tokens[0].kind, TokenKind.StringLiteral);
    assert.equal(tokens[0].value, "Hello, World!");
  });

  test("string escape sequences", () => {
    const tokens = lex('"line1\\nline2\\ttab"');
    assert.equal(tokens[0].kind, TokenKind.StringLiteral);
    assert.equal(tokens[0].value, "line1\nline2\ttab");
  });

  test("unicode escapes are translated before tokenization", () => {
    const tokens = lex("cl\\u0061ss");
    assert.equal(tokens[0].kind, TokenKind.KwClass);
    assert.equal(tokens[0].value, "class");
  });

  test("unicode escapes with repeated u are translated", () => {
    const tokens = lex("\\uuuu0069nt x = 1;");
    assert.equal(tokens[0].kind, TokenKind.KwInt);
  });

  test("invalid unicode escape reports location", () => {
    assert.throws(() => lex("a\\u00G0"), /Invalid Unicode escape: \\u00G0 at line 1:2/);
    assert.throws(() => lex("a\\u0"), /Invalid Unicode escape sequence at line 1:2/);
  });

  test("unicode escape line/col follows translated line terminator", () => {
    assert.throws(() => lex("\\u000A\\u00G0"), /Invalid Unicode escape: \\u00G0 at line 2:1/);
  });

  test("unicode escape line/col treats CRLF as single line terminator", () => {
    assert.throws(() => lex("\\u000D\n\\u00G0"), /Invalid Unicode escape: \\u00G0 at line 2:1/);
  });

  test("unicode identifier is accepted", () => {
    const tokens = lex("int 名前 = 1;");
    assert.equal(tokens[0].kind, TokenKind.KwInt);
    assert.equal(tokens[1].kind, TokenKind.Ident);
    assert.equal(tokens[1].value, "名前");
  });

  test("non-BMP unicode identifier is accepted", () => {
    const tokens = lex("int 𩸽 = 1;");
    assert.equal(tokens[1].kind, TokenKind.Ident);
    assert.equal(tokens[1].value, "𩸽");
    assert.equal(tokens[2].kind, TokenKind.Assign);
    assert.equal(tokens[2].col, 8); // 'int ' (4) + surrogate pair (2) + space + '='
  });

  test("text block literal tokenizes as string literal", () => {
    const tokens = lex(`"""
hello
world
"""`);
    assert.equal(tokens[0].kind, TokenKind.StringLiteral);
    assert.equal(tokens[0].value, "hello\nworld\n");
  });

  test("malformed underscore in number literal is rejected", () => {
    assert.throws(() => lex("1_"));
    assert.throws(() => lex("0x_FF"));
    assert.throws(() => lex("1__2"));
  });

  test("invalid escape sequence is rejected", () => {
    assert.throws(() => lex("\"\\q\""), /Invalid escape sequence/);
    assert.throws(() => lex("'\\x'"), /Invalid escape sequence/);
  });

  test("invalid escape points to escape position, not literal start", () => {
    assert.throws(() => lex("\"ab\\q\""), /Invalid escape sequence at line 1:4/);
  });

  test("text block opening without line terminator is rejected", () => {
    assert.throws(() => lex("\"\"\"x\"\"\""), /Text block opening delimiter/);
  });

  test("text block opening allows horizontal whitespace before newline", () => {
    const tokens = lex("\"\"\"   \nhi\n\"\"\"");
    assert.equal(tokens[0].kind, TokenKind.StringLiteral);
    assert.equal(tokens[0].value, "hi\n");
  });

  test("CRLF-normalized text block opening still accepted", () => {
    const tokens = lex("\"\"\"\r\nok\r\n\"\"\"");
    assert.equal(tokens[0].kind, TokenKind.StringLiteral);
    assert.equal(tokens[0].value, "ok\n");
  });

  test("floating-point forms with dot/exponent are tokenized", () => {
    const tokens = lex(".5 1. 1e3 2.5f");
    assert.equal(tokens[0].kind, TokenKind.DoubleLiteral);
    assert.equal(tokens[1].kind, TokenKind.DoubleLiteral);
    assert.equal(tokens[2].kind, TokenKind.DoubleLiteral);
    assert.equal(tokens[3].kind, TokenKind.FloatLiteral);
  });

  test("hex floating-point literals are tokenized", () => {
    const tokens = lex("0x1.fp3 0x1p-1");
    assert.equal(tokens[0].kind, TokenKind.DoubleLiteral);
    assert.equal(tokens[1].kind, TokenKind.DoubleLiteral);
  });

  test("underscore is rejected as identifier", () => {
    assert.throws(() => lex("_"), /reserved keyword/);
  });

  test("legacy reserved keywords are tokenized", () => {
    const tokens = lex("native strictfp transient volatile const goto throws");
    assert.equal(tokens[0].kind, TokenKind.KwNative);
    assert.equal(tokens[1].kind, TokenKind.KwStrictfp);
    assert.equal(tokens[2].kind, TokenKind.KwTransient);
    assert.equal(tokens[3].kind, TokenKind.KwVolatile);
    assert.equal(tokens[4].kind, TokenKind.KwConst);
    assert.equal(tokens[5].kind, TokenKind.KwGoto);
    assert.equal(tokens[6].kind, TokenKind.KwThrows);
  });

  test("contextual keywords are identifiers and non-sealed is a keyword", () => {
    // Contextual keywords are identifiers to the lexer (JLS 3.9); `non-sealed` is a keyword.
    const tokens = lex("module open requires transitive exports opens to uses provides with sealed permits non-sealed");
    for (const t of tokens.slice(0, 12)) assert.equal(t.kind, TokenKind.Ident);
    assert.equal(tokens[12].kind, TokenKind.KwNonSealed);
  });

  test("ellipsis token is recognized", () => {
    const tokens = lex("int... args");
    assert.equal(tokens[1].kind, TokenKind.Ellipsis);
  });

  test("malformed prefixed literals are rejected", () => {
    assert.throws(() => lex("0b102"), /Malformed binary literal/);
    assert.throws(() => lex("08"), /Malformed/);
    assert.throws(() => lex("0x"), /Malformed hexadecimal literal/);
  });

  test("valid underscored numerics are accepted", () => {
    const tokens = lex("1_000 0xCAFE_BABE 0b1010_0001 07_7 1_2.3_4e5_6");
    assert.equal(tokens[0].kind, TokenKind.IntLiteral);
    assert.equal(tokens[1].kind, TokenKind.IntLiteral);
    assert.equal(tokens[2].kind, TokenKind.IntLiteral);
    assert.equal(tokens[3].kind, TokenKind.IntLiteral);
    assert.equal(tokens[4].kind, TokenKind.DoubleLiteral);
  });

  test("invalid underscore placement around exponent/suffix is rejected", () => {
    assert.throws(() => lex("1e_1"), /Malformed number literal/);
    assert.throws(() => lex("1e1_"), /Malformed number literal/);
    assert.throws(() => lex("0x1p_1"), /Malformed hexadecimal literal|Malformed number literal/);
    assert.throws(() => lex("0x1p1_"), /Malformed hexadecimal literal|Malformed number literal/);
    assert.throws(() => lex("0x1."), /Malformed hexadecimal floating-point literal/);
    assert.throws(() => lex("0x1._p1"), /Malformed hexadecimal floating-point literal/);
  });

  test("hex int followed by class literal separator is tokenized", () => {
    const tokens = lex("0x1.class");
    assert.equal(tokens[0].kind, TokenKind.IntLiteral);
    assert.equal(tokens[1].kind, TokenKind.Dot);
    assert.equal(tokens[2].kind, TokenKind.KwClass);
  });

  test("numeric prefix diagnostics are specific", () => {
    assert.throws(() => lex("0b"), /Malformed binary literal/);
    assert.throws(() => lex("0b2"), /Malformed binary literal/);
    assert.throws(() => lex("0x"), /Malformed hexadecimal literal/);
    assert.throws(() => lex("0x_1"), /Malformed hexadecimal literal/);
  });

  test("separator token conformance set", () => {
    const tokens = lex("( ) { } [ ] ; , . ... @ ::");
    const kinds = tokens.slice(0, -1).map(t => t.kind);
    assert.deepEqual(kinds, [
      TokenKind.LParen, TokenKind.RParen,
      TokenKind.LBrace, TokenKind.RBrace,
      TokenKind.LBracket, TokenKind.RBracket,
      TokenKind.Semi, TokenKind.Comma, TokenKind.Dot, TokenKind.Ellipsis, TokenKind.At, TokenKind.ColonColon,
    ]);
  });

  test("operator token conformance set", () => {
    const tokens = lex("= == != < > <= >= + - * / % ! ~ && || & | ^ << >> >>> += -= *= /= %= &= |= ^= <<= >>= >>>= ++ -- ? : ->");
    const kinds = tokens.slice(0, -1).map(t => t.kind);
    assert.deepEqual(kinds, [
      TokenKind.Assign, TokenKind.Eq, TokenKind.Ne, TokenKind.Lt, TokenKind.Gt, TokenKind.Le, TokenKind.Ge,
      TokenKind.Plus, TokenKind.Minus, TokenKind.Star, TokenKind.Slash, TokenKind.Percent, TokenKind.Not, TokenKind.BitNot,
      TokenKind.And, TokenKind.Or, TokenKind.BitAnd, TokenKind.BitOr, TokenKind.BitXor,
      TokenKind.ShiftLeft, TokenKind.ShiftRight, TokenKind.ShiftUnsigned,
      TokenKind.PlusAssign, TokenKind.MinusAssign, TokenKind.StarAssign, TokenKind.SlashAssign, TokenKind.PercentAssign,
      TokenKind.AndAssign, TokenKind.OrAssign, TokenKind.XorAssign, TokenKind.ShiftLeftAssign, TokenKind.ShiftRightAssign, TokenKind.ShiftUnsignedAssign,
      TokenKind.PlusPlus, TokenKind.MinusMinus, TokenKind.Question, TokenKind.Colon, TokenKind.Arrow,
    ]);
  });

  test("char literal supports octal escape", () => {
    const tokens = lex("'\\141'");
    assert.equal(tokens[0].kind, TokenKind.CharLiteral);
    assert.equal(tokens[0].value, String("a".charCodeAt(0)));
  });

  test("text block line continuation escape is accepted", () => {
    const tokens = lex(`"""
abc\\
def
"""`);
    assert.equal(tokens[0].kind, TokenKind.StringLiteral);
    assert.equal(tokens[0].value, "abcdef\n");
  });

  test("operators", () => {
    const tokens = lex("== != <= >= && || ++ -- ::");
    const kinds = tokens.slice(0, -1).map(t => t.kind);
    assert.deepEqual(kinds, [
      TokenKind.Eq, TokenKind.Ne, TokenKind.Le, TokenKind.Ge,
      TokenKind.And, TokenKind.Or, TokenKind.PlusPlus, TokenKind.MinusMinus, TokenKind.ColonColon,
    ]);
  });

  test("bitwise/shift and compound assignment operators", () => {
    const tokens = lex("& | ^ ~ << <<= *= /= %= &= |= ^= >>= >>>= >>>");
    const kinds = tokens.slice(0, -1).map(t => t.kind);
    assert.deepEqual(kinds, [
      TokenKind.BitAnd, TokenKind.BitOr, TokenKind.BitXor, TokenKind.BitNot,
      TokenKind.ShiftLeft, TokenKind.ShiftLeftAssign,
      TokenKind.StarAssign, TokenKind.SlashAssign, TokenKind.PercentAssign,
      TokenKind.AndAssign, TokenKind.OrAssign, TokenKind.XorAssign,
      TokenKind.ShiftRightAssign,
      TokenKind.ShiftUnsignedAssign,
      TokenKind.ShiftUnsigned,
    ]);
  });

  test("line comments are skipped", () => {
    const tokens = lex("// this is a comment\n42");
    assert.equal(tokens[0].kind, TokenKind.IntLiteral);
    assert.equal(tokens[0].value, "42");
  });

  test("lone CR is treated as line terminator", () => {
    const tokens = lex("int a = 1;\rint b = 2;");
    const secondInt = tokens.find((t, i) => i > 0 && t.kind === TokenKind.KwInt);
    assert.ok(secondInt);
    assert.equal(secondInt.line, 2);
    assert.equal(secondInt.col, 1);
  });

  test("block comments are skipped", () => {
    const tokens = lex("/* block\ncomment */42");
    assert.equal(tokens[0].kind, TokenKind.IntLiteral);
    assert.equal(tokens[0].value, "42");
  });

  test("bool literals", () => {
    const tokens = lex("true false");
    assert.equal(tokens[0].kind, TokenKind.BoolLiteral);
    assert.equal(tokens[0].value, "true");
    assert.equal(tokens[1].kind, TokenKind.BoolLiteral);
    assert.equal(tokens[1].value, "false");
  });

  test("null literal", () => {
    const tokens = lex("null");
    assert.equal(tokens[0].kind, TokenKind.NullLiteral);
  });

  test("ternary operator tokens", () => {
    const tokens = lex("a ? b : c");
    assert.equal(tokens[0].kind, TokenKind.Ident);
    assert.equal(tokens[1].kind, TokenKind.Question);
    assert.equal(tokens[2].kind, TokenKind.Ident);
    assert.equal(tokens[3].kind, TokenKind.Colon);
    assert.equal(tokens[4].kind, TokenKind.Ident);
  });
});

// ---------------------------------------------------------------------------
// Parser tests
// ---------------------------------------------------------------------------

describe("Parser", () => {
  test("minimal class", () => {
    const src = "public class Hello {}";
    const cls = parse(lex(src));
    assert.equal(cls.name, "Hello");
    assert.equal(cls.methods.length, 0);
    assert.equal(cls.fields.length, 0);
  });

  test("static method with return", () => {
    const src = `public class Foo {
      public static String run() {
        return "hi";
      }
    }`;
    const cls = parse(lex(src));
    assert.equal(cls.methods.length, 1);
    const m = cls.methods[0];
    assert.equal(m.name, "run");
    assert.equal(m.isStatic, true);
    // A type is as written until the binder resolves it.
    assert.deepEqual(m.returnType, { className: "", written: "String" });
    assert.equal(m.body.length, 1);
    assert.equal(m.body[0].kind, "return");
  });

  test("instance method and field", () => {
    const src = `public class Counter {
      int count;
      public void increment() {
        count = count + 1;
      }
    }`;
    const cls = parse(lex(src));
    assert.equal(cls.fields.length, 1);
    assert.equal(cls.fields[0].name, "count");
    assert.equal(cls.fields[0].type, "int");
    assert.equal(cls.methods.length, 1);
    assert.equal(cls.methods[0].name, "increment");
    assert.equal(cls.methods[0].isStatic, false);
  });

  test("if/else statement", () => {
    const src = `public class Cond {
      public static String run() {
        int x = 5;
        if (x > 3) {
          return "big";
        } else {
          return "small";
        }
      }
    }`;
    const cls = parse(lex(src));
    const body = cls.methods[0].body;
    assert.equal(body.length, 2);
    assert.equal(body[1].kind, "if");
    const ifStmt = body[1] as { kind: "if"; else_?: unknown[] };
    assert.ok(ifStmt.else_ !== undefined);
  });

  test("while loop", () => {
    const src = `public class Loop {
      public static String run() {
        int i = 0;
        while (i < 10) {
          i = i + 1;
        }
        return "done";
      }
    }`;
    const cls = parse(lex(src));
    const body = cls.methods[0].body;
    assert.equal(body[1].kind, "while");
  });

  test("for loop", () => {
    const src = `public class ForLoop {
      public static String run() {
        int sum = 0;
        for (int i = 0; i < 5; i++) {
          sum = sum + i;
        }
        return "done";
      }
    }`;
    const cls = parse(lex(src));
    const body = cls.methods[0].body;
    assert.equal(body[1].kind, "for");
  });

  test("method call chain", () => {
    const src = `public class Chain {
      public static String run() {
        String s = "hello";
        return s.length() + "";
      }
    }`;
    const cls = parse(lex(src));
    assert.equal(cls.methods.length, 1);
  });

  test("new expression", () => {
    const src = `public class NewTest {
      public static String run() {
        StringBuilder sb = new StringBuilder();
        return sb.toString();
      }
    }`;
    const cls = parse(lex(src));
    const body = cls.methods[0].body;
    const decl = body[0] as { kind: "varDecl"; init?: { kind: string } };
    assert.equal(decl.kind, "varDecl");
    assert.equal(decl.init?.kind, "newExpr");
  });

  test("binary arithmetic expressions", () => {
    const src = `public class Arith {
      public static String run() {
        int x = 2 + 3 * 4;
        return "" + x;
      }
    }`;
    const cls = parse(lex(src));
    assert.equal(cls.methods.length, 1);
  });

  test("bitwise and shift expressions parse", () => {
    const src = `public class BitOps {
      public static int run() {
        return 1 | 2 ^ 3 & 4 << 1;
      }
    }`;
    const cls = parse(lex(src));
    const ret = cls.methods[0].body[0];
    assert.equal(ret.kind, "return");
    assert.equal(ret.value?.kind, "binary");
  });

  test("a package declaration puts the unit's classes in the package (JLS 7.4.1)", () => {
    const src = `package com.example;
    import java.util.List;
    public class Pkg {}`;
    const cls = parse(lex(src));
    assert.equal(cls.name, "com/example/Pkg");
  });

  test("extends clause", () => {
    const src = `public class Child extends Parent {}`;
    const cls = parse(lex(src));
    assert.equal(cls.superType?.written, "Parent");
  });

  test("extends clause resolves imported JDK type", () => {
    const src = `import java.util.concurrent.RecursiveTask;
    public class Child extends RecursiveTask {}`;
    const cls = parseBound(lex(src));
    assert.equal(cls.superClass, "java/util/concurrent/RecursiveTask");
  });

  test("ternary expression", () => {
    const src = `public class Ternary {
      public static String run() {
        int x = 5;
        int y = x > 3 ? 10 : 20;
        return "" + y;
      }
    }`;
    const cls = parse(lex(src));
    assert.equal(cls.methods.length, 1);
  });

  test("multiple classes with parseAll", () => {
    const src = `public class A {}
    public class B {}`;
    const classes = parseAll(lex(src));
    assert.equal(classes.length, 2);
    assert.equal(classes[0].name, "A");
    assert.equal(classes[1].name, "B");
  });

  test("static nested class parses with mangled name", () => {
    const src = `public class Outer {
      static class Inner {
        int x;
        int getX() { return x; }
      }
    }`;
    const classes = parseAll(lex(src));
    assert.equal(classes.length, 1);
    assert.equal(classes[0].name, "Outer");
    assert.equal(classes[0].nestedClasses.length, 1);
    assert.equal(classes[0].nestedClasses[0].name, "Outer$Inner");
    assert.equal(classes[0].nestedClasses[0].fields.length, 1);
    assert.equal(classes[0].nestedClasses[0].methods.length, 1);
  });

  test("array type in parameters", () => {
    const src = `public class ArrParam {
      public static void sort(int[] arr) {}
    }`;
    const cls = parse(lex(src));
    const param = cls.methods[0].params[0];
    assert.deepEqual(param.type, { array: "int" });
  });

  test("lambda expression parses", () => {
    const src = `import java.util.function.Function;
    public class Lambda {
      public static void run() {
        Function f = x -> x;
      }
    }`;
    const cls = parse(lex(src));
    assert.equal(cls.methods.length, 1);
    assert.equal(cls.methods[0].body[0].kind, "varDecl");
  });

  test("method reference parses", () => {
    const src = `import java.util.function.Function;
    public class MR {
      public static void run() {
        Function f = String::length;
      }
    }`;
    const cls = parse(lex(src));
    const vd = cls.methods[0].body[0] as { kind: "varDecl"; init?: { kind: string } };
    assert.equal(vd.init?.kind, "methodRef");
  });

  test("constructor method reference parses", () => {
    const src = `import java.util.function.Supplier;
    public class MRCtor {
      public static void run() {
        Supplier s = StringBuilder::new;
      }
    }`;
    const cls = parse(lex(src));
    const vd = cls.methods[0].body[0] as { kind: "varDecl"; init?: { kind: string; isConstructor?: boolean } };
    assert.equal(vd.init?.kind, "methodRef");
    assert.equal(vd.init?.isConstructor, true);
  });

  test("switch statement parses", () => {
    const src = `public class Sw {
      public static int run(int x) {
        switch (x) {
          case 1 -> { x = 10; }
          default -> { x = 20; }
        }
        return x;
      }
    }`;
    const cls = parse(lex(src));
    assert.equal(cls.methods[0].body[0].kind, "switch");
  });

  test("switch expression parses", () => {
    const src = `public class SwExpr {
      public static int run(int x) {
        int y = switch (x) {
          case 1 -> 10;
          default -> 20;
        };
        return y;
      }
    }`;
    const cls = parse(lex(src));
    const vd = cls.methods[0].body[0] as { kind: "varDecl"; init?: { kind: string } };
    assert.equal(vd.init?.kind, "switchExpr");
  });

  test("switch with guard parses", () => {
    const src = `public class SwGuard {
      public static String run(Object v) {
        switch (v) {
          case String s when s.length() > 0 -> { return s; }
          default -> { return "x"; }
        }
      }
    }`;
    const cls = parse(lex(src));
    assert.equal(cls.methods[0].body[0].kind, "switch");
  });

  test("switch expression with boolean labels parses", () => {
    const src = `public class SwBool {
      public static int run(boolean b) {
        int x = switch (b) {
          case true -> 1;
          case false -> 0;
        };
        return x;
      }
    }`;
    const cls = parse(lex(src));
    const vd = cls.methods[0].body[0] as { kind: "varDecl"; init?: { kind: string } };
    assert.equal(vd.init?.kind, "switchExpr");
  });

  test("a parenthesized pattern in a switch label is rejected (removed in Java 21)", () => {
    assert.throws(() => parse(lex(`public class SwParenPattern {
      public static String run(Object v) {
        return switch (v) {
          case (String s) -> s;
          default -> "x";
        };
      }
    }`)));
  });

  test("instanceof rejects a parenthesized pattern, as javac does since Java 21", () => {
    const src = `public class InstParen {
      public static String run(Object v) {
        if (v instanceof (String s)) {
          return s;
        }
        return "x";
      }
    }`;
    assert.throws(() => parse(lex(src)), /Illegal start of type/);
  });

  test("switch with record pattern parses", () => {
    const src = `record Point(int x, int y) {
      public static int run(Object v) {
        return switch (v) {
          case Point(int a, int b) -> a + b;
          default -> 0;
        };
      }
    }`;
    const cls = parse(lex(src));
    assert.equal(cls.kind, "record");
  });

  test("instanceof with record pattern parses", () => {
    const src = `record Pair(int x, int y) {
      public static int run(Object v) {
        if (v instanceof Pair(int a, int b)) {
          return a + b;
        }
        return 0;
      }
    }`;
    const cls = parse(lex(src));
    assert.equal(cls.kind, "record");
  });

  test("interface declaration parses", () => {
    const src = `public interface Named extends java.io.Serializable {
      String name();
      default String label() { return name(); }
      static String kind() { return "iface"; }
    }`;
    const cls = parseBound(lex(src));
    assert.equal(cls.kind, "interface");
    assert.ok((cls.interfaces ?? []).includes("java/io/Serializable"));
    assert.ok(cls.methods.some(m => m.name === "name" && m.implementation === "abstract"));
    assert.ok(cls.methods.some(m => m.name === "label" && !m.implementation));
  });

  test("enum declaration parses", () => {
    const src = `public enum Color { RED, GREEN, BLUE; }`;
    const cls = parseBound(lex(src));
    assert.equal(cls.kind, "enum");
    assert.equal(cls.fields.filter(f => f.isEnumConstant).length, 3);
    assert.equal(cls.fields[0].name, "RED");
    assert.equal(cls.superClass, "java/lang/Enum");
  });

  test("enum declaration with trailing comma parses", () => {
    const src = `public enum Color { RED, GREEN, }`;
    const cls = parse(lex(src));
    assert.equal(cls.kind, "enum");
    assert.equal(cls.fields.length, 2);
    assert.equal(cls.fields[1].name, "GREEN");
  });

  test("annotation declaration parses", () => {
    const src = `public @interface Info {
      String value() default "x";
    }`;
    const cls = parseBound(lex(src));
    assert.equal(cls.kind, "annotation");
    assert.ok((cls.interfaces ?? []).includes("java/lang/annotation/Annotation"));
    assert.ok(cls.methods.some(m => m.name === "value" && m.implementation === "abstract"));
  });

  test("generic class declaration with implements parses", () => {
    const src = `public class Box<T> implements java.io.Serializable {
      T value;
      public T get() { return value; }
    }`;
    const cls = parseBound(lex(src));
    assert.equal(cls.name, "Box");
    assert.ok((cls.interfaces ?? []).includes("java/io/Serializable"));
  });

  test("nested generic type closers with >> are parsed", () => {
    const src = `public class GenericNest {
      java.util.Map<String, java.util.List<Integer>> value;
    }`;
    const cls = parse(lex(src));
    assert.equal(cls.name, "GenericNest");
    assert.equal(cls.fields[0].name, "value");
  });

  test("unmatched generic closer reports parse error", () => {
    assert.throws(() => parse(lex(`public class BadGeneric {
      java.util.List<String>>> value;
    }`)), /Unmatched '>' in generic type/);
  });

  test("constructor declaration ending with semicolon is rejected", () => {
    const src = `public class BadCtor {
      BadCtor();
    }`;
    assert.throws(() => parse(lex(src)));
  });

  test("class method declaration ending with semicolon is rejected unless abstract", () => {
    const src = `public class BadMethodDecl {
      void m();
    }`;
    assert.throws(() => parse(lex(src)));
  });

  test("method throws clause is captured", () => {
    const src = `public class ThrowsDecl {
      public static void run() throws java.io.IOException {}
    }`;
    const cls = parseBound(lex(src));
    const run = cls.methods.find(m => m.name === "run");
    assert.ok(run);
    assert.deepEqual(run.throwsTypes, [{ className: "java/io/IOException" }]);
  });
  test("compact source file: parses top-level methods into implicit class", () => {
    const classes = parseAll(lex(`String run() { return "ok"; }`), "Main");
    bindUnit(classes);
    assert.equal(classes.length, 1);
    const cls = classes[0];
    assert.equal(cls.name, "Main");
    assert.equal(cls.isImplicit, true);
    assert.equal(cls.superClass, "java/lang/Object");
    assert.equal(cls.methods.length, 1);
    assert.equal(cls.methods[0].name, "run");
  });
  test("compact source file: main() is an instance method of the implicit class", () => {
    const classes = parseAll(lex(`void main() { System.out.println("hi"); }`), "Main");
    assert.equal(classes[0].methods[0].name, "main");
    assert.equal(classes[0].methods[0].isStatic, false);
  });
  test("compact source file: top-level field and method", () => {
    const classes = parseAll(lex(`static int x = 42;\nint getX() { return x; }`), "Foo");
    const cls = classes[0];
    assert.equal(cls.name, "Foo");
    assert.equal(cls.isImplicit, true);
    assert.equal(cls.fields.length, 1);
    assert.equal(cls.methods.length, 1);
  });
  test("compact source file: record before void main() is treated as compact source", () => {
    const src = `record Email(String value) {}\nrecord Age(int value) {}\nvoid main() { var e = new Email("x"); }`;
    const classes = parseAll(lex(src), "Main");
    // The records are member classes of the implicit class (JEP 512).
    assert.equal(classes.length, 1);
    const main = classes[0];
    assert.equal(main.name, "Main");
    assert.equal(main.isImplicit, true);
    assert.deepEqual(main.nestedClasses.map(c => c.name), ["Main$Email", "Main$Age"]);
  });
  test("compact source file: enum alone (no void main) is explicit class", () => {
    const src = `public enum Color { RED, GREEN, BLUE; }`;
    const classes = parseAll(lex(src), "Main");
    assert.equal(classes.length, 1);
    assert.equal(classes[0].kind, "enum");
    assert.equal(classes[0].name, "Color");
  });
  test("synchronized method modifier", () => {
    const src = `public class Sync {
      public synchronized void foo() {}
      public static synchronized int bar() { return 1; }
    }`;
    const cls = parse(lex(src));
    assert.equal(cls.methods.length, 2);
    assert.equal(cls.methods[0].name, "foo");
    assert.equal(cls.methods[0].isSynchronized, true);
    assert.equal(cls.methods[0].isStatic, false);
    assert.equal(cls.methods[1].name, "bar");
    assert.equal(cls.methods[1].isSynchronized, true);
    assert.equal(cls.methods[1].isStatic, true);
  });

  test("qualified Thread.yield call parses", () => {
    const src = `public class YieldCall {
      public static String run() {
        Thread.yield();
        return "ok";
      }
    }`;
    const cls = parse(lex(src));
    assert.equal(cls.methods[0].name, "run");
  });

  test("nested interface declaration parses", () => {
    const src = `public class Outer {
      interface In {
        String m();
      }
      static class Impl implements In {
        public String m() { return "ok"; }
      }
      public static String run() {
        In i = new Impl();
        return i.m();
      }
    }`;
    const cls = parse(lex(src));
    assert.ok(cls.nestedClasses.some(c => c.kind === "interface" && c.name.endsWith("$In")));
    assert.ok(cls.nestedClasses.some(c => c.kind === "class" && c.name.endsWith("$Impl")));
  });

  test("final class modifier is tracked", () => {
    const cls = parse(lex(`public final class Immutable { }`));
    assert.equal(cls.isFinal, true);
  });

  test("abstract class modifier is tracked", () => {
    const cls = parse(lex(`public abstract class Base { abstract void m(); }`));
    assert.equal(cls.isAbstract, true);
  });

  test("sealed class with permits clause", () => {
    const src = `public sealed class Shape permits Circle, Square {
      abstract double area();
    }`;
    const cls = parse(lex(src));
    assert.equal(cls.isSealed, true);
    assert.deepStrictEqual(cls.permittedTypes?.map(t => t.written), ["Circle", "Square"]);
  });

  test("sealed interface with permits clause", () => {
    const src = `public sealed interface Node permits Leaf, Branch { }`;
    const classes = parseAll(lex(src));
    const cls = classes[0];
    assert.equal(cls.kind, "interface");
    assert.equal(cls.isSealed, true);
    assert.deepStrictEqual(cls.permittedTypes?.map(t => t.written), ["Leaf", "Branch"]);
  });

  test("non-sealed class modifier is tracked", () => {
    const cls = parse(lex(`public non-sealed class Open extends Object { }`));
    assert.equal(cls.isNonSealed, true);
  });

  test("sealed final combination is rejected", () => {
    assert.throws(() => parse(lex(`public sealed final class X permits Y { }`)),
      /illegal combination of modifiers: final and sealed/);
  });

  test("permits without sealed is rejected", () => {
    assert.throws(() => parse(lex(`public class X permits Y { }`)),
      /permits.*sealed/i);
  });

  test("abstract final combination is rejected", () => {
    assert.throws(() => parse(lex(`public abstract final class X { }`)),
      /abstract.*final/i);
  });

  test("sealed class without permits or subclasses is rejected", () => {
    assert.throws(() => compile(`public sealed class X { }`), /sealed class X must have subclasses/i);
  });

  test("volatile on method is rejected", () => {
    assert.throws(() => parse(lex(`public class X { volatile void m() {} }`)),
      /modifier volatile not allowed here/);
  });

  test("transient on method is rejected", () => {
    assert.throws(() => parse(lex(`public class X { transient void m() {} }`)),
      /modifier transient not allowed here/);
  });

  test("non-sealed on record is rejected", () => {
    assert.throws(() => parse(lex(`public non-sealed record Point(int x, int y) { }`)),
      /modifier non-sealed not allowed here/);
  });

  test("nested sealed class with permits", () => {
    const src = `public class Outer {
      static sealed class Shape permits Circle {}
      static class Circle extends Shape {}
    }`;
    const classes = parseAll(lex(src));
    const shape = classes[0].nestedClasses.find(c => c.name.endsWith("$Shape"));
    assert.ok(shape);
    assert.equal(shape!.isSealed, true);
    assert.ok(shape!.permittedTypes!.length > 0);
  });

  test("nested class in interface is not implicitly abstract", () => {
    const src = `public interface Outer {
      static class Inner {
        public void m() {}
      }
    }`;
    const classes = parseAll(lex(src));
    const inner = classes[0].nestedClasses.find(c => c.name.endsWith("$Inner"));
    assert.ok(inner);
    assert.equal(inner!.isAbstract, undefined);
  });

  test("private method modifier is tracked", () => {
    const cls = parse(lex(`public class Foo { private void secret() {} }`));
    assert.equal(cls.methods[0].isPrivate, true);
  });

  test("final method modifier is tracked", () => {
    const cls = parse(lex(`public class Foo { public final void locked() {} }`));
    assert.equal(cls.methods[0].isFinal, true);
  });

  test("final field modifier is tracked", () => {
    const cls = parse(lex(`public class Foo { final int x = 1; }`));
    assert.equal(cls.fields[0].isFinal, true);
  });

  test("volatile field modifier is tracked", () => {
    const cls = parse(lex(`public class Foo { volatile int counter = 0; }`));
    assert.equal(cls.fields[0].isVolatile, true);
  });

  test("transient field modifier is tracked", () => {
    const cls = parse(lex(`public class Foo { transient int temp = 0; }`));
    assert.equal(cls.fields[0].isTransient, true);
  });

  test("protected method modifier is tracked", () => {
    const cls = parse(lex(`public class Foo { protected void helper() {} }`));
    assert.equal(cls.methods[0].isProtected, true);
    assert.equal(cls.methods[0].isPrivate, undefined);
  });

  test("protected field modifier is tracked", () => {
    const cls = parse(lex(`public class Foo { protected int x = 1; }`));
    assert.equal(cls.fields[0].isProtected, true);
    assert.ok(!cls.fields[0].isPrivate);
  });

  test("abstract on record is rejected", () => {
    assert.throws(() => parse(lex(`public abstract record Point(int x, int y) { }`)),
      /modifier abstract not allowed here/);
  });

  test("sealed on record is rejected", () => {
    assert.throws(() => parse(lex(`public sealed record Point(int x, int y) permits SubPoint { }`)),
      /modifier sealed not allowed here/);
  });

  test("volatile on nested class is rejected", () => {
    assert.throws(() => parse(lex(`public class Outer { volatile static class Inner {} }`)),
      /modifier volatile not allowed here/);
  });

  test("transient on nested interface is rejected", () => {
    assert.throws(() => parse(lex(`public class Outer { transient interface Inner {} }`)),
      /modifier transient not allowed here/);
  });

  test("private interface method without body is rejected", () => {
    assert.throws(() => parse(lex(`public interface Foo { private void m(); }`)),
      /missing method body, or declare abstract/);
  });

  test("private interface method with body is accepted", () => {
    const src = `public interface Foo { private void m() { } }`;
    const cls = parse(lex(src));
    assert.equal(cls.methods[0].isPrivate, true);
  });

  test("final interface is rejected", () => {
    assert.throws(() => parse(lex(`public final interface Foo { }`)),
      /modifier final not allowed here/);
  });

  test("conflicting access modifiers are rejected", () => {
    assert.throws(() => parse(lex(`public class X { public private void m() {} }`)),
      /illegal combination of modifiers: public and private/);
  });

  test("protected on interface method is rejected", () => {
    assert.throws(() => parse(lex(`public interface Foo { protected void m(); }`)),
      /modifier protected not allowed here/);
  });

  test("final on interface method is rejected", () => {
    assert.throws(() => parse(lex(`public interface Foo { final void m(); }`)),
      /modifier final not allowed here/);
  });

  test("final constructor is rejected", () => {
    assert.throws(() => parse(lex(`public class Foo { final Foo() {} }`)),
      /modifier final not allowed here/);
  });

  test("abstract constructor is rejected", () => {
    assert.throws(() => parse(lex(`public class Foo { abstract Foo() {} }`)),
      /modifier abstract not allowed here/);
  });

  test("private constructor visibility is tracked", () => {
    const cls = parse(lex(`public class Foo { private Foo() {} }`));
    const ctor = cls.methods.find(m => m.name === "<init>");
    assert.equal(ctor!.isPrivate, true);
  });

  test("protected constructor visibility is tracked", () => {
    const cls = parse(lex(`public class Foo { protected Foo() {} }`));
    const ctor = cls.methods.find(m => m.name === "<init>");
    assert.equal(ctor!.isProtected, true);
  });
});

// ---------------------------------------------------------------------------
// Code generator tests
// ---------------------------------------------------------------------------

describe("Code generator", () => {
  test("produces valid class file magic and version", () => {
    const bytes = compile(`public class Hello {
      public static String run() { return "Hello"; }
    }`);
    assertValidClassFile(bytes);
  });

  test("class name is encoded correctly", () => {
    const bytes = compile(`public class MyClass {
      public static String run() { return "x"; }
    }`);
    assertValidClassFile(bytes);
    const name = readClassName(bytes);
    assert.equal(name, "MyClass");
  });

  test("compiles method returning string literal", () => {
    const bytes = compile(`public class A {
      public static String run() { return "hello"; }
    }`);
    assertValidClassFile(bytes);
    // Check for "hello" string in constant pool
    const text = new TextDecoder().decode(bytes);
    assert.ok(text.includes("hello"), "string literal in constant pool");
  });

  test("compiles int arithmetic", () => {
    const bytes = compile(`public class Arith {
      public static String run() {
        int a = 10;
        int b = 3;
        return "" + (a + b);
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles if/else", () => {
    const bytes = compile(`public class Cond {
      public static String run() {
        int x = 5;
        if (x > 3) {
          return "big";
        } else {
          return "small";
        }
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles while loop", () => {
    const bytes = compile(`public class WhileTest {
      public static String run() {
        int i = 0;
        while (i < 3) {
          i = i + 1;
        }
        return "" + i;
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles for loop", () => {
    const bytes = compile(`public class ForTest {
      public static String run() {
        int sum = 0;
        for (int i = 1; i <= 5; i++) {
          sum = sum + i;
        }
        return "" + sum;
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles new + method call", () => {
    const bytes = compile(`public class NewTest {
      public static String run() {
        StringBuilder sb = new StringBuilder();
        sb.append("hello");
        return sb.toString();
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles class with instance fields", () => {
    const bytes = compile(`public class Counter {
      int count;
      public void increment() { count = count + 1; }
      public int get() { return count; }
      public static String run() {
        Counter c = new Counter();
        c.increment();
        return "" + c.get();
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles recursive method", () => {
    const bytes = compile(`public class Fib {
      public static int fib(int n) {
        if (n <= 1) return n;
        return fib(n - 1) + fib(n - 2);
      }
      public static String run() {
        return "" + fib(5);
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles multiple methods", () => {
    const bytes = compile(`public class Multi {
      public static int add(int a, int b) { return a + b; }
      public static int mul(int a, int b) { return a * b; }
      public static String run() { return "" + add(2, 3) + mul(3, 4); }
    }`);
    assertValidClassFile(bytes);
  });

  test("string concatenation uses StringBuilder", () => {
    const bytes = compile(`public class Concat {
      public static String run() {
        String a = "a";
        return a + "b" + "c";
      }
    }`);
    assertValidClassFile(bytes);
    const text = new TextDecoder().decode(bytes);
    assert.ok(text.includes("StringBuilder"), "StringBuilder in constant pool");
  });

  test("compiles boolean expressions", () => {
    const bytes = compile(`public class BoolTest {
      public static String run() {
        boolean b = true;
        if (b) return "yes";
        return "no";
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles bitwise and shift operators", () => {
    const bytes = compile(`public class BitShift {
      public static int run() {
        int a = 6;
        int b = 3;
        return (a & b) + (a | b) + (a ^ b) + (a << 1) + (a >> 1) + (a >>> 1);
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles compound assignment operators", () => {
    const bytes = compile(`public class CompoundAssign {
      public static int run() {
        int x = 10;
        x *= 2;
        x /= 4;
        x %= 3;
        x += 5;
        x -= 1;
        x <<= 2;
        x >>= 1;
        x >>>= 1;
        x &= 7;
        x |= 8;
        x ^= 3;
        return x;
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles class with constructor params", () => {
    const bytes = compile(`public class Point {
      int x;
      int y;
      public static String run() {
        Point p = new Point();
        p.x = 3;
        p.y = 4;
        return "" + p.x + "," + p.y;
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("output .class size is reasonable", () => {
    const bytes = compile(`public class Hello {
      public static String run() { return "Hello, World!"; }
    }`);
    // A minimal class file should be between 100 bytes and 10KB
    assert.ok(bytes.length >= 100, `class file too small: ${bytes.length}`);
    assert.ok(bytes.length <= 10240, `class file too large: ${bytes.length}`);
  });

  test("compiles with import/package preamble", () => {
    const bytes = compile(`
      package com.example;
      import java.util.List;
      public class WithPackage {
        public static String run() { return "ok"; }
      }
    `);
    assertValidClassFile(bytes);
    assert.equal(readClassName(bytes), "com/example/WithPackage");
  });

  test("a type-import-on-demand does not import static methods (JLS 7.5.2)", () => {
    const restore = addKnownClasses(RAOH_TEST_REGISTRY, RAOH_TEST_CLASS_INFO, []);
    try {
      assert.throws(() => compile(`
        import net.unit8.raoh.ObjectDecoders.*;
        public class Hello {
          public static String run() {
            return string().decode("abc");
          }
        }
      `), /Cannot find symbol: method Hello\.string\(\)/);
    } finally { restore(); }
  });

  test("import static wildcard resolves same as import wildcard", () => {
    const restore = addKnownClasses(RAOH_TEST_REGISTRY, RAOH_TEST_CLASS_INFO, []);
    try {
      const bytes = compile(`
        import static net.unit8.raoh.ObjectDecoders.*;
        public class Hello {
          public static String run() {
            return string().decode("abc");
          }
        }
      `);
      assertValidClassFile(bytes);
      const text = new TextDecoder().decode(bytes);
      assert.ok(text.includes("ObjectDecoders"), "wildcard class in constant pool");
      // Must NOT contain 'staticnet' (the bug: static keyword prepended to class name)
      assert.ok(!text.includes("staticnet"), "no 'staticnet' corruption in constant pool");
    } finally { restore(); }
  });

  test("unimported class does not fall back to java/lang/ package", () => {
    // DateTimeFormatter is in java.time.format, not java.lang.
    // Without an explicit import, resolveClassName keeps the bare name instead
    // of guessing java/lang/DateTimeFormatter, and the call does not resolve.
    assert.throws(
      () => compile(`
        public class UnimportedClass {
          public static String run() {
            return DateTimeFormatter.ofPattern("yyyy");
          }
        }
      `),
      (e: Error) => /Cannot find symbol: variable DateTimeFormatter/.test(e.message),
    );
  });

  test("implicit java.lang simple names resolve from loaded shim owners", async () => {
    const src = `
      public class ThreadSimpleName {
        public static String run() {
          Thread t = Thread.currentThread();
          return t.getClass().getName();
        }
      }
    `;
    const bytes = compile(src);
    const output = disassemble(bytes);
    assert.ok(
      output.includes("java.lang.Thread.currentThread:()Ljava/lang/Thread;"),
      "must resolve Thread through loaded shim owners",
    );
    const result = await runSnippet(src, "ThreadSimpleName");
    assert.equal(result, "java.lang.Thread");
  });

  test("named import resolves class reference", () => {
    const restore = addKnownClasses(RAOH_TEST_REGISTRY, RAOH_TEST_CLASS_INFO, []);
    let bytes: Uint8Array;
    try {
      bytes = compile(`
      import net.unit8.raoh.Ok;
      import net.unit8.raoh.Err;
      public class ImportTest {
        public static String run() {
          Object result = getValue();
          if (result instanceof Ok ok) {
            return "ok";
          } else {
            return "err";
          }
        }
        public static Object getValue() { return null; }
      }
    `);
    } finally { restore(); }
    assertValidClassFile(bytes);
    const text = new TextDecoder().decode(bytes);
    assert.ok(text.includes("net/unit8/raoh/Ok"), "Ok class in constant pool");
  });

  test("compiles interface class file flags", () => {
    const bytes = compile(`public interface Named {
      String name();
      default String label() { return name(); }
    }`);
    assertValidClassFile(bytes);
    const meta = parseClassMeta(bytes);
    assert.ok((meta.accessFlags & 0x0200) !== 0, "ACC_INTERFACE");
    assert.ok((meta.accessFlags & 0x0400) !== 0, "ACC_ABSTRACT");
  });

  test("compiles annotation class file flags", () => {
    const bytes = compile(`public @interface Info {
      String value() default "x";
    }`);
    assertValidClassFile(bytes);
    const meta = parseClassMeta(bytes);
    assert.ok((meta.accessFlags & 0x2000) !== 0, "ACC_ANNOTATION");
    assert.ok((meta.accessFlags & 0x0200) !== 0, "ACC_INTERFACE");
  });

  test("compiles enum class file flags", () => {
    const bytes = compile(`public enum Color { RED, GREEN; }`);
    assertValidClassFile(bytes);
    const meta = parseClassMeta(bytes);
    assert.ok((meta.accessFlags & 0x4000) !== 0, "ACC_ENUM");
    assert.equal(meta.superClass, "java/lang/Enum");
    assert.ok(meta.methods.some(m => m.name === "<clinit>"), "enum should have <clinit>");
    const enumFields = meta.fields.filter(f => (f.accessFlags & 0x4000) !== 0);
    assert.equal(enumFields.length, 2, "expected two enum constant fields");
    const enumFieldNames = enumFields.map(f => f.name).sort();
    assert.deepEqual(enumFieldNames, ["GREEN", "RED"], "enum constants RED and GREEN present");
  });

  test("compact source file: compiles with ACC_FINAL and correct class name", () => {
    const bytes = compile(`static String run() { return "ok"; }`, "CompactTest");
    assertValidClassFile(bytes);
    const meta = parseClassMeta(bytes);
    assert.equal(meta.name, "CompactTest");
    assert.ok((meta.accessFlags & 0x0010) !== 0, "ACC_FINAL set on implicit class");
    const run = meta.methods.find(m => m.name === "run");
    assert.ok(run, "run method exists");
  });

  test("compact source file: main() is emitted as a package-access instance method", () => {
    const bytes = compile(`void main() { System.out.println("hello"); }`, "__implicit__");
    assertValidClassFile(bytes);
    const info = parseClassFile(bytes);
    const mainFlags = info.methodFlags.get("main");
    assert.ok(mainFlags !== undefined, "main method exists");
    assert.equal(mainFlags! & 0x0009, 0, "main is neither static nor public");
  });

  test("enum class emits $VALUES field", () => {
    const bytes = compile(`enum Color { RED, GREEN, BLUE }
public class EnumTest {
    public static String run() { return Color.RED.name(); }
}`);
    // Find the Color class in the multi-class bundle
    let pos = 0;
    let colorBytes: Uint8Array | null = null;
    while (pos + 4 <= bytes.length) {
      const len = (bytes[pos] << 24) | (bytes[pos+1] << 16) | (bytes[pos+2] << 8) | bytes[pos+3];
      pos += 4;
      const cls = bytes.slice(pos, pos + len);
      const name = readClassName(cls);
      if (name === "Color") colorBytes = cls;
      pos += len;
    }
    assert.ok(colorBytes, "Color class found in bundle");
    const info = parseClassFile(colorBytes!);
    assert.ok(info.fieldFlags.has("$VALUES"), "$VALUES field exists");
    assert.ok(info.fieldFlags.has("RED"), "RED constant exists");
    assert.ok(info.fieldFlags.has("GREEN"), "GREEN constant exists");
    assert.ok(info.fieldFlags.has("BLUE"), "BLUE constant exists");
  });

  test("disassemble handles double constants", () => {
    const bytes = compile(`public class DoubleTest {
      public static String run() {
        double d = 19.99;
        return String.valueOf(d);
      }
    }`);
    const output = disassemble(bytes);
    assert.ok(output.includes("ldc2_w"), "disassembly contains ldc2_w for double literal");
    assert.ok(!output.includes("?tag"), "no unknown tag markers in disassembly");
  });

  test("var infers type from method call chain", () => {
    // var should infer the return type from method calls, not default to Object
    const bytes = compile(`import java.util.ArrayList;
public class VarInfer {
      public static String run() {
        var list = new ArrayList();
        list.add("hello");
        return list.toString();
      }
    }`);
    assertValidClassFile(bytes);
    // Should compile without error — list should be typed as ArrayList, not Object
  });

  test("compiles ACC_SYNCHRONIZED method flag", () => {
    const bytes = compile(`public class Sync {
      public synchronized void foo() {}
      public static synchronized int bar() { return 1; }
      public void baz() {}
    }`);
    assertValidClassFile(bytes);
    const meta = parseClassMeta(bytes);
    const foo = meta.methods.find(m => m.name === "foo");
    const bar = meta.methods.find(m => m.name === "bar");
    const baz = meta.methods.find(m => m.name === "baz");
    assert.ok(foo, "foo method exists");
    assert.ok((foo!.accessFlags & 0x0020) !== 0, "foo has ACC_SYNCHRONIZED");
    assert.ok(bar, "bar method exists");
    assert.ok((bar!.accessFlags & 0x0020) !== 0, "bar has ACC_SYNCHRONIZED");
    assert.ok((bar!.accessFlags & 0x0008) !== 0, "bar has ACC_STATIC");
    assert.ok(baz, "baz method exists");
    assert.ok((baz!.accessFlags & 0x0020) === 0, "baz does NOT have ACC_SYNCHRONIZED");
  });

  test("compiles generic class declaration with implements", () => {
    const bytes = compile(`public class Box<T> implements java.io.Serializable {
      T value;
      public T get() { return value; }
      public static String run() { return "ok"; }
    }`);
    assertValidClassFile(bytes);
  });

  test("interface field is emitted as public static final", () => {
    assert.equal(parseClassFile(compile(`public interface Config { int X = 1; }`)).fieldFlags.get("X"), 0x0019);
  });

  test("record declaration generates fields and accessor methods", () => {
    const bytes = compile(`record User(String name, int age) {}`);
    assertValidClassFile(bytes);
    const text = new TextDecoder().decode(bytes);
    assert.ok(text.includes("java/lang/Record"), "extends Record");
    assert.ok(text.includes("name"), "name field/accessor");
    assert.ok(text.includes("age"), "age field/accessor");
  });

  test("record with body method compiles", () => {
    const bytes = compile(`
      record Point(int x, int y) {
        public int sum() { return x + y; }
      }
    `);
    assertValidClassFile(bytes);
    const text = new TextDecoder().decode(bytes);
    assert.ok(text.includes("java/lang/Record"), "extends Record");
  });

  test("record emits Record class attribute", () => {
    const bytes = compile(`record Pair(String first, int second) {}`);
    assertValidClassFile(bytes);
    // The compiled class should contain a "Record" UTF8 entry in the constant pool
    // (used as the attribute name for the Record attribute).
    const text = new TextDecoder().decode(bytes);
    assert.ok(text.includes("Record"), "class file contains Record attribute name");
    // Also verify record component names are present
    assert.ok(text.includes("first"), "record component 'first'");
    assert.ok(text.includes("second"), "record component 'second'");
  });

  test("compact canonical constructor parses", () => {
    const src = `record R(int x, int y) { R { if (x < 0) x = 0; } }`;
    const tokens = lex(src);
    const decls = parseAll(tokens);
    assert.equal(decls.length, 1);
    assert.equal(decls[0].name, "R");
    const init = decls[0].methods.find(m => m.name === "<init>");
    assert.ok(init?.isCompactConstructor, "compact constructor present");
  });

  test("compact canonical constructor compiles", () => {
    const bytes = compile(`record R(int x, int y) { R { if (x < 0) x = 0; } }`);
    assertValidClassFile(bytes);
    const output = disassemble(bytes);
    assert.ok(output.includes("putfield"), "compact constructor emits putfield for field assignment");
  });

  // --- New feature tests ---

  test("compiles ternary expression", () => {
    const bytes = compile(`public class Ternary {
      public static int max(int a, int b) {
        return a > b ? a : b;
      }
      public static String run() {
        return "max=" + max(4, 9);
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles array creation and access", () => {
    const bytes = compile(`public class ArrayTest {
      public static String run() {
        int[] arr = new int[3];
        arr[0] = 10;
        arr[1] = 20;
        arr[2] = 30;
        return "" + arr[0] + " " + arr[1] + " " + arr[2];
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles multi-class source into bundle", () => {
    const src = `public class Base {
      int value;
    }
    public class Child extends Base {
      public static String run() { return "ok"; }
    }`;
    const bytes = compile(src);
    // Multi-class bundle should NOT start with CAFEBABE
    assert.ok(
      !(bytes[0] === 0xCA && bytes[1] === 0xFE && bytes[2] === 0xBA && bytes[3] === 0xBE),
      "multi-class bundle is not a raw .class"
    );
    assert.ok(bytes.length > 100, "bundle has content");
  });

  test("compiles static nested class into bundle", () => {
    const src = `public class Outer {
      static class Inner {
        int value;
        public Inner(int v) { value = v; }
        public int getValue() { return value; }
      }
      public static String run() {
        Inner i = new Inner(42);
        return "" + i.getValue();
      }
    }`;
    const bytes = compile(src);
    // Should produce a multi-class bundle (Outer + Outer$Inner)
    assert.ok(
      !(bytes[0] === 0xCA && bytes[1] === 0xFE && bytes[2] === 0xBA && bytes[3] === 0xBE),
      "nested class produces a bundle, not a single .class"
    );
    assert.ok(bytes.length > 100, "bundle has content");
  });

  test("compiles inheritance with super constructor", () => {
    const bytes = compile(`public class Shape {
      String color;
      public Shape(String color) {
        this.color = color;
      }
    }
    public class Circle extends Shape {
      int radius;
      public Circle(String color, int radius) {
        super(color);
        this.radius = radius;
      }
      public String describe() {
        return color + " circle r=" + radius;
      }
      public static String run() {
        Circle c = new Circle("red", 5);
        return c.describe();
      }
    }`);
    // Multi-class bundle
    assert.ok(bytes.length > 200, "bundle has content");
  });

  test("compiles boolean in string concatenation", () => {
    const bytes = compile(`public class BoolConcat {
      public static String run() {
        boolean b = true;
        return "val=" + b;
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles static methods with multiple params", () => {
    const bytes = compile(`public class MathUtils {
      public static int square(int n) {
        return n * n;
      }
      public static int max(int a, int b) {
        return a > b ? a : b;
      }
      public static String run() {
        return "sq=" + square(7) + " max=" + max(4, 9);
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles record with cross-class usage", () => {
    const bytes = compile(`record Point(int x, int y) {}
    public class RecordDemo {
      public static String run() {
        Point p = new Point(3, 4);
        int dist2 = p.x() * p.x() + p.y() * p.y();
        return "dist2=" + dist2;
      }
    }`);
    assert.ok(bytes.length > 200, "bundle has content");
  });

  test("compiles class literal expression", () => {
    const bytes = compile(`record Book(String title, int pages) {}
    public class ReflectionClassLiteral {
      public static String run() {
        Class c = Book.class;
        return "" + c.getName();
      }
    }`);
    assert.ok(bytes.length > 200, "bundle has content");
  });

  test("compiles bubble sort with arrays", () => {
    const bytes = compile(`public class BubbleSort {
      public static String run() {
        int[] arr = new int[5];
        arr[0] = 5;
        arr[1] = 3;
        arr[2] = 8;
        arr[3] = 1;
        arr[4] = 2;
        for (int i = 0; i < 4; i++) {
          for (int j = 0; j < 4 - i; j++) {
            if (arr[j] > arr[j + 1]) {
              int tmp = arr[j];
              arr[j] = arr[j + 1];
              arr[j + 1] = tmp;
            }
          }
        }
        return "" + arr[0] + " " + arr[1] + " " + arr[2] + " " + arr[3] + " " + arr[4];
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles long local declaration and return", () => {
    const bytes = compile(`public class LongLocal {
      public static String run() {
        long result = 1L;
        for (int i = 2; i <= 5; i++) {
          result = result * i;
        }
        return "" + result;
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles non-capturing lambda via invokedynamic", () => {
    const bytes = compile(`import java.util.function.Function;
      public class LambdaRun {
        public static String run() {
          Function f = x -> x;
          return "" + f.apply("ok");
        }
      }`);
    assertValidClassFile(bytes);
    const text = new TextDecoder().decode(bytes);
    assert.ok(text.includes("LambdaMetafactory"), "contains lambda bootstrap");
  });

  test("compiles capturing lambda in static method", () => {
    const bytes = compile(`import java.util.function.Function;
      public class LambdaCap {
        public static String run() {
          String y = "ok";
          Function f = x -> y;
          return "" + f.apply("ng");
        }
      }`);
    assertValidClassFile(bytes);
  });

  test("compiles capturing lambda in instance method", () => {
    const bytes = compile(`import java.util.function.Function;
      public class LambdaThis {
        String prefix;
        public LambdaThis(String p) { this.prefix = p; }
        public String mk() {
          Function f = x -> prefix;
          return "" + f.apply("ignored");
        }
        public static String run() {
          LambdaThis v = new LambdaThis("hi");
          return v.mk();
        }
      }`);
    assertValidClassFile(bytes);
  });

  test("compiles unbound method reference", () => {
    const bytes = compile(`import java.util.function.Function;
      public class MRUnbound {
        public static String run() {
          Function f = String::length;
          return "" + f.apply("abcd");
        }
      }`);
    assertValidClassFile(bytes);
    const text = new TextDecoder().decode(bytes);
    assert.ok(text.includes("LambdaMetafactory"), "contains method-ref bootstrap");
  });

  test("compiles bound method reference", () => {
    const bytes = compile(`import java.util.function.Supplier;
      public class MRBound {
        public static String run() {
          Supplier s = "xyz"::toString;
          return "" + s.get();
        }
      }`);
    assertValidClassFile(bytes);
  });

  test("compiles constructor method reference (no-arg)", () => {
    const bytes = compile(`import java.util.function.Supplier;
      public class MRCtor0 {
        public static String run() {
          Supplier s = StringBuilder::new;
          Object o = s.get();
          return "" + o;
        }
      }`);
    assertValidClassFile(bytes);
  });

  test("rejects a constructor reference the raw function type cannot apply (Object to String)", () => {
    assert.throws(() => compile(`import java.util.function.Function;
      public class Box {
        String v;
        public Box(String v) { this.v = v; }
      }
      public class MRCtor1 {
        public static String run() {
          Function f = Box::new;
          Object b = f.apply("z");
          return "" + b;
        }
    }`), /constructor Box\(Ljava\/lang\/Object;\)/);
  });

  test("compiles constructor method reference (one-arg user class)", () => {
    const bytes = compile(`import java.util.function.Function;
      public class Box {
        String v;
        public Box(String v) { this.v = v; }
      }
      public class MRCtor1 {
        public static String run() {
          Function<String, Box> f = Box::new;
          Object b = f.apply("z");
          return "" + b;
        }
    }`);
    assert.ok(bytes.length > 200, "bundle has content");
  });

  test("declared method resolution prefers superclass over interface defaults", () => {
    const bytes = compile(`public interface I {
        default String m() { return "i"; }
      }
      public class A {
        public String m() { return "a"; }
      }
      public class B extends A implements I {
        public static String run() {
          B b = new B();
          return b.m();
        }
      }`);
    assert.ok(bytes.length > 200, "bundle has content");
  });

  test("declared method resolution matches exact overload by descriptor", async () => {
    const result = await runSnippet(`public class OverloadPick {
        public static String f(int x) { return "int"; }
        public static String f(String s) { return "str"; }
        public static String run() { return OverloadPick.f("x"); }
      }`, "OverloadPick");
    assert.equal(result, "str");
  });

  test("unqualified call resolves exact overload by descriptor", async () => {
    const result = await runSnippet(`public class OverloadUnqualified {
        public static String f(int x) { return "int"; }
        public static String f(String s) { return "str"; }
        public static String run() { return f("x"); }
      }`, "OverloadUnqualified");
    assert.equal(result, "str");
  });

  test("unqualified call resolves inherited instance method", async () => {
    const result = await runSnippet(`public class ParentCall {
        public String m() { return "parent"; }
      }
      public class ChildCall extends ParentCall {
        public String runInst() { return m(); }
        public static String run() { return new ChildCall().runInst(); }
      }`, "ChildCall");
    assert.equal(result, "parent");
  });

  test("unqualified call resolves inherited static method", async () => {
    const result = await runSnippet(`public class ParentStaticCall {
        public static String s() { return "ok"; }
      }
      public class ChildStaticCall extends ParentStaticCall {
        public static String run() { return s(); }
      }`, "ChildStaticCall");
    assert.equal(result, "ok");
  });

  test("unqualified unresolved call fails fast at compile-time", () => {
    assert.throws(() => compile(`public class BadUnqualifiedCall {
      public static String run() {
        missing(1);
        return "ng";
      }
    }`), /Cannot find symbol: method BadUnqualifiedCall\.missing/);
  });

  test("compiles switch statement with int labels", () => {
    const bytes = compile(`public class SwitchInt {
      public static String run() {
        int x = 2;
        switch (x) {
          case 1 -> { x = 10; }
          case 2 -> { x = 20; }
          default -> { x = 30; }
        }
        return "" + x;
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles lambda for user-defined functional interface", () => {
    const bytes = compile(`public interface MyFn {
        int apply(int x);
      }
      public class LambdaUserIface {
        public static String run() {
          MyFn f = x -> x + 1;
          return "" + f.apply(41);
        }
    }`);
    assert.ok(bytes.length > 200, "bundle has content");
  });

  test("compiles lambda in constructor argument with target type context", () => {
    const bytes = compile(`public class LambdaCtorArg {
      public static String run() {
        Thread t = new Thread(() -> {});
        return t != null ? "ok" : "ng";
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles qualified Thread.yield call", () => {
    const bytes = compile(`public class YieldCompile {
      public static String run() {
        Thread.yield();
        return "ok";
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles nested interface declaration in class", () => {
    const bytes = compile(`public class NestedInterfaceCompile {
      interface In {
        String m();
      }
      static class Impl implements In {
        public String m() { return "ok"; }
      }
      public static String run() {
        return new Impl().m();
      }
    }`);
    assert.ok(bytes.length > 200, "bundle has content");
  });

  test("lambda rejects non-Object overload of equals in functional interface detection", () => {
    assert.throws(() => compile(`public interface BadSam {
      int apply(int x);
      boolean equals(String s);
    }
    public class BadSamUse {
      public static String run() {
        BadSam f = x -> x + 1;
        return "" + f.apply(1);
      }
    }`), /incompatible types: BadSam is not a functional interface/);
  });

  test("compiles switch expression with String labels", () => {
    const bytes = compile(`public class SwitchString {
      public static String run() {
        String s = "b";
        int x = switch (s) {
          case "a" -> 1;
          case "b" -> 2;
          default -> 3;
        };
        return "" + x;
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles switch expression with null label", () => {
    const bytes = compile(`public class SwitchNull {
      public static String run() {
        String s = null;
        int x = switch (s) {
          case null -> 7;
          default -> 9;
        };
        return "" + x;
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles switch statement with type pattern", () => {
    const bytes = compile(`public class SwitchPattern {
      public static String run() {
        Object v = "ok";
        switch (v) {
          case String s -> { System.out.println(s); }
          default -> { System.out.println("x"); }
        }
        return "done";
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles switch with guard", () => {
    const bytes = compile(`public class SwitchGuard {
      public static String run() {
        Object v = "ok";
        return switch (v) {
          case String s when s.length() > 1 -> "long";
          default -> "short";
        };
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("switch expression without default is rejected", () => {
    assert.throws(() => compile(`public class SwitchNoDefault {
      public static int run(int x) {
        return switch (x) {
          case 1 -> 10;
        };
      }
    }`), /not exhaustive/);
  });

  test("switch with duplicate default is rejected", () => {
    assert.throws(() => compile(`public class SwitchDupDefault {
      public static int run(int x) {
        switch (x) {
          default -> { x = 1; }
          default -> { x = 2; }
        }
        return x;
      }
    }`), /more than one default label/);
  });

  test("switch with duplicate constant label is rejected", () => {
    assert.throws(() => compile(`public class SwitchDupConst {
      public static int run(int x) {
        switch (x) {
          case 1 -> { x = 1; }
          case 1 -> { x = 2; }
          default -> { x = 3; }
        }
        return x;
      }
    }`), /duplicate switch label/);
  });

  test("default matches after every other label wherever it is", async () => {
    assert.equal(await runSnippet(`public class SwitchAfterDefault {
      static int f(int x) {
        switch (x) {
          default -> { x = 0; }
          case 1 -> { x = 10; }
        }
        return x;
      }
      static String g(int x) {
        StringBuilder sb = new StringBuilder();
        switch (x) { case 1: sb.append("a"); default: sb.append("d"); case 2: sb.append("b"); }
        return sb.toString();
      }
      public static String run() { return f(1) + ":" + f(5) + ":" + g(1) + g(2) + g(3); }
    }`, "SwitchAfterDefault"), "10:0:adbbdb");
  });

  test("switch with dominated type pattern is rejected", () => {
    assert.throws(() => compile(`public class SwitchDominated {
      public static String run(Object v) {
        return switch (v) {
          case String s -> "a";
          case String t -> "b";
          default -> "c";
        };
      }
    }`), /switch label is dominated by a preceding pattern label/);
  });

  test("switch expression with exhaustive boolean labels compiles without default", () => {
    const bytes = compile(`public class SwitchBoolExhaustive {
      public static int run(boolean b) {
        return switch (b) {
          case true -> 1;
          case false -> 0;
        };
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("switch expression with record pattern compiles", () => {
    const bytes = compile(`record Point(int x, int y) {
      public static int run(Object o) {
        return switch (o) {
          case Point(int a, int b) -> a + b;
          default -> 0;
        };
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("instanceof with record pattern compiles", () => {
    const bytes = compile(`record Pair(int x, int y) {
      public static int run(Object o) {
        if (o instanceof Pair(int a, int b)) {
          return a * b;
        }
        return 0;
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("switch on boolean rejects int case label", () => {
    assert.throws(() => compile(`public class SwitchBoolRejectInt {
      public static int run(boolean b) {
        return switch (b) {
          case 1 -> 1;
          case 0 -> 0;
          default -> -1;
        };
      }
    }`), /Constant label of type I is not compatible with switch selector type Z/);
  });

  test("switch on int rejects boolean case label", () => {
    assert.throws(() => compile(`public class SwitchIntRejectBool {
      public static int run(int x) {
        return switch (x) {
          case true -> 1;
          case false -> 0;
          default -> -1;
        };
      }
    }`), /Constant label of type Z is not compatible with switch selector type I/);
  });

  test("operator '+' rejects boolean operands", () => {
    assert.throws(() => compile(`public class BadPlusBool {
      public static int run() {
        boolean a = true;
        boolean b = false;
        return a + b;
      }
    }`), /Bad operand types for '\+'/);
  });

  test("operator '==' rejects int/boolean comparison", () => {
    assert.throws(() => compile(`public class BadEqPrim {
      public static boolean run() {
        return 1 == true;
      }
    }`), /Bad operand types for '=='/);
  });

  test("cast rejects int to boolean", () => {
    assert.throws(() => compile(`public class BadCastIntToBool {
      public static boolean run() {
        return (boolean) 1;
      }
    }`), /Invalid cast/);
  });

  test("cast rejects boolean to int", () => {
    assert.throws(() => compile(`public class BadCastBoolToInt {
      public static int run() {
        return (int) false;
      }
    }`), /Invalid cast/);
  });

  test("compound assignment rejects unresolved identifier target", () => {
    assert.throws(() => compile(`public class BadCompoundTarget {
      public static int run() {
        missing += 1;
        return 0;
      }
    }`), /Cannot find symbol: variable missing/);
  });

  test("compound assignment rejects non-lvalue target", () => {
    assert.throws(() => compile(`public class BadCompoundLvalue {
      public static int run() {
        int a = 1;
        int b = 2;
        (a + b) += 3;
        return 0;
      }
    }`), /Invalid assignment target: not a variable/);
  });

  test("an array index of type long is rejected (JLS 15.10.3)", () => {
    assert.throws(() => compile(`public class LongIndexCompound {
      public static String run() {
        int[] arr = new int[2];
        long i = 0;
        arr[i] += 1;
        return "" + arr[0];
      }
    }`), /Array index must be an int/);
  });

  test("assignment allows subtype to supertype in known hierarchy", () => {
    assert.doesNotThrow(() => compile(`
      public class A {}
      public class B extends A {}
      public class AssignOk {
        public static String run() {
          A a = new B();
          return "ok";
        }
      }
    `));
  });

  test("assignment rejects supertype to subtype in known hierarchy", () => {
    assert.throws(() => compile(`
      public class A {}
      public class B extends A {}
      public class AssignNg {
        public static String run() {
          B b = new A();
          return "ng";
        }
      }
    `), /Type mismatch/);
  });

  test("checked exception throw requires catch or throws", () => {
    assert.throws(() => compile(`import java.io.IOException;
    public class CheckedThrowBad {
      public static String run() {
        throw new IOException();
      }
    }`), /Unhandled checked exception/);
  });

  test("checked exception throw is allowed when declared", () => {
    const bytes = compile(`import java.io.IOException;
    public class CheckedThrowDecl {
      public static String run() throws IOException {
        throw new IOException();
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("checked exception from callee must be declared or caught", () => {
    assert.throws(() => compile(`import java.io.IOException;
    public class CheckedCallBad {
      public static void mayThrow() throws IOException {
        throw new IOException();
      }
      public static String run() {
        mayThrow();
        return "ng";
      }
    }`), /Unhandled checked exception/);
  });

  test("checked exception from callee can be caught", () => {
    const bytes = compile(`import java.io.IOException;
    public class CheckedCallCatch {
      public static void mayThrow() throws IOException {
        throw new IOException();
      }
      public static String run() {
        try {
          mayThrow();
        } catch (IOException e) {
          return "ok";
        }
        return "ng";
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("checked exception propagates from inherited interface method", () => {
    assert.throws(() => compile(`import java.io.IOException;
      public interface ParentEx {
        void boom() throws IOException;
      }
      public interface ChildEx extends ParentEx {}
      public class ImplEx implements ChildEx {
        public void boom() throws IOException {
          throw new IOException();
        }
        public static String run(ChildEx c) {
          c.boom();
          return "ng";
        }
      }`), /Unhandled checked exception/);
  });

  test("checked exception tracks static call to same-unit class ref", () => {
    assert.throws(() => compile(`import java.io.IOException;
      public class UtilEx {
        public static void fail() throws IOException {
          throw new IOException();
        }
      }
      public class StaticRefEx {
        public static String run() {
          UtilEx.fail();
          return "ng";
        }
      }`), /Unhandled checked exception/);
  });

  test("checked exception analysis picks correct overload by argument types", () => {
    assert.doesNotThrow(() => compile(`import java.io.IOException;
      public class CheckedOverload {
        public static void g(String s) throws IOException { throw new IOException(); }
        public static void g(int x) {}
        public static String run() {
          g(1);
          return "ok";
        }
      }`));
  });

  test("checked exception analysis picks constructor overload by argument types", () => {
    assert.doesNotThrow(() => compile(`import java.io.IOException;
      public class CheckedCtorOverload {
        public CheckedCtorOverload(String s) throws IOException { throw new IOException(); }
        public CheckedCtorOverload(int x) {}
        public static String run() {
          new CheckedCtorOverload(1);
          return "ok";
        }
      }`));
  });

  test("checked exception analysis does not predeclare later local names", () => {
    assert.throws(() => compile(`import java.io.IOException;
      public class UtilShadow {
        public static void fail() throws IOException { throw new IOException(); }
      }
      public class CheckedLocalScope {
        public static String run() {
          UtilShadow.fail();
          int UtilShadow = 1;
          return "" + UtilShadow;
        }
      }`), /Unhandled checked exception/);
  });

  test("checked exception throw infers type from non-new expression", () => {
    assert.throws(() => compile(`import java.io.IOException;
      public class CheckedThrowExpr {
        public static IOException makeEx() { return new IOException(); }
        public static String run() {
          throw makeEx();
        }
      }`), /Unhandled checked exception/);
  });

  test("switch expression with null + total pattern is exhaustive for reference selector", () => {
    const bytes = compile(`public class SwitchRefExhaustive {
      public static String run(Object v) {
        return switch (v) {
          case null -> "n";
          case Object o -> "o";
        };
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("an unconditional pattern makes a switch expression exhaustive (JLS 14.11.1.1)", () => {
    assertValidClassFile(compile(`public class SwitchRefExhaustive {
      public static String run(Object v) {
        return switch (v) {
          case Object o -> "o";
        };
      }
    }`));
  });

  test("switch with subtype pattern after supertype pattern is rejected as dominated", () => {
    assert.throws(() => compile(`public class SwitchHierarchyDominated {
      public static String run(Object v) {
        return switch (v) {
          case Object o -> "obj";
          case String s -> "str";
          default -> "x";
        };
      }
    }`), /dominated/);
  });

  test("switch allows guarded type pattern followed by same unguarded type pattern", () => {
    const bytes = compile(`public class SwitchGuardedThenUnguarded {
      public static String run(Object v) {
        return switch (v) {
          case String s when s.length() > 3 -> "long";
          case String s -> "short";
          default -> "other";
        };
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("switch rejects dominated subtype pattern in user-defined hierarchy", () => {
    assert.throws(() => compile(`
      public class A {}
      public class B extends A {}
      public class SwitchUserHierarchy {
        public static String run(A a) {
          return switch (a) {
            case A x -> "a";
            case B y -> "b";
            default -> "d";
          };
        }
      }
    `), /dominated/);
  });
});

// ============================================================================
// Runtime (WASM)
// ============================================================================

describe("Runtime (WASM)", () => {
  test("lambda for user-defined functional interface executes", async () => {
    const result = await runSnippet(`public interface MyFn {
        int apply(int x);
      }
      public class RuntimeLambdaUserIface {
        public static String run() {
          MyFn f = x -> x + 1;
          return "" + f.apply(41);
        }
      }`, "RuntimeLambdaUserIface");
    assert.equal(result, "42");
  });

  test("lambda method reference boxes primitive return for Function.apply", async () => {
    const result = await runSnippet(`import java.util.function.Function;
      public class RuntimeLambdaBoxing {
        public static String run() {
          Function f = String::length;
          return "" + f.apply("abcde");
        }
      }`, "RuntimeLambdaBoxing");
    assert.equal(result, "5");
  });

  test("switch expression with String selector executes", async () => {
    const result = await runSnippet(`public class RuntimeSwitchExpr {
      public static String run() {
        String kind = "release";
        int score = switch (kind) {
          case "alpha" -> 1;
          case "beta" -> 2;
          case "release" -> 3;
          default -> 0;
        };
        return "kind=" + kind + " score=" + score;
      }
    }`, "RuntimeSwitchExpr");
    assert.equal(result, "kind=release score=3");
  });

  test("autoboxes primitive arguments for reference-typed calls", async () => {
    const result = await runSnippet(`import java.util.HashMap;
      public class RuntimeAutoBoxArg {
        public static String run() {
          HashMap m = new HashMap();
          m.put("age", 41);
          Object v = m.get("age");
          return "" + v;
        }
      }`, "RuntimeAutoBoxArg");
    assert.equal(result, "41");
  });

  test("error includes VM stack frame", async () => {
    const result = await runSnippet(`public class RuntimeStackTrace {
      public static String run() {
        Object x = null;
        return x.toString();
      }
    }`, "RuntimeStackTrace");
    assert.match(result, /^ERROR: NullPointerException:/);
    assert.match(result, /\n  at RuntimeStackTrace\.run\(\)Ljava\/lang\/String;/);
  });

  test("ForkJoin RecursiveTask invoke executes", async () => {
    const result = await runSnippet(`import java.util.concurrent.RecursiveTask;
      import java.util.concurrent.ForkJoinPool;
      public class RuntimeForkJoin {
        static class SumTask extends RecursiveTask {
          int lo;
          int hi;
          SumTask(int lo, int hi) { this.lo = lo; this.hi = hi; }
          protected Object compute() {
            int n = hi - lo;
            if (n <= 4) {
              int s = 0;
              for (int i = lo; i <= hi; i++) s += i;
              return s;
            }
            int mid = (lo + hi) / 2;
            SumTask left = new SumTask(lo, mid);
            SumTask right = new SumTask(mid + 1, hi);
            left.fork();
            int r = (int) right.compute();
            int l = (int) left.join();
            return l + r;
          }
        }
        public static String run() {
          ForkJoinPool pool = ForkJoinPool.commonPool();
          int sum = (int) pool.invoke(new SumTask(1, 20));
          return "" + sum;
        }
      }`, "RuntimeForkJoin");
    assert.equal(result, "210");
  });

  test("interface default method call executes via invokeinterface", async () => {
    const result = await runSnippet(`public interface Named {
      String name();
      default String label() { return name(); }
    }
    public class NamedImpl implements Named {
      public String name() { return "ok"; }
      public static String run() { return new NamedImpl().label(); }
    }`, "NamedImpl");
    assert.equal(result, "ok");
  });

  test("assignment to another object's field uses the declared field descriptor", async () => {
    const result = await runSnippet(`public class FieldOfOther {
      static class Box { long n; Object o; }
      static class Node { Node next; int v; Node(int v) { this.v = v; } }
      public static String run() {
        Box b = new Box();
        b.n = 5;
        b.o = "s";
        Node a = new Node(1);
        a.next = new Node(2);
        a.next.v += 40;
        return "" + b.n + b.o + a.next.v;
      }
    }`, "FieldOfOther");
    assert.equal(result, "5s42");
  });

  test("super(...) uses the superclass constructor's declared descriptor", async () => {
    const result = await runSnippet(`public class SuperCtorDesc {
      static class A { Object o; A(Object o) { this.o = o; } }
      static class B extends A { B(String s) { super(s); } }
      public static String run() { return "" + new B("x").o; }
    }`, "SuperCtorDesc");
    assert.equal(result, "x");
  });

  test("unresolved constructor with arguments is a compile error", () => {
    assert.throws(
      () => compile(`public class NoCtor {
        static class A { }
        public static String run() { return "" + new A("x"); }
      }`),
      /Cannot find symbol: constructor/,
    );
  });

  test("static field through an instance expression uses getstatic", async () => {
    const result = await runSnippet(`public class StaticViaInstance {
      static int count = 3;
      static class Cfg { static int LIMIT = 5; }
      void bump() { this.count += 2; StaticViaInstance.count = StaticViaInstance.count * 10; }
      public static String run() {
        new StaticViaInstance().bump();
        Cfg c = new Cfg();
        return count + ":" + c.LIMIT;
      }
    }`, "StaticViaInstance");
    assert.equal(result, "50:5");
  });

  test("variable-arity calls collect trailing arguments into an array", async () => {
    const result = await runSnippet(`import java.util.*;
    public class VarargsCall {
      public static String run() {
        List<Integer> many = List.of(1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12);
        String joined = String.join("-", "a", "b", "c");
        String none = String.join("-");
        List<String> listed = Arrays.asList("x", "y");
        return many.size() + ":" + joined + ":" + none.length() + ":" + listed.get(1);
      }
    }`, "VarargsCall");
    assert.equal(result, "12:a-b-c:0:y");
  });

  test("a bridge method does not hide the method it forwards to", async () => {
    // CompletableFuture declares thenApply returning CompletableFuture and a
    // bridge with the same parameters returning CompletionStage.
    const result = await runSnippet(`import java.util.concurrent.CompletableFuture;
    public class BridgeReturn {
      public static String run() {
        CompletableFuture<String> f = CompletableFuture.completedFuture("a").thenApply(x -> x + "b");
        return "v=" + f.join();
      }
    }`, "BridgeReturn");
    assert.equal(result, "v=ab");
  });

  test("an instance method missing from the receiver's type is a compile error", () => {
    assert.throws(() => compile(`public class NoSuchInstanceMethod {
      public static String run() {
        Object o = "s";
        return o.length() + "";
      }
    }`), /Cannot find symbol: method java\.lang\.Object\.length\(\)/);
  });

  test("a class value is assignable to the interfaces it implements", async () => {
    const result = await runSnippet(`import java.util.*;
    public class InterfaceAssign {
      interface Shape { int sides(); }
      static class Square implements Shape { public int sides() { return 4; } }
      public static String run() {
        List<String> list = new ArrayList<>();
        list.add("a");
        Map<String, Integer> map = new HashMap<>();
        map.put("k", 1);
        CharSequence cs = "abc";
        Collection<String> coll = list;
        Shape shape = new Square();
        return list.size() + ":" + map.size() + ":" + cs.length() + ":" + coll.size() + ":" + shape.sides();
      }
    }`, "InterfaceAssign");
    assert.equal(result, "1:1:3:1:4");
  });

  test("overloads resolve by widening, then boxing, then the most specific method", async () => {
    const result = await runSnippet(`public class OverloadPhases {
      static String f(long x) { return "long"; }
      static String f(Object x) { return "Object"; }
      static String g(Integer x) { return "Integer"; }
      static String h(Object o) { return "Object"; }
      static String h(String s) { return "String"; }
      static String k(double d) { return "d" + d; }
      public static String run() throws Exception {
        int x = 16;
        Integer boxed = 5;
        Thread.sleep(1);
        return Math.sqrt(x) + ":" + Math.pow(2, 10) + ":" + Math.max(1, 2L) + ":" + f(1) + ":" + g(3)
          + ":" + h("s") + ":" + h(null) + ":" + k(boxed) + ":" + Math.abs(boxed);
      }
    }`, "OverloadPhases");
    assert.equal(result, "4.0:1024.0:2:long:Integer:String:String:d5.0:5");
  });

  test("assignments widen, box and unbox into locals, fields and arrays", async () => {
    const result = await runSnippet(`public class AssignmentConversions {
      static long count = 1;
      long total = 2;
      static Object boxedReturn() { return 1; }
      static long widenedReturn() { return 3; }
      public static String run() {
        long[] values = { 1, 2 };
        AssignmentConversions a = new AssignmentConversions();
        count = 5;
        a.total = 7;
        Integer boxed = 5;
        int unboxed = boxed;
        long widened = boxed;
        double[] ds = { 1, 2.5f };
        return (count + a.total + values[0] + values[1]) + ":" + boxedReturn() + ":" + widenedReturn()
          + ":" + unboxed + ":" + widened + ":" + ds[0];
      }
    }`, "AssignmentConversions");
    assert.equal(result, "15:1:3:5:5:1.0");
  });

  test("enum constructors and checked exceptions resolve overloads by argument type", async () => {
    const result = await runSnippet(`enum Level {
      LOW(1), HIGH("high");
      final String label;
      Level(int n) { label = "n" + n; }
      Level(String s) { label = s; }
    }
    public class OverloadedDecls {
      static String read(String s) throws java.io.IOException { return s; }
      static String read(int n) { return "n" + n; }
      public static String run() {
        Level low = Level.LOW;
        Level high = Level.HIGH;
        return low.label + ":" + high.label + ":" + read(2);
      }
    }`, "OverloadedDecls");
    assert.equal(result, "n1:high:n2");
  });

  test("an ambiguous call is a compile error", () => {
    assert.throws(() => compile(`public class AmbiguousCall {
      static String f(Integer a, Object b) { return "a"; }
      static String f(Object a, Integer b) { return "b"; }
      public static String run() { return f(1, 2); }
    }`), /Ambiguous method call/);
  });

  test("a constructor is not inherited", () => {
    assert.throws(() => compile(`public class NoInheritedCtor {
      static class Base { Base(String s) {} }
      static class Derived extends Base { Derived() { super("x"); } }
      public static String run() { new Derived("y"); return ""; }
    }`), /Cannot find symbol: constructor/);
  });

  test("a method reference's result is unboxed or boxed to the functional interface's return type", async () => {
    const result = await runSnippet(`import java.util.function.*;
    public class MethodRefReturn {
      public static String run() {
        ToIntFunction<String> parse = Integer::valueOf;
        Function<String, Integer> len = String::length;
        return (parse.applyAsInt("41") + 1) + ":" + len.apply("abc");
      }
    }`, "MethodRefReturn");
    assert.equal(result, "42:3");
  });

  test("MethodHandle.invoke passes the call site's argument types", async () => {
    const result = await runSnippet(`import java.lang.invoke.*;
    public class PolymorphicInvoke {
      public static String run() throws Throwable {
        MethodHandle concat = MethodHandles.lookup()
          .findVirtual(String.class, "concat", MethodType.methodType(String.class, String.class));
        String joined = (String) concat.invoke("a", "b");
        return joined + ":" + (String) concat.invokeExact("c", "d");
      }
    }`, "PolymorphicInvoke");
    assert.equal(result, "ab:cd");
  });

  test("type arguments give method results, fields and loop variables their types", async () => {
    const result = await runSnippet(`import java.util.*;
    record Pt(String name, int x) {}
    public class GenericMembers {
      static class Box<T> { T value; Box(T v) { value = v; } T get() { return value; } }
      public static String run() {
        List<Pt> ps = new ArrayList<>();
        ps.add(new Pt("a", 1));
        ps.add(new Pt("bb", 2));
        StringBuilder sb = new StringBuilder();
        sb.append(ps.get(0).name()).append(ps.get(1).x());
        for (Pt p : ps) sb.append(p.name().length());
        for (var p : ps) sb.append(p.x());
        Map<String, List<Integer>> m = new HashMap<>();
        m.put("k", new ArrayList<>());
        m.get("k").add(7);
        long wide = m.get("k").get(0);
        Box<String> box = new Box<>("hey");
        return sb + ":" + (m.get("k").get(0) + 1) + ":" + wide + ":" + box.value.toUpperCase() + box.get().length();
      }
    }`, "GenericMembers");
    assert.equal(result, "a21212:8:7:HEY3");
  });

  test("lambda parameters and generic method results are typed by inference", async () => {
    const result = await runSnippet(`import java.util.*;
    import java.util.function.*;
    import java.util.stream.*;
    record Item(String name, int n) {}
    public class InferredLambdas {
      static <T extends Comparable<T>> T max(List<T> xs) {
        T best = xs.get(0);
        for (T x : xs) if (x.compareTo(best) > 0) best = x;
        return best;
      }
      public static String run() {
        List<Item> items = List.of(new Item("a", 1), new Item("bb", 2), new Item("ccc", 3));
        List<String> names = items.stream().map(i -> i.name()).collect(Collectors.toList());
        String joined = items.stream().map(Item::name).collect(Collectors.joining(","));
        int total = items.stream().mapToInt(i -> i.n()).sum();
        Optional<Item> big = items.stream().filter(i -> i.n() > 1).findFirst();
        Function<Integer, Integer> inc = x -> x + 1;
        UnaryOperator<String> up = s -> s.toUpperCase();
        return names.get(2).length() + ":" + joined + ":" + total + ":" + big.get().name()
          + ":" + inc.apply(4) + up.apply("q") + ":" + (max(List.of(3, 9, 4)) + 1);
      }
    }`, "InferredLambdas");
    assert.equal(result, "3:a,bb,ccc:6:bb:5Q:10");
  });

  test("overriding a generic or covariant supertype method gets a bridge method", async () => {
    const result = await runSnippet(`import java.util.*;
    import java.util.function.*;
    public class Bridges {
      static class S implements Supplier<String> { public String get() { return "sup"; } }
      static class C implements Comparable<C> {
        int v;
        C(int v) { this.v = v; }
        public int compareTo(C o) { return Integer.compare(v, o.v); }
      }
      static abstract class Base<T> { abstract String show(T t); String call(T t) { return show(t); } }
      static class Impl extends Base<Integer> { String show(Integer i) { return "i" + (i + 1); } }
      static class Two implements Iterator<String> {
        int n = 0;
        public boolean hasNext() { return n < 2; }
        public String next() { return "n" + n++; }
      }
      public static String run() {
        Supplier<String> s = new S();
        List<C> cs = new ArrayList<>(List.of(new C(3), new C(1), new C(2)));
        Collections.sort(cs);
        StringBuilder sb = new StringBuilder(s.get());
        for (C c : cs) sb.append(c.v);
        sb.append(new Impl().call(4));
        Iterator<String> it = new Two();
        while (it.hasNext()) sb.append(it.next());
        return sb.toString();
      }
    }`, "Bridges");
    assert.equal(result, "sup123i5n0n1");
  });

  test("a lambda only matches functional interfaces its shape fits", async () => {
    const result = await runSnippet(`import java.util.concurrent.*;
    public class LambdaShapes {
      <T> String submit(Callable<T> c) throws Exception { return "call:" + c.call(); }
      String submit(Runnable r) { r.run(); return "run"; }
      public static String run() throws Exception {
        LambdaShapes ex = new LambdaShapes();
        StringBuilder sb = new StringBuilder();
        return ex.submit(() -> 42) + ":" + ex.submit(() -> { sb.append("!"); }) + ":" + ex.submit(() -> sb.append("?")) + sb;
      }
    }`, "LambdaShapes");
    assert.equal(result, "call:42:run:call:!?!?");
  });

  test("++ and -- update locals, fields, array elements and boxed values", async () => {
    const result = await runSnippet(`public class IncDec {
      int n = 0;
      static long sl = 10;
      Integer boxed = 5;
      byte by = 127;
      static long add(long a, int b, double c) { return a + b + (long) c; }
      public static String run() {
        IncDec b = new IncDec();
        int[] arr = { 1, 2 };
        long[] la = { 7L };
        double d = 0.5;
        char c = 'a';
        String r = "" + b.n++ + b.n + ++b.n + sl++ + sl + --sl + b.boxed++ + b.boxed + arr[1]++ + arr[1]
          + ++la[0] + d++ + d + c++ + c + b.by++ + b.by;
        int i = 3;
        return r + ":" + i++ + i + ++i + i-- + ":" + add(5L, 2, 1.5);
      }
    }`, "IncDec");
    assert.equal(result, "012101110562380.51.5ab127-128:3455:8");
  });

  test("var takes the initializer's type and an explicit type is kept", async () => {
    const result = await runSnippet(`import java.util.*;
    public class VarTypes {
      public static String run() {
        var k = 3;
        k += 2;
        Object o = "s";
        o = 5;
        var list = new ArrayList<String>();
        list.add("x");
        long[] longs = { 1L, 2L };
        long sum = 0;
        for (var v : longs) sum += v;
        return k + ":" + o + ":" + list.get(0).toUpperCase() + ":" + sum;
      }
    }`, "VarTypes");
    assert.equal(result, "5:5:X:3");
  });

  test("boolean arrays use byte array opcodes", async () => {
    const result = await runSnippet(`public class BooleanArrayOps {
      public static String run() {
        boolean[] flags = { true, false };
        boolean[] more = new boolean[2];
        more[1] = !flags[1];
        return flags[0] + ":" + more[1] + ":" + more[0];
      }
    }`, "BooleanArrayOps");
    assert.equal(result, "true:true:false");
  });

  test("bitwise/shift and compound assignments execute", async () => {
    const result = await runSnippet(`public class RuntimeBitwiseOps {
      public static String run() {
        int x = 10;
        x *= 2;
        x /= 4;
        x %= 3;
        x += 5;
        x -= 1;
        x <<= 2;
        x >>= 1;
        x >>>= 1;
        x &= 7;
        x |= 8;
        x ^= 3;
        int y = (~1) + (8 >>> 1) + (8 >> 1) + (1 << 3) + (6 & 3) + (6 | 3) + (6 ^ 3);
        return "" + x + ":" + y;
      }
    }`, "RuntimeBitwiseOps");
    assert.equal(result, "13:28");
  });

  test("assert is not checked while assertions are disabled, as they are by default", async () => {
    const result = await runSnippet(`public class AssertRun {
      public static String run() {
        assert false : "boom";
        return "ng";
      }
    }`, "AssertRun");
    assert.equal(result, "ng");
  });

  test("assert with a primitive message compiles, its message boxed", async () => {
    const result = await runSnippet(`public class AssertPrimitiveMsgRun {
      public static String run() {
        assert false : 1;
        return "ng";
      }
    }`, "AssertPrimitiveMsgRun");
    assert.equal(result, "ng");
  });

  test("synchronized block executes", async () => {
    const result = await runSnippet(`public class SyncRun {
      public static String run() {
        Object lock = new Object();
        int x = 0;
        synchronized (lock) {
          x = 9;
        }
        return "" + x;
      }
    }`, "SyncRun");
    assert.equal(result, "9");
  });

  test("static object field initializer is available in synchronized", async () => {
    const result = await runSnippet(`public class StaticLockSyncRun {
      static final Object lock = new Object();
      static int c = 0;
      public static String run() {
        synchronized (lock) {
          c++;
        }
        return "" + c;
      }
    }`, "StaticLockSyncRun");
    assert.equal(result, "1");
  });

  test("notifyAll with static lock wakes all waiters", async () => {
    const result = await runSnippet(`public class NotifyAllRun {
      static final Object lock = new Object();
      static int woken = 0;
      static boolean go = false;
      static void waitForGo() {
        synchronized (lock) {
          while (!go) {
            try {
              lock.wait();
            } catch (InterruptedException e) {
              return;
            }
          }
          woken++;
        }
      }
      public static String run() {
        woken = 0;
        go = false;
        Thread a = new Thread(() -> waitForGo());
        Thread b = new Thread(() -> waitForGo());
        Thread c = new Thread(() -> waitForGo());
        a.start();
        b.start();
        c.start();
        Thread.yield();
        Thread.yield();
        Thread.yield();
        synchronized (lock) {
          go = true;
          lock.notifyAll();
        }
        try {
          a.join();
          b.join();
          c.join();
        } catch (InterruptedException e) {
          return "interrupted";
        }
        return String.valueOf(woken);
      }
    }`, "NotifyAllRun");
    assert.equal(result, "3");
  });

  test("try-with-resources closes resource", async () => {
    const result = await runSnippet(`public class TwrRun implements AutoCloseable {
      static int closed;
      public void close() { closed = closed + 1; }
      public static String run() {
        try (TwrRun r = new TwrRun()) {
          int x = 1;
        }
        return "" + closed;
      }
    }`, "TwrRun");
    assert.equal(result, "1");
  });

  test("finally with early return does not re-run finally body", async () => {
    const result = await runSnippet(`public class FinallyReturnOnceRun {
      static int c;
      public static String run() {
        try {
          c = 1;
        } finally {
          c = c + 1;
          return "" + c;
        }
      }
    }`, "FinallyReturnOnceRun");
    assert.equal(result, "2");
  });

  test("compound assignment evaluates array LHS once", async () => {
    const result = await runSnippet(`public class CompoundArraySideEffectRun {
      public static String run() {
        int[] arr = { 1, 2 };
        int i = 0;
        arr[i++] += 4;
        return "" + i + ":" + arr[0] + ":" + arr[1];
      }
    }`, "CompoundArraySideEffectRun");
    assert.equal(result, "1:5:2");
  });

  test("compound assignment evaluates field receiver once", async () => {
    const result = await runSnippet(`public class CompoundFieldSideEffectRun {
      int x;
      int calls;
      CompoundFieldSideEffectRun getSelf() {
        calls = calls + 1;
        return this;
      }
      public static String run() {
        CompoundFieldSideEffectRun o = new CompoundFieldSideEffectRun();
        o.getSelf().x += 3;
        return "" + o.calls + ":" + o.x;
      }
    }`, "CompoundFieldSideEffectRun");
    assert.equal(result, "1:3");
  });

  test("compound assignment narrows to byte", async () => {
    const result = await runSnippet(`public class CompoundNarrowByteRun {
      public static String run() {
        byte b = 1;
        b += 130;
        return "" + b;
      }
    }`, "CompoundNarrowByteRun");
    assert.equal(result, "-125");
  });

  test("post-increment statement on static field preserves side effects", async () => {
    const result = await runSnippet(`public class PostIncStmtRun {
      static int counter = 0;
      public static String run() {
        for (int i = 0; i < 10; i++) {
          counter++;
        }
        return "" + counter;
      }
    }`, "PostIncStmtRun");
    assert.equal(result, "10");
  });

});

// ============================================================================
// Class reader
// ============================================================================

describe("Class reader", () => {
  test("parseClassMeta extracts class name and methods from compiled .class", () => {
    const bytes = compile(`public class Foo {
      public static String run() { return "hi"; }
      public int add(int a, int b) { return a + b; }
    }`);
    // compile() returns raw .class for single class, use parseClassMeta directly
    const meta = parseClassMeta(bytes);
    assert.equal(meta.name, "Foo");
    const methodNames = meta.methods.map(m => m.name);
    assert.ok(methodNames.includes("run"));
    assert.ok(methodNames.includes("add"));
    assert.ok(methodNames.includes("<init>"));
  });

  test("buildMethodRegistry creates correct keys and types", () => {
    const bytes = compile(`public class Bar {
      public static String greet() { return "hello"; }
      public int compute(int x) { return x * 2; }
    }`);
    const classes = [parseClassMeta(bytes)];
    const reg = buildMethodRegistry(classes);
    // Static method
    assert.ok(reg["Bar.greet()"]);
    assert.equal(reg["Bar.greet()"].returnType, "String");
    assert.deepEqual(reg["Bar.greet()"].paramTypes, []);
    // Instance method
    assert.ok(reg["Bar.compute(I)"]);
    assert.equal(reg["Bar.compute(I)"].returnType, "int");
    assert.deepEqual(reg["Bar.compute(I)"].paramTypes, ["int"]);
  });

  test("buildMethodRegistry handles classes with long/double constants", () => {
    // Long constants occupy 2 CP slots. If the class-reader doesn't account
    // for this, all subsequent CP indices are shifted and method names are corrupted.
    const bytes = compile(`public class LongConst {
      public static long BIG = 9999999999L;
      public static String convert(long v) { return "" + v; }
      public static int add(int a, int b) { return a + b; }
    }`);
    const classes = [parseClassMeta(bytes)];
    const reg = buildMethodRegistry(classes);
    // Methods should be correctly named despite the long constant in the CP
    assert.ok(reg["LongConst.convert(J)"], "convert(J) should be registered");
    assert.ok(reg["LongConst.add(II)"], "add(II) should be registered");
    assert.equal(reg["LongConst.convert(J)"].returnType, "String");
    assert.equal(reg["LongConst.add(II)"].returnType, "int");
  });

  test("parseBundleMeta handles multi-class bundle", () => {
    const bytes = compile(`public class A {
      public static String run() { return "a"; }
    }
    class B {
      public int value() { return 1; }
    }`);
    const classes = parseBundleMeta(bytes);
    assert.equal(classes.length, 2);
    const names = classes.map(c => c.name).sort();
    assert.deepEqual(names, ["A", "B"]);
  });
});

// ---------------------------------------------------------------------------
// New syntax tests
// ---------------------------------------------------------------------------

describe("Parser – new syntax", () => {
  test("do-while loop", () => {
    const src = `public class DoWhile {
      public static String run() {
        int i = 0;
        do { i = i + 1; } while (i < 3);
        return "" + i;
      }
    }`;
    const cls = parse(lex(src));
    const body = cls.methods[0].body;
    assert.equal(body[1].kind, "doWhile");
  });

  test("throw statement", () => {
    const src = `public class ThrowTest {
      public static String run() {
        throw new RuntimeException();
      }
    }`;
    const cls = parse(lex(src));
    const body = cls.methods[0].body;
    assert.equal(body[0].kind, "throw");
  });

  test("try-catch", () => {
    const src = `public class TryCatch {
      public static String run() {
        try {
          int x = 1;
        } catch (Exception e) {
          int y = 2;
        }
        return "ok";
      }
    }`;
    const cls = parse(lex(src));
    const body = cls.methods[0].body;
    assert.equal(body[0].kind, "tryCatch");
    const tc = body[0] as any;
    assert.equal(tc.catches.length, 1);
    assert.deepEqual(tc.catches[0].types.map((t: { written: string }) => t.written), ["Exception"]);
    assert.equal(tc.catches[0].varName, "e");
  });

  test("try-catch-finally", () => {
    const src = `public class TryCatchFinally {
      public static String run() {
        try { int x = 1; }
        catch (Exception e) { int y = 2; }
        finally { int z = 3; }
        return "ok";
      }
    }`;
    const cls = parse(lex(src));
    const tc = cls.methods[0].body[0] as any;
    assert.equal(tc.kind, "tryCatch");
    assert.ok(tc.finallyBody);
    assert.ok(tc.finallyBody.length > 0);
  });

  test("assert statement parses", () => {
    const src = `public class AssertStmt {
      public static String run() {
        assert 1 < 2 : "bad";
        return "ok";
      }
    }`;
    const cls = parse(lex(src));
    const body = cls.methods[0].body;
    assert.equal(body[0].kind, "assert");
  });

  test("synchronized statement parses", () => {
    const src = `public class SyncStmt {
      public static String run() {
        Object lock = new Object();
        synchronized (lock) {
          int x = 1;
        }
        return "ok";
      }
    }`;
    const cls = parse(lex(src));
    const body = cls.methods[0].body;
    assert.equal(body[1].kind, "synchronized");
  });

  test("synchronized requires block body", () => {
    const src = `public class BadSyncStmt {
      public static String run() {
        Object lock = new Object();
        synchronized (lock) return "ng";
      }
    }`;
    assert.throws(() => parse(lex(src)));
  });

  test("try-with-resources rejects empty resource list", () => {
    const src = `public class BadTwrEmpty {
      public static String run() {
        try () {
          return "ng";
        }
      }
    }`;
    assert.throws(() => parse(lex(src)));
  });

  test("try-with-resources parses its resources", () => {
    const src = `public class TwrStmt {
      static class Res implements AutoCloseable { public void close() {} }
      public static String run() {
        try (Res a = new Res(); Res b = a) {
          int x = 1;
        }
        return "ok";
      }
    }`;
    const cls = parse(lex(src));
    const tc = cls.methods.find(m => m.name === "run")!.body[0] as any;
    assert.equal(tc.kind, "tryCatch");
    assert.deepEqual(tc.resources.map((r: any) => r.name), ["a", "b"]);
  });

  test("enhanced for loop", () => {
    const src = `public class ForEach {
      public static String run() {
        int[] arr = new int[3];
        for (int x : arr) {
          int y = x;
        }
        return "ok";
      }
    }`;
    const cls = parse(lex(src));
    const body = cls.methods[0].body;
    assert.equal(body[1].kind, "forEach");
    const fe = body[1] as any;
    assert.equal(fe.varName, "x");
    assert.equal(fe.varType, "int");
  });

  test("multiple variable declaration", () => {
    const src = `public class MultiDecl {
      public static String run() {
        int a = 1, b = 2;
        return "" + a + b;
      }
    }`;
    const cls = parse(lex(src));
    // Multi-decl is flattened into the enclosing block
    const body = cls.methods[0].body;
    assert.equal(body[0].kind, "varDecl");
    assert.equal((body[0] as any).name, "a");
    assert.equal(body[1].kind, "varDecl");
    assert.equal((body[1] as any).name, "b");
  });

  test("switch colon syntax", () => {
    const src = `public class SwitchColon {
      public static String run() {
        int x = 1;
        switch (x) {
          case 1:
            return "one";
          case 2:
            return "two";
          default:
            return "other";
        }
      }
    }`;
    const cls = parse(lex(src));
    const body = cls.methods[0].body;
    assert.equal(body[1].kind, "switch");
    const sw = body[1] as any;
    assert.equal(sw.cases.length, 3);
  });

  test("labeled statement and break label", () => {
    const src = `public class LabelTest {
      public static String run() {
        outer: for (int i = 0; i < 3; i++) {
          break outer;
        }
        return "ok";
      }
    }`;
    const cls = parse(lex(src));
    const body = cls.methods[0].body;
    assert.equal(body[0].kind, "labeled");
    const lbl = body[0] as any;
    assert.equal(lbl.label, "outer");
    assert.equal(lbl.stmt.kind, "for");
  });

  test("prefix increment", () => {
    const src = `public class PreInc {
      public static String run() {
        int i = 5;
        int j = ++i;
        return "" + j;
      }
    }`;
    const cls = parse(lex(src));
    const body = cls.methods[0].body;
    const decl = body[1] as any;
    assert.equal(decl.init.kind, "assign");
    assert.equal(decl.init.op, "+");
    assert.ok(!decl.init.postfix);
  });

  test("prefix decrement", () => {
    const src = `public class PreDec {
      public static String run() {
        int i = 5;
        int j = --i;
        return "" + j;
      }
    }`;
    const cls = parse(lex(src));
    const decl = cls.methods[0].body[1] as any;
    assert.equal(decl.init.kind, "assign");
    assert.equal(decl.init.op, "-");
  });

  test("break and continue", () => {
    const src = `public class BreakCont {
      public static String run() {
        for (int i = 0; i < 10; i++) {
          if (i == 5) break;
          if (i == 3) continue;
        }
        return "ok";
      }
    }`;
    const cls = parse(lex(src));
    // Should parse without error
    assert.equal(cls.name, "BreakCont");
  });

  test("final class emits ACC_FINAL flag", () => {
    const bytes = compile(`public final class FinalClass {
      public static String run() { return "ok"; }
    }`);
    const info = parseClassFile(bytes);
    assert.ok(info.classAccessFlags & 0x0010, "ACC_FINAL should be set");
  });

  test("abstract class emits ACC_ABSTRACT flag", () => {
    const bytes = compile(`public abstract class AbstractClass {
      public abstract void doSomething();
    }`);
    const info = parseClassFile(bytes);
    assert.ok(info.classAccessFlags & 0x0400, "ACC_ABSTRACT should be set");
    assert.ok(!(info.classAccessFlags & 0x0010), "ACC_FINAL should not be set");
  });

  test("private method emits ACC_PRIVATE flag", () => {
    const bytes = compile(`public class PrivMethod {
      private void secret() {}
      public static String run() { return "ok"; }
    }`);
    const info = parseClassFile(bytes);
    assert.equal(info.methodFlags.get("secret")! & 0x0002, 0x0002, "ACC_PRIVATE should be set");
    assert.ok(!(info.methodFlags.get("secret")! & 0x0001), "ACC_PUBLIC should not be set");
  });

  test("final method emits ACC_FINAL flag", () => {
    const bytes = compile(`public class FinalMethod {
      public final void locked() {}
      public static String run() { return "ok"; }
    }`);
    const info = parseClassFile(bytes);
    assert.equal(info.methodFlags.get("locked")! & 0x0010, 0x0010, "ACC_FINAL should be set");
  });

  test("volatile field emits ACC_VOLATILE flag", () => {
    const bytes = compile(`public class VolField {
      volatile int counter = 0;
      public static String run() { return "ok"; }
    }`);
    const info = parseClassFile(bytes);
    assert.equal(info.fieldFlags.get("counter")! & 0x0040, 0x0040, "ACC_VOLATILE should be set");
  });

  test("transient field emits ACC_TRANSIENT flag", () => {
    const bytes = compile(`public class TransField {
      transient int temp = 0;
      public static String run() { return "ok"; }
    }`);
    const info = parseClassFile(bytes);
    assert.equal(info.fieldFlags.get("temp")! & 0x0080, 0x0080, "ACC_TRANSIENT should be set");
  });

  test("sealed class emits PermittedSubclasses attribute", () => {
    const bytes = compileToClassFiles(`public sealed class Shape permits Circle, Square {
      public static String run() { return "ok"; }
    }
    final class Circle extends Shape {}
    final class Square extends Shape {}`).find(c => c.name === "Shape")!.bytes;
    const info = parseClassFile(bytes);
    assert.ok(info.classAttrs.has("PermittedSubclasses"), "should have PermittedSubclasses attribute");
    const attrData = info.classAttrs.get("PermittedSubclasses")!;
    const numClasses = u16(attrData, 0);
    assert.equal(numClasses, 2, "should have 2 permitted subclasses");
    // Verify the class indices point to valid class entries
    const idx1 = u16(attrData, 2);
    const idx2 = u16(attrData, 4);
    const name1 = info.utf8Strings.get(info.classEntries.get(idx1)!);
    const name2 = info.utf8Strings.get(info.classEntries.get(idx2)!);
    assert.equal(name1, "Circle");
    assert.equal(name2, "Square");
  });

  test("sealed class does not have ACC_FINAL", () => {
    const bytes = compileToClassFiles(`public sealed class Shape permits Circle {
      public static String run() { return "ok"; }
    }
    final class Circle extends Shape {}`).find(c => c.name === "Shape")!.bytes;
    const info = parseClassFile(bytes);
    assert.ok(!(info.classAccessFlags & 0x0010), "sealed class should not have ACC_FINAL");
  });

  test("protected method emits ACC_PROTECTED flag", () => {
    const bytes = compile(`public class ProtMethod {
      protected void helper() {}
      public static String run() { return "ok"; }
    }`);
    const info = parseClassFile(bytes);
    assert.equal(info.methodFlags.get("helper")! & 0x0004, 0x0004, "ACC_PROTECTED should be set");
    assert.ok(!(info.methodFlags.get("helper")! & 0x0001), "ACC_PUBLIC should not be set");
    assert.ok(!(info.methodFlags.get("helper")! & 0x0002), "ACC_PRIVATE should not be set");
  });

  test("protected field emits ACC_PROTECTED flag", () => {
    const bytes = compile(`public class ProtField {
      protected int x = 0;
      public static String run() { return "ok"; }
    }`);
    const info = parseClassFile(bytes);
    assert.equal(info.fieldFlags.get("x")! & 0x0004, 0x0004, "ACC_PROTECTED should be set");
    assert.ok(!(info.fieldFlags.get("x")! & 0x0001), "ACC_PUBLIC should not be set");
  });

  test("private constructor emits ACC_PRIVATE flag", () => {
    const bytes = compile(`public class PrivCtor {
      private PrivCtor() {}
      public static String run() { return "ok"; }
    }`);
    const info = parseClassFile(bytes);
    assert.equal(info.methodFlags.get("<init>")! & 0x0002, 0x0002, "ACC_PRIVATE should be set");
    assert.ok(!(info.methodFlags.get("<init>")! & 0x0001), "ACC_PUBLIC should not be set");
  });

  test("protected constructor emits ACC_PROTECTED flag", () => {
    const bytes = compile(`public class ProtCtor {
      protected ProtCtor() {}
      public static String run() { return "ok"; }
    }`);
    const info = parseClassFile(bytes);
    assert.equal(info.methodFlags.get("<init>")! & 0x0004, 0x0004, "ACC_PROTECTED should be set");
    assert.ok(!(info.methodFlags.get("<init>")! & 0x0001), "ACC_PUBLIC should not be set");
  });

  test("regular class does not have ACC_FINAL or ACC_ABSTRACT", () => {
    const bytes = compile(`public class Regular {
      public static String run() { return "ok"; }
    }`);
    const info = parseClassFile(bytes);
    assert.ok(!(info.classAccessFlags & 0x0010), "regular class should not have ACC_FINAL");
    assert.ok(!(info.classAccessFlags & 0x0400), "regular class should not have ACC_ABSTRACT");
  });
});

describe("Code generator – new syntax", () => {
  test("compiles do-while loop", () => {
    const bytes = compile(`public class DoWhile {
      public static String run() {
        int i = 0;
        do { i = i + 1; } while (i < 3);
        return "" + i;
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles throw statement", () => {
    const bytes = compile(`public class ThrowTest {
      public static String run() {
        throw new RuntimeException();
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles try-catch", () => {
    const bytes = compile(`public class TryCatch {
      public static String run() {
        try {
          int x = 1;
        } catch (Exception e) {
          int y = 2;
        }
        return "ok";
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles try-catch-finally", () => {
    const bytes = compile(`public class TryCatchFinally {
      public static String run() {
        try { int x = 1; }
        catch (Exception e) { int y = 2; }
        finally { int z = 3; }
        return "ok";
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles assert statement", () => {
    const bytes = compile(`public class AssertStmt {
      public static String run() {
        assert 1 < 2 : "bad";
        return "ok";
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles synchronized statement", () => {
    const bytes = compile(`public class SyncStmt {
      public static String run() {
        Object lock = new Object();
        int x = 0;
        synchronized (lock) {
          x = 7;
        }
        return "" + x;
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles synchronized statement with early return", () => {
    const bytes = compile(`public class SyncStmtReturn {
      public static String run() {
        Object lock = new Object();
        synchronized (lock) {
          return "ok";
        }
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles try-with-resources", () => {
    const bytes = compile(`public class TwrStmt implements AutoCloseable {
      static int closed;
      public void close() { closed = closed + 1; }
      public static String run() {
        try (TwrStmt r = new TwrStmt()) {
          int x = 1;
        }
        return "" + closed;
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles enhanced for on array", () => {
    const bytes = compile(`public class ForEachArr {
      public static String run() {
        int[] arr = new int[3];
        int sum = 0;
        for (int x : arr) {
          sum = sum + x;
        }
        return "" + sum;
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles multiple variable declaration", () => {
    const bytes = compile(`public class MultiDecl {
      public static String run() {
        int a = 1, b = 2, c = 3;
        return "" + (a + b + c);
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles switch with colon syntax", () => {
    const bytes = compile(`public class SwitchColon {
      public static String run() {
        int x = 2;
        switch (x) {
          case 1:
            return "one";
          case 2:
            return "two";
          default:
            return "other";
        }
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles labeled break", () => {
    const bytes = compile(`public class LabelBreak {
      public static String run() {
        int count = 0;
        outer: for (int i = 0; i < 5; i++) {
          for (int j = 0; j < 5; j++) {
            if (j == 2) break outer;
            count = count + 1;
          }
        }
        return "" + count;
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles prefix increment", () => {
    const bytes = compile(`public class PreInc {
      public static String run() {
        int i = 5;
        int j = ++i;
        return "" + j;
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles break and continue in loops", () => {
    const bytes = compile(`public class BreakCont {
      public static String run() {
        int sum = 0;
        for (int i = 0; i < 10; i++) {
          if (i == 7) break;
          if (i == 3) continue;
          sum = sum + i;
        }
        return "" + sum;
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles continue in while loop", () => {
    const bytes = compile(`public class WhileCont {
      public static String run() {
        int i = 0;
        int sum = 0;
        while (i < 5) {
          i = i + 1;
          if (i == 3) continue;
          sum = sum + i;
        }
        return "" + sum;
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("compiles break in do-while", () => {
    const bytes = compile(`public class DoBreak {
      public static String run() {
        int i = 0;
        do {
          i = i + 1;
          if (i == 3) break;
        } while (i < 10);
        return "" + i;
      }
    }`);
    assertValidClassFile(bytes);
  });
});

describe("Runtime – new syntax", () => {
  test("do-while executes correctly", async () => {
    const result = await runSnippet(`public class DoWhileRun {
      public static String run() {
        int i = 0;
        do { i = i + 1; } while (i < 3);
        return "" + i;
      }
    }`, "DoWhileRun");
    assert.equal(result, "3");
  });

  test("prefix increment returns new value", async () => {
    const result = await runSnippet(`public class PreIncRun {
      public static String run() {
        int i = 5;
        int j = ++i;
        return "" + j;
      }
    }`, "PreIncRun");
    assert.equal(result, "6");
  });

  test("prefix decrement returns new value", async () => {
    const result = await runSnippet(`public class PreDecRun {
      public static String run() {
        int i = 5;
        int j = --i;
        return "" + j;
      }
    }`, "PreDecRun");
    assert.equal(result, "4");
  });

  test("break exits loop early", async () => {
    const result = await runSnippet(`public class BreakRun {
      public static String run() {
        int sum = 0;
        for (int i = 0; i < 10; i++) {
          if (i == 5) break;
          sum = sum + i;
        }
        return "" + sum;
      }
    }`, "BreakRun");
    assert.equal(result, "10"); // 0+1+2+3+4
  });

  test("continue skips iteration", async () => {
    const result = await runSnippet(`public class ContinueRun {
      public static String run() {
        int sum = 0;
        for (int i = 0; i < 5; i++) {
          if (i == 2) continue;
          sum = sum + i;
        }
        return "" + sum;
      }
    }`, "ContinueRun");
    assert.equal(result, "8"); // 0+1+3+4
  });

  test("labeled break exits outer loop", async () => {
    const result = await runSnippet(`public class LabelBreakRun {
      public static String run() {
        int count = 0;
        outer: for (int i = 0; i < 5; i++) {
          for (int j = 0; j < 5; j++) {
            if (j == 2) break outer;
            count = count + 1;
          }
        }
        return "" + count;
      }
    }`, "LabelBreakRun");
    assert.equal(result, "2"); // j=0, j=1 then break outer
  });

  test("multiple variable declaration works", async () => {
    const result = await runSnippet(`public class MultiDeclRun {
      public static String run() {
        int a = 10, b = 20, c = 30;
        return "" + (a + b + c);
      }
    }`, "MultiDeclRun");
    assert.equal(result, "60");
  });

  test("switch colon syntax executes", async () => {
    const result = await runSnippet(`public class SwitchColonRun {
      public static String run() {
        int x = 2;
        switch (x) {
          case 1:
            return "one";
          case 2:
            return "two";
          default:
            return "other";
        }
      }
    }`, "SwitchColonRun");
    assert.equal(result, "two");
  });

  test("enhanced for on array executes", async () => {
    const result = await runSnippet(`public class ForEachRun {
      public static String run() {
        int[] arr = { 10, 20, 30 };
        int sum = 0;
        for (int x : arr) {
          sum = sum + x;
        }
        return "" + sum;
      }
    }`, "ForEachRun");
    assert.equal(result, "60");
  });

  test("break in do-while executes", async () => {
    const result = await runSnippet(`public class DoBreakRun {
      public static String run() {
        int i = 0;
        do {
          i = i + 1;
          if (i == 3) break;
        } while (i < 10);
        return "" + i;
      }
    }`, "DoBreakRun");
    assert.equal(result, "3");
  });

  test("continue in while loop executes", async () => {
    const result = await runSnippet(`public class WhileContRun {
      public static String run() {
        int i = 0;
        int sum = 0;
        while (i < 5) {
          i = i + 1;
          if (i == 3) continue;
          sum = sum + i;
        }
        return "" + sum;
      }
    }`, "WhileContRun");
    assert.equal(result, "12"); // 1+2+4+5
  });

  test("record toString includes field values", () => {
    const src = `
record Age(int value) {}

public class RecordToStringTest {
    public static String run() {
        Age a = new Age(42);
        return a.toString();
    }
}`;
    const bytes = compileToClassFiles(src).find(c => c.name === "Age")!.bytes;
    const output = disassemble(bytes);
    // toString must concatenate field value, not just return "Age[]"
    assert.ok(!output.includes(`"Age[]"`), "toString must not be a literal 'Age[]', got: " + output);
    // Should reference the value field access
    assert.ok(output.includes("value") || output.includes("getfield"), "toString must access field value");
  });

  test("compact canonical constructor clamps field value at runtime", async () => {
    const src = `
record R(int x, int y) {
    R {
        if (x < 0) x = 0;
    }
}

public class CompactCtorTest {
    public static String run() {
        R clamped = new R(-5, 3);
        R normal  = new R(7, 3);
        return clamped.x() + "," + normal.x();
    }
}`;
    const result = await runSnippet(src, "CompactCtorTest");
    assert.equal(result, "0,7");
  });

  test("RaohDomainMap compiles chain trim().toLowerCase().email().map() with invokevirtual", () => {
    const restore = addKnownClasses(RAOH_TEST_REGISTRY, RAOH_TEST_CLASS_INFO, []);
    try {
      const src = `import net.unit8.raoh.Result;
import static net.unit8.raoh.ObjectDecoders.*;

record Email(String value) {}

public class RaohDomainMap {
    public static String run() {
        var emailDec = string().trim().toLowerCase().email().map(Email::new);
        Result email = emailDec.decode("alice@example.com");
        return email.toString();
    }
}`;
      const bytes = compileToClassFiles(src).find(c => c.name === "RaohDomainMap")!.bytes;
      const output = disassemble(bytes);
      // trim/toLowerCase/email must use invokevirtual (StringDecoder methods, not interface)
      assert.ok(output.includes("invokevirtual") && output.includes("trim"), "trim must be invokevirtual");
      assert.ok(output.includes("toLowerCase"), "toLowerCase must appear in bytecode");
      assert.ok(output.includes("email"), "email must appear in bytecode");
    } finally { restore(); }
  });

  test("decode uses the receiver's static type: invokevirtual on a class, invokeinterface on Decoder", () => {
    const restore = addKnownClasses(RAOH_TEST_REGISTRY, RAOH_TEST_CLASS_INFO, []);
    try {
      const bytes = compile(`import net.unit8.raoh.*;
import static net.unit8.raoh.ObjectDecoders.*;

public class DecoderInvokeTest {
    public static String run() {
        var dec = string();
        Result a = dec.decode("hello");
        Decoder iface = string();
        Result b = iface.decode("hello");
        return "ok";
    }
}`);
      const output = disassemble(bytes);
      // StringDecoder is a class, so javac emits invokevirtual on it; through a
      // Decoder-typed variable the same call is an interface call.
      assert.match(output, /invokevirtual\s+#\d+ \/\/ net\.unit8\.raoh\.builtin\.StringDecoder\.decode/);
      assert.match(output, /invokeinterface\s+#\d+ \/\/ InterfaceMethod net\.unit8\.raoh\.Decoder\.decode/);
    } finally { restore(); }
  });

  // -----------------------------------------------------------------------
  // JLS-6: Names, scope, and shadowing diagnostics
  // -----------------------------------------------------------------------

  test("duplicate local variable in same scope is rejected", () => {
    assert.throws(() => compile(`public class DupVar {
      public static String run() {
        int x = 1;
        int x = 2;
        return "";
      }
    }`), /already defined/);
  });

  test("shadowing in nested block is rejected", () => {
    assert.throws(() => compile(`public class ShadowNested {
      public static String run() {
        int x = 1;
        if (true) { int x = 2; }
        return "" + x;
      }
    }`), /already defined/);
  });

  test("sequential scopes can reuse variable name", () => {
    const bytes = compile(`public class SeqScope {
      public static String run() {
        if (true) { int x = 1; }
        if (true) { int x = 2; }
        return "";
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("lambda captured variable modified inside lambda is rejected", () => {
    assert.throws(() => compile(`import java.util.function.Consumer;
    public class LambdaBadCapture {
      public static String run() {
        int x = 5;
        Consumer<String> c = s -> { x = 10; };
        return "";
      }
    }`), /effectively final/);
  });

  test("lambda captured variable read-only is allowed", () => {
    const bytes = compile(`import java.util.function.Consumer;
    public class LambdaGoodCapture {
      public static String run() {
        int x = 5;
        Consumer<String> c = s -> { int y = x + 1; };
        return "";
      }
    }`);
    assertValidClassFile(bytes);
  });

  test("lambda captured variable incremented in assignment LHS is rejected", () => {
    assert.throws(() => compile(`import java.util.function.Consumer;
    public class LambdaLhsIncr {
      public static String run() {
        int i = 0;
        int[] arr = new int[3];
        Consumer<String> c = s -> { arr[i++] = 0; };
        return "";
      }
    }`), /effectively final/);
  });

  test("ambiguous wildcard imports are rejected", () => {
    const ambigRegistry: Record<string, MethodSig> = {
      "pkg/a/Dup.foo()": { owner: "pkg/a/Dup", returnType: { className: "java/lang/String" }, paramTypes: [], isStatic: true },
      "pkg/b/Dup.foo()": { owner: "pkg/b/Dup", returnType: { className: "java/lang/String" }, paramTypes: [], isStatic: true },
    };
    const restore = addKnownClasses(ambigRegistry, new Map(), []);
    try {
      assert.throws(() => compile(`
        import pkg.a.*;
        import pkg.b.*;
        public class AmbigTest {
          public static String run() {
            return Dup.foo();
          }
        }
      `), /Ambiguous class name/);
    } finally { restore(); }
  });
});

// Qualified type names (JLS 6.5.5.2): the leftmost name that is a type, then
// member types, which the class file names by binary name (`Map$Entry`).
// Expected values are what javac-compiled code returns.
describe("Qualified type names", () => {
  const cases: [string, string, string][] = [
    ["a local of a member type of an imported class", `import java.util.*;
public class T { public static String run() { Map<String,Integer> m = new HashMap<>(); m.put("a",1); for (Map.Entry<String,Integer> e : m.entrySet()) { String k = e.getKey(); return k; } return "none"; } }`, "a"],
    ["a superinterface named through its enclosing class", `import java.util.*;
public class T implements Map.Entry<String,Integer> {
  public String getKey() { return "k"; } public Integer getValue() { return 1; } public Integer setValue(Integer v) { return v; }
  public static String run() { Map.Entry<String,Integer> e = new T(); String k = e.getKey(); return k; } }`, "k"],
    ["a fully qualified member type", `public class T implements java.util.Map.Entry<String,Integer> {
  public String getKey() { return "q"; } public Integer getValue() { return 2; } public Integer setValue(Integer v) { return v; }
  public static String run() { return new T().getKey(); } }`, "q"],
    ["a superclass named through its own enclosing class", `public class T { static class A { String s() { return "A"; } } static class B extends T.A { }
  public static String run() { A a = new B(); return a.s(); } }`, "A"],
    ["a single-type import of a member type", `import java.util.Map.Entry; import java.util.*;
public class T { public static String run() { Map<String,Integer> m = new HashMap<>(); m.put("x",1); for (Entry<String,Integer> e : m.entrySet()) { String k = e.getKey(); return k; } return "none"; } }`, "x"],
    ["an on-demand import of a type's member types", `import java.util.*; import java.util.Map.*;
public class T { public static String run() { Entry<String,Integer> e = Map.entry("y", 2); String k = e.getKey(); return k; } }`, "y"],
    ["a static call through a qualified type", `import java.util.*;
public class T { public static String run() { Map.Entry<String,Integer> e = Map.entry("z", 3); java.util.Comparator<Map.Entry<String,Integer>> c = Map.Entry.comparingByKey(); return e.getKey() + (c != null); } }`, "ztrue"],
    ["a static field of a member type", `public class T { static class A { static String X = "AX"; } public static String run() { return T.A.X; } }`, "AX"],
    ["an enum constant of a member type", `public class T { public static String run() { Thread.State s = Thread.State.NEW; return s.name(); } }`, "NEW"],
    ["a method reference to a member type, in a type argument", `import java.util.*; import java.util.function.*;
public class T { public static String run() { Function<Map.Entry<String,Integer>, String> f = Map.Entry::getKey; return f.apply(Map.entry("m", 1)); } }`, "m"],
    ["a field of a static field", `public class T { static class P { String v = "pv"; } static P p = new P(); public static String run() { return T.p.v; } }`, "pv"],
  ];
  for (const [name, source, expected] of cases) {
    test(name, async () => {
      assert.equal(await runSnippet(source, "T"), expected);
    });
  }
});

describe("Array creation and initializers", () => {
  const cases: [string, string, string][] = [
    ["an array creation with an initializer as a for-each source", `public class T { public static String run() {
  long sum = 0; for (long v : new long[] { 1L, 2L }) sum += v; return "" + sum; } }`, "3"],
    ["an array creation with an initializer as an argument", `public class T { public static String run() {
  return String.join(",", new String[] { "a", "b" }); } }`, "a,b"],
    ["an array initializer on a field", `public class T { static String[] S = { "a", "b", }; int[] n = { 4 };
  public static String run() { return S[1] + new T().n[0]; } }`, "b4"],
    ["nested array initializers take the component type", `public class T { public static String run() {
  String[][] s = { { "x", "y" }, {} }; int[][] n = new int[][] { { 1 }, { 2, 3 } };
  return s[0][1] + s[1].length + n[1][1]; } }`, "y03"],
    ["a primitive array of every width", `public class T { public static String run() {
  long[] l = new long[2]; double[] d = new double[1]; char[] c = { 'a', 66 }; byte[] b = { 1, 2 };
  return "" + l.length + d[0] + c[1] + b[1]; } }`, "20.0B2"],
    ["a multi-dimensional array creation", `public class T { public static String run() {
  int[][] a = new int[2][3]; a[1][2] = 7; int[][][] p = new int[4][][];
  return "" + a.length + a[1].length + a[1][2] + p.length + (p[0] == null); } }`, "2374true"],
    ["an array creation of a qualified type", `public class T { public static String run() {
  java.util.List<?>[] a = new java.util.List[2]; Object[] o = new java.lang.Object[] { "q" }; return "" + a.length + o[0]; } }`, "2q"],
    ["an array initializer of lambdas", `import java.util.function.*; public class T { public static String run() {
  Supplier<String>[] f = new Supplier[] { () -> "s" }; IntUnaryOperator[] g = { x -> x + 1 };
  return f.length + "" + g[0].applyAsInt(1); } }`, "12"],
  ];
  for (const [name, source, expected] of cases) {
    test(name, async () => {
      assert.equal(await runSnippet(source, "T"), expected);
    });
  }

  const errors: [string, string, RegExp][] = [
    ["an array initializer in an assignment", `int[] a; a = { 1 };`, /Unexpected token: \{/],
    ["an array initializer as an argument", `String.valueOf({ 1 });`, /Unexpected token: \{/],
    ["an array initializer for var", `var a = { 1 };`, /explicit target type/],
    ["an array initializer for a non-array type", `int a = { 1 };`, /non-array type/],
    ["an element not assignable to the component type", `int[] a = { "x" };`, /array element/],
    ["a generic array creation", `Object o = new java.util.List<String>[2];`, /Generic array creation/],
  ];
  for (const [name, body, message] of errors) {
    test(`rejects ${name}`, () => {
      assert.throws(() => compile(`public class T { static void m() { ${body} } }`), message);
    });
  }
});

describe("Typing, conversions and control flow as javac compiles them", () => {
  // Each expected value is what the program prints when javac 25 compiles it.
  const runs: [string, string, string][] = [
    ["array dimensions evaluated left to right", `static int n; static int next(int v) { n = n * 10 + v; return v; } public static String run() { int[][] a = new int[next(2)][next(3)]; return n + ":" + a.length + a[1].length; }`, "23:23"],
    ["a partial multianewarray leaves the remaining dimensions null", `public static String run() { int[][][] a = new int[2][3][]; return "" + a[1].length + (a[1][2] == null); }`, "3true"],
    ["long and double array initializers", `public static String run() { long[] l = { 1L, 2, 3_000_000_000L }; double[] d = { 1.5, 2, 'a' }; long[][] m = { { 4L }, null }; return "" + (l[0] + l[1] + l[2]) + ":" + (d[0] + d[1] + d[2]) + ":" + m[0][0] + (m[1] == null); }`, "3000000003:100.5:4true"],
    ["null elements of a multidimensional initializer", `public static String run() { int[][] a = new int[][] { null, { 1 } }; String[][] s = { null }; return "" + (a[0] == null) + a[1][0] + (s[0] == null); }`, "true1true"],
    ["array creation of a qualified type", `public static String run() { String[] s = new java.lang.String[2]; StringBuilder b = new java.lang.StringBuilder("q"); return s.length + b.toString(); }`, "2q"],
    ["casts to qualified, array and generic types", `public static String run() { Object o = new int[] { 7 }; Object t = "x"; Object l = new java.util.ArrayList<String>(java.util.List.of("y")); return "" + ((int[]) o)[0] + ((java.lang.String) t).length() + ((java.util.List<String>) l).get(0); }`, "71y"],
    ["primitive casts of unary expressions", `public static String run() { int a = 3; long big = 1L << 40; return "" + (int) -a + (byte) 200 + (char) 66 + (int) big + (short) -70000 + (float) big; }`, "-3-56B0-44641.0995116E12"],
    ["casts that unbox and then widen", `public static String run() { Object o = 5; Integer i = 6; long l = (long) i; double d = (double) i; return "" + (int) o + l + d; }`, "566.0"],
    ["constant variables narrow in assignments", `public static String run() { final int n = 100; byte b = n; final char c = 'A'; byte d = c; Byte e = 1; Character f = 'z'; short s = (short) 1 + 2; return "" + b + d + e + f + s; }`, "100651z3"],
    ["switch statement groups fall through", `public static String run() { StringBuilder sb = new StringBuilder(); for (int i = 0; i < 3; i++) { switch (i) { case 0: sb.append("a"); case 1: sb.append("b"); break; default: sb.append("c"); } } return sb.toString(); }`, "abbc"],
    ["break leaves the switch, not the loop", `public static String run() { StringBuilder sb = new StringBuilder(); for (int i = 0; i < 3; i++) { switch (i) { case 1: if (i == 1) break; sb.append("x"); default: sb.append(i); } } return sb.toString(); }`, "02"],
    ["continue with a label continues the outer loop", `public static String run() { int n = 0; outer: for (int i = 0; i < 3; i++) { for (int j = 0; j < 3; j++) { if (j == 1) continue outer; n++; } } int m = 0; loop: while (m < 5) { m++; do { continue loop; } while (true); } return n + ":" + m; }`, "3:5"],
    ["break out of a labeled block", `public static String run() { int x = 0; a: { x = 1; if (x == 1) break a; x = 2; } return "" + x; }`, "1"],
    ["while (true) ends only by return", `static int find(int[] a) { int i = 0; while (true) { if (a[i] > 2) return i; i++; } } public static String run() { return "" + find(new int[] { 1, 2, 3 }); }`, "2"],
    ["a long result of an expression statement is discarded", `static long f() { return 1L; } static double g() { return 2.0; } public static String run() { f(); g(); Long.parseLong("3"); return "ok"; }`, "ok"],
    ["an index of a wrapper or char type", `public static String run() { int[] a = { 4, 5, 6 }; Integer i = 1; char c = 2; a[i] += 10; return "" + a[i] + a[c]; }`, "156"],
    ["float comparisons with NaN are false", `public static String run() { float f = Float.NaN; double d = Double.NaN; return "" + (f < 1) + (f > 1) + (d <= 1) + (d >= 1) + (d != d); }`, "falsefalsefalsefalsetrue"],
    ["shift counts of type long", `public static String run() { int x = 1 << 33L; long y = 1L << 65; return x + ":" + y; }`, "2:2"],
    ["the conditional types of mixed branches", `public static String run() { boolean t = true; Integer x = t ? 1 : null; Object o = t ? "s" : 1; long l = t ? 1 : 2L; return "" + x + o + l; }`, "1s1"],
    ["an empty array initializer with a comma", `public static String run() { int[] a = {,}; int[][] b = { {}, {,} }; return "" + a.length + b[1].length; }`, "00"],
    ["the type of a switch expression with mixed results", `public static String run() { int x = 1; Object o = switch (x) { case 1 -> 1; default -> 2L; }; Object p = switch (x) { case 2 -> "s"; default -> 3; }; return o.getClass().getSimpleName() + p; }`, "Integer3"],
    ["an int constant keeps a byte conditional a byte", `public static String run() { boolean t = false; byte b = 5; byte r = t ? b : 7; char c = 'a'; char d = t ? c : 98; return "" + r + d; }`, "7b"],
    ["a conditional of lambdas takes the target type", `public static String run() { boolean t = true; java.util.function.IntSupplier s = t ? () -> 1 : () -> 2; return "" + s.getAsInt(); }`, "1"],
    ["final locals in for-each and casts of a switch", `public static String run() { int sum = 0; for (final int v : new int[] { 1, 2 }) sum += v; final long k = 3; return "" + sum + (int) k; }`, "33"],
    ["case labels are constant expressions", `static final String GREETING = "hi"; static String c(char c) { switch (c) { case 'a': return "a"; case (char) 98: return "b"; default: return "?"; } } static String i(int x) { final int K = 3; switch (x) { case -1: return "m"; case K: return "k"; case 1 + 3: return "four"; case Integer.MAX_VALUE: return "max"; default: return "?"; } } static String w(Integer x) { return switch (x) { case 2 -> "two"; default -> "?"; }; } static String b(byte x) { return switch (x) { case 2 -> "two"; default -> "?"; }; } static String s(String x) { return switch (x) { case GREETING -> "greeting"; case "a" + "b" -> "ab"; default -> "?"; }; } public static String run() { return c('a') + c('b') + i(-1) + i(3) + i(4) + i(2147483647) + i(0) + w(2) + b((byte) 2) + s("hi") + s("ab"); }`, "abmkfourmax?twotwogreetingab"],
    ["a switch on a library enum", `static String f(java.util.concurrent.TimeUnit u) { switch (u) { case SECONDS: return "s"; case java.util.concurrent.TimeUnit.MINUTES: return "m"; default: return "?"; } } static int g(java.math.RoundingMode m) { return switch (m) { case UP -> 1; case DOWN -> 2; case CEILING, FLOOR -> 3; case HALF_UP, HALF_DOWN, HALF_EVEN -> 4; case UNNECESSARY -> 5; }; } public static String run() { return f(java.util.concurrent.TimeUnit.SECONDS) + f(java.util.concurrent.TimeUnit.MINUTES) + f(java.util.concurrent.TimeUnit.DAYS) + g(java.math.RoundingMode.FLOOR) + g(java.math.RoundingMode.UNNECESSARY); }`, "sm?35"],
    ["yield from nested statements and fall-through groups", `static int f(int x) { return switch (x) { case 1: yield 1; case 2: x++; default: if (x > 3) yield 5; for (int i = 0; ; i++) { if (i == 2) yield 6 + i; } }; } static String g(int x) { return switch (x) { case 1 -> { try { yield "try"; } finally { x = 0; } } default -> { String s = "d"; while (true) { yield s + x; } } }; } public static String run() { return f(1) + ":" + f(2) + ":" + f(4) + ":" + g(1) + ":" + g(7); }`, "1:8:5:try:d7"],
    ["a switch expression rule may throw", `static int f(int x) { return switch (x) { case 1 -> throw new IllegalStateException("one"); default -> x; }; } public static String run() { try { f(1); return "no"; } catch (IllegalStateException e) { return e.getMessage() + f(2); } }`, "one2"],
    ["a null selector throws unless a case is null", `static String f(String s) { switch (s) { case "a": return "a"; default: return "d"; } } static String g(String s) { return switch (s) { case null, default -> "nd"; }; } static String h(Integer x) { return switch (x) { case null -> "null"; case 1 -> "one"; default -> "d"; }; } public static String run() { String r; try { r = f(null); } catch (NullPointerException e) { r = "NPE"; } return r + g(null) + g("x") + h(null) + h(1); }`, "NPEndndnullone"],
    ["integer and floating-point literals", `public static String run() { return "" + 0xFFFFFFFF + "," + 0x1D + "," + 9007199254740993L + "," + -2147483648 + "," + -9223372036854775808L + "," + +1 + "," + 017 + "," + 0b1111L + "," + -0.0f + "," + 0x1p3f + "," + 0x1.8p1 + "," + (0.1f + 0.2f) + "," + 0x8000_0000; }`, "-1,29,9007199254740993,-2147483648,-9223372036854775808,1,15,15,-0.0,8.0,3.0,0.3,-2147483648"],
    ["constants of library classes", `public static String run() { float f = Float.NaN; return "" + f + Integer.MAX_VALUE + "," + Long.MIN_VALUE + "," + (int) Character.MAX_VALUE + "," + Byte.MIN_VALUE + "," + (Double.NaN != Double.NaN) + "," + Math.PI; }`, "NaN2147483647,-9223372036854775808,65535,-128,true,3.141592653589793"],
  ];
  for (const [name, members, expected] of runs) {
    test(name, async () => {
      assert.equal(await runSnippet(`public class T { ${members} }`, "T"), expected);
    });
  }

  const source = (body: string, members = "") =>
    `public class T { ${members} static void m() throws Exception { ${body} } static void g(long[] a) {} }`;

  const accepted: [string, string, string?][] = [
    ["a null element of a multidimensional array initializer", `int[][] a = new int[][] { null, { 1 } }; int[] b = null; int[] x = {1}; int[] c = true ? null : x;`],
    ["arrays converted to Object, Cloneable, Serializable and covariant arrays", `Object[] a = new String[1]; Object[] b = new int[1][1]; Object c = new int[1]; Cloneable d = new int[1]; java.io.Serializable e = new int[1];`],
    ["creation of and casts to qualified, array and generic types", `Object o = new java.lang.String[2]; Object p = new java.lang.StringBuilder(); int[] a = (int[]) o; String s = (java.lang.String) p; java.util.List<String> l = (java.util.List<String>) p; String[] t = (String[]) o;`],
    ["array creation with a raw or unbounded wildcard component", `Object a = new java.util.List[2]; java.util.List<?>[] b = new java.util.List<?>[2]; Object c = new java.util.List<?>[] {}; java.util.List<String>[] d = null;`],
    ["dimensions and indexes that promote to int", `byte b = 1; Integer n = 1; int[] a = new int[b]; int[] c = new int['a']; int[] d = new int[n]; int x = a[n] + a[(char) 0];`],
    ["access to a created array", `int[] a = (new int[2][])[0]; int x = new int[] {1, 2}[0] + new int[2].length;`],
    ["constants that fit the narrower element or variable type", `byte[] a = { 127, -128, 1 + 1, 'a' }; char[] c = { 65535 }; short[] s = { -32768 }; final int n = 10; byte b = n; byte e = 'a'; char f = 65; Byte g = 1; Character h = 'a'; long x = 1 << 40;`],
    ["an empty initializer with a comma", `int[] a = {,}; int[] b = new int[] {,};`],
    ["boxing to a supertype of the wrapper", `Object o = 1; Number n = 1; Comparable<Integer> c = 1; Integer x = true ? 1 : null;`],
    ["casts that unbox, box and narrow", `Object o = 1; int i = (int) o; Integer w = 1; long l = (long) w; int y = (int) -1;`],
    ["loops that complete only by return need no return after them", ``, `static int w() { while (true) { } } static int f() { for (;;) { } } static int d() { do { } while (true); }`],
    ["break and continue with labels", `outer: for (int i = 0; i < 3; i++) { for (int j = 0; j < 3; j++) { if (j == 1) continue outer; } } a: { if (true) break a; int x = 1; }`],
    ["operators on promoted and boxed operands", `int x = 1 << 2L; Object s = ""; Integer i = 1; boolean b = s == i; int a = 1; boolean c = a == i;`],
    ["a final variable in an enhanced for", `for (final String s : new String[] { "a" }) { }`],
  ];
  for (const [name, body, members] of accepted) {
    test(`accepts ${name}`, () => {
      assert.doesNotThrow(() => compile(source(body, members)));
    });
  }

  const rejected: [string, string, string, RegExp][] = [
    ["assigning Object to String", `Object o = 1; String s = o;`, ``, /cannot assign Ljava\/lang\/Object; to Ljava\/lang\/String;/],
    ["a primitive array as another primitive array", `long[] a = new int[1];`, ``, /cannot assign \[I to \[J/],
    ["int[] as an element of long[][]", `long[][] a = { new int[] { 1 } };`, ``, /array element: cannot assign \[I to \[J/],
    ["a primitive array as a reference array", `Object[] a = new int[1];`, ``, /cannot assign \[I to \[Ljava\/lang\/Object;/],
    ["int[] as Integer[]", `Integer[] a = new int[1];`, ``, /cannot assign \[I to \[Ljava\/lang\/Integer;/],
    ["a narrowing array conversion", `String[] a = new Object[1];`, ``, /cannot assign \[Ljava\/lang\/Object; to \[Ljava\/lang\/String;/],
    ["int[] passed for long[]", `g(new int[1]);`, ``, /Cannot find symbol: method T\.g\(\[I\)/],
    ["an initializer of a non-reifiable array type", `java.util.List<String>[] a = { null };`, ``, /Generic array creation/],
    ["a field initializer of a non-reifiable array type", ``, `static java.util.List<String>[] F = {};`, /Generic array creation/],
    ["a boolean dimension", `Object o = new int[true];`, ``, /Array dimension must be an int, not Z/],
    ["a long dimension", `Object o = new int[1L];`, ``, /Array dimension must be an int, not J/],
    ["a boolean index", `int[] a = {1}; int x = a[true];`, ``, /Array index must be an int, not Z/],
    ["a long index", `int[] a = {1}; int x = a[1L];`, ``, /Array index must be an int, not J/],
    ["a dimension expression after []", `Object o = new int[2][][0];`, ``, /dimension expression after \[\]/],
    ["an element constant out of the component's range", `byte[] a = { 128 };`, ``, /array element: cannot assign I to B/],
    ["a non-constant element narrower than int", `int n = 1; byte[] b = { n };`, ``, /array element: cannot assign I to B/],
    ["a constant out of a byte's range", `byte b = 128;`, ``, /cannot assign I to B/],
    ["a constant variable out of a byte's range", `final int n = 200; byte b = n;`, ``, /cannot assign I to B/],
    ["a negative char constant", `char c = -1;`, ``, /cannot assign I to C/],
    ["a non-constant int assigned to byte", `byte b; int n = 1; b = n;`, ``, /cannot assign I to B/],
    ["an int constant boxed to Long", `Long l = 1;`, ``, /cannot assign I to Ljava\/lang\/Long;/],
    ["a constant out of Byte's range", `Byte b = 128;`, ``, /cannot assign I to Ljava\/lang\/Byte;/],
    ["boolean as int and int as boolean", `int x = true;`, ``, /cannot assign Z to I/],
    ["int as boolean", `boolean b = 1;`, ``, /cannot assign I to Z/],
    ["a double constant assigned to int or float", `float f = 1.0;`, ``, /cannot assign D to F/],
    ["a non-constant expression narrowed to short", `short s = (short) 1 + 70000;`, ``, /cannot assign I to S/],
    ["a narrowing return", ``, `static byte r() { int n = 1; return n; }`, /return in r: cannot assign I to B/],
    ["a narrowing field initializer", ``, `static byte F = 1000;`, /field 'F': cannot assign I to B/],
    ["an int field initialized with a boolean", ``, `int F = true;`, /field 'F': cannot assign Z to I/],
    ["an empty element between commas", `int[] a = {1,,};`, ``, /Unexpected token: ,/],
    ["an element after a leading comma", `int[] a = {,1};`, ``, /Expected \}/],
    ["a type name used as a value", `int a = 1; Object x = (Integer) - a;`, ``, /Cannot find symbol: variable Integer/],
    ["a cast from int to boolean", `boolean b = (boolean) 1;`, ``, /Invalid cast from I to Z/],
    ["a cast from Long to int", `Long o = 1L; int i = (int) o;`, ``, /Invalid cast from Ljava\/lang\/Long; to I/],
    ["a method that can complete normally without returning", ``, `static int w(boolean b) { if (b) return 1; }`, /Missing return statement in T.w/],
    ["if (true) as a loop for reachability", ``, `static int w() { if (true) return 1; }`, /Missing return statement in T.w/],
    ["continue naming a block", `a: { for (int i = 0; i < 3; i++) continue a; }`, ``, /continue label 'a' does not name a loop/],
    ["assigning a final local", `final int n = 1; n = 2;`, ``, /final variable n/],
    ["+ on booleans", `boolean a = true; Object o = a + a;`, ``, /Bad operand types for '\+': boolean and boolean/],
    ["~ on a double", `Object o = ~1.0;`, ``, /Bad operand type for '~': D/],
    ["! on an int", `boolean b = !1;`, ``, /Bad operand type for '!': I/],
    ["== on unrelated reference types", `String s = ""; Integer i = 1; boolean b = s == i;`, ``, /Bad operand types for '=='/],
    ["var in a compound declaration", `var a = 1, b = 2;`, ``, /'var' is not allowed in a compound declaration/],
    ["a duplicate constant label", ``, `static int f(int x) { switch (x) { case 1: return 1; case 0 + 1: return 2; } return 0; }`, /duplicate switch label: 1/],
    ["a case label that is not a constant", ``, `static int f(int x, int y) { switch (x) { case y: return 1; } return 0; }`, /Constant expression required/],
    ["a case constant out of the selector's range", ``, `static int f(byte x) { switch (x) { case 200: return 1; } return 0; }`, /Constant label of type I is not compatible with switch selector type B/],
    ["a constant label on an Object selector", ``, `static void f(Object o) { switch (o) { case 1: break; default: break; } }`, /not compatible with switch selector type Ljava\/lang\/Object;/],
    ["an enum switch expression that misses a constant", ``, `static int f(java.math.RoundingMode m) { return switch (m) { case UP -> 1; }; }`, /switch expression is not exhaustive/],
    ["a pattern switch statement that is not exhaustive", ``, `static void f(Object o) { switch (o) { case String s: break; } }`, /switch statement is not exhaustive/],
    ["a case label that is not a constant of the enum", ``, `static int f(java.math.RoundingMode m) { switch (m) { case SECONDS: return 1; } return 0; }`, /not a constant of enum java\/math\/RoundingMode/],
    ["a switch rule that completes without a value", ``, `static int f(int x) { return switch (x) { case 1 -> { x++; } default -> 2; }; }`, /switch rule completes without providing a value/],
    ["a switch expression group that completes without a value", ``, `static int f(int x) { return switch (x) { case 1: yield 1; default: x++; }; }`, /switch expression completes without providing a value/],
    ["break out of a switch expression", ``, `static int f(int x) { for (;;) { int y = switch (x) { case 1 -> { break; } default -> 2; }; } }`, /attempt to break out of a switch expression/],
    ["yield outside of a switch expression", ``, `static void f() { yield 1; }`, /yield outside of switch expression/],
    ["a guard on a constant label", ``, `static int f(Integer x) { return switch (x) { case 1 when x > 0 -> 1; default -> 2; }; }`, /A guard requires a pattern case label/],
    ["an int literal of 2^31", ``, `static int f() { return 2147483648; }`, /Integer number too large/],
    ["a hexadecimal int literal wider than 32 bits", ``, `static int f() { return 0x1_0000_0000; }`, /Integer number too large/],
    ["a float literal too large", ``, `static float f() { return 1e40f; }`, /Floating-point number too large/],
    ["a nonzero float literal that rounds to zero", ``, `static float f() { return 1e-50f; }`, /Floating-point number too small/],
  ];
  for (const [name, body, members, message] of rejected) {
    test(`rejects ${name}`, () => {
      assert.throws(() => compile(source(body, members)), message);
    });
  }
});

describe("Programs as javac 25 compiles them", () => {
  // The expected value is what HotSpot prints for the class javac compiles; a RegExp marks a program javac rejects.
  const programs: [string, string, string | RegExp][] = [
    ["const int to long return", "public class T { static long m() { final int n = 1; return n; } public static String run() { return \"\" + m(); } }", "1"],
    ["const int to float", "public class T {  public static String run() { final int n = 1; float f = n; return \"\" + f; } }", "1.0"],
    ["const int to Object", "public class T {  public static String run() { final int n = 1; Object o = n; return \"\" + o + o.getClass().getSimpleName(); } }", "1Integer"],
    ["const int to long arg", "public class T { static String g(long x) { return \"L\" + x; } public static String run() { final int n = 1; return g(n); } }", "L1"],
    ["const int in long[] init", "public class T {  public static String run() { final int n = 1; long[] a = new long[] { n }; return \"\" + a[0]; } }", "1"],
    ["const char to int arithmetic", "public class T {  public static String run() { final char c = 'a'; int x = c + 1; return \"\" + x; } }", "98"],
    ["static const field to double", "public class T { static final int K = 3; public static String run() { double d = K; return \"\" + d; } }", "3.0"],
    ["library const to long", "public class T {  public static String run() { long x = Integer.MAX_VALUE; return \"\" + (x + 1); } }", "2147483648"],
    ["const byte to Integer? (boxing of byte const to Object)", "public class T {  public static String run() { final byte b = 5; Object o = b; return o.getClass().getSimpleName(); } }", "Byte"],
    ["const in ternary to long", "public class T {  public static String run() { final int n = 1; boolean t = true; long l = t ? n : 2L; return \"\" + l; } }", "1"],
    ["const String concat", "public class T { static final String S = \"a\"; public static String run() { final String t = S + 1; return t + (t == \"a1\"); } }", "a1true"],
    ["const in compound assign", "public class T {  public static String run() { final int n = 2; long x = 5; x += n; return \"\" + x; } }", "7"],
    ["const as switch selector long target", "public class T {  public static String run() { final int n = 1; long r = switch (n) { case 1 -> n; default -> 0; }; return \"\" + r; } }", "1"],
    ["field const uses its own scope (local shadow)", "public class T { static final int K = 1; static final int C = K + 1; static int m() { final int K = 8; return C; } public static String run() { return \"\" + m(); } }", "2"],
    ["nested class const scope", "public class T { static final int K = 8; static class A { static final int K = 1; static final int C = K + 1; } static int m() { return A.C; } public static String run() { return \"\" + m(); } }", "2"],
    ["const via inherited interface", "public class T { interface I { int K = 4; } static class B implements I { static int m() { return K * 2; } } public static String run() { return \"\" + B.m(); } }", "8"],
    ["const field forward self ref not const", "public class T { static final int A = B + 1; static final int B = 2; public static String run() { return \"\" + A; } }", /Illegal forward reference to 'B'/],
    ["final Integer not constant", "public class T { static Integer m() { final Integer n = 1; return n; } public static String run() { return \"\" + m(); } }", "1"],
    ["final Object not constant", "public class T {  public static String run() { final Object o = 1; return \"\" + o; } }", "1"],
    ["static final Integer field", "public class T { static final Integer F = 7; public static String run() { Object o = F; return \"\" + o; } }", "7"],
    ["final long from int const", "public class T {  public static String run() { final long n = 1; Object o = n; return o.getClass().getSimpleName() + n; } }", "Long1"],
    ["try return finally", "public class T { static int m() { try { return 1; } finally { int n = 2; } } public static String run() { return \"\" + m(); } }", "1"],
    ["try return -1 finally", "public class T { static int m() { try { return -1; } finally { int n = -1; } } public static String run() { return \"\" + m(); } }", "-1"],
    ["Boolean ternary", "public class T { static int m(Boolean b) { return b ? 1 : 2; } public static String run() { return \"\" + m(true) + m(false); } }", "12"],
    ["Boolean while", "public class T { static int m(Boolean b) { while (b) { return 1; } return 2; } public static String run() { return \"\" + m(true) + m(false); } }", "12"],
    ["Boolean if", "public class T { static int m(Boolean b) { if (b) return 1; return 2; } public static String run() { return \"\" + m(true) + m(false); } }", "12"],
    ["Boolean for", "public class T { static int m(Boolean b) { for (; b; ) return 1; return 2; } public static String run() { return \"\" + m(true); } }", "1"],
    ["Boolean do", "public class T { static int m(Boolean b) { int i = 0; do { i++; } while (b && i < 3); return i; } public static String run() { return \"\" + m(true); } }", "3"],
    ["Boolean !", "public class T {  public static String run() { Boolean b = false; return \"\" + !b; } }", "true"],
    ["Boolean &&", "public class T {  public static String run() { Boolean a = true, b = false; return \"\" + (a && b) + (a || b); } }", "falsetrue"],
    ["Boolean assert", "public class T {  public static String run() { Boolean b = true; assert b; return \"ok\"; } }", "ok"],
    ["Boolean guard", "public class T {  public static String run() { Object o = \"s\"; Boolean t = true; return switch (o) { case String s when t -> \"y\"; default -> \"n\"; }; } }", "y"],
    ["ternary poly arg", "public class T { interface I {} static class A implements I {} static class B implements I {} static int f(I x) { return 2; } static int m(boolean b) { return f(b ? new A() : new B()); } public static String run() { return \"\" + m(true); } }", "2"],
    ["switch poly arg", "public class T { interface I {} static class A implements I {} static class B implements I {} static int f(I x) { return 2; } static int m(int i) { return f(switch (i) { case 1 -> new A(); default -> new B(); }); } public static String run() { return \"\" + m(1); } }", "2"],
    ["null-null ternary overload", "public class T { static int f(Object x) { return 1; } static int f(String x) { return 2; } public static String run() { return \"\" + f(true ? null : null); } }", "2"],
    ["null arg overload", "public class T { static int f(Object x) { return 1; } static int f(String x) { return 2; } public static String run() { return \"\" + f(null); } }", "2"],
    ["ternary int/long arg overload", "public class T { static String f(long x) { return \"L\"; } static String f(Object x) { return \"O\"; } public static String run() { boolean t = true; return f(t ? 1 : 2L); } }", "L"],
    ["ternary boxed arg", "public class T { static String f(Integer x) { return \"I\"; } public static String run() { boolean t = true; return f(t ? 1 : null); } }", "I"],
    ["const narrowing in invocation is not allowed", "public class T { static String f(byte b) { return \"b\"; } public static String run() { return f(1); } }", /Cannot find symbol: method T\.f\(I\)/],
    ["poly ternary to generic param", "public class T { static <X> X id(X x) { return x; } public static String run() { boolean t = true; Object o = id(t ? \"a\" : 1); return \"\" + o; } }", "a"],
    ["yield const narrowed", "public class T { static byte m(int i) { return switch (i) { default -> { final int X = 1; yield X; } }; } public static String run() { return \"\" + m(0); } }", "1"],
    ["yield local in nested block", "public class T { static long m(int i) { return switch (i) { default -> { int x = 2; { int y = x; yield y; } } }; } public static String run() { return \"\" + m(0); } }", "2"],
    ["yield pattern var from instanceof", "public class T { static int m(Object o) { return switch (1) { default -> { if (o instanceof String s) yield s.length(); yield 0; } }; } public static String run() { return \"\" + m(\"abc\"); } }", "3"],
    ["unconditional + default", "public class T { static int m(Object o) { return switch (o) { case Object x -> 1; default -> 2; }; } public static String run() { return \"\" + m(1); } }", /switch has both an unconditional pattern and a default label/],
    ["incompatible pattern", "public class T { static int m(String s) { return switch (s) { case Integer i -> 1; default -> 2; }; } public static String run() { return \"\" + m(\"a\"); } }", /Incompatible types: Ljava\/lang\/String; cannot be converted to Ljava\/lang\/Integer;/],
    ["guard true dominates", "public class T { static int m(Object o) { return switch (o) { case String s when true -> 1; case String t -> 2; default -> 3; }; } public static String run() { return \"\" + m(\"a\"); } }", /switch label is dominated by a preceding pattern label/],
    ["return in switch expr", "public class T { static int m(int i) { return switch (i) { default -> { return 1; } }; } public static String run() { return \"\" + m(0); } }", /return outside of enclosing switch expression/],
    ["continue in switch expr", "public class T { static int m(int i) { for (;;) { int x = switch (i) { default -> { continue; } }; } } public static String run() { return \"x\"; } }", /attempt to continue out of a switch expression/],
    ["default + total pattern stmt", "public class T { static int m(Object o) { switch (o) { case Object x: return 1; default: return 2; } } public static String run() { return \"\" + m(1); } }", /switch has both an unconditional pattern and a default label/],
    ["guard false", "public class T { static int m(Object o) { return switch (o) { case String s when false -> 1; default -> 3; }; } public static String run() { return \"\" + m(\"a\"); } }", /A case label guard must not be the constant false/],
    ["pattern after default", "public class T { static int m(Object o) { return switch (o) { default -> 3; case String s -> 1; }; } public static String run() { return \"\" + m(\"a\"); } }", /switch label is dominated by a preceding default label/],
    ["constant after pattern of wrapper type", "public class T { static int m(Integer o) { return switch (o) { case Integer i -> 1; case 2 -> 2; }; } public static String run() { return \"\" + m(2); } }", /switch label is dominated by a preceding pattern label/],
    ["return in finally overrides", "public class T { static int m() { try { return 1; } finally { return 2; } } public static String run() { return \"\" + m(); } }", "2"],
    ["finally discards checked exception", "public class T { static int m() { try { throw new Exception(); } finally { return 2; } } public static String run() { return \"\" + m(); } }", "2"],
    ["break in finally", "public class T { static int m() { int r = 0; for (int i = 0; i < 3; i++) { try { r += 10; continue; } finally { r++; if (i == 1) break; } } return r; } public static String run() { return \"\" + m(); } }", "22"],
    ["nested finally return", "public class T { static StringBuilder sb = new StringBuilder(); static int m() { try { try { return 1; } finally { sb.append(\"a\"); } } finally { sb.append(\"b\"); } } public static String run() { return \"\" + m() + sb; } }", "1ab"],
    ["throw in finally replaces return", "public class T { static int m() { try { return 1; } finally { if (true) throw new RuntimeException(\"x\"); } } public static String run() { try { m(); return \"no\"; } catch (RuntimeException e) { return e.getMessage(); } } }", "x"],
    ["finally with catch rethrow checked discarded", "public class T { static int m() throws Exception { try { throw new java.io.IOException(); } catch (java.io.IOException e) { throw new Exception(); } finally { return 3; } } public static String run() { try { return \"\" + m(); } catch (Exception e) { return \"e\"; } } }", "3"],
    ["finally returns long value", "public class T { static long m() { long x = 1; try { return x; } finally { x = 5; } } public static String run() { return \"\" + m(); } }", "1"],
    ["yield through finally", "public class T { static int m(int i) { return switch (i) { default -> { try { yield 1; } finally { i = 9; } } }; } public static String run() { return \"\" + m(0); } }", "1"],
    ["case string+double", "public class T { static int m(String s) { return switch (s) { case \"value\" + 1.0 -> 1; default -> 2; }; } public static String run() { return \"\" + m(\"value1.0\"); } }", "1"],
    ["qualified String const field", "public class T { static final java.lang.String S = \"a\" + \"b\"; static int m(String s) { return switch (s) { case S -> 1; default -> 2; }; } public static String run() { return \"\" + m(\"ab\"); } }", "1"],
    ["float const concat", "public class T { static final String S = \"\" + 1.5f + 1e7 + 1e-4 + 100.0; public static String run() { return S + (S == (\"\" + 1.5f + 1e7 + 1e-4 + 100.0)); } }", "1.51.0E71.0E-4100.0true"],
    ["char const concat", "public class T { static final String S = \"x\" + 'c' + 1L + true; public static String run() { return S + (S == \"xc1true\"); } }", "xc1truetrue"],
    ["string const identity", "public class T { static final String A = \"a\"; static final String B = A + \"b\"; public static String run() { String ab = \"ab\"; return \"\" + (B == ab); } }", "true"],
    ["hex float min", "public class T {  public static String run() { double d = 0x10p-1078; return \"\" + (d == Double.MIN_VALUE); } }", "true"],
    ["hex float subnormal float", "public class T {  public static String run() { float f = 0x1p-149f; return \"\" + (f == Float.MIN_VALUE); } }", "true"],
    ["decimal float double rounding", "public class T {  public static String run() { float f = 1.00000017881393432617187499f; return \"\" + f; } }", "1.0000001"],
    ["float max", "public class T {  public static String run() { float f = 3.4028235e38f; return \"\" + f; } }", "3.4028235E38"],
    ["double min literal", "public class T {  public static String run() { double d = 4.9e-324; return \"\" + d; } }", "4.9E-324"],
    ["float rounds up to max", "public class T {  public static String run() { float f = 3.4028235677973366e38f; return \"\" + f; } }", "3.4028235E38"],
    ["outer static field from nested", "public class T { static int n = 5; static class A { static int m() { return n; } } public static String run() { return \"\" + A.m(); } }", "5"],
    ["assign outer static from nested", "public class T { static int n = 5; static class A { static void m() { n = 7; n += 1; n++; } } public static String run() { A.m(); return \"\" + n; } }", "9"],
    ["inherited field inc and compound", "public class T { static class P { int count; } static class C extends P { int go() { count++; count += 2; ++count; return count; } } public static String run() { return \"\" + new C().go(); } }", "4"],
    ["generic inherited field", "public class T { static class Box<X> { X v; } static class SB extends Box<String> { int len() { v = \"abc\"; return v.length(); } } public static String run() { return \"\" + new SB().len(); } }", "3"],
    ["instance field from static method rejected", "public class T { int f = 1; static int m() { return f; } public static String run() { return \"\" + m(); } }", /Non-static variable 'f' cannot be referenced from a static context/],
    ["local shadows field", "public class T { int f = 1; int m() { int f = 2; return f * 10 + this.f; } public static String run() { return \"\" + new T().m(); } }", "21"],
    ["interface non-constant field by simple name", "public class T { interface I { java.util.List<String> L = new java.util.ArrayList<>(); } static class B implements I { static int m() { L.add(\"x\"); return L.size(); } } public static String run() { return \"\" + B.m(); } }", "1"],
    ["instance forward ref rejected", "public class T { int a = b + 1; int b = 2; public static String run() { return \"\" + new T().a; } }", /Illegal forward reference to 'b'/],
    ["instance forward ref qualified ok", "public class T { int a = this.b + 1; int b = 2; public static String run() { return \"\" + new T().a; } }", "1"],
    ["constant through another class", "public class T { static class B { static final int C = 21; } static final int A = B.C * 2; public static String run() { return \"\" + A; } }", "42"],
    ["constant cycle across classes", "public class T { static class X { static final int A = Y.B + 1; } static class Y { static final int B = X.A + 1; } public static String run() { return X.A + \",\" + Y.B; } }", "2,1"],
    ["byte compound narrows", "public class T { public static String run() { byte b = 10; b += 300; short s = 1; s *= 40000; return b + \",\" + s; } }", "54,-25536"],
    ["char and boxed incdec", "public class T { public static String run() { char c = 'a'; c++; Integer i = 5; i++; i += 2; Long l = 1L; l--; return \"\" + c + i + l; } }", "b80"],
    ["boxed array element incdec", "public class T { public static String run() { Integer[] a = {1, 2}; a[0]++; a[1] += 5; int k = 0; a[k++] *= 3; return a[0] + \",\" + a[1] + \",\" + k; } }", "6,7,1"],
    ["switch result to Object boxes each", "public class T { static Object m(int x) { return switch (x) { case 1 -> 1; default -> 2L; }; } public static String run() { return m(1).getClass().getSimpleName() + m(2).getClass().getSimpleName(); } }", "IntegerLong"],
    ["numeric ternary to Object promotes", "public class T { static Object m(boolean b) { return b ? 1 : 2L; } public static String run() { return m(true).getClass().getSimpleName() + m(true); } }", "Long1"],
    ["mixed ternary to Object", "public class T { static Object m(boolean b) { return b ? 1 : \"s\"; } public static String run() { return m(true).getClass().getSimpleName() + m(false); } }", "Integers"],
    ["ternary with null unboxes", "public class T { static int m(boolean b) { return b ? 1 : null; } public static String run() { try { return \"\" + m(true) + m(false); } catch (NullPointerException e) { return \"npe\"; } } }", "npe"],
    ["not instanceof or", "public class T { static String m(Object o) { if (!(o instanceof String s) || s.isEmpty()) return \"e\"; return s; } public static String run() { return m(\"ab\") + m(\"\") + m(3); } }", "abee"],
    ["while instanceof and", "public class T { public static String run() { Object o = 0; while (o instanceof Integer i && i < 10) o = i + 3; return \"\" + o; } }", "12"],
    ["nested ternary patterns", "public class T { static int m(Object o) { return o instanceof String s ? s.length() : o instanceof Integer i ? i : -1; } public static String run() { return m(\"abc\") + \",\" + m(7) + \",\" + m(1.0); } }", "3,7,-1"],
    ["pattern captured in lambda inside and", "public class T { static boolean m(Object o) { return o instanceof String s && java.util.List.of(1, 2, 3).stream().anyMatch(x -> s.length() == x); } public static String run() { return m(\"ab\") + \",\" + m(\"abcd\") + \",\" + m(1); } }", "true,false,false"],
    ["for introduces after", "public class T { public static String run() { Object o = 1; for (; !(o instanceof String s); ) o = \"x\" + o; return s; } }", "x1"],
    ["do while introduces after", "public class T { public static String run() { Object o = 1; do { o = \"y\" + o; } while (!(o instanceof String s)); return s; } }", "y1"],
    ["same pattern name twice", "public class T { static String m(Object o) { String r = \"\"; if (o instanceof String s) r += s; if (o instanceof String s) r += s.length(); return r; } public static String run() { return m(\"ab\"); } }", "ab2"],
    ["guard binding is no variable a class captures", "public class T { String m(Object o) { return switch (o) { case Object x when x instanceof String s && s.length() > 1 -> s; default -> \"-\"; }; } public static String run() { return new T().m(\"abc\") + T.class.getDeclaredFields().length + T.class.getDeclaredConstructors()[0].getParameterCount(); } }", "abc00"],
    ["guard binding captured after the guard", "public class T { static String m(Object o) { return switch (o) { case Object x when x instanceof String s -> ((java.util.function.Supplier<String>) () -> s + s).get(); default -> \"-\"; }; } public static String run() { return m(\"ab\") + m(1); } }", "abab-"],
    ["guard introduces binding", "public class T { static String m(Object o) { return switch (o) { case Object x when x instanceof String s && s.length() > 1 -> s; default -> \"-\"; }; } public static String run() { return m(\"abc\") + m(\"a\") + m(1); } }", "abc--"],
    ["pattern var yielded", "public class T { static String m(Object o, int k) { return switch (k) { case 1 -> { if (o instanceof String s) yield s; yield \"n\"; } default -> \"d\"; }; } public static String run() { return m(\"q\", 1) + m(2, 1) + m(\"q\", 2); } }", "qnd"],
    ["pattern scope ends after if", "public class T { static String m(Object o) { if (o instanceof String s) { } return s; } public static String run() { return m(\"a\"); } }", /Cannot find symbol: variable s/],
    ["pattern not in scope when false", "public class T { static String m(Object o) { if (o instanceof String s) return \"t\"; else return s; } public static String run() { return m(\"a\"); } }", /Cannot find symbol: variable s/],
    ["instanceof primitive rejected", "public class T { public static String run() { int i = 1; return \"\" + (i instanceof Integer); } }", /Unexpected type: I where a reference is required/],
    ["nested finally return", "public class T { static int m() { try { try { return 1; } finally { return 2; } } finally { } } public static String run() { return \"\" + m(); } }", "2"],
    ["continue in finally", "public class T { static int m() { int n = 0; for (int i = 0; i < 3; i++) { try { if (i == 1) break; n += 10; } finally { n++; continue; } } return n; } public static String run() { return \"\" + m(); } }", "23"],
    ["try inside finally", "public class T { static String m() { StringBuilder b = new StringBuilder(); try { b.append(\"t\"); return b.toString(); } finally { try { b.append(\"f\"); throw new RuntimeException(); } catch (RuntimeException e) { b.append(\"c\"); } } } public static String run() { return m(); } }", "t"],
    ["return value kept across finally", "public class T { static int x; static int m() { x = 1; try { return x; } finally { x = 2; } } public static String run() { return m() + \",\" + x; } }", "1,2"],
    ["synchronized with finally return", "public class T { static final Object L = new Object(); static int m() { synchronized (L) { try { return 1; } finally { if (L != null) return 3; } } } public static String run() { return \"\" + m(); } }", "3"],
    ["labeled break through finally counts", "public class T { static String m() { StringBuilder b = new StringBuilder(); out: for (int i = 0; i < 3; i++) { for (int j = 0; j < 3; j++) { try { if (j == 1) break out; b.append(i).append(j); } finally { b.append(\"f\"); } } } return b.toString(); } public static String run() { return m(); } }", "00ff"],
    ["boolean ops values", "public class T { static boolean m(boolean a, boolean b, boolean c) { return !(a && b) || c; } public static String run() { int x = 1, y = -1; return \"\" + m(true, true, false) + m(false, true, false) + (x > 0 == y > 0) + (x > 0 ^ y > 0); } }", "falsetruefalsetrue"],
    ["Boolean operands in and or", "public class T { public static String run() { Boolean a = true, b = false; boolean r = a && !b || b; return \"\" + r + (a & b) + (a | b); } }", "truefalsetrue"],
    ["overload boxing most specific", "public class T { static int f(Object o) { return 1; } static int f(Integer i) { return 2; } public static String run() { boolean b = true; return \"\" + f(b ? 1 : 2); } }", "2"],
    ["overload strict before loose", "public class T { static int f(long x) { return 1; } static int f(Integer x) { return 2; } public static String run() { return \"\" + f(5); } }", "1"],
    ["generic method with switch arg", "public class T { static <X> X id(X x) { return x; } public static String run() { int k = 2; Object o = id(switch (k) { case 1 -> \"a\"; default -> 3; }); return \"\" + o; } }", "3"],
    ["char const narrowing", "public class T { public static String run() { char c = 'a' + 1; byte b = 'a'; final int k = 100; byte d = k; return \"\" + c + b + d + ('a' + 1) + (char) ('a' + 2); } }", "b9710098c"],
    ["string const of char and int", "public class T { static final String S = \"\" + 'a' + 1 + 2L + true + 1.5f; public static String run() { return S + (S == \"a12true1.5\"); } }", "a12true1.5true"],
    ["final long const to Object", "public class T { public static String run() { final long n = 1; Object o = n; final char c = 'x'; Object p = c; return o.getClass().getSimpleName() + p.getClass().getSimpleName(); } }", "LongCharacter"],
    ["constant float division", "public class T { static final double D = 1.0 / 0; static final float F = -0.0f; public static String run() { return D + \",\" + F + \",\" + (1 / 3.0f) + \",\" + (0.1 + 0.2); } }", "Infinity,-0.0,0.33333334,0.30000000000000004"],
    ["long shift and int overflow constants", "public class T { static final long L = 1L << 63; static final int I = Integer.MAX_VALUE + 1; public static String run() { return L + \",\" + I + \",\" + (-2147483648 / -1) + \",\" + (5 % -3) + \",\" + (-5.5 % 2); } }", "-9223372036854775808,-2147483648,-2147483648,2,-1.5"],
    ["switch on string constant field", "public class T { static final String A = \"a\"; static final String B = A + \"b\"; static int m(String s) { switch (s) { case A: return 1; case B: return 2; default: return 3; } } public static String run() { return \"\" + m(\"a\") + m(\"ab\") + m(\"b\"); } }", "123"],
    ["lambda value compatible ends in throw", "public class T { static int call(java.util.function.Supplier<Integer> s) { return s.get(); } public static String run() { return \"\" + call(() -> { if (true) return 1; throw new IllegalStateException(); }); } }", "1"],
    ["lambda with while true", "public class T { static int call(java.util.function.Supplier<Integer> s) { return s.get(); } public static String run() { return \"\" + call(() -> { int i = 0; while (true) { if (++i > 3) return i; } }); } }", "4"],
    ["record pattern in if with and (top-level record)", "public class T { static int m(Object o) { if (o instanceof P(int x, int y) && x < y) return y - x; return 0; } public static String run() { return m(new P(1, 5)) + \",\" + m(new P(5, 1)); } }\nrecord P(int x, int y) {}", "4,0"],
    ["record pattern negated", "public class T { static int m(Object o) { if (!(o instanceof P(int x, int y))) return -1; return x * y; } public static String run() { return m(new P(3, 5)) + \",\" + m(\"s\"); } }\nrecord P(int x, int y) {}", "15,-1"],
    ["DA if-else", "public class T { static int m() { int x; if (Math.random() < 2) x = 1; else x = 2; return x; } public static String run() { return \"\" + m(); } }", "1"],
    ["DA missing else", "public class T { static int m() { int x; if (Math.random() < 2) x = 1; return x; } public static String run() { return \"\" + m(); } }", /Variable x might not have been initialized/],
    ["DA while true break", "public class T { static int m() { int x; while (true) { x = 3; break; } return x; } public static String run() { return \"\" + m(); } }", "3"],
    ["DA while cond", "public class T { static int m() { int x; int i = 0; while (i < 1) { x = 3; i++; } return x; } public static String run() { return \"\" + m(); } }", /Variable x might not have been initialized/],
    ["DA && cond", "public class T { static int m() { int x; if (Math.random() < 2 && (x = 4) > 0) return x; return 0; } public static String run() { return \"\" + m(); } }", "4"],
    ["DA || cond false", "public class T { static int m() { int x; if (Math.random() > 2 || (x = 4) < 0) return 0; return x; } public static String run() { return \"\" + m(); } }", "4"],
    ["DA switch default", "public class T { static int m() { int x; switch ((int) Math.random()) { case 0: x = 1; break; default: x = 2; } return x; } public static String run() { return \"\" + m(); } }", "1"],
    ["DA switch no default", "public class T { static int m() { int x; switch ((int) Math.random()) { case 0: x = 1; break; case 1: x = 2; } return x; } public static String run() { return \"\" + m(); } }", /Variable x might not have been initialized/],
    ["DA enum switch exhaustive arrow", "public class T { enum E { A, B } static int m() { E e = E.A; int x; switch (e) { case A -> x = 1; case B -> x = 2; } return x; } public static String run() { return \"\" + m(); } }", /Variable x might not have been initialized/],
    ["DA try-catch", "public class T { static int m() { int x; try { x = Integer.parseInt(\"1\"); } catch (RuntimeException e) { x = 0; } return x; } public static String run() { return \"\" + m(); } }", "1"],
    ["DA try only", "public class T { static int m() { int x; try { x = Integer.parseInt(\"1\"); } catch (RuntimeException e) { } return x; } public static String run() { return \"\" + m(); } }", /Variable x might not have been initialized/],
    ["DA finally", "public class T { static int m() { int x; try { } finally { x = 5; } return x; } public static String run() { return \"\" + m(); } }", "5"],
    ["final assigned twice", "public class T { static int m() { final int x; x = 1; x = 2; return x; } public static String run() { return \"\" + m(); } }", /Variable x might already have been assigned/],
    ["final in loop", "public class T { static int m() { final int x; for (int i = 0; i < 2; i++) { x = i; } return 0; } public static String run() { return \"\" + m(); } }", /Variable x might already have been assigned/],
    ["final DU branches", "public class T { static int m() { final int x; if (Math.random() < 2) x = 1; else x = 2; return x; } public static String run() { return \"\" + m(); } }", "1"],
    ["final in catch after try", "public class T { static int m() { final int x; try { x = Integer.parseInt(\"1\"); } catch (RuntimeException e) { x = 0; } return x; } public static String run() { return \"\" + m(); } }", /Variable x might already have been assigned/],
    ["effectively final after decl assign", "public class T { static int m() { int x; x = 3; java.util.function.IntSupplier s = () -> x; return s.getAsInt(); } public static String run() { return \"\" + m(); } }", "3"],
    ["not effectively final", "public class T { static int m() { int x = 1; x++; java.util.function.IntSupplier s = () -> x; return s.getAsInt(); } public static String run() { return \"\" + m(); } }", /Local variable x referenced from a lambda expression must be final or effectively final/],
    ["assigned in lambda", "public class T { static int m() { int x = 1; Runnable r = () -> { x = 2; }; return x; } public static String run() { return \"\" + m(); } }", /Local variable x referenced from a lambda expression must be final or effectively final/],
    ["captured not DA", "public class T { static int m() { int x; Runnable r = () -> System.out.print(x); x = 1; return x; } public static String run() { return \"\" + m(); } }", /Variable x might not have been initialized/],
    ["anon class captures", "public class T { static int m() { int x = 7; Object o = new Object() { public String toString() { return \"\" + x; } }; return Integer.parseInt(o.toString()); } public static String run() { return \"\" + m(); } }", "7"],
    ["guard captures non-final", "public class T { static int m() { int k = 1; k = 2; Object o = \"s\"; return switch (o) { case String s when s.length() == k -> 1; default -> 0; }; } public static String run() { return \"\" + m(); } }", /Local variable k referenced from a guard must be final or effectively final/],
    ["unreachable after return", "public class T { static int m() { return 1; int y = 2; } public static String run() { return \"\" + m(); } }", /Unreachable statement/],
    ["unreachable after while true", "public class T { static int m() { while (true) { } int y = 2; } public static String run() { return \"\" + m(); } }", /Unreachable statement/],
    ["reachable after while true break", "public class T { static int m() { int i = 0; while (true) { if (i++ > 2) break; } return i; } public static String run() { return \"\" + m(); } }", "4"],
    ["missing return", "public class T { static int m() { if (Math.random() < 2) return 1; } public static String run() { return \"\" + m(); } }", /Missing return statement in T\.m/],
    ["while false body", "public class T { static int m() { while (false) { int a = 1; } return 1; } public static String run() { return \"\" + m(); } }", /Unreachable statement/],
    ["if false ok", "public class T { static int m() { if (false) { return 2; } return 1; } public static String run() { return \"\" + m(); } }", "1"],
    ["unreachable after continue", "public class T { static int m() { for (int i = 0; i < 2; i++) { continue; int z = 1; } return 1; } public static String run() { return \"\" + m(); } }", /Unreachable statement/],
    ["unreachable after throw in try", "public class T { static int m() { try { throw new RuntimeException(); } catch (RuntimeException e) { return 3; } } public static String run() { return \"\" + m(); } }", "3"],
    ["checked unhandled", "public class T { static int m() { throw new Exception(); } public static String run() { return \"\" + m(); } }", /Unhandled checked exception java\.lang\.Exception in T\.m: it must be caught or declared to be thrown/],
    ["checked declared", "public class T { static int m() throws Exception { throw new Exception(); } public static String run() { try { return \"\" + m(); } catch (Exception e) { return \"c\"; } } }", "c"],
    ["checked caught", "public class T { static int m() { try { throw new java.io.IOException(); } catch (java.io.IOException e) { return 2; } } public static String run() { return \"\" + m(); } }", "2"],
    ["checked caught by super", "public class T { static int m() { try { throw new java.io.IOException(); } catch (Exception e) { return 2; } } public static String run() { return \"\" + m(); } }", "2"],
    ["library throws unhandled", "public class T { static int m() { Thread.sleep(1); return 1; } public static String run() { return \"\" + m(); } }", /Unhandled checked exception java\.lang\.InterruptedException in T\.m: it must be caught or declared to be thrown/],
    ["library throws caught", "public class T { static int m() { try { Thread.sleep(1); } catch (InterruptedException e) { } return 1; } public static String run() { return \"\" + m(); } }", "1"],
    ["precise rethrow", "public class T { static void f() throws java.io.IOException { throw new java.io.IOException(); } static int m() throws java.io.IOException { try { f(); } catch (Exception e) { throw e; } return 1; } public static String run() { try { return \"\" + m(); } catch (java.io.IOException e) { return \"io\"; } } }", "io"],
    ["rethrow reassigned", "public class T { static void f() throws java.io.IOException { } static int m() throws java.io.IOException { try { f(); } catch (Exception e) { e = new Exception(); throw e; } return 1; } public static String run() { return \"\" + m(); } }", /Unhandled checked exception java\.lang\.Exception in T\.m: it must be caught or declared to be thrown/],
    ["lambda checked in Runnable", "public class T { static int m() { Runnable r = () -> { throw new Exception(); }; return 1; } public static String run() { return \"\" + m(); } }", /Unhandled checked exception java\.lang\.Exception in a lambda body: it must be caught or declared to be thrown/],
    ["lambda checked in Callable", "public class T { static int m() throws Exception { java.util.concurrent.Callable<Integer> c = () -> { if (Math.random() > 2) throw new Exception(); return 4; }; return c.call(); } public static String run() { try { return \"\" + m(); } catch (Exception e) { return \"e\"; } } }", "4"],
    ["constructor throws", "public class T { static class A { A() throws Exception { } } static int m() { new A(); return 1; } public static String run() { return \"\" + m(); } }", /Unhandled checked exception java\.lang\.Exception in T\.m: it must be caught or declared to be thrown/],
    ["finally abrupt discards", "public class T { @SuppressWarnings(\"finally\") static int m() { try { throw new Exception(); } finally { return 3; } } public static String run() { return \"\" + m(); } }", "3"],
    ["twr close throws", "public class T { static class Rz implements AutoCloseable { public void close() throws Exception { } } static int m() { try (Rz r = new Rz()) { } return 1; } public static String run() { return \"\" + m(); } }", /Unhandled checked exception java\.lang\.Exception in T\.m: it must be caught or declared to be thrown/],
    ["twr close throws caught", "public class T { static class Rz implements AutoCloseable { public void close() throws Exception { } } static int m() { try (Rz r = new Rz()) { } catch (Exception e) { } return 1; } public static String run() { return \"\" + m(); } }", "1"],
    ["field initializer DA local", "public class T { static int m() { int y; int z = y + 1; return z; } public static String run() { return \"\" + m(); } }", /Variable y might not have been initialized/],
    ["compound on unassigned", "public class T { static int m() { int y; y += 1; return y; } public static String run() { return \"\" + m(); } }", /Variable y might not have been initialized/],
    ["for loop var DA", "public class T { static int m() { int s = 0; for (int i = 0; i < 3; i++) s += i; return s; } public static String run() { return \"\" + m(); } }", "3"],
    ["do-while DA", "public class T { static int m() { int x; do { x = 1; } while (x < 0); return x; } public static String run() { return \"\" + m(); } }", "1"],
    ["labeled break DA", "public class T { static int m() { int x; out: { if (Math.random() < 2) { x = 1; break out; } x = 2; } return x; } public static String run() { return \"\" + m(); } }", "1"],
    ["labeled break not DA", "public class T { static int m() { int x; out: { if (Math.random() < 2) break out; x = 2; } return x; } public static String run() { return \"\" + m(); } }", /Variable x might not have been initialized/],
    ["switch expr yields DA", "public class T { static int m() { int x; int y = switch ((int) Math.random()) { case 0 -> { x = 1; yield 1; } default -> { x = 2; yield 2; } }; return x + y; } public static String run() { return \"\" + m(); } }", "2"],
    ["instanceof pattern DA", "public class T { static int m() { Object o = \"ab\"; if (!(o instanceof String s)) return 0; return s.length(); } public static String run() { return \"\" + m(); } }", "2"],
    ["catch param effectively final", "public class T { static int m() { try { throw new RuntimeException(); } catch (RuntimeException e) { Runnable r = () -> e.getMessage(); return 1; } } public static String run() { return \"\" + m(); } }", "1"],
    ["foreach var final lambda", "public class T { static int m() { int t = 0; for (int v : new int[]{1, 2}) { java.util.function.IntSupplier s = () -> v; t += s.getAsInt(); } return t; } public static String run() { return \"\" + m(); } }", "3"],
    ["empty try catch body", "public class T { static int m() { int x = 0; try { } catch (RuntimeException e) { x = 1; } return x; } public static String run() { return \"\" + m(); } }", "0"],
    ["empty try catch abrupt then stmt", "public class T { static int m() { try { } catch (RuntimeException e) { return 2; int q = 1; } return 1; } public static String run() { return \"\" + m(); } }", /Unreachable statement/],
    ["abrupt try, catch completes", "public class T { static int m() { try { return 1; } catch (RuntimeException e) { } } public static String run() { return \"\" + m(); } }", /Missing return statement in T\.m/],
    ["empty try checked catch", "public class T { static int m() { try { } catch (java.io.IOException e) { } return 1; } public static String run() { return \"\" + m(); } }", /exception java\.io\.IOException is never thrown in body of corresponding try statement/],
    ["finally after abrupt try and catch", "public class T { static int m() { int r = 0; try { return 1; } catch (RuntimeException e) { return 2; } finally { r = 3; } } public static String run() { return \"\" + m(); } }", "1"],
    ["static imports on demand resolve together", "import static java.lang.Math.*; import static java.lang.Integer.*; public class T { public static String run() { return \"\" + abs(-1) + parseInt(\"2\") + min(1L, 2L) + signum(-5); } }", "121-1"],
    ["static imports on demand: same signature is ambiguous", "import static java.lang.Math.*; import static java.lang.Integer.*; public class T { public static String run() { return \"\" + max(1, 2); } }", /Ambiguous method call: max\(II\) matches java\.lang\.Math\.max\(II\) and java\.lang\.Integer\.max\(II\)/],
    ["single static import shadows on-demand", "import static java.lang.Math.max; import static java.lang.Integer.*; public class T { public static String run() { return \"\" + max(1, 2); } }", "2"],
    ["cast (Object) 42", "public class T { static Object m() { return (Object) 42; } public static String run() { Object o = m(); return o + o.getClass().getSimpleName(); } }", "42Integer"],
    ["cast (Integer) 42", "public class T { static Object m() { return (Integer) 42; } public static String run() { Object o = m(); return o + o.getClass().getSimpleName(); } }", "42Integer"],
    ["cast (Number) 42", "public class T { static Object m() { return (Number) 42; } public static String run() { Object o = m(); return o + o.getClass().getSimpleName(); } }", "42Integer"],
    ["cast (Object) 42L", "public class T { static Object m() { return (Object) 42L; } public static String run() { Object o = m(); return o + o.getClass().getSimpleName(); } }", "42Long"],
    ["cast (Object) 1.25", "public class T { static Object m() { return (Object) 1.25; } public static String run() { Object o = m(); return o + o.getClass().getSimpleName(); } }", "1.25Double"],
    ["boxed identity 1000", "public class T { static boolean m() { return (Integer) 1000 == (Integer) 1000; } public static String run() { return \"\" + m(); } }", "false"],
    ["boxed identity 100", "public class T { static boolean m() { return (Integer) 100 == (Integer) 100; } public static String run() { return \"\" + m(); } }", "true"],
    ["(Integer) 1L rejected", "public class T { static Object m() { return (Integer) 1L; } public static String run() { return \"\" + m(); } }", /Invalid cast from J to Ljava\/lang\/Integer;/],
    ["(String) 1 rejected", "public class T { static Object m() { return (String) 1; } public static String run() { return \"\" + m(); } }", /Invalid cast from I to Ljava\/lang\/String;/],
    ["(Object) \"s\" not constant in switch", "public class T { static int m() { switch (\"a\") { case (String) \"a\": return 1; default: return 2; } } public static String run() { return \"\" + m(); } }", "1"],
    ["final Object const not constant", "public class T { static String m() { final Object o = 1; return \"\" + o; } public static String run() { return \"\" + m(); } }", "1"],
    ["finally throw once", "public class T { static int counter = 0; static int f() { try { return 1; } catch (RuntimeException e) { return 2; } finally { counter++; if (counter == 1) throw new RuntimeException(); } } static int m() { try { return f() * 100 + counter; } catch (RuntimeException e) { return counter; } } public static String run() { return \"\" + m(); } }", "1"],
    ["finally throw once no catch", "public class T { static int counter = 0; static int f() { try { return 1; } finally { counter++; if (counter == 1) throw new RuntimeException(); } } static int m() { try { return f() * 100 + counter; } catch (RuntimeException e) { return counter; } } public static String run() { return \"\" + m(); } }", "1"],
    ["finally in loop break throws", "public class T { static int counter = 0; static int f() { for (int i = 0; i < 3; i++) { try { if (i == 1) break; } catch (RuntimeException e) { return 50; } finally { counter++; if (i == 1) throw new IllegalStateException(); } } return 9; } static int m() { try { return f(); } catch (IllegalStateException e) { return counter; } } public static String run() { return \"\" + m(); } }", "2"],
    ["nested finally outer catches", "public class T { static int counter = 0; static int f() { try { try { return 1; } finally { counter++; if (counter == 1) throw new RuntimeException(); } } catch (RuntimeException e) { return 10 + counter; } } static int m() { return f(); } public static String run() { return \"\" + m(); } }", "11"],
    ["synchronized exception in finally", "public class T { static final Object L = new Object(); static int counter = 0; static int f() { synchronized (L) { try { return 1; } finally { counter++; if (counter == 1) throw new RuntimeException(); } } } static int m() { try { return f(); } catch (RuntimeException e) { return counter; } } public static String run() { return \"\" + m(); } }", "1"],
    ["finally name is field", "public class T { static int n = 1; static int f() { try { int n = 2; return 0; } finally { T.n = n; } } static int m() { f(); return n; } public static String run() { return \"\" + m(); } }", "1"],
    ["finally redeclares", "public class T { static int m() { try { int n = 1; return n; } finally { int n = 2; } } public static String run() { return \"\" + m(); } }", "1"],
    ["finally return value kept with locals", "public class T { static int m() { int r = 5; try { int a = 7; return r + a; } finally { int b = 100; r = b; } } public static String run() { return \"\" + m(); } }", "12"],
    ["float to string 3618498.25f", "public class T { static String m() { return \"\" + 3618498.25f; } public static String run() { return \"\" + m(); } }", "3618498.2"],
    ["float to string neg", "public class T { static String m() { return \"\" + -3751178.25f; } public static String run() { return \"\" + m(); } }", "-3751178.2"],
    ["float switch label", "public class T { static int m() { switch (\"3618498.2\") { case \"\" + 3618498.25f: return 1; default: return 2; } } public static String run() { return \"\" + m(); } }", "1"],
    ["pattern dup param", "public class T { static String m(Object o, String s) { if (o instanceof String s) return s; return \"no\"; } public static String run() { return \"\" + m(); } }", /Variable 's' is already defined in the scope/],
    ["pattern dup local", "public class T { static String m() { Object o = 1; if (o instanceof String s) { int s = 0; } return \"x\"; } public static String run() { return \"\" + m(); } }", /Variable 's' is already defined in the scope/],
    ["labeled while pattern scope", "public class T { static String m(Object o) { label: while (!(o instanceof String s)) { return \"no\"; } return s; } public static String run() { return m(\"yes\"); } }", "yes"],
    ["labeled while break pattern", "public class T { static String m(Object o) { label: while (!(o instanceof String s)) { break label; } return s; } public static String run() { return m(\"yes\"); } }", /Cannot find symbol: variable s/],
    ["instanceof incompatible", "public class T { static boolean m() { String s = \"\"; return s instanceof Integer i; } public static String run() { return \"\" + m(); } }", /Incompatible types: Ljava\/lang\/String; cannot be converted to Ljava\/lang\/Integer;/],
    ["instanceof unchecked generic", "public class T { static boolean m() { Object o = 1; return o instanceof java.util.List<String> x; } public static String run() { return \"\" + m(); } }", /Ljava\/lang\/Object; cannot be safely cast to Ljava\/util\/List; with its type arguments/],
    ["instanceof safe generic", "public class T { static boolean m() { java.util.Collection<String> o = new java.util.ArrayList<>(); return o instanceof java.util.List<String> x; } public static String run() { return \"\" + m(); } }", "true"],
    ["assign static final", "public class T { static final int K = 1; static int m() { K = 2; return K; } public static String run() { return \"\" + m(); } }", /Cannot assign a value to final variable 'K'/],
    ["blank final twice", "public class T { static int m() { final int n; n = 1; n = 2; return n; } public static String run() { return \"\" + m(); } }", /Variable n might already have been assigned/],
    ["labeled break to label: no binding", "public class T { static String m(Object o) { label: while (!(o instanceof String s)) { break label; } return s; } public static String run() { return \"\" + m(); } }", /Cannot find symbol: variable s/],
    ["labeled if break label: no binding", "public class T { static String m(Object o) { L: if (!(o instanceof String s)) break L; return s; } public static String run() { return \"\" + m(); } }", /Cannot find symbol: variable s/],
    ["unlabeled break out of for inside labeled if", "public class T { static String m(Object o) { for (;;) { L: if (!(o instanceof String s)) break; return s; } return \"x\"; } public static String run() { return m(\"a\") + m(1); } }", "ax"],
    ["outer label break from while", "public class T { static String m(Object o) { outer: { while (!(o instanceof String s)) { break outer; } return s; } return \"b\"; } public static String run() { return \"\" + m(\"q\") + m(1); } }", "qb"],
    ["labeled loop completes via break", "public class T { static int m() { L: while (true) { break L; } return 1; } public static String run() { return \"\" + m(); } }", "1"],
    ["labeled block with inner unlabeled break", "public class T { static int m() { int i = 0; while (true) { L: { if (i++ > 2) break; } } return i; } public static String run() { return \"\" + m(); } }", "4"],
    ["instanceof List<String> from Object", "public class T { static boolean m() { Object o = 1; return o instanceof java.util.List<String> x; } public static String run() { return \"\" + m(); } }", /Ljava\/lang\/Object; cannot be safely cast to Ljava\/util\/List; with its type arguments/],
    ["instanceof List<String> from Collection<String>", "public class T { static boolean m() { java.util.Collection<String> o = new java.util.ArrayList<>(); return o instanceof java.util.List<String> x; } public static String run() { return \"\" + m(); } }", "true"],
    ["instanceof List<?> from Object", "public class T { static boolean m() { Object o = 1; return o instanceof java.util.List<?> x; } public static String run() { return \"\" + m(); } }", "false"],
    ["instanceof List<Integer> from Collection<String>", "public class T { static boolean m() { java.util.Collection<String> o = null; return o instanceof java.util.List<Integer> x; } public static String run() { return \"\" + m(); } }", /Incompatible types: Ljava\/util\/Collection; cannot be converted to Ljava\/util\/List;/],
    ["instanceof ArrayList<String> from List<String>", "public class T { static boolean m() { java.util.List<String> o = new java.util.ArrayList<>(); return o instanceof java.util.ArrayList<String> x; } public static String run() { return \"\" + m(); } }", "true"],
    ["instanceof Map.Entry<String,Integer> from Object", "public class T { static boolean m() { Object o = 1; return o instanceof java.util.Map.Entry<String, Integer> x; } public static String run() { return \"\" + m(); } }", /Ljava\/lang\/Object; cannot be safely cast to Ljava\/util\/Map\$Entry; with its type arguments/],
    ["switch pattern List<String> from Object", "public class T { static int m() { Object o = 1; return switch (o) { case java.util.List<String> l -> 1; default -> 2; }; } public static String run() { return \"\" + m(); } }", /Ljava\/lang\/Object; cannot be safely cast to Ljava\/util\/List; with its type arguments/],
    ["instanceof raw List from Object", "public class T { static boolean m() { Object o = 1; return o instanceof java.util.List x; } public static String run() { return \"\" + m(); } }", "false"],
    ["instanceof Comparable<String> from String", "public class T { static boolean m() { String o = \"\"; return o instanceof Comparable<String> x; } public static String run() { return \"\" + m(); } }", "true"],
    ["finally throw in catch return", "public class T { static int n = 0; static int f() { try { throw new IllegalStateException(); } catch (IllegalStateException e) { return 1; } finally { n++; if (n == 1) throw new RuntimeException(); } } static int m() { try { return f(); } catch (RuntimeException e) { return 10 + n; } } public static String run() { return \"\" + m(); } }", "11"],
    ["inner try without finally, outer finally throws", "public class T { static int n = 0; static int f() { try { try { return 1; } catch (RuntimeException e) { return 2; } } finally { n++; if (n == 1) throw new IllegalStateException(); } } static int m() { try { return f(); } catch (IllegalStateException e) { return 10 + n; } } public static String run() { return \"\" + m(); } }", "11"],
    ["continue through finally that throws", "public class T { static int n = 0; static int f() { for (int i = 0; i < 3; i++) { try { continue; } catch (RuntimeException e) { return 99; } finally { n++; if (i == 1) throw new IllegalStateException(); } } return 0; } static int m() { try { return f(); } catch (IllegalStateException e) { return n; } } public static String run() { return \"\" + m(); } }", "2"],
    ["finally return overrides with nested try", "public class T { static int n = 0; static int f() { try { try { throw new RuntimeException(); } finally { n++; } } catch (RuntimeException e) { n += 10; return n; } finally { n += 100; } } static int m() { return f() * 1000 + n; } public static String run() { return \"\" + m(); } }", "11111"],
    ["yield through finally that throws", "public class T { static int n = 0; static int f(int k) { return switch (k) { default -> { try { yield 1; } catch (RuntimeException e) { yield 2; } finally { n++; if (n == 1) throw new IllegalStateException(); } } }; } static int m() { try { return f(0); } catch (IllegalStateException e) { return 10 + n; } } public static String run() { return \"\" + m(); } }", "11"],
    ["break out of nested finally layers", "public class T { static StringBuilder b = new StringBuilder(); static void f() { out: for (int i = 0; i < 2; i++) { try { try { break out; } finally { b.append('a'); } } finally { b.append('b'); } } b.append('c'); } static String m() { f(); return b.toString(); } public static String run() { return \"\" + m(); } }", "abc"],
    ["synchronized break through", "public class T { static final Object L = new Object(); static int m() { int r = 0; for (int i = 0; i < 3; i++) { synchronized (L) { if (i == 1) break; r++; } } synchronized (L) { r += 10; } return r; } public static String run() { return \"\" + m(); } }", "11"],
    ["float switch case const", "public class T { static int m() { String s = \"\" + 0.1f; switch (s) { case \"\" + 0.1f: return 1; default: return 2; } } public static String run() { return \"\" + m(); } }", "1"],
    ["double const string", "public class T { static String m() { return \"\" + 1e21 + \"|\" + 1.0E-5 + \"|\" + 123456789012.0 + \"|\" + 2e-323 + \"|\" + Double.MAX_VALUE + \"|\" + Double.MIN_VALUE + \"|\" + Float.MIN_VALUE + \"|\" + Float.MAX_VALUE; } public static String run() { return \"\" + m(); } }", "1.0E21|1.0E-5|1.23456789012E11|2.0E-323|1.7976931348623157E308|4.9E-324|1.4E-45|3.4028235E38"],
    ["const cast boxed identity", "public class T { static boolean m() { return (Integer) 1000 == (Integer) 1000; } public static String run() { return \"\" + m(); } }", "false"],
    ["const cast object string", "public class T { static String m() { Object o = (Object) \"a\"; return \"\" + (o == \"a\"); } public static String run() { return \"\" + m(); } }", "true"],
    ["const cast char to Object", "public class T { static String m() { Object o = (Object) 'x'; return o.getClass().getSimpleName(); } public static String run() { return \"\" + m(); } }", "Character"],
    ["generic throws inferred from lambda", "public class T { static int m() { java.util.Optional<String> o = java.util.Optional.empty(); try { return o.orElseThrow(() -> new java.io.IOException()).length(); } catch (java.io.IOException e) { return 7; } } public static String run() { return \"\" + m(); } }", "7"],
    ["generic throws unhandled", "public class T { static int m() { java.util.Optional<String> o = java.util.Optional.of(\"ab\"); return o.orElseThrow(() -> new java.io.IOException()).length(); } public static String run() { return \"\" + m(); } }", /Unhandled checked exception java\.io\.IOException in T\.m: it must be caught or declared to be thrown/],
    ["generic throws runtime", "public class T { static int m() { java.util.Optional<String> o = java.util.Optional.of(\"ab\"); return o.orElseThrow(() -> new IllegalStateException()).length(); } public static String run() { return \"\" + m(); } }", "2"],
    ["source generic throws E", "public class T { static <E extends Exception> void f(boolean b, E e) throws E { if (b) throw e; } static int m() { f(false, new IllegalStateException()); return 1; } public static String run() { return \"\" + m(); } }", "1"],
    ["source generic throws checked", "public class T { static <E extends Exception> void f(boolean b, E e) throws E { if (b) throw e; } static int m() { f(false, new java.io.IOException()); return 1; } public static String run() { return \"\" + m(); } }", /Unhandled checked exception java\.io\.IOException in T\.m: it must be caught or declared to be thrown/],
    ["source generic throws uninferred", "public class T { interface Thrower<X extends Exception> { void run() throws X; } static <X extends Exception> void f(Thrower<X> t) throws X { t.run(); } static int m() { f(() -> {}); return 1; } public static String run() { return \"\" + m(); } }", "1"],
    ["method ref throws incompatible", "public class T { static int g() throws Exception { return 1; } static int m() { java.util.function.IntSupplier s = T::g; return s.getAsInt(); } public static String run() { return \"\" + m(); } }", /Unhandled checked exception java\.lang\.Exception in a lambda body: it must be caught or declared to be thrown/],
    ["method ref throws compatible", "public class T { static int g() throws Exception { return 3; } static int m() throws Exception { java.util.concurrent.Callable<Integer> c = T::g; return c.call(); } public static String run() { try { return \"\" + m(); } catch (Exception e) { return \"e\"; } } }", "3"],
    ["constructor ref throws", "public class T { static class A { A() throws java.io.IOException { } } static int m() { java.util.function.Supplier<A> s = A::new; return 1; } public static String run() { return \"\" + m(); } }", /Unhandled checked exception java\.io\.IOException in a lambda body: it must be caught or declared to be thrown/],
    ["anonymous initializer throws", "public class T { static int m() { try { Object o = new Object() { { if (Math.random() > 2) throw new java.io.IOException(); } }; return 1; } catch (java.io.IOException e) { return 2; } } public static String run() { return \"\" + m(); } }", "1"],
    ["anonymous initializer throws unhandled", "public class T { static int m() { Object o = new Object() { { if (Math.random() > 2) throw new java.io.IOException(); } }; return 1; } public static String run() { return \"\" + m(); } }", /Unhandled checked exception java\.io\.IOException in T\.m: it must be caught or declared to be thrown/],
    ["named initializer throws declared", "public class T { static class A { { if (Math.random() > 2) throw new java.io.IOException(); } A() throws java.io.IOException { } } static int m() throws Exception { new A(); return 1; } public static String run() { try { return \"\" + m(); } catch (Exception e) { return \"e\"; } } }", "1"],
    ["named initializer throws undeclared", "public class T { static class A { { if (Math.random() > 2) throw new java.io.IOException(); } A() { } } static int m() { new A(); return 1; } public static String run() { return \"\" + m(); } }", /Unhandled checked exception java\.io\.IOException in T\$A\.<init>: it must be caught or declared to be thrown/],
    ["raw ctor ref", "public class T { static int m() { java.util.function.Supplier<java.util.List<String>> s = java.util.ArrayList::new; java.util.List<String> l = s.get(); l.add(\"a\"); return l.size(); } public static String run() { return \"\" + m(); } }", "1"],
    ["raw method ref unbound", "public class T { static int m() { java.util.function.ToIntFunction<java.util.List<String>> f = java.util.List::size; return f.applyAsInt(java.util.List.of(\"a\", \"b\")); } public static String run() { return \"\" + m(); } }", "2"],
    ["lambda throws in generic functional", "public class T { interface F<X extends Exception> { void run() throws X; } static <X extends Exception> void call(F<X> f) throws X { f.run(); } static int m() { try { call(() -> { throw new java.io.IOException(); }); } catch (java.io.IOException e) { return 5; } return 0; } public static String run() { return \"\" + m(); } }", "5"],
    ["static init throws checked", "public class T { static int x; static { if (Math.random() > 2) throw new java.io.IOException(); } static int m() { return 1; } public static String run() { return \"\" + m(); } }", /Unhandled checked exception java\.io\.IOException in T\.<clinit>: it must be caught or declared to be thrown/],
    ["default ctor super throws", "public class T { static class A { A() throws Exception { } } static class B extends A { } static int m() { return 1; } public static String run() { return \"\" + m(); } }", /Unhandled checked exception java\.lang\.Exception in T\$B\.<init>: it must be caught or declared to be thrown/],
    ["Float.toString and Double.toString of constants, chunk 1600", "public class T { public static String run() { return \"\" + -0x1.1e7d28p23f + \"|\" + 0x1.2ab4c6p21f + \"|\" + -0x1.29669cp22f + \"|\" + 0x1.0bd54p22f + \"|\" + -0x1.2d6006p23f + \"|\" + -0x1.eead22p21f + \"|\" + -0x1.0ebdccp21f + \"|\" + 0x1.0aa002p22f + \"|\" + -0x1.1f39b6p21f + \"|\" + 0x1.19d1bp22f + \"|\" + -0x1.4b740cp22f + \"|\" + 0x1.aaa084p22f + \"|\" + 0x1.0d9c48p22f + \"|\" + -0x1.f6adap21f + \"|\" + -0x1.171986p23f + \"|\" + 0x1.47e004p22f + \"|\" + 0x1.309028p23f + \"|\" + 0x1.61ecc4p22f + \"|\" + 0x1.d5213p22f + \"|\" + -0x1.ae3108p22f + \"|\" + -0x1.8a1bcp21f + \"|\" + -0x1.fe0cc4p21f + \"|\" + 0x1.3c5a14p23f + \"|\" + -0x1.c42c0ap21f + \"|\" + -0x1.615dc6p21f + \"|\" + 0x1.e7edf2p22f + \"|\" + -0x1.15bd18p23f + \"|\" + 0x1.bcbc38p22f + \"|\" + 0x1.14a3acp23f + \"|\" + -0x1.77771p22f + \"|\" + 0x1.199e9p23f + \"|\" + 0x1.3f9f64p23f + \"|\" + 0x1.4293a2p22f + \"|\" + -0x1.469412p21f + \"|\" + 0x1.0036a8p23f + \"|\" + 0x1.deab14p22f + \"|\" + -0x1.9cd23cp22f + \"|\" + -0x1.b63c9cp22f + \"|\" + 0x1.9c1c5p22f + \"|\" + 0x1.18b542p21f + \"|\" + -0x1.3f91fp23f + \"|\" + 0x1.06649cp22f + \"|\" + 0x1.3be0cp23f + \"|\" + 0x1.26d68ep23f + \"|\" + 0x1.4c6a2p22f + \"|\" + -0x1.c56102p22f + \"|\" + 0x1.326d3cp22f + \"|\" + -0x1.29bbep23f + \"|\" + -0x1.b3c654p21f + \"|\" + 0x1.381f96p23f + \"|\" + 0x1.56e452p21f + \"|\" + -0x1.8a4a6cp21f + \"|\" + -0x1.e8217p21f + \"|\" + -0x1.fdc374p21f + \"|\" + 0x1.5965dp22f + \"|\" + 0x1.06fe62p23f + \"|\" + 0x1.d4fbbep21f + \"|\" + -0x1.dacf4ep21f + \"|\" + 0x1.cc2d1ap22f + \"|\" + -0x1.34dca4p22f + \"|\" + -0x1.10360cp22f + \"|\" + 0x1.0ca126p23f + \"|\" + 0x1.30137cp22f + \"|\" + 0x1.80bea6p21f + \"|\" + 0x1.ef6d06p21f + \"|\" + -0x1.8bf1e4p22f + \"|\" + -0x1.fd2da2p22f + \"|\" + 0x1.b6d0e8p21f + \"|\" + 0x1.00519p22f + \"|\" + -0x1.319ff4p23f + \"|\" + 0x1.2c01dcp23f + \"|\" + -0x1.a8f2dap22f + \"|\" + 0x1.3ae188p22f + \"|\" + -0x1.3d90bcp21f + \"|\" + 0x1.5d3176p22f + \"|\" + 0x1.222c92p22f + \"|\" + -0x1.5ec7ecp22f + \"|\" + 0x1.993216p22f + \"|\" + 0x1.2fd442p22f + \"|\" + 0x1.37fb8cp22f + \"|\" + -0x1.990be6p22f + \"|\" + -0x1.151ffp22f + \"|\" + -0x1.3861a8p23f + \"|\" + -0x1.0cb4b2p23f + \"|\" + -0x1.807938p22f + \"|\" + -0x1.0f9248p23f + \"|\" + 0x1.4126ep22f + \"|\" + -0x1.c7627ep21f + \"|\" + 0x1.f5681cp22f + \"|\" + 0x1.06b5a4p21f + \"|\" + -0x1.2a4b88p23f + \"|\" + 0x1.273f5cp22f + \"|\" + -0x1.59a7ccp21f + \"|\" + 0x1.3d9b24p23f + \"|\" + 0x1.25fa7cp23f + \"|\" + -0x1.b75ea6p22f + \"|\" + 0x1.971e0cp22f + \"|\" + 0x1.a3268ap22f + \"|\" + -0x1.c13368p22f + \"|\" + 0x1.61149p22f + \"|\" + -0x1.2dc864p22f + \"|\" + -0x1.589312p21f + \"|\" + 0x1.73be88p22f + \"|\" + -0x1.39488cp22f + \"|\" + -0x1.318cap23f + \"|\" + 0x1.d2426ap21f + \"|\" + -0x1.fba56p22f + \"|\" + 0x1.0da454p23f + \"|\" + -0x1.aaf272p21f + \"|\" + -0x1.34c89p23f + \"|\" + -0x1.9d90fcp22f + \"|\" + 0x1.2f894p22f + \"|\" + 0x1.e0f206p22f + \"|\" + 0x1.2b68dap23f + \"|\" + 0x1.28bcb2p23f + \"|\" + -0x1.7fa2b8p22f + \"|\" + 0x1.0301fp23f + \"|\" + -0x1.3c035ap23f + \"|\" + -0x1.0430b2p23f + \"|\" + 0x1.d11802p21f + \"|\" + -0x1.14467cp23f + \"|\" + -0x1.d07e68p21f + \"|\" + -0x1.b0b5c8p22f + \"|\" + -0x1.37b2bep23f + \"|\" + 0x1.a63e28p22f + \"|\" + -0x1.135658p22f + \"|\" + 0x1.276d08p21f + \"|\" + -0x1.f854c8p22f + \"|\" + -0x1.ec8d34p22f + \"|\" + -0x1.c9e74cp21f + \"|\" + 0x1.278998p23f + \"|\" + -0x1.34eacp21f + \"|\" + -0x1.bcc464p22f + \"|\" + 0x1.e84b2p22f + \"|\" + 0x1.018f3p23f + \"|\" + -0x1.b07fc2p21f + \"|\" + -0x1.b86acp21f + \"|\" + 0x1.e96ad4p21f + \"|\" + -0x1.262e54p22f + \"|\" + -0x1.897ce2p22f + \"|\" + -0x1.a933ecp22f + \"|\" + -0x1.4f48bcp22f + \"|\" + -0x1.d76b6cp22f + \"|\" + -0x1.8365fp22f + \"|\" + 0x1.1ba60ep21f + \"|\" + 0x1.10621p23f + \"|\" + 0x1.2677ep23f + \"|\" + 0x1.5d7b0cp22f + \"|\" + -0x1.10f748p23f + \"|\" + 0x1.2aef46p23f + \"|\" + -0x1.113586p22f + \"|\" + -0x1.064fdap22f + \"|\" + 0x1.04a86p23f + \"|\" + -0x1.c5c93ap21f + \"|\" + 0x1.e8e4b4p22f + \"|\" + 0x1.1dd4p23f + \"|\" + -0x1.1da138p23f + \"|\" + 0x1.b6ff64p22f + \"|\" + 0x1.5a9a38p22f + \"|\" + -0x1.0526f4p22f + \"|\" + 0x1.c215d8p21f + \"|\" + -0x1.0c07ep22f + \"|\" + 0x1.94c628p22f + \"|\" + 0x1.c11bacp22f + \"|\" + -0x1.cb52a8p22f + \"|\" + 0x1.21eac8p22f + \"|\" + 0x1.6171e6p21f + \"|\" + -0x1.780d54p22f + \"|\" + -0x1.1b0658p21f + \"|\" + 0x1.a4d94ap22f + \"|\" + 0x1.abe90cp22f + \"|\" + -0x1.371154p23f + \"|\" + -0x1.3e4e3p23f + \"|\" + 0x1.102992p23f + \"|\" + 0x1.5fcd7ap21f + \"|\" + -0x1.49ca1p22f + \"|\" + -0x1.770e3ep22f + \"|\" + 0x1.e5ffd6p21f + \"|\" + 0x1.d9a8cep21f + \"|\" + -0x1.bdad06p22f + \"|\" + -0x1.cf7498p22f + \"|\" + 0x1.199a14p21f + \"|\" + -0x1.100acap23f + \"|\" + 0x1.10bafp23f + \"|\" + 0x1.7e314cp21f + \"|\" + -0x1.865edcp22f + \"|\" + -0x1.57b8e2p22f + \"|\" + -0x1.238732p21f + \"|\" + 0x1.295acep22f + \"|\" + -0x1.db13dcp22f + \"|\" + 0x1.496b4cp22f + \"|\" + 0x1.3629ep23f + \"|\" + -0x1.388fp23f + \"|\" + -0x1.9a20f4p22f + \"|\" + 0x1.100634p22f + \"|\" + -0x1.84de06p21f + \"|\" + 0x1.df7bbcp22f + \"|\" + -0x1.3a17ap23f + \"|\" + -0x1.f3842cp22f + \"|\" + 0x1.730332p21f + \"|\" + 0x1.49eec8p22f + \"|\" + -0x1.16ed98p23f + \"|\" + 0x1.5ad9fp22f + \"|\" + 0x1.f0fd08p22f + \"|\" + 0x1.e84148p22f + \"|\" + 0x1.1905f4p22f + \"|\" + -0x1.78ba86p21f + \"|\" + 0x1.4b5a8cp21f + \"|\" + -0x1.ba60e8p22f + \"|\" + -0x1.0392c4p22f + \"|\" + 0x1.2d0814p21f + \"|\" + 0x1.46101ap22f + \"|\" + -0x1.1c957ep21f + \"|\" + 0x1.9e6994p22f + \"|\" + -0x1.5cc422p21f + \"|\" + -0x1.f17978p22f + \"|\" + 0x1.3106cep22f + \"|\" + -0x1.13f8e8p23f + \"|\" + -0x1.1cee86p23f + \"|\" + 0x1.7564dp22f + \"|\" + -0x1.1da9a8p22f + \"|\" + -0x1.3313d6p23f + \"|\" + 0x1.a79a24p22f + \"|\" + 0x1.e9bef4p22f + \"|\" + -0x1.0d0928p22f + \"|\" + 0x1.a4ef28p21f + \"|\" + 0x1.8ca9dap22f + \"|\" + -0x1.235cd8p23f + \"|\" + -0x1.095fc2p23f + \"|\" + -0x1.725762p21f + \"|\" + 0x1.1f3912p23f + \"|\" + -0x1.02aadep23f + \"|\" + 0x1.e2bf48p22f + \"|\" + 0x1.21f7bcp23f + \"|\" + -0x1.b9921p21f + \"|\" + 0x1.ef89e2p21f + \"|\" + 0x1.d097ep22f + \"|\" + 0x1.973e6cp22f + \"|\" + 0x1.2d8e36p23f + \"|\" + -0x1.112518p21f + \"|\" + -0x1.f12238p22f + \"|\" + -0x1.d1fb72p22f + \"|\" + 0x1.766604p22f + \"|\" + 0x1.0fa478p22f + \"|\" + 0x1.298d88p23f + \"|\" + -0x1.62dc58p21f + \"|\" + -0x1.6e0b3cp21f + \"|\" + 0x1.1b245p22f + \"|\" + -0x1.9b6c6ap21f + \"|\" + 0x1.86fd5ap22f + \"|\" + 0x1.2fdb22p21f + \"|\" + 0x1.b0b3e8p22f + \"|\" + 0x1.aff5e2p22f + \"|\" + -0x1.0a562ap23f + \"|\" + 0x1.bcb0bp21f + \"|\" + 0x1.897dbp22f + \"|\" + -0x1.31837cp23f + \"|\" + -0x1.4c571ep21f + \"|\" + 0x1.fa007p21f + \"|\" + 0x1.0d1a6ap23f + \"|\" + -0x1.879158p22f + \"|\" + -0x1.1557c6p21f + \"|\" + -0x1.2a0d08p22f + \"|\" + -0x1.33bb84p23f + \"|\" + 0x1.322952p23f + \"|\" + -0x1.f83918p21f + \"|\" + -0x1.6e1e1p22f + \"|\" + -0x1.bf6a18p21f + \"|\" + 0x1.c5f79cp22f + \"|\" + 0x1.cf1aap21f + \"|\" + 0x1.39c072p23f + \"|\" + 0x1.f65424p22f + \"|\" + -0x1.4f7f4p22f + \"|\" + -0x1.2c95b8p22f + \"|\" + -0x1.05485p22f + \"|\" + -0x1.304f94p23f + \"|\" + 0x1.420128p22f + \"|\" + 0x1.5b6354p22f + \"|\" + 0x1.fd1104p22f + \"|\" + -0x1.8cda48p22f + \"|\" + 0x1.f9ed96p21f + \"|\" + 0x1.26e968p22f + \"|\" + -0x1.8a547cp22f + \"|\" + 0x1.1f707cp23f + \"|\" + 0x1.cf4d6ap21f + \"|\" + -0x1.6f1cd4p22f + \"|\" + -0x1.35b49cp22f + \"|\" + -0x1.9944aap21f + \"|\" + 0x1.270bfep21f + \"|\" + 0x1.255f58p21f + \"|\" + 0x1.6c2d2ap22f + \"|\" + -0x1.f028ap21f + \"|\" + -0x1.1469f8p23f + \"|\" + 0x1.94e01p22f + \"|\" + 0x1.30267cp21f + \"|\" + -0x1.16298ap23f + \"|\" + -0x1.3e6cdep23f + \"|\" + -0x1.5f26dap22f + \"|\" + 0x1.6ebc6p22f + \"|\" + -0x1.2c8aecp23f + \"|\" + -0x1.6e9684p22f + \"|\" + -0x1.123174p23f + \"|\" + 0x1.e024e8p21f + \"|\" + 0x1.caef9p22f + \"|\" + 0x1.5b6deap21f + \"|\" + -0x1.500cecp21f + \"|\" + 0x1.13ddccp23f + \"|\" + 0x1.4875ecp22f + \"|\" + -0x1.3305dep22f + \"|\" + -0x1.3c4c12p22f + \"|\" + -0x1.98ae7p21f + \"|\" + -0x1.0e72d4p23f + \"|\" + -0x1.1dc4bp23f + \"|\" + 0x1.db11e2p22f + \"|\" + -0x1.ae4bp21f + \"|\" + -0x1.58afd4p22f + \"|\" + 0x1.255fe8p23f + \"|\" + 0x1.5229cp22f + \"|\" + -0x1.976d92p21f + \"|\" + -0x1.d0088ep22f + \"|\" + -0x1.9ec95ep21f + \"|\" + -0x1.7235c8p22f + \"|\" + 0x1.054296p23f + \"|\" + 0x1.6f25acp21f + \"|\" + 0x1.b35574p22f + \"|\" + 0x1.3b0916p22f + \"|\" + -0x1.a22698p21f + \"|\" + -0x1.4023b4p22f + \"|\" + 0x1.0d1456p22f + \"|\" + 0x1.ae7cd4p22f + \"|\" + -0x1.99bdf2p21f + \"|\" + -0x1.64c986p22f + \"|\" + 0x1.fa84e8p22f + \"|\" + 0x1.139d7ep23f + \"|\" + 0x1.f2a01p22f + \"|\" + -0x1.0128dp23f + \"|\" + -0x1.3dab1ep23f + \"|\" + 0x1.114eeap21f + \"|\" + -0x1.cede4ep21f + \"|\" + -0x1.1deb5cp22f + \"|\" + -0x1.004ddp23f + \"|\" + 0x1.3629p23f + \"|\" + -0x1.34096p22f + \"|\" + 0x1.34e172p23f + \"|\" + 0x1.e0dbb8p22f + \"|\" + -0x1.096598p21f + \"|\" + 0x1.e9f9fp22f + \"|\" + 0x1.118212p23f + \"|\" + -0x1.3b6ea4p23f + \"|\" + -0x1.08e524p22f + \"|\" + 0x1.c57be8p22f + \"|\" + -0x1.752148p22f + \"|\" + 0x1.3016a8p23f + \"|\" + 0x1.1f0d5ep23f + \"|\" + 0x1.53e95ap22f + \"|\" + 0x1.dafddp22f + \"|\" + 0x1.094b6cp22f + \"|\" + 0x1.8e243cp22f + \"|\" + -0x1.380fc4p21f + \"|\" + -0x1.503b18p22f + \"|\" + 0x1.e30d24p22f + \"|\" + -0x1.2d9182p23f + \"|\" + 0x1.24fa48p23f + \"|\" + -0x1.73d824p22f + \"|\" + -0x1.a1a994p22f + \"|\" + 0x1.1791dcp21f + \"|\" + 0x1.84b79ap21f + \"|\" + -0x1.82226ep22f + \"|\" + 0x1.38e7cep21f + \"|\" + 0x1.1df3a4p22f + \"|\" + 0x1.8d19eep21f + \"|\" + -0x1.df1ac8p22f + \"|\" + 0x1.a01a1ap22f + \"|\" + -0x1.bb7128p22f + \"|\" + -0x1.bb52bp22f + \"|\" + -0x1.fc6cdp22f + \"|\" + -0x1.8ec476p22f + \"|\" + 0x1.016a18p23f + \"|\" + -0x1.25ccd2p22f + \"|\" + 0x1.ff6d52p22f + \"|\" + 0x1.2217c4p23f + \"|\" + 0x1.f1dd4cp21f + \"|\" + -0x1.ba522p22f + \"|\" + -0x1.8cbec8p22f + \"|\" + 0x1.1a5234p22f + \"|\" + -0x1.86a4dp21f + \"|\" + -0x1.502384p22f + \"|\" + 0x1.80c17cp22f + \"|\" + 0x1.9f9d98p21f + \"|\" + 0x1.959768p22f + \"|\" + 0x1.27f9fp23f + \"|\" + -0x1.5c9f42p21f + \"|\" + 0x1.3dab84p21f + \"|\" + 0x1.ae9fe8p22f + \"|\" + 0x1.32f6e6p21f + \"|\" + -0x1.51f6ecp21f + \"|\" + 0x1.15dedcp23f + \"|\" + -0x1.8a472ep21f + \"|\" + 0x1.73f6ecp22f + \"|\" + 0x1.65915p22f + \"|\"; } }", "-9387668.0|2447000.8|-4872615.0|4388176.0|-9875459.0|-4052388.2|-2217913.5|4368384.5|-2352950.8|4617324.0|-5430531.0|6989857.0|4417298.0|-4117940.0|-9145539.0|5371905.0|9979924.0|5798705.0|7686220.0|-7048258.0|-3228536.0|-4178328.5|1.0366218E7|-3704193.2|-2894776.8|7994236.5|-9100940.0|7286542.0|9064918.0|-6151620.0|9228104.0|1.0473394E7|5285096.5|-2675330.2|8395604.0|7842501.0|-6763663.0|-7180071.0|6752020.0|2299560.2|-1.0471672E7|4299047.0|1.0350688E7|9661255.0|5446280.0|-7428160.5|5020495.0|-9756144.0|-3569866.5|1.0227659E7|2808970.2|-3230029.5|-3998766.0|-4175982.5|5658996.0|8617777.0|3841911.8|-3889641.8|7539526.5|-5060393.0|-4459907.0|8802451.0|4981983.0|3151828.8|4058528.8|-6487161.0|-8342376.5|3594781.0|4199524.0|-1.0014714E7|9830638.0|-6962358.5|5159010.0|-2601495.5|5721181.5|4754212.5|-5747195.0|6704261.5|4977936.5|5111523.0|-6701817.5|-4540412.0|-1.0236116E7|-8804953.0|-6299214.0|-8898852.0|5261752.0|-3730511.8|8215047.0|2152116.5|-9774532.0|4837335.0|-2831609.5|1.0407314E7|9633086.0|-7198633.5|6670211.0|6867362.5|-7359706.0|5784868.0|-4944409.0|-2822754.2|6090658.0|-5132835.0|-1.001224E7|3819597.2|-8317272.0|8835626.0|-3497550.2|-1.0118216E7|-6775871.0|4973136.0|7879809.5|9811053.0|9723481.0|-6285486.0|8487160.0|-1.0355117E7|-8525913.0|3810048.2|-9052990.0|-3805133.0|-7089522.0|-1.0213727E7|6918026.0|-4511126.0|2420129.0|-8262962.0|-8069965.0|-3751145.5|9684172.0|-2530648.0|-7287065.0|8000200.0|8439704.0|-3543032.2|-3607896.0|4009306.5|-4819861.0|-6446904.5|-6966523.0|-5493295.0|-7723739.0|-6347132.0|2323649.8|8925448.0|9649136.0|5725891.0|-8944548.0|9795491.0|-4476257.5|-4297718.5|8541232.0|-3717415.2|8010029.0|9366016.0|-9359516.0|7192537.0|5678734.0|-4278717.0|3687099.0|-4391416.0|6631818.0|7358187.0|-7525546.0|4750002.0|2895420.8|-6161237.0|-2318539.0|6895186.5|7010883.0|-1.0193066E7|-1.0430232E7|8918217.0|2881967.2|-5403268.0|-6144911.5|3981306.8|3880217.8|-7301953.5|-7593254.0|2306882.5|-8914277.0|8936824.0|3130921.5|-6395831.0|-5631544.5|-2388198.2|4871859.5|-7783671.0|5397203.0|1.016344E7|-1.024192E7|-6719549.0|4456845.0|-3185600.8|7855855.0|-1.0292176E7|-8184075.0|3039334.2|5405618.0|-9139916.0|5682812.0|8142658.0|7999570.0|4604285.0|-3086160.8|2714449.5|-7247930.0|-4252849.0|2466050.5|5342214.5|-2331311.8|6789733.0|-2857092.2|-8150622.0|4997555.5|-9043060.0|-9336643.0|6117684.0|-4680298.0|-1.0062315E7|6940297.0|8023997.0|-4407882.0|3448293.0|6498934.5|-9547372.0|-8695777.0|-3033836.2|9411721.0|-8476015.0|7909330.0|9501662.0|-3617346.0|4059452.2|7611896.0|6672283.0|9881371.0|-2237603.0|-8145038.0|-7634652.5|6134145.0|4450590.0|9750212.0|-2907019.0|-2998631.5|4638996.0|-3370381.2|6405974.5|2489188.2|7089402.0|7077240.5|-8727317.0|3642902.0|6446956.0|-1.001107E7|-2722531.8|4145166.0|8817973.0|-6415446.0|-2271992.8|-4883266.0|-1.0083778E7|1.0032297E7|-4130595.0|-5998468.0|-3665219.0|7437799.0|3793748.0|1.0281017E7|8230153.0|-5496784.0|-4924782.0|-4280852.0|-9971658.0|5275722.0|5691605.0|8340545.0|-6502034.0|4144562.8|4831834.0|-6460703.0|9418814.0|3795373.2|-6014773.0|-5074215.0|-3352725.2|2417023.8|2403307.0|5966666.5|-4064532.0|-9057532.0|6633476.0|2491599.5|-9114821.0|-1.0434159E7|-5753270.5|6008600.0|-9848182.0|-6006177.0|-8984762.0|3933341.0|7519204.0|2846141.2|-2752925.5|9039590.0|5381499.0|-5030263.5|-5182212.5|-3347918.0|-8862058.0|-9364056.0|7783544.5|-3524960.0|-5647349.0|9613300.0|5540464.0|-3337650.2|-7602723.5|-3397931.8|-6065522.0|8560971.0|3007669.5|7132509.0|5161541.5|-3425491.0|-5245165.0|4408597.5|7053109.0|-3356606.2|-5845601.5|8298810.0|9031359.0|8169476.0|-8426600.0|-1.0409359E7|2238941.2|-3791817.8|-4684503.0|-8398568.0|1.0163328E7|-5046872.0|1.0121401E7|7878382.0|-2174131.0|8027772.0|8962313.0|-1.0336082E7|-4340041.0|7429882.0|-6113362.0|9964372.0|9406127.0|5569110.5|7782260.0|4346587.0|6523151.0|-2556408.5|-5508806.0|7914313.0|-9881793.0|9600292.0|-6092297.0|-6842981.0|2290235.5|3184371.2|-6326427.5|2563321.8|4685033.0|3253053.8|-7849650.0|6817414.5|-7265354.0|-7263404.0|-8330036.0|-6533405.5|8434956.0|-4813620.5|8379220.5|9505762.0|4078505.5|-7246984.0|-6500274.0|4625549.0|-3200154.0|-5507297.0|6303839.0|3404723.0|6645210.0|9698552.0|-2855912.2|2602352.5|7055354.0|2514652.8|-2768605.5|9105262.0|-3229925.8|6094267.0|5858388.0|"],
    ["Float.toString and Double.toString of constants, chunk 2400", "public class T { public static String run() { return \"\" + -0x1.260614p23f + \"|\" + 0x1.dd588cp22f + \"|\" + 0x1.2554d4p23f + \"|\" + -0x1.547d94p22f + \"|\" + 0x1.b81eaep22f + \"|\" + 0x1.ec7f3p22f + \"|\" + -0x1.71b8f8p22f + \"|\" + -0x1.5b942p22f + \"|\" + -0x1.0cc96p23f + \"|\" + -0x1.1565c8p22f + \"|\" + 0x1.b443a4p22f + \"|\" + 0x1.d55bb2p22f + \"|\" + -0x1.3b96acp23f + \"|\" + 0x1.1a2bc4p23f + \"|\" + 0x1.d63a1p21f + \"|\" + 0x1.34b59ap23f + \"|\" + -0x1.d6faa8p22f + \"|\" + 0x1.69a992p21f + \"|\" + -0x1.340098p22f + \"|\" + 0x1.d1ced4p22f + \"|\" + -0x1.7c51f4p22f + \"|\" + 0x1.3ef248p23f + \"|\" + 0x1.05e41ep23f + \"|\" + -0x1.16734ap23f + \"|\" + 0x1.582224p22f + \"|\" + -0x1.24af8ep21f + \"|\" + -0x1.f3c8eap22f + \"|\" + 0x1.341a08p22f + \"|\" + -0x1.ba7382p21f + \"|\" + -0x1.b81b84p21f + \"|\" + -0x1.3a66ecp21f + \"|\" + -0x1.35dc64p23f + \"|\" + -0x1.fa668p21f + \"|\" + 0x1.3b9108p22f + \"|\" + 0x1.d49b3ap22f + \"|\" + 0x1.02329p23f + \"|\" + 0x1.3dee8cp23f + \"|\" + -0x1.da888ap21f + \"|\" + 0x1.8b7e4cp22f + \"|\" + -0x1.19a08ep23f + \"|\" + 0x1.b0db96p22f + \"|\" + 0x1.2f4fa4p22f + \"|\" + -0x1.bc5d36p22f + \"|\" + -0x1.644c18p22f + \"|\" + 0x1.dc610ap22f + \"|\" + -0x1.681f92p21f + \"|\" + 0x1.070d9ep23f + \"|\" + -0x1.34d5a2p21f + \"|\" + -0x1.3f5772p23f + \"|\" + -0x1.906f2cp22f + \"|\" + -0x1.29c112p23f + \"|\" + -0x1.6af874p22f + \"|\" + 0x1.bd21c4p22f + \"|\" + 0x1.10d44cp22f + \"|\" + 0x1.94bee2p21f + \"|\" + 0x1.b7fbe6p22f + \"|\" + 0x1.2aa806p23f + \"|\" + 0x1.0f534cp23f + \"|\" + 0x1.89430ap22f + \"|\" + 0x1.24b0dp22f + \"|\" + -0x1.38e0bcp23f + \"|\" + -0x1.e85d2ap22f + \"|\" + -0x1.24f924p23f + \"|\" + 0x1.5c8058p22f + \"|\" + 0x1.de7cfcp22f + \"|\" + 0x1.35893ap23f + \"|\" + 0x1.d7a472p22f + \"|\" + 0x1.ba9542p21f + \"|\" + -0x1.9097eap22f + \"|\" + -0x1.c33922p22f + \"|\" + 0x1.399866p22f + \"|\" + -0x1.b6faccp21f + \"|\" + 0x1.9d98e6p22f + \"|\" + 0x1.0b62f4p23f + \"|\" + -0x1.2982ecp23f + \"|\" + 0x1.f16a0cp22f + \"|\" + -0x1.005e94p22f + \"|\" + -0x1.2273a8p22f + \"|\" + -0x1.37ab38p23f + \"|\" + 0x1.0e0c6cp23f + \"|\" + 0x1.bbd15ep22f + \"|\" + -0x1.722f08p22f + \"|\" + -0x1.09bb5p23f + \"|\" + 0x1.4df798p21f + \"|\" + -0x1.c4eb16p21f + \"|\" + 0x1.cd6e62p21f + \"|\" + -0x1.62ceaap21f + \"|\" + 0x1.22f056p23f + \"|\" + -0x1.0f79ep22f + \"|\" + 0x1.0c9a58p22f + \"|\" + -0x1.3c4674p23f + \"|\" + 0x1.00eaa8p23f + \"|\" + 0x1.349cd8p22f + \"|\" + -0x1.eec956p21f + \"|\" + -0x1.4404b6p21f + \"|\" + 0x1.aade98p22f + \"|\" + 0x1.015d0ap23f + \"|\" + 0x1.aba13p22f + \"|\" + -0x1.157cc6p23f + \"|\" + -0x1.2de6d2p22f + \"|\" + 0x1.537eap22f + \"|\" + 0x1.af584cp21f + \"|\" + -0x1.073652p23f + \"|\" + 0x1.0ca3ep22f + \"|\" + 0x1.021564p23f + \"|\" + 0x1.759f1cp21f + \"|\" + -0x1.232c9ep21f + \"|\" + -0x1.ecebd4p22f + \"|\" + 0x1.8bcb64p21f + \"|\" + 0x1.083286p22f + \"|\" + 0x1.2a5268p22f + \"|\" + 0x1.033c94p23f + \"|\" + -0x1.227d5p22f + \"|\" + 0x1.8c4cccp22f + \"|\" + 0x1.645258p21f + \"|\" + 0x1.7a058p22f + \"|\" + 0x1.e6fcfp22f + \"|\" + -0x1.f4505cp22f + \"|\" + 0x1.fae3d2p22f + \"|\" + 0x1.435e78p22f + \"|\" + 0x1.5ac9ap22f + \"|\" + 0x1.bbd382p22f + \"|\" + 0x1.2899aep22f + \"|\" + 0x1.8a2b34p22f + \"|\" + 0x1.1239a4p23f + \"|\" + -0x1.ba75eep22f + \"|\" + -0x1.2fd8bep23f + \"|\" + -0x1.330788p22f + \"|\" + -0x1.f79f34p22f + \"|\" + 0x1.5b894ap21f + \"|\" + 0x1.01d38ap22f + \"|\" + -0x1.74dd34p22f + \"|\" + 0x1.27c018p21f + \"|\" + 0x1.5fc038p22f + \"|\" + -0x1.c1c47cp22f + \"|\" + 0x1.2d7fc6p22f + \"|\" + 0x1.257444p22f + \"|\" + 0x1.7ca1bp22f + \"|\" + 0x1.b4264ap21f + \"|\" + -0x1.1282c4p23f + \"|\" + 0x1.4288dcp21f + \"|\" + 0x1.ef4b48p22f + \"|\" + -0x1.3df704p23f + \"|\" + 0x1.61a2d8p22f + \"|\" + 0x1.2f1fa2p21f + \"|\" + 0x1.afb9ep22f + \"|\" + -0x1.41af24p21f + \"|\" + 0x1.1b397ap23f + \"|\" + 0x1.870508p22f + \"|\" + -0x1.4c9b04p21f + \"|\" + 0x1.139604p21f + \"|\" + -0x1.871528p22f + \"|\" + 0x1.bf0a54p22f + \"|\" + 0x1.ce56b4p22f + \"|\" + 0x1.ae6c5cp21f + \"|\" + -0x1.31b3fp21f + \"|\" + 0x1.0f1c42p23f + \"|\" + -0x1.3d1032p21f + \"|\" + 0x1.eaed68p21f + \"|\" + 0x1.18e87p22f + \"|\" + 0x1.5801dap21f + \"|\" + 0x1.4b334cp22f + \"|\" + 0x1.ffccp22f + \"|\" + -0x1.35c812p22f + \"|\" + 0x1.64a67cp22f + \"|\" + -0x1.348c62p23f + \"|\" + 0x1.d6699cp22f + \"|\" + 0x1.da9898p22f + \"|\" + 0x1.1bcb9cp23f + \"|\" + 0x1.5c8b66p22f + \"|\" + -0x1.25043ep23f + \"|\" + 0x1.35ba84p23f + \"|\" + -0x1.a8a68cp21f + \"|\" + 0x1.7870bep21f + \"|\" + 0x1.7e7f6cp22f + \"|\" + 0x1.2b18d6p21f + \"|\" + 0x1.17c7d2p21f + \"|\" + 0x1.0ec664p23f + \"|\" + -0x1.22871cp23f + \"|\" + 0x1.b2de58p22f + \"|\" + -0x1.2b7a22p23f + \"|\" + 0x1.6de594p21f + \"|\" + 0x1.594234p21f + \"|\" + -0x1.2ce36ep23f + \"|\" + 0x1.0ac7ap21f + \"|\" + 0x1.9cf0fap21f + \"|\" + 0x1.98e4dcp22f + \"|\" + 0x1.7c18e6p22f + \"|\" + 0x1.1f1462p23f + \"|\" + 0x1.2731f4p23f + \"|\" + 0x1.470e28p22f + \"|\" + -0x1.0c79f4p23f + \"|\" + 0x1.801f58p21f + \"|\" + 0x1.313ea4p22f + \"|\" + -0x1.339c94p23f + \"|\" + -0x1.182242p23f + \"|\" + 0x1.1be9c8p23f + \"|\" + 0x1.1c42e4p23f + \"|\" + -0x1.39c1dp22f + \"|\" + -0x1.2f7e0ep22f + \"|\" + -0x1.34583cp23f + \"|\" + -0x1.b1c394p21f + \"|\" + -0x1.076622p22f + \"|\" + -0x1.2e86f8p23f + \"|\" + -0x1.68e24ep21f + \"|\" + -0x1.0c8dep23f + \"|\" + 0x1.9fefccp22f + \"|\" + -0x1.5bd78ap22f + \"|\" + 0x1.10c73ep23f + \"|\" + -0x1.ca6d06p22f + \"|\" + -0x1.2a021ap23f + \"|\" + 0x1.291554p23f + \"|\" + -0x1.478d16p21f + \"|\" + -0x1.d5c6f2p22f + \"|\" + -0x1.5a147cp22f + \"|\" + 0x1.c0a3f4p22f + \"|\" + -0x1.380b6cp23f + \"|\" + -0x1.0364c6p23f + \"|\" + -0x1.6573c4p21f + \"|\" + 0x1.edbafcp22f + \"|\" + -0x1.cac4a4p22f + \"|\" + -0x1.c6cf94p22f + \"|\" + 0x1.9c9518p22f + \"|\" + -0x1.b5db8ep21f + \"|\" + 0x1.3f93d4p22f + \"|\" + 0x1.7d3f34p22f + \"|\" + 0x1.6189f8p22f + \"|\" + 0x1.f8fe6cp22f + \"|\" + -0x1.21fe32p23f + \"|\" + 0x1.f55f72p21f + \"|\" + 0x1.bad636p21f + \"|\" + -0x1.a42886p21f + \"|\" + -0x1.0b93cp22f + \"|\" + 0x1.7eecp22f + \"|\" + 0x1.33adc4p23f + \"|\" + -0x1.4b45b8p22f + \"|\" + -0x1.fa7f54p22f + \"|\" + 0x1.e5d5eap21f + \"|\" + -0x1.a3af02p21f + \"|\" + 0x1.19ce9cp23f + \"|\" + -0x1.1d8d2ep23f + \"|\" + -0x1.09ff8ap23f + \"|\" + 0x1.c7f74cp22f + \"|\" + -0x1.db1f2cp21f + \"|\" + -0x1.1d891ap22f + \"|\" + -0x1.213f4p22f + \"|\" + 0x1.cf337ap21f + \"|\" + -0x1.09972p22f + \"|\" + -0x1.0e1c8ep23f + \"|\" + -0x1.18051ap21f + \"|\" + -0x1.271b82p23f + \"|\" + 0x1.adbb1p22f + \"|\" + 0x1.539a4p21f + \"|\" + -0x1.fcbadep22f + \"|\" + -0x1.cfa608p22f + \"|\" + 0x1.46b728p22f + \"|\" + 0x1.8c536p21f + \"|\" + -0x1.4b0084p22f + \"|\" + 0x1.61a206p22f + \"|\" + -0x1.e978bep21f + \"|\" + 0x1.19e2b4p23f + \"|\" + 0x1.c6c3a4p22f + \"|\" + -0x1.256bc6p23f + \"|\" + 0x1.bfdf84p22f + \"|\" + 0x1.ee87bp22f + \"|\" + -0x1.2dcf4p22f + \"|\" + -0x1.ef33c8p22f + \"|\" + 0x1.23dfccp23f + \"|\" + -0x1.0e6ec8p23f + \"|\" + -0x1.044d7ep23f + \"|\" + 0x1.739a2p22f + \"|\" + 0x1.2b9cep23f + \"|\" + 0x1.3a6226p23f + \"|\" + 0x1.d0a12cp21f + \"|\" + 0x1.37c3f4p23f + \"|\" + 0x1.414b76p21f + \"|\" + 0x1.4bd6a8p22f + \"|\" + 0x1.3935bcp23f + \"|\" + -0x1.3a078cp22f + \"|\" + -0x1.3322d6p21f + \"|\" + -0x1.0d7126p22f + \"|\" + -0x1.3c7816p23f + \"|\" + 0x1.8727acp22f + \"|\" + -0x1.7d8f86p21f + \"|\" + 0x1.5f3facp22f + \"|\" + 0x1.0ab58cp23f + \"|\" + 0x1.64e924p21f + \"|\" + 0x1.db1a84p22f + \"|\" + 0x1.06beb6p23f + \"|\" + 0x1.1a9694p23f + \"|\" + 0x1.a03582p22f + \"|\" + 0x1.b56bdp22f + \"|\" + 0x1.0faf48p23f + \"|\" + -0x1.e63e18p21f + \"|\" + -0x1.30e97cp22f + \"|\" + -0x1.baa0d8p21f + \"|\" + 0x1.b80392p21f + \"|\" + -0x1.05bd5ep23f + \"|\" + -0x1.1798dcp23f + \"|\" + 0x1.51d87ep22f + \"|\" + -0x1.66cbdep21f + \"|\" + 0x1.8c4c68p22f + \"|\" + -0x1.ed04a8p21f + \"|\" + 0x1.3418aep22f + \"|\" + -0x1.07b6e4p22f + \"|\" + 0x1.2fa20ep23f + \"|\" + -0x1.17151p22f + \"|\" + 0x1.3bb92ep23f + \"|\" + -0x1.98a694p21f + \"|\" + 0x1.3d50f4p23f + \"|\" + -0x1.381962p23f + \"|\" + 0x1.fcd6p22f + \"|\" + 0x1.63b27cp22f + \"|\" + 0x1.2e2f94p23f + \"|\" + 0x1.d37dp22f + \"|\" + -0x1.2267b6p23f + \"|\" + 0x1.96520cp22f + \"|\" + -0x1.30a71p22f + \"|\" + -0x1.b0e98p22f + \"|\" + -0x1.034bc2p23f + \"|\" + 0x1.cb0e32p21f + \"|\" + 0x1.c7bacp22f + \"|\" + -0x1.644aa8p21f + \"|\" + -0x1.b92cf4p22f + \"|\" + -0x1.cfff2p22f + \"|\" + 0x1.77f82ap21f + \"|\" + 0x1.d71ea4p21f + \"|\" + -0x1.470fe8p22f + \"|\" + 0x1.456284p22f + \"|\" + 0x1.15c9dcp23f + \"|\" + 0x1.3bb5d6p23f + \"|\" + -0x1.4c667cp21f + \"|\" + 0x1.e568f4p22f + \"|\" + -0x1.d67752p22f + \"|\" + -0x1.1defp23f + \"|\" + -0x1.324068p23f + \"|\" + -0x1.2e8d72p21f + \"|\" + -0x1.8bfa82p21f + \"|\" + -0x1.260c3ep23f + \"|\" + 0x1.fe738ep22f + \"|\" + -0x1.2d944p23f + \"|\" + 0x1.6656fep21f + \"|\" + -0x1.078a6ep22f + \"|\" + 0x1.394674p22f + \"|\" + 0x1.3af98p22f + \"|\" + -0x1.d9084p22f + \"|\" + -0x1.8a536ep21f + \"|\" + -0x1.058c38p22f + \"|\" + -0x1.1a3744p23f + \"|\" + -0x1.89c642p21f + \"|\" + -0x1.abbeb2p22f + \"|\" + 0x1.045e56p21f + \"|\" + 0x1.2d8d7p21f + \"|\" + 0x1.c8abe4p21f + \"|\" + -0x1.38db0ap22f + \"|\" + 0x1.16bd86p21f + \"|\" + -0x1.26b0e4p23f + \"|\" + -0x1.3c1d54p22f + \"|\" + 0x1.055fa4p22f + \"|\" + 0x1.654b18p22f + \"|\" + -0x1.17b134p22f + \"|\" + -0x1.e86178p22f + \"|\" + 0x1.3353e6p23f + \"|\" + 0x1.30446p22f + \"|\" + -0x1.e1a994p22f + \"|\" + -0x1.158bbp23f + \"|\" + -0x1.5a3436p21f + \"|\" + 0x1.2b6054p22f + \"|\" + -0x1.d05c6ep21f + \"|\" + -0x1.0e265cp23f + \"|\" + 0x1.75052cp21f + \"|\" + 0x1.b4ac38p22f + \"|\" + -0x1.a5813p22f + \"|\" + 0x1.0f77c4p23f + \"|\" + -0x1.3d59d8p23f + \"|\" + -0x1.31574cp23f + \"|\" + 0x1.6a0f02p21f + \"|\" + -0x1.3bbe22p23f + \"|\" + 0x1.25fe3cp22f + \"|\" + 0x1.16202ap21f + \"|\" + 0x1.f62fb4p22f + \"|\" + -0x1.1ada76p21f + \"|\" + -0x1.06cda6p23f + \"|\" + 0x1.5c5f5cp21f + \"|\" + 0x1.5d006cp21f + \"|\" + 0x1.0c6734p23f + \"|\" + 0x1.aca4d2p22f + \"|\" + -0x1.23d584p23f + \"|\" + 0x1.b540a4p22f + \"|\" + 0x1.6ef3f6p21f + \"|\" + 0x1.b3353ap22f + \"|\" + -0x1.c0ff8p22f + \"|\" + 0x1.ba5824p22f + \"|\" + -0x1.edb944p22f + \"|\" + 0x1.299beap23f + \"|\" + -0x1.1dde3cp22f + \"|\" + 0x1.302c9p23f + \"|\" + 0x1.21af58p21f + \"|\" + -0x1.0ddedp22f + \"|\" + -0x1.390c48p23f + \"|\"; } }", "-9634570.0|7820835.0|9611882.0|-5578597.0|7210923.5|8069068.0|-6057534.0|-5694728.0|-8807600.0|-4544882.0|7147753.0|7689964.5|-1.0341206E7|9246178.0|3852098.0|1.0115789E7|-7716522.0|2962738.2|-5046310.0|7631797.0|-6231165.0|1.0451236E7|8581647.0|-9124261.0|5638281.0|-2397681.8|-8188474.5|5047938.0|-3624560.2|-3605360.5|-2575581.5|-1.0153522E7|-4148432.0|5170242.0|7677646.5|8460616.0|1.041799E7|-3887377.2|6479763.0|-9228359.0|7091941.5|4969449.0|-7280461.5|-5837574.0|7804994.5|-2950130.2|8619727.0|-2529972.2|-1.0464185E7|-6560715.0|-9756809.0|-5946909.0|7293041.0|4470035.0|3315676.2|7208697.5|9786371.0|8890790.0|6443202.5|4795444.0|-1.0252382E7|-8001354.5|-9600146.0|5709846.0|7839551.0|1.0142877E7|7727388.5|3625640.2|-6563322.5|-7392840.5|5137945.5|-3596121.5|6776377.5|8761722.0|-9748854.0|8149635.0|-4200357.0|-4758762.0|-1.0212764E7|8848950.0|7271511.5|-6065090.0|-8707496.0|2735859.0|-3710306.8|3780044.2|-2906581.2|9533483.0|-4447864.0|4400790.0|-1.0363706E7|8418644.0|5056310.0|-4053290.8|-2654358.8|6993830.0|8433285.0|7006284.0|-9092707.0|-4946356.5|5562280.0|3533577.5|-8624937.0|4401400.0|8456882.0|3060707.5|-2385299.8|-8076021.0|3242348.5|4328609.5|4887706.0|8494666.0|-4759380.0|6492979.0|2918987.0|6193504.0|7978812.0|-8197143.0|8304884.5|5298078.0|5681768.0|7271648.5|4859499.5|6458061.0|8985810.0|-7249275.5|-9956447.0|-5030370.0|-8251341.0|2847017.2|4224226.5|-6109005.0|2422787.0|5763086.0|-7368991.0|4939761.5|4807953.0|6236268.0|3572937.2|-8995170.0|2642203.5|8114898.0|-1.0419074E7|5793974.0|2483188.2|7073400.0|-2635236.5|9280701.0|6406466.0|-2724704.5|2257600.5|-6407498.0|7324309.0|7574957.0|3526027.5|-2504318.0|8883745.0|-2597382.2|4021677.0|4602396.0|2818107.2|5426387.0|8385280.0|-5075460.5|5843359.0|-1.0110513E7|7707239.0|7775782.0|9299406.0|5710553.5|-9601567.0|1.0149186E7|-3478737.5|3083799.8|6266843.0|2450202.8|2291962.2|8872754.0|-9520014.0|7124886.0|-9813265.0|2997426.5|2828358.5|-9859511.0|2185460.0|3382815.2|6699319.0|6227513.5|9407025.0|9672954.0|5358474.0|-8797434.0|3146731.0|5001129.0|-1.0079818E7|-9179425.0|9303268.0|9314674.0|-5140596.0|-4972419.5|-1.0103838E7|-3553394.5|-4315528.5|-9913212.0|-2956361.8|-8799984.0|6814707.0|-5699042.5|8938399.0|-7510849.5|-9765133.0|9734826.0|-2683298.8|-7696828.5|-5670175.0|7350525.0|-1.0225078E7|-8499811.0|-2928248.5|8089279.0|-7516457.0|-7451621.0|6759750.0|-3586929.8|5235957.0|6246349.0|5792382.0|8273819.0|-9502489.0|4107246.2|3627718.8|-3441936.8|-4383984.0|6273792.0|1.0082018E7|-5427566.0|-8298453.0|3979965.2|-3438048.2|9234254.0|-9356951.0|-8716229.0|7470547.0|-3892197.5|-4678214.5|-4739024.0|3794543.2|-4351432.0|-8851015.0|-2293923.2|-9670081.0|7040708.0|2782024.0|-8335031.5|-7596418.0|5352906.0|3246700.0|-5423137.0|5793921.5|-4009751.8|9236826.0|7450857.0|-9614819.0|7337953.0|8102380.0|-4944848.0|-8113394.0|9564134.0|-8861540.0|-8529599.0|6088328.0|9817712.0|1.0301715E7|3806245.5|1.021593E7|2632046.8|5436842.0|1.0263262E7|-5145059.0|-2516058.8|-4414537.5|-1.0370059E7|6408683.0|-3125744.8|5754859.0|8739526.0|2923812.5|7784097.0|8609627.0|9259850.0|6819168.5|7166708.0|8902564.0|-3983299.0|-4995679.0|-3626011.0|3604594.2|-8576687.0|-9161838.0|5535263.5|-2939259.8|6492954.0|-4038805.0|5047851.5|-4320697.0|9949447.0|-4572484.0|1.0345623E7|-3347666.5|1.0397818E7|-1.0226865E7|8336768.0|5827743.0|9902026.0|7659328.0|-9515995.0|6657155.0|-4991428.0|-7092832.0|-8496609.0|3760582.2|7466672.0|-2918741.0|-7228221.0|-7602120.0|3079941.2|3859412.5|-5358586.0|5331105.0|9102574.0|1.0345195E7|-2723023.5|7952957.0|-7708116.5|-9369472.0|-1.0035252E7|-2478510.2|-3243856.2|-9635359.0|8363235.5|-9882144.0|2935519.8|-4317851.5|5132701.0|5160544.0|-7750160.0|-3230317.8|-4285198.0|-9247650.0|-3225800.2|-7008172.5|2132938.8|2470318.0|3741052.5|-5125826.5|2283440.8|-9656434.0|-5179221.0|4282345.0|5853894.0|-4582477.0|-8001630.0|1.0070515E7|4985112.0|-7891557.0|-9094616.0|-2836102.8|4904981.0|-3804045.8|-8852270.0|3055781.5|7154446.0|-6905932.0|8895458.0|-1.0398956E7|-1.0005414E7|2965984.2|-1.0346257E7|4816783.0|2278405.2|8227821.0|-2317134.8|-8611539.0|2853867.5|2859021.5|8795034.0|7022900.5|-9562818.0|7163945.0|3006078.8|7130446.5|-7356384.0|7247369.0|-8089169.0|9752053.0|-4683663.0|9967176.0|2373099.0|-4421556.0|-1.0257956E7|"],
    ["Float.toString and Double.toString of constants, chunk 4800", "public class T { public static String run() { return \"\" + 0x1.c470242eb5168p54 + \"|\" + 0x1.4c37b11ab1258p53 + \"|\" + 0x1.4e6630fc4fd04p54 + \"|\" + 0x1.d5c36be24785fp54 + \"|\" + 0x1.3f77c8af1d2f3p54 + \"|\" + 0x1.b555c8e85fbe8p49 + \"|\" + 0x1.9debf924a98f4p53 + \"|\" + 0x1.134b516aced2bp53 + \"|\" + 0x1.8e4e77d68e068p54 + \"|\" + 0x1.c656606f5b283p52 + \"|\" + 0x1.aeba4ea16173ap54 + \"|\" + 0x1.c60e615b8d44p53 + \"|\" + 0x1.279b14a135b2cp51 + \"|\" + 0x1.1801ad1ab1fa3p54 + \"|\" + 0x1.b80d0551287bp52 + \"|\" + 0x1.dab2341f89c49p53 + \"|\" + 0x1.0beabc7b9c267p54 + \"|\" + 0x1.8fe259c14678ep51 + \"|\" + 0x1.e21e00cb2b296p53 + \"|\" + 0x1.84e0feda7f2d8p54 + \"|\" + 0x1.d5bc8477fdabcp53 + \"|\" + 0x1.1e9e0a2c70f66p54 + \"|\" + 0x1.ae1cdbd20fb34p54 + \"|\" + 0x1.17ba18e5b2ae9p54 + \"|\" + 0x1.28d87691f17aap54 + \"|\" + 0x1.2956d7b07736ap49 + \"|\" + 0x1.56895d1b250f2p54 + \"|\" + 0x1.c63e4504222a8p53 + \"|\" + 0x1.cf64cdce6761fp54 + \"|\" + 0x1.6b67ee9e63e32p54 + \"|\" + 0x1.eaabd6f37509cp54 + \"|\" + 0x1.649d37e0641b8p50 + \"|\" + 0x1.e9497fb88cd3ap54 + \"|\" + 0x1.963074c8bb9f1p54 + \"|\" + 0x1.3c446781cc468p54 + \"|\" + 0x1.b21d52cf9e05dp54 + \"|\" + 0x1.99e470321f55ap53 + \"|\" + 0x1.7beed65081aecp54 + \"|\" + 0x1.cbf28700edd9p47 + \"|\" + 0x1.dca2e948feefcp53 + \"|\" + 0x1.c8fabb5b6ec09p53 + \"|\" + 0x1.4b33bded51fdcp51 + \"|\" + 0x1.a25dad4036602p54 + \"|\" + 0x1.1cda39f188866p53 + \"|\" + 0x1.10604f311cc22p53 + \"|\" + 0x1.120d45d86a71cp53 + \"|\" + 0x1.3fe1ced885926p54 + \"|\" + 0x1.9c3a7ab8e0214p52 + \"|\" + 0x1.126039621746ep54 + \"|\" + 0x1.822fad4f483eep54 + \"|\" + 0x1.4db485e1424aap54 + \"|\" + 0x1.7692de5d51798p53 + \"|\" + 0x1.dc23fd6acbd67p54 + \"|\" + 0x1.c7d6cee6bc9cap54 + \"|\" + 0x1.ee6e8271d1369p54 + \"|\" + 0x1.c6c106773f925p54 + \"|\" + 0x1.eed575e6ee114p54 + \"|\" + 0x1.c3b1c176a71f6p54 + \"|\" + 0x1.d2f7f1ddc2p54 + \"|\" + 0x1.482143b52cba4p54 + \"|\" + 0x1.3e25bc5359a8bp54 + \"|\" + 0x1.2647c078204f7p54 + \"|\" + 0x1.21bd84d220ff8p53 + \"|\" + 0x1.15252e6391e1p54 + \"|\" + 0x1.7f53ceea64712p53 + \"|\" + 0x1.02a402d3d9853p53 + \"|\" + 0x1.407c664b23b6ap52 + \"|\" + 0x1.a815af5f27f47p52 + \"|\" + 0x1.f5ec8fc80560ap54 + \"|\" + 0x1.c93a3ca6c60e9p54 + \"|\" + 0x1.0acf74af83302p54 + \"|\" + 0x1.acd082c95702ap53 + \"|\" + 0x1.2a6a9e06e6ddcp48 + \"|\" + 0x1.1cc25eb8d3a46p54 + \"|\" + 0x1.ffd0d88485dd3p53 + \"|\" + 0x1.3915eb9b7aca8p52 + \"|\" + 0x1.586cf2de74131p54 + \"|\" + 0x1.4774fa3a7e19p54 + \"|\" + 0x1.ee5e919bd4681p54 + \"|\" + 0x1.42210de707471p54 + \"|\" + 0x1.87ab34eca657ep53 + \"|\" + 0x1.e75491602c896p51 + \"|\" + 0x1.297b5f1d61c3ep54 + \"|\" + 0x1.d407d13371129p54 + \"|\" + 0x1.d6c47754c58e5p54 + \"|\" + 0x1.0168a98a67616p53 + \"|\" + 0x1.1aa165e5f43c2p53 + \"|\" + 0x1.ba5a20edc5dc6p54 + \"|\" + 0x1.7e3469213ea04p54 + \"|\" + 0x1.c2b2bdb7d222fp53 + \"|\" + 0x1.a64661e39bb68p51 + \"|\" + 0x1.cca31ca2841a1p52 + \"|\" + 0x1.89de59223c425p53 + \"|\" + 0x1.04c81fa5245fp54 + \"|\" + 0x1.e96685b2c6cdcp53 + \"|\" + 0x1.6e7201fd4def7p53 + \"|\" + 0x1.243b5559d9727p54 + \"|\" + 0x1.8269f5282c47p54 + \"|\" + 0x1.c58be32fd123ap53 + \"|\" + 0x1.1f2cf8291cb5bp54 + \"|\" + 0x1.f41535543436p51 + \"|\" + 0x1.0cae63f2afe6fp52 + \"|\" + 0x1.67574ae748b98p54 + \"|\" + 0x1.f13a247d49538p52 + \"|\" + 0x1.5b4a822434fbfp54 + \"|\" + 0x1.9592eb6ef4efp53 + \"|\" + 0x1.9e3c20356b36p53 + \"|\" + 0x1.6c956d3fda8d7p51 + \"|\" + 0x1.04554aa5a407ap53 + \"|\" + 0x1.801be5a26f16p51 + \"|\" + 0x1.4a00e3142ddb8p54 + \"|\" + 0x1.bd1c63ecb50c2p54 + \"|\" + 0x1.a071db4c23ee7p53 + \"|\" + 0x1.c38894785c011p54 + \"|\" + 0x1.dddaaa333ef36p52 + \"|\" + 0x1.7a7350dafffc3p51 + \"|\" + 0x1.7f235ae92b40ep54 + \"|\" + 0x1.afee3780ae7fep54 + \"|\" + 0x1.c2a740c011a17p54 + \"|\" + 0x1.adb74cfbdcc88p53 + \"|\" + 0x1.6b6041c071aaep51 + \"|\" + 0x1.90cab73e85e87p53 + \"|\" + 0x1.0ae264a749096p54 + \"|\" + 0x1.45be940835399p54 + \"|\" + 0x1.136a9bbc476cp51 + \"|\" + 0x1.f09239d9aa667p54 + \"|\" + 0x1.1542cb6cc85eep53 + \"|\" + 0x1.d8422de7b6ed2p52 + \"|\" + 0x1.2aedd6a733a4bp53 + \"|\" + 0x1.46790eb0390fap54 + \"|\" + 0x1.3a9e82088543p54 + \"|\" + 0x1.c3e240f32f85dp54 + \"|\" + 0x1.33f6fbb09bb8dp54 + \"|\" + 0x1.b0acd607466b8p53 + \"|\" + 0x1.a21b6f25a8e58p54 + \"|\" + 0x1.5ef74e0d79a19p54 + \"|\" + 0x1.3dbd30a04fb4cp54 + \"|\" + 0x1.1fb16b6432c96p51 + \"|\" + 0x1.2bb7053624982p54 + \"|\" + 0x1.e51f207014dd1p54 + \"|\" + 0x1.4677c7e5c7ab4p54 + \"|\" + 0x1.ec30bc0a749e2p54 + \"|\" + 0x1.6361095d4b494p53 + \"|\" + 0x1.40ac49d9bd87ap53 + \"|\" + 0x1.de2ad1cacb48ap53 + \"|\" + 0x1.bc2296e5fa112p54 + \"|\" + 0x1.7fad6e99963cp54 + \"|\" + 0x1.0b628715049e9p54 + \"|\" + 0x1.7ce3ec65adb46p52 + \"|\" + 0x1.bbdb6b013a3bbp52 + \"|\" + 0x1.eb0ace965b2f5p53 + \"|\" + 0x1.b8c05d54fbbf8p54 + \"|\" + 0x1.cce73317b0c3ap54 + \"|\" + 0x1.2e7398e484752p53 + \"|\" + 0x1.85f0dc7e4a52ap51 + \"|\" + 0x1.4ee999842a6c6p54 + \"|\" + 0x1.1b101bea310ccp53 + \"|\" + 0x1.121d04bfec087p54 + \"|\" + 0x1.177f40d5e4582p53 + \"|\" + 0x1.26d6960ac57ep54 + \"|\" + 0x1.cdc0f35433b95p54 + \"|\" + 0x1.726354b0f0756p54 + \"|\" + 0x1.b4e0455226e1p54 + \"|\" + 0x1.93e4bb372661ap51 + \"|\" + 0x1.581d6b92e0482p53 + \"|\" + 0x1.544efa6b488d4p54 + \"|\" + 0x1.eeb550dc51674p54 + \"|\" + 0x1.7d901a5ab6326p54 + \"|\" + 0x1.95c253bca8a7cp53 + \"|\" + 0x1.c8693e886d662p54 + \"|\" + 0x1.811ca006e4dbap54 + \"|\" + 0x1.0769466bf6e9p54 + \"|\" + 0x1.f8cc8b8a186dcp54 + \"|\" + 0x1.3d9e23dc215fp53 + \"|\" + 0x1.06c67f67550f2p52 + \"|\" + 0x1.66195d18df958p54 + \"|\" + 0x1.f6af6a21aef4dp54 + \"|\" + 0x1.d85ac4252e67cp54 + \"|\" + 0x1.3aad3375aa3afp53 + \"|\" + 0x1.ea10faa1b6a25p53 + \"|\" + 0x1.2ee52d7aef95dp50 + \"|\" + 0x1.57076a3994b57p54 + \"|\" + 0x1.cb53940a0885cp53 + \"|\" + 0x1.f95393a28f7dap54 + \"|\" + 0x1.e4a0f1b2068f2p54 + \"|\" + 0x1.1e3870181e11p51 + \"|\" + 0x1.7f24396319d54p54 + \"|\" + 0x1.b01acecebc0d6p54 + \"|\" + 0x1.403ee0fbbd672p54 + \"|\" + 0x1.b8e4f82bfb478p52 + \"|\" + 0x1.137da0d87fbb5p53 + \"|\" + 0x1.1702e1b738d69p53 + \"|\" + 0x1.784df4a088492p50 + \"|\" + 0x1.15782bb89045cp53 + \"|\" + 0x1.d8d09de19ba75p54 + \"|\" + 0x1.6d90a967e5d7fp53 + \"|\" + 0x1.3cdb47cb0b666p53 + \"|\" + 0x1.f6d95b87e3b04p52 + \"|\" + 0x1.99e7c777ba031p54 + \"|\" + 0x1.652d0033862a2p54 + \"|\" + 0x1.45b409cd842e4p54 + \"|\" + 0x1.106b53743927cp53 + \"|\" + 0x1.70251cf9c329ep54 + \"|\" + 0x1.5e8f9acd435dp54 + \"|\" + 0x1.16e6c92bfc486p54 + \"|\" + 0x1.9485005e439acp51 + \"|\" + 0x1.8ca0c609074d8p54 + \"|\" + 0x1.f4d2a09d9d1f7p54 + \"|\" + 0x1.6903ba5a72e3p51 + \"|\" + 0x1.3c511dd35d55cp53 + \"|\" + 0x1.9c5409672e7cep52 + \"|\" + 0x1.4f7d4fd1edd87p51 + \"|\" + 0x1.1cf20a1eecbf8p53 + \"|\" + 0x1.6057b3366274bp53 + \"|\" + 0x1.efa745f801c96p50 + \"|\" + 0x1.8aba3f2ab2c7ap53 + \"|\" + 0x1.ebc073f45198cp54 + \"|\" + 0x1.79ab8a05925e3p53 + \"|\" + 0x1.a6e7ee96095a5p54 + \"|\" + 0x1.b41933146a5c4p54 + \"|\" + 0x1.b909f2f4e772bp53 + \"|\" + 0x1.a59d6b6a2ad5dp54 + \"|\" + 0x1.0ce63b257f3f7p54 + \"|\" + 0x1.f5fef422f1433p54 + \"|\" + 0x1.6d45249111e4dp52 + \"|\" + 0x1.7647a38687c21p52 + \"|\" + 0x1.54fed62cb2b93p54 + \"|\" + 0x1.0972da08f948ap54 + \"|\" + 0x1.97f23cf67b3a8p54 + \"|\" + 0x1.64658199e7b23p50 + \"|\" + 0x1.086c49ae656acp52 + \"|\" + 0x1.07499ce153fa1p50 + \"|\" + 0x1.d3db28be4f981p53 + \"|\" + 0x1.25acb7b2fa0c7p54 + \"|\" + 0x1.5ecfa0841f21ep54 + \"|\" + 0x1.f0f2831b07c0ap52 + \"|\" + 0x1.754c038084f95p53 + \"|\" + 0x1.2a4d4063f7691p52 + \"|\" + 0x1.de6ef0ab24b69p54 + \"|\" + 0x1.d678175afc656p53 + \"|\" + 0x1.a6e67ca60dd96p53 + \"|\" + 0x1.95258ef1c2e07p51 + \"|\" + 0x1.413366e903ecep54 + \"|\" + 0x1.da3ce48cb97cep53 + \"|\" + 0x1.fadd72cd2367p52 + \"|\" + 0x1.024ee4938defbp54 + \"|\" + 0x1.6e01b391ab433p53 + \"|\" + 0x1.8b9abec36152cp53 + \"|\" + 0x1.e8d4473df42aep52 + \"|\" + 0x1.5aa5bc3a5090ep53 + \"|\" + 0x1.ad1a9c9fdd54ap51 + \"|\" + 0x1.7edcd880ee64bp50 + \"|\" + 0x1.563a58bd5e02ep53 + \"|\" + 0x1.d671da8bbb498p54 + \"|\" + 0x1.3c0f8e0cd012ep54 + \"|\" + 0x1.fac10013fe2dap53 + \"|\" + 0x1.cfe7e5ac7560ep53 + \"|\" + 0x1.ee3aac7279c02p54 + \"|\" + 0x1.e680209f98adep54 + \"|\" + 0x1.7aed212e3e84p53 + \"|\" + 0x1.90233fd2c9479p53 + \"|\" + 0x1.79bb3b836f792p53 + \"|\" + 0x1.d9d8d9255bb8ep54 + \"|\" + 0x1.994c09586af99p54 + \"|\" + 0x1.d4ddac197aa22p51 + \"|\" + 0x1.66a7e47c062ap52 + \"|\" + 0x1.b20037126849ap54 + \"|\" + 0x1.7b92e381f9a4cp54 + \"|\" + 0x1.65e75e32c63cap54 + \"|\" + 0x1.a9d9a77bf80a2p53 + \"|\" + 0x1.095d813064202p54 + \"|\" + 0x1.7e89427b8b8f4p54 + \"|\" + 0x1.eabf952813418p54 + \"|\" + 0x1.36a97db05da4ap51 + \"|\" + 0x1.59e06ddaa0acp54 + \"|\" + 0x1.9abc86c888fp53 + \"|\" + 0x1.87189968eb18ep53 + \"|\" + 0x1.08460ed6124eap54 + \"|\" + 0x1.519756c06c77cp52 + \"|\" + 0x1.69a4e4cc5ccd9p52 + \"|\" + 0x1.d1492cdf5a903p52 + \"|\" + 0x1.03371c15a8a75p53 + \"|\" + 0x1.c47368cdb7c3dp54 + \"|\" + 0x1.73eb566ec080cp48 + \"|\" + 0x1.68ebed352f946p53 + \"|\" + 0x1.9fdca12449204p54 + \"|\" + 0x1.1d45bd18e0578p53 + \"|\" + 0x1.4506fcc613043p54 + \"|\" + 0x1.e92b8c99e607p53 + \"|\" + 0x1.e31f873c6d596p54 + \"|\" + 0x1.2a2b97aad61c2p54 + \"|\" + 0x1.f86e9903d3088p50 + \"|\" + 0x1.506727656a34bp53 + \"|\" + 0x1.63171f13314f5p53 + \"|\" + 0x1.d120ac566f782p52 + \"|\" + 0x1.bc82f8ff02ea8p54 + \"|\" + 0x1.957d024f89f2p53 + \"|\" + 0x1.9df46b3fab581p50 + \"|\" + 0x1.b13bd515fd19ep54 + \"|\" + 0x1.f518f6331444ap54 + \"|\" + 0x1.2861af733556dp54 + \"|\" + 0x1.f9b52590f7054p51 + \"|\" + 0x1.bcfa4107bb239p54 + \"|\" + 0x1.ea937132baa03p54 + \"|\" + 0x1.334679bbec6c8p54 + \"|\" + 0x1.4679531d40816p54 + \"|\" + 0x1.ed54b39990fc2p49 + \"|\" + 0x1.dda79282ea3acp54 + \"|\" + 0x1.0edbfff9ad1a8p48 + \"|\" + 0x1.3769040864e2p48 + \"|\" + 0x1.806dab846278fp54 + \"|\" + 0x1.26761b3da6d0fp54 + \"|\" + 0x1.306bc8153a24ep54 + \"|\" + 0x1.0ec951710171p54 + \"|\" + 0x1.50b416b517dcbp54 + \"|\" + 0x1.841fd36ec096dp53 + \"|\" + 0x1.b3857d1d1b51p54 + \"|\" + 0x1.1e367375fe9e1p52 + \"|\" + 0x1.8892aa152dbcp54 + \"|\" + 0x1.573b6a162fc8ap52 + \"|\" + 0x1.b9adaaefd3ef6p53 + \"|\" + 0x1.d6239fbe7915ep52 + \"|\" + 0x1.57d63dbef026ap54 + \"|\" + 0x1.0ef8bc411ec1cp53 + \"|\" + 0x1.3d0e873ebb371p54 + \"|\" + 0x1.ee71747f97136p52 + \"|\" + 0x1.b752ff573b96ep53 + \"|\" + 0x1.2f7f9af6ceedp54 + \"|\" + 0x1.ff90cd03458ep52 + \"|\" + 0x1.2120c11ec97d8p54 + \"|\" + 0x1.146456fb6c0ap54 + \"|\" + 0x1.24a5740a0bddp54 + \"|\" + 0x1.f816e7528e277p50 + \"|\" + 0x1.34681283d308bp52 + \"|\" + 0x1.9c6d8684467a4p52 + \"|\" + 0x1.74054c0662374p54 + \"|\" + 0x1.658e11fcc2e18p54 + \"|\" + 0x1.a356bb2bd3fc6p52 + \"|\" + 0x1.c07c849d4bbd8p54 + \"|\" + 0x1.bf1bb9a089181p53 + \"|\" + 0x1.5dc5098706d1dp54 + \"|\" + 0x1.79e4b7f2d2d9fp54 + \"|\" + 0x1.427406b955014p54 + \"|\" + 0x1.ef65fbb06877p54 + \"|\" + 0x1.2ce2b0c15d74bp53 + \"|\" + 0x1.3bfded0a61f75p54 + \"|\" + 0x1.bebc2db89b708p54 + \"|\" + 0x1.0a05a1d4431ffp54 + \"|\" + 0x1.e2a58cdacd31ap54 + \"|\" + 0x1.014a736d5b232p54 + \"|\" + 0x1.00afac3237402p53 + \"|\" + 0x1.127822ef08991p53 + \"|\" + 0x1.6ea5a4802aa4ap50 + \"|\" + 0x1.e36a853e6dab6p54 + \"|\" + 0x1.e78efd4aab07ep54 + \"|\" + 0x1.1bc06f7af3102p54 + \"|\" + 0x1.e40722f75e58cp53 + \"|\" + 0x1.c693f8e12526bp52 + \"|\" + 0x1.e3a56cb3971fep53 + \"|\" + 0x1.8fd552db46beap53 + \"|\" + 0x1.3b14bee1c87f7p52 + \"|\" + 0x1.b9b0d10dd8772p54 + \"|\" + 0x1.3b748138169c6p54 + \"|\" + 0x1.052c00d888e9bp52 + \"|\" + 0x1.5044bc288feb2p54 + \"|\" + 0x1.21b7fa76b405ap53 + \"|\" + 0x1.9edb7c6d36ff1p54 + \"|\" + 0x1.f90e1e49b2926p53 + \"|\" + 0x1.4afb57b352c48p53 + \"|\" + 0x1.43801d6656b5ep54 + \"|\" + 0x1.0658694f2fa7cp54 + \"|\" + 0x1.5faba7826d1fcp54 + \"|\" + 0x1.2b420439b7d44p54 + \"|\" + 0x1.4139262c63387p54 + \"|\" + 0x1.59feaf144e34p48 + \"|\" + 0x1.cd8358b7957c5p54 + \"|\" + 0x1.cc57a023b3559p51 + \"|\" + 0x1.1b5edb017ba06p53 + \"|\" + 0x1.0d32cc93b697p53 + \"|\" + 0x1.24f9fcdc371a6p54 + \"|\" + 0x1.a26f9abc9b12ap54 + \"|\" + 0x1.587a9282e168cp54 + \"|\" + 0x1.6eedb00987aa7p54 + \"|\" + 0x1.a98873497002cp48 + \"|\" + 0x1.e3b2b6afaabc9p54 + \"|\" + 0x1.8cbd775e48ae4p52 + \"|\" + 0x1.20daa8c0ee9e1p54 + \"|\" + 0x1.06b9a6cead67fp54 + \"|\" + 0x1.0e7a715e52f22p54 + \"|\" + 0x1.1c79940311a78p51 + \"|\" + 0x1.b5562d1c68274p53 + \"|\" + 0x1.755b66940d5ffp54 + \"|\" + 0x1.71e0028162094p54 + \"|\" + 0x1.93184e673a6f8p53 + \"|\" + 0x1.103c003a366ap54 + \"|\" + 0x1.074445e8a264fp54 + \"|\" + 0x1.b62ec2eed83ap53 + \"|\" + 0x1.85e960338e9cp54 + \"|\" + 0x1.199592de998f6p54 + \"|\" + 0x1.28ea7ebb3fa9bp54 + \"|\"; } }", "3.183749754449245E16|1.1688865758061744E16|2.353125069972789E16|3.3056658050638204E16|2.2480555346447308E16|9.61710048460669E14|1.4563577584497128E16|9.686053956475478E15|2.802832933463696E16|7.992788225733251E15|3.030977171582897E16|1.597568134215488E16|2.600175969873302E15|1.97037091169563E16|7.741456640018352E15|1.6701884487252114E16|1.8852978507581852E16|3.517418463441863E15|1.696299094149662E16|2.7364919038954336E16|1.6527380151514488E16|2.016890246792745E16|3.026649260831048E16|1.9684033649486756E16|2.088864921815415E16|6.538558786064452E14|2.410386875385543E16|1.5982263196206416E16|3.2608437327747196E16|2.557242277579796E16|3.4527919571026544E16|1.568405547225198E15|3.4430519129355496E16|2.8583029671651268E16|2.225532599763395E16|3.0548095350047092E16|1.442180450038034E16|2.6735405103606704E16|2.528587421099325E14|1.6770151468752376E16|1.607853399748405E16|2.913284628582382E15|2.943988473827124E16|1.0022354473259212E16|9.5833858634937E15|9.642342156684856E15|2.2509699020711064E16|7.251999322931732E15|1.930748579845369E16|2.717544060407391E16|2.3482413586879144E16|1.317914062947512E16|3.3505415059928476E16|3.2076824631519016E16|3.4792536257351076E16|3.2000468235314324E16|3.482083521432891E16|3.178516474349359E16|3.2859989331705856E16|2.309009176180699E16|2.2387633344113196E16|2.07081337819023E16|1.019433080351128E16|1.9502362429519936E16|1.3487133030125092E16|9.100109505310886E15|5.638048208534378E15|7.460577067827015E15|3.5319766403078184E16|3.2174524131804068E16|1.87751109682002E16|1.5087568771801172E16|3.2811238286306975E14|2.003815136735465E16|1.8007917681752998E16|5.507860586278056E15|2.4236795589625028E16|2.304273386409325E16|3.478815449318042E16|2.2667821523784132E16|1.3780619961355004E16|4.286603031831627E15|2.09334291320302E16|3.293472104829866E16|3.3127313964098452E16|9.056768299428908E15|9.944175306770308E15|3.1127759295182616E16|2.689526680935835E16|1.5857533427795038E16|3.714369575509428E15|8.103614541742497E15|1.3858017531889738E16|1.835088304623405E16|1.7219248503445944E16|1.2893149293297134E16|2.0563982741298332E16|2.7191460668051904E16|1.595774654074994E16|2.02081906673043E16|4.398775223296432E15|4.726689878441583E15|2.5286373964656224E16|8.7473119887742E15|2.443843493306342E16|1.4269863180541408E16|1.457459367388128E16|3.2069121243106355E15|9.15965912996274E15|3.37865825448568E15|2.3221929402660576E16|3.132189503371751E16|1.4652347125104078E16|3.1773846438084676E16|8.406499276877622E15|3.3288853845442255E15|2.696094736153401E16|3.039440927795609E16|3.1711909015480412E16|1.5119288284977424E16|3.196289126993239E15|1.4101609882631438E16|1.878031643405577E16|2.292222760827658E16|2.422588615834464E15|3.494309140277494E16|9.755251252464604E15|8.30805962099477E15|1.0517631155467414E16|2.2973486600176616E16|2.213935600325856E16|3.1798495770567028E16|2.1671094677597748E16|1.522340314800472E16|2.942167611304995E16|2.4697039113578596E16|2.2358896040734E16|2.530574784894539E15|2.1090562761893384E16|3.4137396971124548E16|2.297313571123477E16|3.4634818182260616E16|1.2503788697512232E16|1.1282678216634612E16|1.6824014925818132E16|3.1253230289585224E16|2.6998901653737216E16|1.8815537773619108E16|6.700693475482438E15|7.808416706962363E15|1.727701199587889E16|3.1015124210741216E16|3.2433173978427624E16|1.0641567934090916E16|3.429956116959893E15|2.356737194449999E16|9.959391311045016E15|1.9289012463927836E16|9.833929368177412E15|2.0747395766771584E16|3.2493028896468564E16|2.606373919497353E16|3.0742419545372736E16|3.552684635927309E15|1.2107467481417988E16|2.394708238258261E16|3.481199934834939E16|2.6850102248049816E16|1.4276378808882424E16|3.211707666945473E16|2.7099834917402344E16|1.8535917513718336E16|3.552207198788696E16|1.1175180558937056E16|4.622793399685362E15|2.519898232559344E16|3.5373327168814388E16|3.3238996872829424E16|1.1071697402021726E16|1.7242675903648842E16|1.3321472885223272E15|2.4138517456432476E16|1.6161113699848376E16|3.5559189197873E16|3.4102712165573576E16|2.51762179473012E15|2.696118624363861E16|3.040666636825481E16|2.2535282141125064E16|7.756296518349944E15|9.69296854698993E15|9.816835870890706E15|1.6550047547476845E15|9.762587215530168E15|3.3271391380236756E16|1.286217797079731E16|1.1148399254531276E16|8.846214090865412E15|2.8844527341961412E16|2.5134011393346184E16|2.2919330406665104E16|9.584899980207352E15|2.590589945228761E16|2.466853422005229E16|1.962594880658281E16|3.558191475596502E15|2.791021579821552E16|3.5242268909062108E16|3.175517672150808E15|1.1129410147822264E16|7.253755610458062E15|2.9509968429994915E15|1.0025627333531632E16|1.2396952378166934E16|2.1799067566753655E15|1.3888240160758004E16|3.460395445442309E16|1.3288084438404038E16|2.975936301933122E16|3.0687699255596816E16|1.5517675478117974E16|2.9668512465859956E16|1.8922108866252764E16|3.5324821960937676E16|6.425899365899853E15|6.584400559504417E15|2.3995421976997452E16|1.8679287401828904E16|2.8706664792116896E16|1.5674484221293528E15|4.651778597869228E15|1.1579508909219602E15|1.6461222770242306E16|2.066551828948662E16|2.468613254176985E16|8.74238958478849E15|1.3134218029735722E16|5.247780125636241E15|3.3666754702552484E16|1.6553160095009964E16|1.4879482901019436E16|3.5637081699837475E15|2.260249615328748E16|1.668576140900342E16|8.916863959578224E15|1.8176821906602988E16|1.2877714028849254E16|1.391909498913852E16|8.599574442623662E15|1.219657122408502E16|3.774438281505445E15|1.6838478677753788E15|1.2041074355454044E16|3.310460562878115E16|2.224079885382572E16|1.7829818036897204E16|1.6322235980491804E16|3.477828770610791E16|3.4234429071567736E16|1.3332283495272576E16|1.4078593463822578E16|1.3290241312812836E16|3.334402278260281E16|2.8801717124120164E16|4.124188135380241E15|6.30954008984848E15|3.0540094106112616E16|2.6710130502297904E16|2.518523961262468E16|1.4983272308080964E16|1.8673419568089096E16|2.6918589934265296E16|3.453334648290109E16|2.732612502351141E15|2.433890734729907E16|1.4451503440928256E16|1.37604703828959E16|1.859660584665591E16|5.93896662517542E15|6.362110573792473E15|8.185395077818627E15|9.120326591255786E15|3.1838395859595508E16|4.0892958131827275E14|1.2698799455990412E16|2.9263674997884944E16|1.0037130853878512E16|2.2871762538905868E16|1.7211143311114464E16|3.399676986152303E16|2.0981868366497544E16|2.218515495865378E15|1.1836126384703126E16|1.2493629870713322E16|8.182611795441538E15|3.1279723900353184E16|1.426685180570784E16|1.8205922945058242E15|3.048611282467391E16|3.52616022575066E16|2.085599982160018E16|4.448251130918954E15|3.1312511717263588E16|3.4521213244975116E16|2.162257662699805E16|2.297356007192175E16|1.0848460458644402E15|3.3611952898608816E16|2.978130318902025E14|3.42399155463394E14|2.7051743621193276E16|2.0720875630867516E16|2.142172500345068E16|1.9054898834332736E16|2.3693400448825132E16|1.365591049005129E16|3.064709681871776E16|5.035107054250465E15|2.762486251699789E16|6.038202739784842E15|1.5540176801136108E16|8.27077550352419E15|2.4195369424128424E16|9.533966392743992E15|2.2310885413277124E16|8.698336479113526E15|1.5457346426204892E16|2.135680537144403E16|8.999557706045664E15|2.034557052166947E16|1.9449354580066944E16|2.059315275071264E16|2.2170089225074218E15|5.425545097326731E15|7.255507182315428E15|2.6178628854779344E16|2.516069364798064E16|7.377086070996934E15|3.155942464572195E16|1.5731224833237762E16|2.4612852895691892E16|2.6591886230992508E16|2.2690628682203216E16|3.4860561285651904E16|1.058646772493071E16|2.2235953046781396E16|3.143618604242435E16|1.8719634103519228E16|3.3963240789855336E16|1.810523215775559E16|9.031343518705668E15|9.657029381657378E15|1.6125307409312185E15|3.401738356545404E16|3.430888304717055E16|1.9967250861442056E16|1.7030216936049432E16|7.997021035319915E15|1.7016787504915452E16|1.4067883443804116E16|5.542964233013239E15|3.1081219164085704E16|2.219817900111644E16|4.594584441622171E15|2.366279177496033E16|1.01935693288245E16|2.9192991953240004E16|1.7770048310891084E16|1.1645387050473616E16|2.276432030922687E16|1.846091330538136E16|2.4746613190379504E16|2.105840098803432E16|2.2604075910090268E16|3.80425370619444E14|3.2476095331000084E16|4.0492135810075325E15|9.970214140605452E15|9.471577871012576E15|2.061638940529628E16|2.9444812661245096E16|2.424054041702251E16|2.582029545150326E16|4.6787849154969875E14|3.403722786306026E16|6.979525697374948E15|2.0326302904723332E16|1.84876424953431E16|1.903321776106612E16|2.502267812482364E15|1.5387414571582696E16|2.6272665610442748E16|2.602764194286856E16|1.418264257909912E16|1.91567913349024E16|1.8525746480322876E16|1.541718182061856E16|2.743759133289037E16|1.981473162201596E16|2.0893605783661164E16|"],
    ["boxing caches of each wrapper (JLS 5.1.7)", "public class T { public static String run() { Integer a = 127, b = 127, c = 128, d = 128; Long e = 127L, f = 127L; Short g = 127, h = 127; Byte i = -128, j = -128; Character k = 127, l = 127; Boolean m = true, n = true; return \"\" + (a == b) + (c == d) + (e == f) + (g == h) + (i == j) + (k == l) + (m == n); } }", "truefalsetruetruetruetruetrue"],
    ["for update assigns final", "public class T { static int m() { final int x = 1; for (int i = 0; i < 1; i++, x = 2) { } return x; } public static String run() { return \"\" + m(); } }", /Cannot assign a value to final variable x/],
    ["for update reads unassigned", "public class T { static int m() { int x; for (int i = 0; i < 1; i += x) { } return 0; } public static String run() { return \"\" + m(); } }", /Variable x might not have been initialized/],
    ["for update breaks effectively final", "public class T { static int m() { int x = 0; java.util.function.IntSupplier f = () -> x; for (int i = 0; i < 1; i++, x++) { } return f.getAsInt(); } public static String run() { return \"\" + m(); } }", /Local variable x referenced from a lambda expression must be final or effectively final/],
    ["for update after continue", "public class T { static int m() { int x; int s = 0; for (int i = 0; i < 3; i += x) { x = 1; s += i; if (i == 0) continue; } return s; } public static String run() { return \"\" + m(); } }", "3"],
    ["for update sums", "public class T { static int m() { int s = 0; for (int i = 0; i < 4; s += i, i++) { } return s; } public static String run() { return \"\" + m(); } }", "6"],
    ["break through finally assigns", "public class T { static int m() { int x; while (true) { try { break; } finally { x = 1; } } return x; } public static String run() { return \"\" + m(); } }", "1"],
    ["continue through finally assigns", "public class T { static int m() { int x; do { try { continue; } finally { x = 1; } } while (false); return x; } public static String run() { return \"\" + m(); } }", "1"],
    ["yield through finally assigns", "public class T { static int m() { int x; int y = switch (0) { default -> { try { yield 1; } finally { x = 2; } } }; return x + y; } public static String run() { return \"\" + m(); } }", "3"],
    ["break through conditional finally", "public class T { static boolean c = true; static int m() { int x; while (true) { try { break; } finally { if (c) x = 1; } } return x; } public static String run() { return \"\" + m(); } }", /Variable x might not have been initialized/],
    ["labeled break through two finally", "public class T { static int m() { int a, b; outer: while (true) { try { while (true) { try { break outer; } finally { a = 1; } } } finally { b = 2; } } return a + b; } public static String run() { return \"\" + m(); } }", "3"],
    ["inner break does not run outer finally", "public class T { static int m() { int x; try { while (true) { try { break; } finally { } } return x; } finally { x = 1; } } public static String run() { return \"\" + m(); } }", /Variable x might not have been initialized/],
    ["final assigned in finally of break", "public class T { static int m() { final int x; while (true) { try { break; } finally { x = 1; } } return x; } public static String run() { return \"\" + m(); } }", /Variable x might already have been assigned/],
    ["return through finally in constructor", "public class T { final int x; T(boolean b) { try { if (b) return; } finally { x = 1; } } static int m() { return new T(true).x; } public static String run() { return \"\" + m(); } }", "1"],
    ["record canonical with qualified type", "public class T { record R(String x) { R(java.lang.String x) { this.x = x; } } static String m() { return new R(\"a\").x(); } public static String run() { return \"\" + m(); } }", "a"],
    ["record component qualified type", "public class T { record R(java.lang.String x) { R(String x) { this.x = x + \"!\"; } } static String m() { return new R(\"a\").x(); } public static String run() { return \"\" + m(); } }", "a!"],
    ["record generic canonical", "import java.util.List; public class T { record R(java.util.List<String> xs) { R(List<String> xs) { this.xs = List.copyOf(xs); } } static int m() { return new R(List.of(\"a\", \"b\")).xs().size(); } public static String run() { return \"\" + m(); } }", "2"],
    ["record equals overload String", "public class T { record R(int x) { public boolean equals(String s) { return false; } } static boolean m() { return new R(1).equals(new R(1)); } public static String run() { return \"\" + m(); } }", "true"],
    ["record equals overload int", "public class T { record R(int x) { public boolean equals(int v) { return false; } } static boolean m() { return new R(1).equals((Object) new R(1)); } public static String run() { return \"\" + m(); } }", "true"],
    ["record hashCode and toString overloads", "public class T { record R(int x) { public int hashCode(int k) { return k; } public String toString(int k) { return \"k\"; } } static String m() { return new R(3).toString() + (new R(3).hashCode() == new R(3).hashCode()); } public static String run() { return \"\" + m(); } }", "R[x=3]true"],
    ["record equals qualified Object", "public class T { record R(int x) { public boolean equals(java.lang.Object o) { return true; } } static boolean m() { return new R(1).equals(\"z\"); } public static String run() { return \"\" + m(); } }", "true"],
    ["finally do-continue can complete", "public class T { static int m() throws Exception { return f(); } static int f() { try { throw new Exception(); } finally { do { continue; } while (false); } } public static String run() { return \"x\"; } }", /Unhandled checked exception java\.lang\.Exception in T\.f: it must be caught or declared to be thrown/],
    ["finally infinite constant loop", "public class T { static int f() { try { throw new Exception(); } finally { while (1 == 1) { } } } public static String run() { return \"ok\"; } }", "ok"],
    ["finally infinite constant field loop", "public class T { static final boolean ON = true; static int f() { try { throw new Exception(); } finally { while (ON) { } } } public static String run() { return \"ok\"; } }", "ok"],
    ["final assigned in while(true) then break", "public class T { static int m() { final int x; while (true) { x = 1; break; } return x; } public static String run() { return \"\" + m(); } }", "1"],
    ["final assigned in do-while(false)", "public class T { static int m() { final int x; do { x = 1; } while (false); return x; } public static String run() { return \"\" + m(); } }", "1"],
    ["final assigned in for(;;) then break", "public class T { static int m() { final int x; for (;;) { x = 1; break; } return x; } public static String run() { return \"\" + m(); } }", "1"],
    ["final assigned in for-each then break", "public class T { static int m() { int r = 0; final int x; for (int v : new int[] { 5 }) { x = v; r = x; break; } return r; } public static String run() { return \"\" + m(); } }", "5"],
    ["final assigned in looping while", "public class T { static boolean c = false; static int m() { final int x; while (c) { x = 1; } return 0; } public static String run() { return \"\" + m(); } }", /Variable x might already have been assigned/],
    ["final assigned in nested loops", "public class T { static int m() { final int x; while (true) { while (true) { x = 1; break; } break; } return x; } public static String run() { return \"\" + m(); } }", "1"],
    ["final assigned before continue", "public class T { static int m() { final int x; int i = 0; while (i < 2) { i++; if (i > 5) { x = 1; continue; } } return i; } public static String run() { return \"\" + m(); } }", /Variable x might already have been assigned/],
    ["self reference", "public class T { static int m() { int x = x; return x; } public static String run() { return \"\" + m(); } }", /Variable x might not have been initialized/],
    ["self assignment in final initializer", "public class T { static int m() { final int x = (x = 1); return x; } public static String run() { return \"\" + m(); } }", /Variable x might already have been assigned/],
    ["assignment then read in initializer", "public class T { static int m() { int x = (x = 1) + x; return x; } public static String run() { return \"\" + m(); } }", "2"],
    ["blank final not assigned", "public class T { final int x; T() { } static int m() { return new T().x; } public static String run() { return \"\" + m(); } }", /Variable x might not have been initialized/],
    ["final field with initializer assigned in constructor", "public class T { final int x = 1; T() { x = 2; } static int m() { return new T().x; } public static String run() { return \"\" + m(); } }", /Cannot assign a value to final variable 'x'/],
    ["assign System.out", "public class T { static void m() { System.out = null; } public static String run() { return \"x\"; } }", /Cannot assign a value to final variable 'out'/],
    ["static blank final not assigned", "public class T { static final int X; static int m() { return X; } public static String run() { return \"\" + m(); } }", /Variable X might not have been initialized/],
    ["static blank final assigned in block", "public class T { static final int X; static { X = 7; } static int m() { return X; } public static String run() { return \"\" + m(); } }", "7"],
    ["static blank final assigned qualified", "public class T { static final int X; static { T.X = 7; } static int m() { return X; } public static String run() { return \"\" + m(); } }", /Variable X might not have been initialized/],
    ["blank final through this()", "public class T { final int x; T() { this(4); } T(int v) { x = v; } static int m() { return new T().x; } public static String run() { return \"\" + m(); } }", "4"],
    ["blank final assigned twice", "public class T { final int x; T() { x = 1; x = 2; } static int m() { return new T().x; } public static String run() { return \"\" + m(); } }", /Variable x might already have been assigned/],
    ["blank final conditionally", "public class T { final int x; T(boolean b) { if (b) x = 1; } static int m() { return new T(true).x; } public static String run() { return \"\" + m(); } }", /Variable x might not have been initialized/],
    ["blank final read before assigned", "public class T { final int x; T() { int y = x; x = 1; } static int m() { return new T().x; } public static String run() { return \"\" + m(); } }", /Variable x might not have been initialized/],
    ["blank final this read before assigned", "public class T { final int x; T() { int y = this.x; x = 1; } static int m() { return new T().x; } public static String run() { return \"\" + m(); } }", /Variable x might not have been initialized/],
    ["blank final in initializer and constructor", "public class T { final int x; { x = 1; } T() { x = 2; } static int m() { return new T().x; } public static String run() { return \"\" + m(); } }", /Variable x might already have been assigned/],
    ["blank final return before assignment", "public class T { final int x; T(boolean b) { if (b) return; x = 1; } static int m() { return new T(false).x; } public static String run() { return \"\" + m(); } }", /Variable x might not have been initialized/],
    ["blank final in anonymous initializer", "public class T { static int m() { Object o = new Object() { final int x; { x = 5; } public String toString() { return \"\" + x; } }; return Integer.parseInt(o.toString()); } public static String run() { return \"\" + m(); } }", "5"],
    ["blank final in loop of constructor", "public class T { final int x; T() { for (int i = 0; i < 2; i++) { x = i; } } static int m() { return new T().x; } public static String run() { return \"\" + m(); } }", /Variable x might already have been assigned/],
    ["blank final assigned in lambda", "public class T { final int x; T() { Runnable r = () -> { }; x = 1; } static int m() { return new T().x; } public static String run() { return \"\" + m(); } }", "1"],
    ["blank final read in lambda before assigned", "public class T { final int x; T() { Runnable r = () -> System.out.print(x); x = 1; } static int m() { return new T().x; } public static String run() { return \"\" + m(); } }", /Variable x might not have been initialized/],
    ["blank final assigned through other instance", "public class T { final int x; T() { x = 1; } T(T o) { this(); o.x = 2; } static int m() { return new T().x; } public static String run() { return \"\" + m(); } }", /Cannot assign a value to final variable 'x'/],
    ["resource not AutoCloseable", "public class T { static class R { public void close() { } } static int m() { try (R r = new R()) { return 1; } } public static String run() { return \"\" + m(); } }", /Incompatible types: try-with-resources not applicable to variable type LT\$R;/],
    ["resource variable not effectively final", "public class T { static class R implements AutoCloseable { public void close() { } } static int m() { R r = new R(); r = new R(); try (r) { return 1; } } public static String run() { return \"\" + m(); } }", /Local variable r referenced from a try-with-resources statement must be final or effectively final/],
    ["resource expression not a variable", "public class T { static class R implements AutoCloseable { public void close() { } } static int m() { try (new R()) { return 1; } } public static String run() { return \"\" + m(); } }", /A try-with-resources resource must be a variable declaration or a variable/],
    ["resource effectively final variable", "public class T { static int n; static class R implements AutoCloseable { public void close() { n++; } } static int m() { R r = new R(); try (r) { n += 10; } return n; } public static String run() { return \"\" + m(); } }", "11"],
    ["resource final field", "public class T { static int n; static class R implements AutoCloseable { public void close() { n++; } } final R f = new R(); static int m() { T t = new T(); try (t.f) { n += 10; } return n; } public static String run() { return \"\" + m(); } }", "11"],
    ["resource non-final field", "public class T { static class R implements AutoCloseable { public void close() { } } R f = new R(); static int m() { T t = new T(); try (t.f) { } return 1; } public static String run() { return \"\" + m(); } }", /Field f used as a try-with-resources resource must be final/],
    ["resource this field", "public class T { static int n; static class R implements AutoCloseable { public void close() { n++; } } final R f = new R(); int go() { try (this.f) { n += 10; } return n; } static int m() { return new T().go(); } public static String run() { return \"\" + m(); } }", "11"],
    ["guard assigns outer local", "public class T { static int m(Object o) { int x; return switch (o) { case String s when (x = 1) > 0 -> x; default -> 0; }; } public static String run() { return \"\" + m(\"a\"); } }", /Cannot assign to x, as it was not declared inside the guard/],
    ["guard assigns pattern variable", "public class T { static int m(Object o) { return switch (o) { case String s when (s = \"b\") != null -> 1; default -> 0; }; } public static String run() { return \"\" + m(\"a\"); } }", /Cannot assign to s, as it was not declared inside the guard/],
    ["guard lambda own local", "public class T { static int call(java.util.function.IntSupplier f) { return f.getAsInt(); } static int m(Object o) { return switch (o) { case String s when call(() -> { int k = 1; k++; return k; }) > 1 -> 1; default -> 0; }; } public static String run() { return \"\" + m(\"a\"); } }", "1"],
    ["pattern scope with constant loop", "public class T { static int m(Object o) { if (!(o instanceof String s)) { while (1 == 1) { } } return s.length(); } public static String run() { return \"\" + m(\"abc\"); } }", "3"],
    ["pattern scope with local constant", "public class T { static int m(Object o) { final boolean T = true; if (!(o instanceof String s)) { while (T) { } } return s.length(); } public static String run() { return \"\" + m(\"abc\"); } }", "3"],
    ["pattern scope with field constant of later class", "public class T { static int m(Object o) { if (!(o instanceof String s)) { while (B.ON) { } } return s.length(); } static class B { static final boolean ON = !false; } public static String run() { return \"\" + m(\"abc\"); } }", "3"],
    ["pattern scope with non-constant loop", "public class T { static boolean c = true; static int m(Object o) { if (!(o instanceof String s)) { while (c) { } } return s.length(); } public static String run() { return \"\" + m(\"abc\"); } }", /Cannot find symbol: variable s/],
    ["static import constant case label", "import static java.lang.Integer.MAX_VALUE; public class T { static String m(int v) { return switch (v) { case MAX_VALUE -> \"max\"; default -> \"other\"; }; } public static String run() { return m(Integer.MAX_VALUE); } }", "max"],
    ["lambda constant loop is value compatible", "public class T { static int m() { java.util.function.Supplier<Integer> s = () -> { while (1 < 2) { } }; return 1; } public static String run() { return \"\" + m(); } }", "1"],
    ["missing return with constant loop", "public class T { static int m() { return 1; } static int f() { while (2 > 1) { } } public static String run() { return \"\" + m(); } }", "1"],
    ["unreachable after for(;;)", "public class T { static int m() { for (;;) { } return 1; } public static String run() { return \"\" + m(); } }", /Unreachable statement/],
    ["unreachable while(false) body", "public class T { static int m() { while (false) { m(); } return 1; } public static String run() { return \"\" + m(); } }", /Unreachable statement/],
    ["if false then branch", "public class T { static int m() { int x; if (false) { x = 1; m(); } x = 2; return x; } public static String run() { return \"\" + m(); } }", "2"],
    ["try finally assigns", "public class T { static int m() { int x; try { x = 1; } finally { } return x; } public static String run() { return \"\" + m(); } }", "1"],
    ["effectively final by branches", "public class T { static boolean c = true; static int m() { int x; if (c) x = 1; else x = 2; java.util.function.IntSupplier f = () -> x; return f.getAsInt(); } public static String run() { return \"\" + m(); } }", "1"],
    ["switch rule completes in expression", "public class T { static int m(int v) { return switch (v) { case 1 -> { if (v > 0) yield 2; } default -> 3; }; } public static String run() { return \"\" + m(1); } }", /switch rule completes without providing a value/],
    ["switch rule loops forever in expression", "public class T { static int m(int v) { return switch (v) { case 1 -> { while (true) { } } default -> 3; }; } public static String run() { return \"\" + m(2); } }", "3"],
    ["constant division by zero not constant", "public class T { static String m() { final int z = 1 / 0; switch (2) { case 1: return \"1\"; default: return \"\" + z; } } public static String run() { try { return m(); } catch (ArithmeticException e) { return \"AE\"; } } }", "AE"],
    ["char constant concatenation", "public class T { static final String S = \"a\" + 'b' + 1 + 2L + 1.5f; static String m() { return S; } public static String run() { return \"\" + m(); } }", "ab121.5"],
    ["long shift constant", "public class T { static final long L = 1L << 65; static final int I = 1 << 33; static String m() { return L + \",\" + I; } public static String run() { return \"\" + m(); } }", "2,2"],
    ["constant ternary type", "public class T { static final char C = true ? 'a' : 0; static String m() { return \"\" + C; } public static String run() { return \"\" + m(); } }", "a"],
    ["switch on constant ternary label", "public class T { static final int K = false ? 1 : 2; static String m(int v) { switch (v) { case K: return \"k\"; default: return \"d\"; } } public static String run() { return m(2); } }", "k"],
    ["interface constant label", "public class T { interface K { int A = 3; } static String m(int v) { switch (v) { case K.A: return \"a\"; default: return \"d\"; } } public static String run() { return m(3); } }", "a"],
    ["final var constant label", "public class T { static String m(int v) { final var k = 4; switch (v) { case k: return \"k\"; default: return \"d\"; } } public static String run() { return m(4); } }", "k"],
    ["char label from int constant", "public class T { static final int A = 65; static String m(char c) { switch (c) { case A: return \"A\"; default: return \"?\"; } } public static String run() { return m('A'); } }", "A"],
    ["string switch constant concat", "public class T { static final String P = \"a\"; static String m(String s) { switch (s) { case P + \"b\": return \"ab\"; default: return \"?\"; } } public static String run() { return m(\"ab\"); } }", "ab"],
    ["constant from later top-level-like nested", "public class T { static String m() { return \"\" + (N.X * 2); } static class N { static final int X = M.Y + 1; } static class M { static final int Y = 20; } public static String run() { return \"\" + m(); } }", "42"],
    ["non-constant final field not folded", "public class T { static final Integer B = 5; static final int A = 3; static String m(int v) { switch (v) { case A: return \"a\"; default: return \"d\"; } } public static String run() { return m(3); } }", "a"],
    ["boxed final not a constant label", "public class T { static final Integer B = 5; static String m(int v) { switch (v) { case B: return \"b\"; default: return \"d\"; } } public static String run() { return m(5); } }", /Constant expression required for a case label/],
    ["float to string constant", "public class T { static final float F = 0.1f + 0.2f; static String m() { return \"\" + F + (1.0 / 3); } public static String run() { return \"\" + m(); } }", "0.30.3333333333333333"],
    ["constant cast narrowing", "public class T { static final byte B = (byte) 200; static final char C = (char) -1; static String m() { return B + \",\" + (int) C; } public static String run() { return \"\" + m(); } }", "-56,65535"],
    ["int overflow constant", "public class T { static final int X = Integer.MAX_VALUE + 1; static String m() { return \"\" + X; } public static String run() { return \"\" + m(); } }", "-2147483648"],
    ["long min division", "public class T { static final long X = Long.MIN_VALUE / -1; static String m() { return \"\" + X; } public static String run() { return \"\" + m(); } }", "-9223372036854775808"],
    ["constant shift by negative", "public class T { static final int X = 1 << -1; static final long Y = 1L >>> -1; static String m() { return X + \",\" + Y; } public static String run() { return \"\" + m(); } }", "-2147483648,0"],
    ["compare float constants", "public class T { static final boolean B = 0.1f == 0.1; static String m() { return \"\" + B; } public static String run() { return \"\" + m(); } }", "false"],
    ["constant string equality not folded", "public class T { static String m() { if (\"a\" == \"a\") return \"same\"; return \"diff\"; } public static String run() { return \"\" + m(); } }", "same"],
    ["labeled block break then statement", "public class T { static int m() { int x; l: { x = 1; break l; } return x; } public static String run() { return \"\" + m(); } }", "1"],
    ["labeled block unreachable after break", "public class T { static int m() { l: { break l; m(); } return 1; } public static String run() { return \"\" + m(); } }", /Unreachable statement/],
    ["old enum switch not exhaustive for return", "public class T { enum E { A, B } static int m(E e) { switch (e) { case A: return 1; case B: return 2; } } public static String run() { return \"\" + m(E.A); } }", /Missing return statement in T\.m/],
    ["old enum switch arrows not exhaustive", "public class T { enum E { A, B } static int m(E e) { switch (e) { case A -> { return 1; } case B -> { return 2; } } } public static String run() { return \"\" + m(E.A); } }", /Missing return statement in T\.m/],
    ["pattern switch statement exhaustive", "public class T { sealed interface S permits A, B {} record A() implements S {} record B() implements S {} static int m(S s) { switch (s) { case A a -> { return 1; } case B b -> { return 2; } } } public static String run() { return \"\" + m(new B()); } }", "2"],
    ["switch default group falls off", "public class T { static int m(int v) { switch (v) { default: return 1; case 2: } return 3; } public static String run() { return \"\" + m(2); } }", "3"],
    ["switch with break then dead", "public class T { static int m(int v) { switch (v) { case 1: return 1; default: return 2; } } public static String run() { return \"\" + m(1); } }", "1"],
    ["unreachable after switch all return", "public class T { static int m(int v) { switch (v) { case 1: return 1; default: return 2; } return 3; } public static String run() { return \"\" + m(1); } }", /Unreachable statement/],
    ["catch completes after try returns", "public class T { static int m() { try { return f(); } catch (RuntimeException e) { } return 2; } static int f() { throw new RuntimeException(); } public static String run() { return \"\" + m(); } }", "2"],
    ["finally returns makes after unreachable", "public class T { static int m() { try { f(); } finally { return 1; } } static void f() { } public static String run() { return \"\" + m(); } }", "1"],
    ["statement after finally return unreachable", "public class T { static int m() { try { f(); } finally { return 1; } return 2; } static void f() { } public static String run() { return \"\" + m(); } }", /Unreachable statement/],
    ["lambda unreachable statement", "public class T { static int m() { Runnable r = () -> { return; m(); }; return 1; } public static String run() { return \"\" + m(); } }", /Unreachable statement/],
    ["lambda missing return", "public class T { static int m() { java.util.function.IntSupplier s = () -> { if (m() > 0) return 1; }; return 1; } public static String run() { return \"\" + m(); } }", /Type mismatch for local 's': cannot assign Ljava\/lang\/Object; to Ljava\/util\/function\/IntSupplier;/],
    ["do while continue to false", "public class T { static int m() { int n = 0; do { n++; if (n < 3) continue; } while (false); return n; } public static String run() { return \"\" + m(); } }", "1"],
    ["while true with labeled continue out", "public class T { static int m() { int n = 0; outer: while (n < 3) { while (true) { n++; continue outer; } } return n; } public static String run() { return \"\" + m(); } }", "3"],
    ["unreachable after infinite labeled", "public class T { static int m() { a: while (true) { while (true) { break a; } } return 1; } public static String run() { return \"\" + m(); } }", "1"],
    ["dead after break in inner", "public class T { static int m() { a: while (true) { while (true) { break; } } } public static String run() { return \"x\"; } }", "x"],
    ["final assigned in try and catch", "public class T { static int m() { final int x; try { x = 1; } catch (RuntimeException e) { x = 2; } return x; } public static String run() { return \"\" + m(); } }", /Variable x might already have been assigned/],
    ["assigned in try read in catch", "public class T { static int m() { int x; try { x = f(); } catch (RuntimeException e) { return x; } return x; } static int f() { return 1; } public static String run() { return \"\" + m(); } }", /Variable x might not have been initialized/],
    ["switch statement DA all cases", "public class T { static int m(int v) { int x; switch (v) { case 1: x = 1; break; default: x = 2; } return x; } public static String run() { return \"\" + m(1); } }", "1"],
    ["switch statement DA missing default", "public class T { static int m(int v) { int x; switch (v) { case 1: x = 1; break; case 2: x = 2; } return x; } public static String run() { return \"\" + m(1); } }", /Variable x might not have been initialized/],
    ["switch arrow DA exhaustive enum statement", "public class T { enum E { A, B } static int m(E e) { int x; switch (e) { case A -> x = 1; case B -> x = 2; } return x; } public static String run() { return \"\" + m(E.A); } }", /Variable x might not have been initialized/],
    ["switch expression DA", "public class T { static int m(int v) { int x; int y = switch (v) { case 1 -> { x = 1; yield 1; } default -> { x = 2; yield 2; } }; return x + y; } public static String run() { return \"\" + m(1); } }", "2"],
    ["conditional and DA", "public class T { static int m(boolean b) { int x; if (b && (x = 1) > 0) return x; return 0; } public static String run() { return \"\" + m(true); } }", "1"],
    ["conditional or DA", "public class T { static int m(boolean b) { int x; if (b || (x = 1) > 0) return x; return 0; } public static String run() { return \"\" + m(true); } }", /Variable x might not have been initialized/],
    ["ternary DA in condition", "public class T { static int m(boolean b) { int x; if (b ? (x = 1) > 0 : (x = 2) > 0) return x; return x; } public static String run() { return \"\" + m(true); } }", "1"],
    ["local class captures unassigned", "public class T { static int m() { int x; class L { int g() { return x; } } x = 1; return new L().g(); } public static String run() { return \"\" + m(); } }", /Variable x might not have been initialized/],
    ["anonymous class captures assigned", "public class T { static int m() { int x = 3; Object o = new Object() { public String toString() { return \"\" + x; } }; return Integer.parseInt(o.toString()); } public static String run() { return \"\" + m(); } }", "3"],
    ["lambda in loop captures loop var", "public class T { static int m() { int s = 0; for (int i = 0; i < 3; i++) { int j = i; java.util.function.IntSupplier f = () -> j; s += f.getAsInt(); } return s; } public static String run() { return \"\" + m(); } }", "3"],
    ["lambda captures var assigned in loop", "public class T { static int m() { int x = 0; while (x < 2) { x++; } java.util.function.IntSupplier f = () -> x; return f.getAsInt(); } public static String run() { return \"\" + m(); } }", /Local variable x referenced from a lambda expression must be final or effectively final/],
    ["catch parameter reassigned not precise", "public class T { static void m() throws java.io.IOException { try { f(); } catch (Exception e) { e = new RuntimeException(); throw e; } } static void f() throws java.io.IOException { } public static String run() { return \"x\"; } }", /Unhandled checked exception java\.lang\.Exception in T\.m: it must be caught or declared to be thrown/],
    ["catch parameter precise rethrow", "public class T { static void m() throws java.io.IOException { try { f(); } catch (Exception e) { throw e; } } static void f() throws java.io.IOException { } public static String run() { try { m(); return \"ok\"; } catch (Exception e) { return \"e\"; } } }", "ok"],
    ["pattern variable assigned", "public class T { static int m(Object o) { if (o instanceof Integer i) { i = i + 1; return i; } return 0; } public static String run() { return \"\" + m(1); } }", "2"],
    ["final pattern variable assigned", "public class T { static int m(Object o) { if (o instanceof final Integer i) { i = 2; return i; } return 0; } public static String run() { return \"\" + m(1); } }", /Cannot assign a value to final variable i/],
    ["final parameter assigned", "public class T { static int m(final int p) { p = 1; return p; } public static String run() { return \"\" + m(0); } }", /Cannot assign a value to final variable p/],
    ["foreach variable assigned", "public class T { static int m() { int s = 0; for (int v : new int[] { 1, 2 }) { v = v * 2; s += v; } return s; } public static String run() { return \"\" + m(); } }", "6"],
    ["increment final local", "public class T { static int m() { final int x = 1; x++; return x; } public static String run() { return \"\" + m(); } }", /Cannot assign a value to final variable x/],
    ["increment unassigned local", "public class T { static int m() { int x; x++; return 0; } public static String run() { return \"\" + m(); } }", /Variable x might not have been initialized/],
    ["compact ctor return", "public class T { record R(int x) { R { if (x < 0) return; } } static int m() { return new R(1).x(); } public static String run() { return \"\" + m(); } }", /compact constructor in record R: it must not return/],
    ["compact ctor assigns field", "public class T { record R(int x) { R { this.x = 1; } } static int m() { return new R(1).x(); } public static String run() { return \"\" + m(); } }", /compact constructor in record R: it must not assign the fields/],
    ["compact ctor reassigns parameter", "public class T { record R(int x) { R { x = x * 2; } } static int m() { return new R(3).x(); } public static String run() { return \"\" + m(); } }", "6"],
    ["canonical ctor misses field", "public class T { record R(int x, int y) { R(int x, int y) { this.x = x; } } static int m() { return new R(1, 2).y(); } public static String run() { return \"\" + m(); } }", /Variable y might not have been initialized/],
    ["record non-canonical delegates", "public class T { record R(int x) { R() { this(7); } } static int m() { return new R().x(); } public static String run() { return \"\" + m(); } }", "7"],
    ["local record", "public class T { static int m() { record P(String a) { P(java.lang.String a) { this.a = a.trim(); } } return new P(\" z \").a().length(); } public static String run() { return \"\" + m(); } }", "1"],
    ["record equals generated with toString declared", "public class T { record R(int x) { public String toString() { return \"r\"; } } static String m() { return new R(1) + \"\" + new R(1).equals(new R(1)); } public static String run() { return \"\" + m(); } }", "rtrue"],
    ["cast lambda", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static int m() { return ((IntSupplier) () -> 3).getAsInt(); } public static String run() throws Exception { return \"\" + m(); } }", "3"],
    ["cast implicit lambda generic", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static int m() { return ((Function<String, Integer>) s -> s.length()).apply(\"abcd\"); } public static String run() throws Exception { return \"\" + m(); } }", "4"],
    ["cast wildcard functional", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static int m() { Object f = (Function<? super String, ? extends Integer>) s -> s.length(); return ((Function<String, Integer>) f).apply(\"ab\"); } public static String run() throws Exception { return \"\" + m(); } }", "2"],
    ["cast method ref", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static String m() { return ((Supplier<String>) String::new).get() + ((Function<Integer, String>) String::valueOf).apply(7); } public static String run() throws Exception { return \"\" + m(); } }", "7"],
    ["cast method ref static", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static int m() { return ((ToIntFunction<String>) Integer::parseInt).applyAsInt(\"12\"); } public static String run() throws Exception { return \"\" + m(); } }", "12"],
    ["cast lambda to Object", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static int m() { Object o = (Object) () -> 1; return 0; } public static String run() throws Exception { return \"\" + m(); } }", /incompatible types: Object is not a functional interface/],
    ["cast lambda to class", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static int m() { Object o = (String) () -> 1; return 0; } public static String run() throws Exception { return \"\" + m(); } }", /Lambda target type must be a functional interface/],
    ["cast lambda incompatible arity", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static int m() { return ((IntSupplier) x -> 1).getAsInt(); } public static String run() throws Exception { return \"\" + m(); } }", /Lambda parameter count mismatch: expected 0, got 1/],
    ["cast selects overload", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static String exec(Runnable r) { return \"run\"; } static String exec(Callable<String> c) { return \"call\"; } static String m() { return exec((Runnable) () -> { }) + exec((Callable<String>) () -> \"x\"); } public static String run() throws Exception { return \"\" + m(); } }", "runcall"],
    ["cast lambda as argument", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static int apply(Object f) { return ((IntUnaryOperator) f).applyAsInt(4); } static int m() { return apply((IntUnaryOperator) x -> x * x); } public static String run() throws Exception { return \"\" + m(); } }", "16"],
    ["conditional of lambdas in cast", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static boolean b = true; static int m() { return ((IntSupplier) (b ? () -> 1 : () -> 2)).getAsInt(); } public static String run() throws Exception { return \"\" + m(); } }", /Lambda expression requires target type context/],
    ["conditional of lambdas in assignment", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static boolean b = false; static int m() { IntSupplier s = b ? () -> 1 : () -> 2; return s.getAsInt(); } public static String run() throws Exception { return \"\" + m(); } }", "2"],
    ["conditional lambdas as argument", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static boolean b = true; static int g(IntSupplier s) { return s.getAsInt(); } static int m() { return g(b ? () -> 5 : () -> 6); } public static String run() throws Exception { return \"\" + m(); } }", "5"],
    ["switch expression of lambdas", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static int m() { int k = 2; IntSupplier s = switch (k) { case 1 -> () -> 10; default -> () -> 20; }; return s.getAsInt(); } public static String run() throws Exception { return \"\" + m(); } }", "20"],
    ["return lambda", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static IntSupplier f() { return () -> 9; } static int m() { return f().getAsInt(); } public static String run() throws Exception { return \"\" + m(); } }", "9"],
    ["array initializer of lambdas", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static int m() { IntSupplier[] a = { () -> 1, () -> 2 }; return a[0].getAsInt() + a[1].getAsInt(); } public static String run() throws Exception { return \"\" + m(); } }", "3"],
    ["array creation of method refs", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static int m() { ToIntFunction<String>[] a = new ToIntFunction[] { (ToIntFunction<String>) String::length }; return a[0].applyAsInt(\"xyz\"); } public static String run() throws Exception { return \"\" + m(); } }", "3"],
    ["lambda returning lambda", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static int m() { Supplier<IntSupplier> s = () -> () -> 4; return s.get().getAsInt(); } public static String run() throws Exception { return \"\" + m(); } }", "4"],
    ["cast lambda returning lambda", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static int m() { return ((Supplier<IntSupplier>) () -> () -> 5).get().getAsInt(); } public static String run() throws Exception { return \"\" + m(); } }", "5"],
    ["lambda without target", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static int m() { var f = () -> 1; return 0; } public static String run() throws Exception { return \"\" + m(); } }", /Cannot infer type for local variable 'f'/],
    ["method ref without target", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static int m() { Object o = String::length; return 0; } public static String run() throws Exception { return \"\" + m(); } }", /incompatible types: Object is not a functional interface/],
    ["cast generic call", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static <X> X id(Object o) { return (X) o; } static String m() { return (String) id(\"q\"); } public static String run() throws Exception { return \"\" + m(); } }", "q"],
    ["cast generic call wrong type", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static <X> X id(Object o) { return (X) o; } static String m() { try { Integer i = (Integer) id(\"q\"); return \"no\"; } catch (ClassCastException e) { return \"cce\"; } } public static String run() throws Exception { return \"\" + m(); } }", "cce"],
    ["cast lambda throws checked", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static int m() throws Exception { return ((Callable<Integer>) () -> { throw new java.io.IOException(); }).call(); } public static String run() throws Exception { try { return \"\" + m(); } catch (java.io.IOException e) { return \"io\"; } } }", "io"],
    ["cast lambda checked not allowed", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static int m() { return ((IntSupplier) () -> { throw new java.io.IOException(); }).getAsInt(); } public static String run() throws Exception { return \"\" + m(); } }", /Unhandled checked exception java\.io\.IOException in a lambda body: it must be caught or declared to be thrown/],
    ["cast lambda captures", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static int m() { int k = 3; return ((IntUnaryOperator) x -> x + k).applyAsInt(1); } public static String run() throws Exception { return \"\" + m(); } }", "4"],
    ["cast lambda captures non-final", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static int m() { int k = 3; k++; return ((IntUnaryOperator) x -> x + k).applyAsInt(1); } public static String run() throws Exception { return \"\" + m(); } }", /Local variable k referenced from a lambda expression must be final or effectively final/],
    ["cast generic functional interface source", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { interface F<A> { A f(A a); } static String m() { return ((F<String>) s -> s + s).f(\"a\"); } public static String run() throws Exception { return \"\" + m(); } }", "aa"],
    ["cast to raw functional", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static Object m() { Function f = (Function) x -> x; return f.apply(\"r\"); } public static String run() throws Exception { return \"\" + m(); } }", "r"],
    ["cast lambda in string concat", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static String m() { return \"v\" + ((IntSupplier) () -> 2).getAsInt(); } public static String run() throws Exception { return \"\" + m(); } }", "v2"],
    ["cast lambda void compatible", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static int[] box = new int[1]; static int m() { ((Runnable) () -> box[0]++).run(); return box[0]; } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["tv second bound method", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static <X extends Object & Comparable<X>> int f(X a, X b) { return a.compareTo(b); } static int m() { return f(\"a\", \"b\"); } public static String run() throws Exception { return \"\" + m(); } }", "-1"],
    ["tv second bound as arg", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static <X extends Number & Comparable<X>> int f(X a) { Comparable<X> c = a; return a.intValue() + c.compareTo(a); } static int m() { return f(5); } public static String run() throws Exception { return \"\" + m(); } }", "5"],
    ["tv class bound of generic class", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static class Box<X extends CharSequence & Comparable<String>> { X x; Box(X x) { this.x = x; } int g() { return x.length() + x.compareTo(\"a\"); } } static int m() { return new Box<>(\"b\").g(); } public static String run() throws Exception { return \"\" + m(); } }", "2"],
    ["intersection cast method", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static int m() { Object o = \"abc\"; return ((CharSequence & Comparable<String>) o).compareTo(\"abd\") + ((CharSequence & Comparable<String>) o).length(); } public static String run() throws Exception { return \"\" + m(); } }", "2"],
    ["intersection cast lambda", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static int m() { Runnable r = (Runnable & Serializable) () -> { }; r.run(); return r instanceof Serializable ? 1 : 0; } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["intersection cast fails", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static int m() { Object o = 1; try { Object x = (CharSequence & Comparable<String>) o; return 0; } catch (ClassCastException e) { return 1; } } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["and expr plus", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static int m() { int x = 3, y = 1; return (x & y) + 1; } public static String run() throws Exception { return \"\" + m(); } }", "2"],
    ["and expr minus", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static int m() { int x = 3, y = 1; return (x & y) - 1; } public static String run() throws Exception { return \"\" + m(); } }", "0"],
    ["and expr tilde", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static int m() { int x = 3, y = 1; return (x & y) + ~x; } public static String run() throws Exception { return \"\" + m(); } }", "-3"],
    ["and expr paren call", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static int f(int a) { return a; } static int m() { int x = 3, y = 1; return (x & y) * f(2); } public static String run() throws Exception { return \"\" + m(); } }", "2"],
    ["bool and paren", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static boolean m() { boolean a = true, b = false; return (a & b) | !a; } public static String run() throws Exception { return \"\" + m(); } }", "false"],
    ["methodref intersection", "import java.util.*; import java.util.concurrent.Callable; import java.io.Serializable; public class T { static String g() { return \"g\"; } static String m() throws Exception { Callable<String> c = (Callable<String> & Serializable) T::g; return c.call() + (c instanceof Serializable); } public static String run() throws Exception { return \"\" + m(); } }", "gtrue"],
    ["var of intersection", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static int m() { Object o = \"abc\"; var y = (CharSequence & Comparable<String>) o; return y.length() + y.compareTo(\"abc\"); } public static String run() throws Exception { return \"\" + m(); } }", "3"],
    ["methodref on intersection receiver", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static int m() { Object o = \"b\"; var y = (CharSequence & Comparable<String>) o; Function<String, Integer> f = y::compareTo; return f.apply(\"a\"); } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["tv field via 2nd bound", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { interface K { int V = 7; default int k() { return V; } } static class A implements K { } static <X extends A & K> int f(X x) { return x.k() + x.V; } static int m() { return f(new A()); } public static String run() throws Exception { return \"\" + m(); } }", "14"],
    ["tv 2nd bound passed as arg", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static int g(Comparable<String> c) { return c.compareTo(\"a\"); } static <X extends CharSequence & Comparable<String>> int f(X x) { return g(x) + x.length(); } static int m() { return f(\"bb\"); } public static String run() throws Exception { return \"\" + m(); } }", "3"],
    ["lambda marker serializable twice", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static int m() { Runnable a = (Runnable & Serializable) () -> { }; Runnable b = () -> { }; return (a instanceof Serializable ? 1 : 0) + (b instanceof Serializable ? 2 : 0); } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["final class and interface cast fails at run time", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static int m() { Object o = 1; try { Object x = (Integer & Runnable) o; return 0; } catch (ClassCastException e) { return 1; } } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["bad: class second", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static int m() { Object o = 1; Object x = (Runnable & Integer) o; return 0; } public static String run() throws Exception { return \"\" + m(); } }", /interface expected here/],
    ["bad: not functional", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static int m() { Object x = (Serializable & Cloneable) () -> { }; return 0; } public static String run() throws Exception { return \"\" + m(); } }", /incompatible types: bad intersection type target for lambda or method reference/],
    ["bad: two abstract", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static int m() { Object x = (Runnable & Comparable<String>) () -> { }; return 0; } public static String run() throws Exception { return \"\" + m(); } }", /incompatible types: bad intersection type target for lambda or method reference/],
    ["object and runnable lambda", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static int m() { Runnable r = (Object & Runnable) () -> { }; r.run(); return 1; } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["bad: assign intersection to unrelated", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static int m() { Object o = \"a\"; Integer i = (CharSequence & Comparable<String>) o; return 0; } public static String run() throws Exception { return \"\" + m(); } }", /Type mismatch for local 'i': cannot assign Ljava\/lang\/CharSequence; to Ljava\/lang\/Integer;/],
    ["intersection to each bound", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static int m() { Object o = \"ab\"; CharSequence s = (CharSequence & Comparable<String>) o; Comparable<String> c = (CharSequence & Comparable<String>) o; return s.length() + c.compareTo(\"ab\"); } public static String run() throws Exception { return \"\" + m(); } }", "2"],
    ["generic method inferred with intersection arg", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static <T> T id(T t) { return t; } static int m() { Object o = \"ab\"; return id((CharSequence & Comparable<String>) o).length(); } public static String run() throws Exception { return \"\" + m(); } }", "2"],
    ["Collections.max", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static String m() { return Collections.max(List.of(\"a\", \"c\", \"b\")); } public static String run() throws Exception { return \"\" + m(); } }", "c"],
    ["tv multi bound in generic class method", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static class B<X extends Number & Comparable<X>> { X a, b; B(X a, X b) { this.a = a; this.b = b; } X max() { return a.compareTo(b) >= 0 ? a : b; } } static int m() { return new B<>(3, 5).max(); } public static String run() throws Exception { return \"\" + m(); } }", "5"],
    ["bad: tv bounds", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static <X extends CharSequence & Comparable<String>> int f(X x) { return 0; } static int m() { return f(new StringBuilder()); } public static String run() throws Exception { return \"\" + m(); } }", /Cannot find symbol: method T\.f\(Ljava\/lang\/StringBuilder;\)/],
    ["tv bound via this method result", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static class B<X extends Number & Comparable<X>> { X a; B(X a) { this.a = a; } X get() { return a; } int f(X o) { return get().compareTo(o) + get().intValue(); } } static int m() { return new B<>(4).f(3); } public static String run() throws Exception { return \"\" + m(); } }", "5"],
    ["tv bound via other instance", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static class B<X extends Number & Comparable<X>> { X a; B(X a) { this.a = a; } int f(B<X> o) { return a.compareTo(o.a); } } static int m() { return new B<>(4).f(new B<>(9)); } public static String run() throws Exception { return \"\" + m(); } }", "-1"],
    ["tv bound in lambda", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static <X extends CharSequence & Comparable<String>> int f(X x) { Supplier<Integer> s = () -> x.compareTo(\"a\") + x.length(); return s.get(); } static int m() { return f(\"bc\"); } public static String run() throws Exception { return \"\" + m(); } }", "3"],
    ["tv bound local var", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static <X extends CharSequence & Comparable<String>> int f(X x) { X y = x; return y.compareTo(\"a\"); } static int m() { return f(\"c\"); } public static String run() throws Exception { return \"\" + m(); } }", "2"],
    ["tv later param uses earlier", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static <X extends CharSequence & Comparable<String>, Y extends X> int f(Y y) { return y.length(); } static int m() { return f(\"abc\"); } public static String run() throws Exception { return \"\" + m(); } }", "3"],
    ["tv in local class", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static int m() { class L<X extends CharSequence & Comparable<String>> { int g(X x) { return x.compareTo(\"b\") + x.length(); } } return new L<String>().g(\"b\"); } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["tv array of multi bound", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static <X extends CharSequence & Comparable<String>> int f(X[] xs) { return xs[0].compareTo(\"a\") + xs.length; } static int m() { return f(new String[] {\"b\", \"c\"}); } public static String run() throws Exception { return \"\" + m(); } }", "3"],
    ["enhanced for over tv list", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { static <X extends CharSequence & Comparable<String>> int f(List<X> xs) { int n = 0; for (X x : xs) n += x.compareTo(\"a\"); return n; } static int m() { return f(List.of(\"b\", \"c\")); } public static String run() throws Exception { return \"\" + m(); } }", "3"],
    ["this.K concat identity", "import java.util.*; import java.util.function.*; public class T { final String K = \"x\"; boolean f() { return (this.K + \"y\") == \"xy\"; } static boolean m() { return new T().f(); } public static String run() throws Exception { return \"\" + m(); } }", "false"],
    ["T.K concat identity", "import java.util.*; import java.util.function.*; public class T { static final String K = \"x\"; static boolean m() { return (T.K + \"y\") == \"xy\"; } public static String run() throws Exception { return \"\" + m(); } }", "true"],
    ["K concat identity", "import java.util.*; import java.util.function.*; public class T { final String K = \"x\"; boolean f() { return (K + \"y\") == \"xy\"; } static boolean m() { return new T().f(); } public static String run() throws Exception { return \"\" + m(); } }", "true"],
    ["var.K static constant not constant", "import java.util.*; import java.util.function.*; public class T { static final String K = \"x\"; static boolean m() { T t = null; return (t.K + \"y\") == \"xy\"; } public static String run() throws Exception { return \"\" + m(); } }", "false"],
    ["bad: this.X in static", "import java.util.*; import java.util.function.*; public class T { final int X = 1; static int m() { return this.X; } public static String run() throws Exception { return \"\" + m(); } }", /Non-static variable this cannot be referenced from a static context/],
    ["bad: X in static", "import java.util.*; import java.util.function.*; public class T { final int X = 1; static int m() { return X; } public static String run() throws Exception { return \"\" + m(); } }", /Non-static variable 'X' cannot be referenced from a static context/],
    ["bad: X + 1 in static", "import java.util.*; import java.util.function.*; public class T { final int X = 1; static int m() { return X + 1; } public static String run() throws Exception { return \"\" + m(); } }", /Non-static variable 'X' cannot be referenced from a static context/],
    ["bad: (long) X in static", "import java.util.*; import java.util.function.*; public class T { final int X = 1; static long m() { return (long) X; } public static String run() throws Exception { return \"\" + m(); } }", /Non-static variable 'X' cannot be referenced from a static context/],
    ["bad: outer X in static nested", "import java.util.*; import java.util.function.*; public class T { final int X = 1; static class N { int f() { return X; } } static int m() { return new N().f(); } public static String run() throws Exception { return \"\" + m(); } }", /Non-static variable 'X' cannot be referenced from a static context/],
    ["outer X in inner", "import java.util.*; import java.util.function.*; public class T { final int X = 5; class N { int f() { return X; } } static int m() { return new T().new N().f(); } public static String run() throws Exception { return \"\" + m(); } }", "5"],
    ["bad: case this.K", "import java.util.*; import java.util.function.*; public class T { final int K = 1; int f(int x) { switch (x) { case this.K: return 1; default: return 0; } } static int m() { return new T().f(1); } public static String run() throws Exception { return \"\" + m(); } }", /Constant expression required for a case label/],
    ["bad: case t.K", "import java.util.*; import java.util.function.*; public class T { static final int K = 1; static int m() { T t = new T(); switch (1) { case t.K: return 1; default: return 0; } } public static String run() throws Exception { return \"\" + m(); } }", /Constant expression required for a case label/],
    ["case T.K", "import java.util.*; import java.util.function.*; public class T { static final int K = 1; static int m() { switch (1) { case T.K: return 1; default: return 0; } } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["when this.flag", "import java.util.*; import java.util.function.*; public class T { final boolean flag = true; int f(Object o) { return switch (o) { case String s when this.flag -> 1; case String s -> 2; default -> 3; }; } static int m() { return new T().f(\"a\"); } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["bad: forward ref to constant", "import java.util.*; import java.util.function.*; public class T { static int a = B; static final int B = 1; static int m() { return a; } public static String run() throws Exception { return \"\" + m(); } }", /Illegal forward reference to 'B'/],
    ["qualified forward ref constant", "import java.util.*; import java.util.function.*; public class T { static int a = T.B; static final int B = 3; static int m() { return a; } public static String run() throws Exception { return \"\" + m(); } }", "3"],
    ["constant from interface field", "import java.util.*; import java.util.function.*; public class T { interface I { int K = 4; } static class C implements I { int f() { return K + 1; } } static int m() { return new C().f(); } public static String run() throws Exception { return \"\" + m(); } }", "5"],
    ["switch on this.K constant local", "import java.util.*; import java.util.function.*; public class T { final int K = 2; int f() { final int L = 2; switch (2) { case L: return 1; default: return 0; } } static int m() { return new T().f(); } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["super.K not constant", "import java.util.*; import java.util.function.*; public class T { static class A { final String K = \"x\"; } static class B extends A { boolean f() { return (super.K + \"y\") == \"xy\"; } } static boolean m() { return new B().f(); } public static String run() throws Exception { return \"\" + m(); } }", "false"],
    ["parenthesized T.K", "import java.util.*; import java.util.function.*; public class T { static final String K = \"x\"; static boolean m() { return ((T.K) + \"y\") == \"xy\"; } public static String run() throws Exception { return \"\" + m(); } }", "true"],
    ["T.this.K not constant", "import java.util.*; import java.util.function.*; public class T { final String K = \"x\"; class N { boolean f() { return (T.this.K + \"y\") == \"xy\"; } } static boolean m() { return new T().new N().f(); } public static String run() throws Exception { return \"\" + m(); } }", "false"],
    ["final local in loop with outer assign", "import java.util.*; import java.util.function.*; public class T { static int m() { int x; for (int i = 0; i < 2; i++) { final int y = i; x = y; } return 1; } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["ef local in loop captured", "import java.util.*; import java.util.function.*; public class T { static int m() { int x; for (int i = 0; i < 2; i++) { int y = i; IntSupplier s = () -> y; x = s.getAsInt(); } return 1; } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["blank final in loop body", "import java.util.*; import java.util.function.*; public class T { static int m() { int x = 0; for (int i = 0; i < 3; i++) { final int y; y = i; x += y; } return x; } public static String run() throws Exception { return \"\" + m(); } }", "3"],
    ["bad: blank final assigned twice in loop", "import java.util.*; import java.util.function.*; public class T { static int m() { int x = 0; for (int i = 0; i < 3; i++) { final int y; y = i; y = 2; x += y; } return x; } public static String run() throws Exception { return \"\" + m(); } }", /Variable y might already have been assigned/],
    ["bad: final before loop assigned in loop", "import java.util.*; import java.util.function.*; public class T { static int m() { final int y; for (int i = 0; i < 3; i++) { y = i; } return 0; } public static String run() throws Exception { return \"\" + m(); } }", /Variable y might already have been assigned/],
    ["ef blank in loop", "import java.util.*; import java.util.function.*; public class T { static int m() { int t = 0; for (int i = 0; i < 2; i++) { int y; y = i; IntSupplier s = () -> y; t += s.getAsInt(); } return t; } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["bad: not ef in loop", "import java.util.*; import java.util.function.*; public class T { static int m() { int t = 0; for (int i = 0; i < 2; i++) { int y = i; y++; IntSupplier s = () -> y; t += s.getAsInt(); } return t; } public static String run() throws Exception { return \"\" + m(); } }", /Local variable y referenced from a lambda expression must be final or effectively final/],
    ["while nested loop final", "import java.util.*; import java.util.function.*; public class T { static int m() { int x = 0, n = 0; while (n < 2) { n++; for (int j = 0; j < 2; j++) { final int z = j; x = z; } } return x; } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["do-while final local", "import java.util.*; import java.util.function.*; public class T { static int m() { int x; int n = 0; do { final int y = n; x = y; n++; } while (n < 3); return x; } public static String run() throws Exception { return \"\" + m(); } }", "2"],
    ["pattern var in loop", "import java.util.*; import java.util.function.*; public class T { static int m() { Object o = \"a\"; int x; int t = 0; for (int i = 0; i < 2; i++) { if (o instanceof String s) { x = s.length(); Supplier<String> f = () -> s; t += f.get().length(); } } return t; } public static String run() throws Exception { return \"\" + m(); } }", "2"],
    ["catch param in loop", "import java.util.*; import java.util.function.*; public class T { static int m() { int x; int t = 0; for (int i = 0; i < 2; i++) { try { throw new RuntimeException(\"e\"); } catch (RuntimeException e) { x = 1; Supplier<String> f = () -> e.getMessage(); t += f.get().length(); } } return t; } public static String run() throws Exception { return \"\" + m(); } }", "2"],
    ["foreach var in loop", "import java.util.*; import java.util.function.*; public class T { static int m() { int x; int t = 0; for (int k = 0; k < 2; k++) { for (int v : new int[] {1, 2}) { x = v; IntSupplier s = () -> v; t += s.getAsInt(); } } return t; } public static String run() throws Exception { return \"\" + m(); } }", "6"],
    ["string const equality", "import java.util.*; import java.util.function.*; public class T { static boolean m() { return (\"\" + (\"a\" == \"a\")) == \"true\"; } public static String run() throws Exception { return \"\" + m(); } }", "true"],
    ["string const inequality", "import java.util.*; import java.util.function.*; public class T { static boolean m() { return (\"\" + (\"a\" != \"b\")) == \"true\"; } public static String run() throws Exception { return \"\" + m(); } }", "true"],
    ["string const eq DA", "import java.util.*; import java.util.function.*; public class T { static int m() { int x; if (\"a\" == \"a\") { x = 1; } return x; } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["bad: string const ne DA", "import java.util.*; import java.util.function.*; public class T { static int m() { int x; if (\"a\" != \"a\") { x = 1; } return x; } public static String run() throws Exception { return \"\" + m(); } }", /Variable x might not have been initialized/],
    ["string const eq while true", "import java.util.*; import java.util.function.*; public class T { static int m() { int n = 0; while (\"a\" == \"a\") { if (++n > 3) break; } return n; } public static String run() throws Exception { return \"\" + m(); } }", "4"],
    ["string const eq case guard", "import java.util.*; import java.util.function.*; public class T { static int m() { Object o = \"x\"; return switch (o) { case String s when \"a\" == \"a\" -> 1; default -> 2; }; } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["string constant var eq", "import java.util.*; import java.util.function.*; public class T { static final String A = \"ab\"; static boolean m() { final String b = \"a\" + \"b\"; return (\"\" + (A == b)) == \"true\"; } public static String run() throws Exception { return \"\" + m(); } }", "true"],
    ["long to float bits 4611686293305294848L", "import java.util.*; import java.util.function.*; public class T { static int m() { return Float.floatToIntBits((float) 4611686293305294848L); } public static String run() throws Exception { return \"\" + m(); } }", "1585446912"],
    ["long to float bits 4611686293305294849L", "import java.util.*; import java.util.function.*; public class T { static int m() { return Float.floatToIntBits((float) 4611686293305294849L); } public static String run() throws Exception { return \"\" + m(); } }", "1585446913"],
    ["long to float bits 4611686293305294847L", "import java.util.*; import java.util.function.*; public class T { static int m() { return Float.floatToIntBits((float) 4611686293305294847L); } public static String run() throws Exception { return \"\" + m(); } }", "1585446912"],
    ["long to float bits -4611686293305294849L", "import java.util.*; import java.util.function.*; public class T { static int m() { return Float.floatToIntBits((float) -4611686293305294849L); } public static String run() throws Exception { return \"\" + m(); } }", "-562036735"],
    ["long to float bits -4611686293305294848L", "import java.util.*; import java.util.function.*; public class T { static int m() { return Float.floatToIntBits((float) -4611686293305294848L); } public static String run() throws Exception { return \"\" + m(); } }", "-562036736"],
    ["long to float bits 9223372036854775807L", "import java.util.*; import java.util.function.*; public class T { static int m() { return Float.floatToIntBits((float) 9223372036854775807L); } public static String run() throws Exception { return \"\" + m(); } }", "1593835520"],
    ["long to float bits -9223372036854775808L", "import java.util.*; import java.util.function.*; public class T { static int m() { return Float.floatToIntBits((float) -9223372036854775808L); } public static String run() throws Exception { return \"\" + m(); } }", "-553648128"],
    ["long to float bits 16777217L", "import java.util.*; import java.util.function.*; public class T { static int m() { return Float.floatToIntBits((float) 16777217L); } public static String run() throws Exception { return \"\" + m(); } }", "1266679808"],
    ["long to float bits 16777219L", "import java.util.*; import java.util.function.*; public class T { static int m() { return Float.floatToIntBits((float) 16777219L); } public static String run() throws Exception { return \"\" + m(); } }", "1266679810"],
    ["long to float compare", "import java.util.*; import java.util.function.*; public class T { static boolean m() { return (float) 4611686293305294849L > 4611686018427387904f; } public static String run() throws Exception { return \"\" + m(); } }", "true"],
    ["long plus float", "import java.util.*; import java.util.function.*; public class T { static int m() { return Float.floatToIntBits(4611686293305294849L + 0f); } public static String run() throws Exception { return \"\" + m(); } }", "1585446913"],
    ["long times float", "import java.util.*; import java.util.function.*; public class T { static int m() { return Float.floatToIntBits(4611686293305294849L * 1f); } public static String run() throws Exception { return \"\" + m(); } }", "1585446913"],
    ["long assign float", "import java.util.*; import java.util.function.*; public class T { static int m() { final float f = 4611686293305294849L; return Float.floatToIntBits(f); } public static String run() throws Exception { return \"\" + m(); } }", "1585446913"],
    ["long to float runtime", "import java.util.*; import java.util.function.*; public class T { static int m() { long v = 4611686293305294849L; return Float.floatToIntBits((float) v); } public static String run() throws Exception { return \"\" + m(); } }", "1585446913"],
    ["long to double", "import java.util.*; import java.util.function.*; public class T { static long m() { return Double.doubleToLongBits((double) 9007199254740993L); } public static String run() throws Exception { return \"\" + m(); } }", "4845873199050653696"],
    ["float literal near half", "import java.util.*; import java.util.function.*; public class T { static int m() { return Float.floatToIntBits(1.00000005960464477539062500001f); } public static String run() throws Exception { return \"\" + m(); } }", "1065353217"],
    ["qualified new inner", "import java.util.*; import java.util.function.*; public class T { class N { int f() { return 3; } } static int m() { return new T().new N().f(); } public static String run() throws Exception { return \"\" + m(); } }", "3"],
    ["qualified new inherited inner", "import java.util.*; import java.util.function.*; public class T { static class A { class N { int f() { return 4; } } } static class B extends A { } static int m() { return new B().new N().f(); } public static String run() throws Exception { return \"\" + m(); } }", "4"],
    ["bad: qualified new static nested", "import java.util.*; import java.util.function.*; public class T { static class N { } static int m() { Object o = new T().new N(); return 0; } public static String run() throws Exception { return \"\" + m(); } }", /Qualified new of static class T\$N/],
    ["qualified new uses outer field", "import java.util.*; import java.util.function.*; public class T { int v = 9; class N { int f() { return v; } } static int m() { T t = new T(); t.v = 11; return t.new N().f(); } public static String run() throws Exception { return \"\" + m(); } }", "11"],
    ["qualified new generic inner", "import java.util.*; import java.util.function.*; public class T { class N<X> { X x; N(X x) { this.x = x; } } static String m() { return new T().new N<>(\"g\").x; } public static String run() throws Exception { return \"\" + m(); } }", "g"],
    ["super field read", "import java.util.*; import java.util.function.*; public class T { static class A { int v = 3; } static class B extends A { int v = 5; int f() { return super.v * 10 + v; } } static int m() { return new B().f(); } public static String run() throws Exception { return \"\" + m(); } }", "35"],
    ["super field assign", "import java.util.*; import java.util.function.*; public class T { static class A { int v = 3; } static class B extends A { int v = 5; int f() { super.v = 7; super.v += 1; return super.v * 10 + v; } } static int m() { return new B().f(); } public static String run() throws Exception { return \"\" + m(); } }", "85"],
    ["super field incr", "import java.util.*; import java.util.function.*; public class T { static class A { int v = 3; } static class B extends A { int f() { super.v++; return ++super.v; } } static int m() { return new B().f(); } public static String run() throws Exception { return \"\" + m(); } }", "5"],
    ["qualified super field", "import java.util.*; import java.util.function.*; public class T { static class A { int v = 3; } class B extends A { int v = 5; class C { int f() { return B.super.v; } } } static int m() { return new T().new B().new C().f(); } public static String run() throws Exception { return \"\" + m(); } }", "3"],
    ["super static field", "import java.util.*; import java.util.function.*; public class T { static class A { static int s = 4; } static class B extends A { int f() { return super.s; } } static int m() { return new B().f(); } public static String run() throws Exception { return \"\" + m(); } }", "4"],
    ["bad: super field static ctx", "import java.util.*; import java.util.function.*; public class T { static class A { int v = 3; } static class B extends A { static int f() { return super.v; } } static int m() { return B.f(); } public static String run() throws Exception { return \"\" + m(); } }", /Non-static variable super cannot be referenced from a static context/],
    ["super generic field", "import java.util.*; import java.util.function.*; public class T { static class A<X> { X x; } static class B extends A<String> { int f() { super.x = \"ab\"; return super.x.length(); } } static int m() { return new B().f(); } public static String run() throws Exception { return \"\" + m(); } }", "2"],
    ["bad: super field missing", "import java.util.*; import java.util.function.*; public class T { static class A { } static class B extends A { int f() { return super.v; } } static int m() { return new B().f(); } public static String run() throws Exception { return \"\" + m(); } }", /Cannot find symbol: field T\$A\.v/],
    ["bad: while false empty", "import java.util.*; import java.util.function.*; public class T { static int m() { while (false) { } return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Unreachable statement/],
    ["bad: while false semicolon", "import java.util.*; import java.util.function.*; public class T { static int m() { while (false); return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Unreachable statement/],
    ["bad: for false empty", "import java.util.*; import java.util.function.*; public class T { static int m() { for (; false; ) { } return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Unreachable statement/],
    ["for false no body stmt", "import java.util.*; import java.util.function.*; public class T { static int m() { int i = 0; for (; false; i++) ; return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Unreachable statement/],
    ["if false empty ok", "import java.util.*; import java.util.function.*; public class T { static int m() { if (false) { } return 1; } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["bad: labeled after return", "import java.util.*; import java.util.function.*; public class T { static int m() { return 1; l: { } } public static String run() throws Exception { return \"\" + m(); } }", /Unreachable statement/],
    ["bad: empty block after return", "import java.util.*; import java.util.function.*; public class T { static int m() { return 1; { } } public static String run() throws Exception { return \"\" + m(); } }", /Unreachable statement/],
    ["bad: empty stmt after return", "import java.util.*; import java.util.function.*; public class T { static int m() { return 1; ; } public static String run() throws Exception { return \"\" + m(); } }", /Unreachable statement/],
    ["bad: instance init cannot complete", "import java.util.*; import java.util.function.*; public class T { int x; { if (true) throw new RuntimeException(); } T() { } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["instance init throws in if", "import java.util.*; import java.util.function.*; public class T { int x; { if (x > 0) throw new RuntimeException(); x = 2; } static int m() { return new T().x; } public static String run() throws Exception { return \"\" + m(); } }", "2"],
    ["bad: return in initializer", "import java.util.*; import java.util.function.*; public class T { { return; } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /A return statement is not allowed in an initializer/],
    ["bad: return in static init", "import java.util.*; import java.util.function.*; public class T { static { return; } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /A return statement is not allowed in an initializer/],
    ["init labeled break ok", "import java.util.*; import java.util.function.*; public class T { int x; { l: { if (x == 0) break l; x = 3; } x += 1; } static int m() { return new T().x; } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["bad: this() arg reads blank final", "import java.util.*; import java.util.function.*; public class T { final int x; T() { this(x); } T(int v) { x = v; } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Variable x might not have been initialized/],
    ["bad: this() arg reads field", "import java.util.*; import java.util.function.*; public class T { int x = 2; T() { this(x); } T(int v) { } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Cannot reference x before supertype constructor has been called/],
    ["bad: super() arg reads field", "import java.util.*; import java.util.function.*; public class T { static class A { A(int v) { } } static class B extends A { int x = 2; B() { super(x); } } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Cannot reference x before supertype constructor has been called/],
    ["bad: this() arg calls method", "import java.util.*; import java.util.function.*; public class T { int g() { return 1; } T() { this(g()); } T(int v) { } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Cannot reference g\(\) before supertype constructor has been called/],
    ["bad: this() arg uses this", "import java.util.*; import java.util.function.*; public class T { T() { this(this); } T(Object o) { } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Cannot reference this before supertype constructor has been called/],
    ["this() arg static ok", "import java.util.*; import java.util.function.*; public class T { static int g() { return 4; } int y; T() { this(g()); } T(int v) { y = v; } static int m() { return new T().y; } public static String run() throws Exception { return \"\" + m(); } }", "4"],
    ["prologue assigns field", "import java.util.*; import java.util.function.*; public class T { final int x; T(int v) { x = v; super(); } static int m() { return new T(6).x; } public static String run() throws Exception { return \"\" + m(); } }", "6"],
    ["bad: prologue reads field", "import java.util.*; import java.util.function.*; public class T { int x; T(int v) { int y = x; super(); } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Cannot reference x before supertype constructor has been called/],
    ["bad: prologue this method", "import java.util.*; import java.util.function.*; public class T { int g() { return 1; } T(int v) { int y = g(); super(); } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Cannot reference g\(\) before supertype constructor has been called/],
    ["prologue local ok", "import java.util.*; import java.util.function.*; public class T { int y; T(int v) { int z = v * 2; super(); y = z; } static int m() { return new T(3).y; } public static String run() throws Exception { return \"\" + m(); } }", "6"],
    ["bad: prologue new inner", "import java.util.*; import java.util.function.*; public class T { class I { } T(int v) { Object o = new I(); super(); } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Cannot reference this before supertype constructor has been called/],
    ["bad: prologue lambda uses this", "import java.util.*; import java.util.function.*; public class T { int x; T(int v) { Runnable r = () -> System.out.println(x); super(); } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Cannot reference x before supertype constructor has been called/],
    ["prologue outer instance ok", "import java.util.*; import java.util.function.*; public class T { int ov = 8; class I { int y; I() { int z = ov; super(); y = z; } } static int m() { return new T().new I().y; } public static String run() throws Exception { return \"\" + m(); } }", "8"],
    ["bad: prologue assign field with init", "import java.util.*; import java.util.function.*; public class T { int x = 1; T(int v) { x = v; super(); } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Cannot assign x before supertype constructor has been called/],
    ["bad: prologue super field", "import java.util.*; import java.util.function.*; public class T { static class A { int v; } static class B extends A { B() { int z = super.v; super(); } } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Cannot reference super before supertype constructor has been called/],
    ["bad: prologue this.x read", "import java.util.*; import java.util.function.*; public class T { int x; T(int v) { int y = this.x; super(); } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Cannot reference this before supertype constructor has been called/],
    ["prologue this.x assign", "import java.util.*; import java.util.function.*; public class T { final int x; T(int v) { this.x = v; super(); } static int m() { return new T(9).x; } public static String run() throws Exception { return \"\" + m(); } }", "9"],
    ["bad: canonical param name differs", "import java.util.*; import java.util.function.*; public class T { record R(int a) { R(int b) { this.a = b; } } static int m() { return new R(1).a(); } public static String run() throws Exception { return \"\" + m(); } }", /Invalid canonical constructor in record R: its parameter names must be those of the components/],
    ["bad: canonical throws", "import java.util.*; import java.util.function.*; public class T { record R(int a) { R(int a) throws Exception { this.a = a; } } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Invalid canonical constructor in record R: it must not throw/],
    ["bad: canonical calls this", "import java.util.*; import java.util.function.*; public class T { record R(int a) { R(int a) { this(a, 0); } R(int a, int b) { this.a = a; } } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Invalid canonical constructor in record R: it must not invoke another constructor/],
    ["bad: canonical less access", "import java.util.*; import java.util.function.*; public class T { public record R(int a) { R(int a) { this.a = a; } } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Invalid canonical constructor in record R: it must be at least as accessible as the record/],
    ["bad: compact assigns field", "import java.util.*; import java.util.function.*; public class T { record R(int a) { R { this.a = 1; } } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Invalid compact constructor in record R: it must not assign the fields/],
    ["bad: compact return", "import java.util.*; import java.util.function.*; public class T { record R(int a) { R { if (a < 0) return; } } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Invalid compact constructor in record R: it must not return/],
    ["bad: canonical generic", "import java.util.*; import java.util.function.*; public class T { record R(int a) { <X> R(int a) { this.a = a; } } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Invalid canonical constructor in record R: it must not be generic/],
    ["bad: canonical varargs mismatch", "import java.util.*; import java.util.function.*; public class T { record R(int... a) { R(int[] a) { this.a = a; } } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Invalid canonical constructor in record R: it must be of variable arity exactly when the last component is/],
    ["canonical ok", "import java.util.*; import java.util.function.*; public class T { record R(int a) { R(int a) { this.a = a * 2; } } static int m() { return new R(2).a(); } public static String run() throws Exception { return \"\" + m(); } }", "4"],
    ["compact ok", "import java.util.*; import java.util.function.*; public class T { record R(int a) { R { a = a * 3; } } static int m() { return new R(2).a(); } public static String run() throws Exception { return \"\" + m(); } }", "6"],
    ["bad: canonical not assigning", "import java.util.*; import java.util.function.*; public class T { record R(int a) { R(int a) { } } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Variable a might not have been initialized/],
    ["bad: canonical type differs generic", "import java.util.*; import java.util.function.*; public class T { record R<X>(List<X> a) { R(List a) { this.a = a; } } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Invalid canonical constructor in record R: its parameter types must be those of the components/],
    ["bad: record explicit field", "import java.util.*; import java.util.function.*; public class T { record R(int a) { int b; } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /A record cannot declare instance fields at line 1:90/],
    ["bad: accessor wrong type", "import java.util.*; import java.util.function.*; public class T { record R(int a) { public long a() { return a; } } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Invalid accessor method a\(\) in record R: its return type must be the type of the component/],
    ["bad: accessor not public", "import java.util.*; import java.util.function.*; public class T { record R(int a) { int a() { return a; } } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Invalid accessor method a\(\) in record R: it must be public/],
    ["bad: accessor throws", "import java.util.*; import java.util.function.*; public class T { record R(int a) { public int a() throws Exception { return a; } } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Invalid accessor method a\(\) in record R: it must not throw/],
    ["bad: accessor static", "import java.util.*; import java.util.function.*; public class T { record R(int a) { public static int a() { return 0; } } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Invalid accessor method a\(\) in record R: it must not be static/],
    ["bad: record instance initializer", "import java.util.*; import java.util.function.*; public class T { record R(int a) { { } } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /A record cannot declare instance initializers at line 1:85/],
    ["bad: record native method", "import java.util.*; import java.util.function.*; public class T { record R(int a) { native void f(); } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /A record cannot declare native methods at line 1:92/],
    ["bad: record extends", "import java.util.*; import java.util.function.*; public class T { static class A { } record R(int a) extends A { } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /No extends clause allowed for record declarations at line 1:102/],
    ["bad: record abstract", "import java.util.*; import java.util.function.*; public class T { abstract record R(int a) { } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /modifier abstract not allowed here/],
    ["bad: record component name clone", "import java.util.*; import java.util.function.*; public class T { record R(int clone) { } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Illegal record component name clone at line 1:87/],
    ["bad: record component name hashCode", "import java.util.*; import java.util.function.*; public class T { record R(int hashCode) { } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Illegal record component name hashCode at line 1:90/],
    ["prologue lambda no this", "import java.util.*; import java.util.function.*; public class T { int y; T(int v) { IntSupplier s = () -> v * 2; super(); y = s.getAsInt(); } static int m() { return new T(3).y; } public static String run() throws Exception { return \"\" + m(); } }", "6"],
    ["prologue anon class", "import java.util.*; import java.util.function.*; public class T { int y; T(int v) { IntSupplier s = new IntSupplier() { public int getAsInt() { return v + 1; } }; super(); y = s.getAsInt(); } static int m() { return new T(3).y; } public static String run() throws Exception { return \"\" + m(); } }", "4"],
    ["prologue local class", "import java.util.*; import java.util.function.*; public class T { int y; T(int v) { class L { int g() { return v + 2; } } int z = new L().g(); super(); y = z; } static int m() { return new T(3).y; } public static String run() throws Exception { return \"\" + m(); } }", "5"],
    ["bad: assign before this()", "import java.util.*; import java.util.function.*; public class T { final int x; T() { x = 1; this(2); } T(int v) { x = v; } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Variable x might already have been assigned/],
    ["bad: assign nonfinal before this()", "import java.util.*; import java.util.function.*; public class T { int x; T() { x = 1; this(2); } T(int v) { } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["prologue static method call", "import java.util.*; import java.util.function.*; public class T { static int g(int v) { return v + 1; } int y; T(int v) { int z = g(v); super(); y = z; } static int m() { return new T(3).y; } public static String run() throws Exception { return \"\" + m(); } }", "4"],
    ["prologue assign then read after", "import java.util.*; import java.util.function.*; public class T { final int x; T(int v) { x = v; super(); } int g() { return x; } static int m() { return new T(4).g(); } public static String run() throws Exception { return \"\" + m(); } }", "4"],
    ["bad: prologue read after assign", "import java.util.*; import java.util.function.*; public class T { final int x; T(int v) { x = v; int y = x; super(); } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Cannot reference x before supertype constructor has been called/],
    ["bad: init assigns final assigned in prologue", "import java.util.*; import java.util.function.*; public class T { final int x; { x = 2; } T(int v) { x = v; super(); } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Variable x might already have been assigned/],
    ["bad: prologue inherited field assign", "import java.util.*; import java.util.function.*; public class T { static class A { int a; } static class B extends A { B() { a = 1; super(); } } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Cannot assign a before supertype constructor has been called/],
    ["prologue switch expr", "import java.util.*; import java.util.function.*; public class T { int y; T(int v) { int z = switch (v) { case 1 -> 10; default -> 20; }; super(); y = z; } static int m() { return new T(1).y; } public static String run() throws Exception { return \"\" + m(); } }", "10"],
    ["prologue try", "import java.util.*; import java.util.function.*; public class T { int y; T(int v) { int z; try { z = Integer.parseInt(\"5\"); } catch (RuntimeException e) { z = 0; } super(); y = z + v; } static int m() { return new T(1).y; } public static String run() throws Exception { return \"\" + m(); } }", "6"],
    ["bad: prologue this qualified own", "import java.util.*; import java.util.function.*; public class T { int x; T(int v) { int y = T.this.x; super(); } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Cannot reference this before supertype constructor has been called/],
    ["bad: prologue return", "import java.util.*; import java.util.function.*; public class T { T(int v) { if (v > 0) return; super(); } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /A return statement is not allowed before an explicit constructor invocation/],
    ["record compact prologue? implicit", "import java.util.*; import java.util.function.*; public class T { record R(int a) { R { a = a + 1; } } static int m() { return new R(1).a(); } public static String run() throws Exception { return \"\" + m(); } }", "2"],
    ["bad: instance init while true", "import java.util.*; import java.util.function.*; public class T { { while (true) { } } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /An initializer must be able to complete normally/],
    ["bad: static init while true", "import java.util.*; import java.util.function.*; public class T { static { while (true) { } } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /An initializer must be able to complete normally/],
    ["bad: instance init throw", "import java.util.*; import java.util.function.*; public class T { { throw new RuntimeException(); } T() throws RuntimeException { } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /An initializer must be able to complete normally/],
    ["record varargs call", "import java.util.*; import java.util.function.*; public class T { record R(int... a) { } static int m() { return new R(1, 2, 3).a().length; } public static String run() throws Exception { return \"\" + m(); } }", "3"],
    ["record explicit varargs canonical", "import java.util.*; import java.util.function.*; public class T { record R(int... a) { R(int... a) { this.a = a; } } static int m() { return new R(1, 2).a().length; } public static String run() throws Exception { return \"\" + m(); } }", "2"],
    ["prologue constant field read", "import java.util.*; import java.util.function.*; public class T { final int K = 1; int y; T(int v) { int z = K; super(); y = z; } static int m() { return new T(1).y; } public static String run() throws Exception { return \"\" + m(); } }", /Cannot reference K before supertype constructor has been called/],
    ["record compact with lambda return", "import java.util.*; import java.util.function.*; public class T { record R(int a) { R { Runnable r = () -> { return; }; r.run(); } } static int m() { return new R(3).a(); } public static String run() throws Exception { return \"\" + m(); } }", "3"],
    ["record static field ok", "import java.util.*; import java.util.function.*; public class T { record R(int a) { static int s = 2; } static int m() { return new R(3).a() + R.s; } public static String run() throws Exception { return \"\" + m(); } }", "5"],
    ["record static init ok", "import java.util.*; import java.util.function.*; public class T { record R(int a) { static int s; static { s = 5; } } static int m() { return R.s; } public static String run() throws Exception { return \"\" + m(); } }", "5"],
    ["record accessor explicit ok", "import java.util.*; import java.util.function.*; public class T { record R(int a) { public int a() { return a + 1; } } static int m() { return new R(3).a(); } public static String run() throws Exception { return \"\" + m(); } }", "4"],
    ["bad: record component final", "import java.util.*; import java.util.function.*; public class T { record R(final int a) { } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Record component a cannot have modifiers at line 1:89/],
    ["bad: enum extends", "import java.util.*; import java.util.function.*; public class T { enum E extends Object { A } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /No extends clause allowed for enum declarations at line 1:74/],
    ["record private canonical in private record", "import java.util.*; import java.util.function.*; public class T { private record R(int a) { private R(int a) { this.a = a; } } static int m() { return new R(2).a(); } public static String run() throws Exception { return \"\" + m(); } }", "2"],
    ["ctor with init and super", "import java.util.*; import java.util.function.*; public class T { int a = 1; final int b; T() { super(); b = a + 1; } static int m() { return new T().b; } public static String run() throws Exception { return \"\" + m(); } }", "2"],
    ["bad: ctor reads blank before init", "import java.util.*; import java.util.function.*; public class T { final int b; int c = b; T() { b = 1; } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Variable b might not have been initialized/],
    ["ctor this() then use", "import java.util.*; import java.util.function.*; public class T { final int b; T() { this(3); } T(int v) { b = v; } static int m() { return new T().b; } public static String run() throws Exception { return \"\" + m(); } }", "3"],
    ["bad: ctor this() then assign", "import java.util.*; import java.util.function.*; public class T { final int b; T() { this(3); b = 4; } T(int v) { b = v; } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Variable b might already have been assigned/],
    ["bad: init assigns then ctor assigns", "import java.util.*; import java.util.function.*; public class T { final int b; { b = 1; } T() { b = 2; } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Variable b might already have been assigned/],
    ["init assigns blank", "import java.util.*; import java.util.function.*; public class T { final int b; { b = 1; } T() { } static int m() { return new T().b; } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["bad: prologue assign then init assigns", "import java.util.*; import java.util.function.*; public class T { final int b; { b = 1; } T() { b = 2; super(); } static int m() { return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Variable b might already have been assigned/],
    ["labeled loop false body", "import java.util.*; import java.util.function.*; public class T { static int m() { l: while (true) { break l; } return 1; } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["bad: do while false body unreachable?", "import java.util.*; import java.util.function.*; public class T { static int m() { do { } while (false); return 1; } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["for false empty update", "import java.util.*; import java.util.function.*; public class T { static int m() { for (int i = 0; false; ) ; return 1; } public static String run() throws Exception { return \"\" + m(); } }", /Unreachable statement/],
    ["lib max compareTo", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static int m() { return Collections.max(List.of(\"a\", \"c\")).compareTo(\"b\"); } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["lib min of ints", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static int m() { return Collections.min(List.of(3, 1, 2)) + 0; } public static String run() throws Exception { return \"\" + m(); } }", "1"],
    ["lib sort comparable", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static String m() { List<String> l = new ArrayList<>(List.of(\"b\", \"a\")); Collections.sort(l); return l.toString(); } public static String run() throws Exception { return \"\" + m(); } }", "[a, b]"],
    ["lib stream sorted max", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static String m() { return Stream.of(\"x\", \"z\", \"y\").max(Comparator.naturalOrder()).get(); } public static String run() throws Exception { return \"\" + m(); } }", "z"],
    ["lib enum valueOf generic", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { enum E { A, B } static String m() { return Enum.valueOf(E.class, \"B\").name(); } public static String run() throws Exception { return \"\" + m(); } }", "B"],
    ["lib comparator comparing", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { record P(String n, int a) { } static String m() { List<P> l = new ArrayList<>(List.of(new P(\"b\", 2), new P(\"a\", 1))); l.sort(Comparator.comparing(P::a)); return l.get(0).n(); } public static String run() throws Exception { return \"\" + m(); } }", "a"],
    ["cast lambda value mismatch", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static int m() { return ((IntSupplier) () -> \"s\").getAsInt(); } public static String run() throws Exception { return \"\" + m(); } }", /Type mismatch for return in lambda\$m\$0: cannot assign Ljava\/lang\/String; to I/],
    ["cast default method interface", "import java.util.*; import java.util.function.*; import java.util.concurrent.Callable; public class T { static String m() { Function<String, String> f = ((Function<String, String>) s -> s + \"1\").andThen(s -> s + \"2\"); return f.apply(\"0\"); } public static String run() throws Exception { return \"\" + m(); } }", "012"],
    ["poly cast int", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static MethodHandle len() throws Throwable { return MethodHandles.lookup().findVirtual(String.class, \"length\", MethodType.methodType(int.class)); } static MethodHandle cat() throws Throwable { return MethodHandles.lookup().findVirtual(String.class, \"concat\", MethodType.methodType(String.class, String.class)); } static int m() throws Throwable { return (int) len().invokeExact(\"abc\"); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["poly cast String", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static MethodHandle len() throws Throwable { return MethodHandles.lookup().findVirtual(String.class, \"length\", MethodType.methodType(int.class)); } static MethodHandle cat() throws Throwable { return MethodHandles.lookup().findVirtual(String.class, \"concat\", MethodType.methodType(String.class, String.class)); } static String m() throws Throwable { return (String) cat().invokeExact(\"ab\", \"c\"); } public static String run() throws Throwable { return \"\" + m(); } }", "abc"],
    ["poly cast parenthesized", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static MethodHandle len() throws Throwable { return MethodHandles.lookup().findVirtual(String.class, \"length\", MethodType.methodType(int.class)); } static MethodHandle cat() throws Throwable { return MethodHandles.lookup().findVirtual(String.class, \"concat\", MethodType.methodType(String.class, String.class)); } static int m() throws Throwable { return (int) (len().invokeExact(\"abc\")); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["poly no cast invoke", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static MethodHandle len() throws Throwable { return MethodHandles.lookup().findVirtual(String.class, \"length\", MethodType.methodType(int.class)); } static MethodHandle cat() throws Throwable { return MethodHandles.lookup().findVirtual(String.class, \"concat\", MethodType.methodType(String.class, String.class)); } static Object m() throws Throwable { Object o = len().invoke(\"abc\"); return o; } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["poly statement", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static MethodHandle len() throws Throwable { return MethodHandles.lookup().findVirtual(String.class, \"length\", MethodType.methodType(int.class)); } static MethodHandle cat() throws Throwable { return MethodHandles.lookup().findVirtual(String.class, \"concat\", MethodType.methodType(String.class, String.class)); } static int m() throws Throwable { cat().invoke(\"a\", \"b\"); return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["poly cast long widening", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static MethodHandle len() throws Throwable { return MethodHandles.lookup().findVirtual(String.class, \"length\", MethodType.methodType(int.class)); } static MethodHandle cat() throws Throwable { return MethodHandles.lookup().findVirtual(String.class, \"concat\", MethodType.methodType(String.class, String.class)); } static long m() throws Throwable { return (long) len().invoke(\"abc\"); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["poly cast generic", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static MethodHandle len() throws Throwable { return MethodHandles.lookup().findVirtual(String.class, \"length\", MethodType.methodType(int.class)); } static MethodHandle cat() throws Throwable { return MethodHandles.lookup().findVirtual(String.class, \"concat\", MethodType.methodType(String.class, String.class)); } static List<String> m() throws Throwable { MethodHandle h = MethodHandles.lookup().findVirtual(List.class, \"subList\", MethodType.methodType(List.class, new Class<?>[] { int.class, int.class })); List<String> l = List.of(\"x\", \"y\"); return (List<String>) h.invokeExact(l, 0, 1); } public static String run() throws Throwable { return \"\" + m(); } }", "[x]"],
    ["isect assign first bound", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} interface B { int b(); } static class Both implements A, B { public int b() { return 1; } } static class OnlyA implements A {} interface C {} static class AC implements A, C {} static int m() { Object o = new Both(); var x = (A & B) o; A a = new OnlyA(); x = a; return x.b(); } public static String run() throws Throwable { return \"\" + m(); } }", /Type mismatch for local 'x': cannot assign T\.A to T\.A&T\.B/],
    ["isect assign other isect", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} interface B { int b(); } static class Both implements A, B { public int b() { return 1; } } static class OnlyA implements A {} interface C {} static class AC implements A, C {} static int m() { Object o = new Both(); var x = (A & B) o; var y = (A & C) (Object) new AC(); x = y; return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /Type mismatch for local 'x': cannot assign T\.A&T\.C to T\.A&T\.B/],
    ["isect assign same isect", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} interface B { int b(); } static class Both implements A, B { public int b() { return 1; } } static class OnlyA implements A {} interface C {} static class AC implements A, C {} static int m() { Object o = new Both(); var x = (A & B) o; var y = (A & B) o; x = y; return x.b(); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["isect conditional lub", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} interface B { int b(); } static class Both implements A, B { public int b() { return 1; } } static class OnlyA implements A {} interface C {} static class AC implements A, C {} static int m(boolean f) { Object o = new Both(); var x = (A & B) o; A a = new OnlyA(); var y = f ? x : a; return y.b(); } public static String run() throws Throwable { return \"\" + m(true); } }", /Cannot find symbol: method T\$A\.b\(\)/],
    ["isect conditional same", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} interface B { int b(); } static class Both implements A, B { public int b() { return 1; } } static class OnlyA implements A {} interface C {} static class AC implements A, C {} static int m(boolean f) { Object o = new Both(); var x = (A & B) o; var y = f ? x : (A & B) o; return y.b(); } public static String run() throws Throwable { return \"\" + m(true); } }", "1"],
    ["isect to bound ok", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} interface B { int b(); } static class Both implements A, B { public int b() { return 1; } } static class OnlyA implements A {} interface C {} static class AC implements A, C {} static int m() { var x = (A & B) (Object) new Both(); A a = x; B b = x; return b.b(); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tv arg isect", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} interface B { int b(); } static class Both implements A, B { public int b() { return 1; } } static class OnlyA implements A {} interface C {} static class AC implements A, C {} static <X extends A & B> int g(X x) { return x.b(); } static int m() { A a = new OnlyA(); return g(a); } public static String run() throws Throwable { return \"\" + m(); } }", /Cannot find symbol: method T\.g\(LT\$A;\)/],
    ["tv arg isect ok", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} interface B { int b(); } static class Both implements A, B { public int b() { return 1; } } static class OnlyA implements A {} interface C {} static class AC implements A, C {} static <X extends A & B> int g(X x) { return x.b(); } static int m() { return g(new Both()); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tv assign bound to var", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} interface B { int b(); } static class Both implements A, B { public int b() { return 1; } } static class OnlyA implements A {} interface C {} static class AC implements A, C {} static <X extends A> int g(X x, A a) { x = a; return 0; } static int m() { return g(new OnlyA(), new OnlyA()); } public static String run() throws Throwable { return \"\" + m(); } }", /Type mismatch for local 'x': cannot assign T\.A to X/],
    ["tv assign var to bound", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} interface B { int b(); } static class Both implements A, B { public int b() { return 1; } } static class OnlyA implements A {} interface C {} static class AC implements A, C {} static <X extends A> int g(X x) { A a = x; return a == x ? 1 : 0; } static int m() { return g(new OnlyA()); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tv two vars same bound", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} interface B { int b(); } static class Both implements A, B { public int b() { return 1; } } static class OnlyA implements A {} interface C {} static class AC implements A, C {} static <X extends A, Y extends A> int g(X x, Y y) { x = y; return 0; } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /Type mismatch for local 'x': cannot assign Y to X/],
    ["tv var bound chain", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} interface B { int b(); } static class Both implements A, B { public int b() { return 1; } } static class OnlyA implements A {} interface C {} static class AC implements A, C {} static <X extends A, Y extends X> int g(X x, Y y) { x = y; A a = y; return a == x ? 1 : 0; } static int m() { OnlyA o = new OnlyA(); return g(o, o); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tv isect var to isect", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} interface B { int b(); } static class Both implements A, B { public int b() { return 1; } } static class OnlyA implements A {} interface C {} static class AC implements A, C {} static <X extends A & B> int g(Object o) { var v = (A & B) o; X x = v; return 0; } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /Type mismatch for local 'x': cannot assign T\.A&T\.B to X/],
    ["tv isect var to each bound", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} interface B { int b(); } static class Both implements A, B { public int b() { return 1; } } static class OnlyA implements A {} interface C {} static class AC implements A, C {} static <X extends A & B> int g(X x) { A a = x; B b = x; return b.b(); } static int m() { return g(new Both()); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tv lambda target", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static <F extends Runnable> int g() { F f = () -> {}; return 0; } static int m() { return g(); } public static String run() throws Throwable { return \"\" + m(); } }", /incompatible types: F is not a functional interface/],
    ["tv method ref target", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static <F extends Supplier<String>> int g() { F f = String::new; return 0; } static int m() { return g(); } public static String run() throws Throwable { return \"\" + m(); } }", /incompatible types: F is not a functional interface/],
    ["tv instanceof", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static <X> boolean g(Object o) { return o instanceof X; } static boolean m() { return g(1); } public static String run() throws Throwable { return \"\" + m(); } }", /Ljava\/lang\/Object; cannot be safely cast to Ljava\/lang\/Object; with its type arguments/],
    ["tv array creation", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static <X> Object g() { return new X[2]; } static Object m() { return g() != null; } public static String run() throws Throwable { return \"\" + m(); } }", /Generic array creation/],
    ["generic array creation", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static Object m() { return new List<String>[2]; } public static String run() throws Throwable { return \"\" + m(); } }", /Generic array creation/],
    ["wildcard array creation", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static int m() { List<?>[] a = new List<?>[2]; return a.length; } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["tv switch unconditional other bound", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} interface B { int b(); } static class Both implements A, B { public int b() { return 1; } } static class OnlyA implements A {} interface C {} static class AC implements A, C {} static <X extends A & B> int g(X x) { return switch (x) { case B b -> b.b(); }; } static int m() { return g(new Both()); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tv cast to var", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} interface B { int b(); } static class Both implements A, B { public int b() { return 1; } } static class OnlyA implements A {} interface C {} static class AC implements A, C {} static <X extends A> X g(Object o) { return (X) o; } static int m() { A a = T.<A>g(new OnlyA()); return a != null ? 1 : 0; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tv ternary vars", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} interface B { int b(); } static class Both implements A, B { public int b() { return 1; } } static class OnlyA implements A {} interface C {} static class AC implements A, C {} static <X extends A, Y extends A> A g(boolean f, X x, Y y) { var z = f ? x : y; return z; } static int m() { return g(true, new OnlyA(), new OnlyA()) != null ? 1 : 0; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["isect repeated", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} static Object m() { Object o = null; return (A & A) o; } public static String run() throws Throwable { return \"\" + m(); } }", /repeated interface/],
    ["isect unrelated defaults", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A { default int f() { return 1; } } interface B { default int f() { return 2; } } static Object m() { Object o = null; return (A & B) o; } public static String run() throws Throwable { return \"\" + m(); } }", /types A and B are incompatible; INT#1 inherits unrelated defaults for f\(\)/],
    ["isect abstract and default", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A { default int f() { return 1; } } interface B { int f(); } static Object m() { Object o = null; return (A & B) o; } public static String run() throws Throwable { return \"\" + m(); } }", /types A and B are incompatible; INT#1 inherits abstract and default for f\(\)/],
    ["isect unrelated returns", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A { int f(); } interface B { long f(); } static Object m() { Object o = null; return (A & B) o; } public static String run() throws Throwable { return \"\" + m(); } }", /types A and B are incompatible; both define f\(\), but with unrelated return types/],
    ["isect override default ok", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A { default int f() { return 1; } } interface B extends A { default int f() { return 2; } } static class K implements B {} static int m() { Object o = new K(); return ((A & B) o).f(); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["isect final class", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} static Object m() { Integer i = 1; return (Integer & A) i; } public static String run() throws Throwable { return \"\" + m(); } }", /Invalid cast from Integer to Integer&T\.A/],
    ["isect object additional", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} static Object m() { Object o = null; return (A & Object) o; } public static String run() throws Throwable { return \"\" + m(); } }", /interface expected here/],
    ["isect object first", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} static Object m() { Object o = null; return (Object & A) o; } public static String run() throws Throwable { return \"\" + m(); } }", "null"],
    ["isect two classes", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class K {} static class L {} static Object m() { Object o = null; return (K & L) o; } public static String run() throws Throwable { return \"\" + m(); } }", /interface expected here/],
    ["isect different parameterizations", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface P<Q> {} static Object m() { Object o = null; return (P<String> & Comparable<String> & Serializable) o != null; } public static String run() throws Throwable { return \"\" + m(); } }", "false"],
    ["cast final class unrelated iface", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static Object m() { Object r = (Runnable) \"abc\"; return r; } public static String run() throws Throwable { return \"\" + m(); } }", /Invalid cast from Ljava\/lang\/String; to Ljava\/lang\/Runnable;/],
    ["cast final boxed unrelated iface", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static Object m() { Integer i = 1; return (Runnable) i; } public static String run() throws Throwable { return \"\" + m(); } }", /Invalid cast from Ljava\/lang\/Integer; to Ljava\/lang\/Runnable;/],
    ["cast iface to final class", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static Object m() { Runnable r = () -> {}; return (String) r; } public static String run() throws Throwable { return \"\" + m(); } }", /Invalid cast from Ljava\/lang\/Runnable; to Ljava\/lang\/String;/],
    ["cast final implementing ok", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static Object m() { Comparable<String> c = \"x\"; return (String) c; } public static String run() throws Throwable { return \"\" + m(); } }", "x"],
    ["cast final record unrelated", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { record R() {} interface A {} static Object m() { R r = new R(); return (A) r; } public static String run() throws Throwable { return \"\" + m(); } }", /Invalid cast from LT\$R; to LT\$A;/],
    ["cast final enum unrelated", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { enum E { X } interface A {} static Object m() { E e = E.X; return (A) e; } public static String run() throws Throwable { return \"\" + m(); } }", /Invalid cast from LT\$E; to LT\$A;/],
    ["cast nonfinal class to iface ok", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class K {} interface A {} static Object m() { K k = new K(); return (A) k != null; } public static String run() throws Throwable { return \"\" + \"skip\"; } }", "skip"],
    ["tvar repeated bound", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} static <X extends A & A> int g() { return 0; } static int m() { return g(); } public static String run() throws Throwable { return \"\" + m(); } }", /repeated interface/],
    ["tvar class additional bound", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static <X extends Runnable & Number> int g() { return 0; } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /interface expected here/],
    ["tvar var then bound", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} static <Y, X extends Y & A> int g() { return 0; } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /a type variable may not be followed by other bounds/],
    ["tvar unrelated defaults", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A { default int f() { return 1; } } interface B { default int f() { return 2; } } static <X extends A & B> int g() { return 0; } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /types A and B are incompatible; INT#1 inherits unrelated defaults for f\(\)/],
    ["tvar final bound ok", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static <X extends Integer> int g(X x) { return x + 1; } static int m() { return g(2); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["class tvar repeated", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} static class K<X extends A & A> {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /repeated interface/],
    ["class missing impl", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class K implements Runnable {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /K is not abstract and does not override abstract method run\(\) in Runnable/],
    ["class missing impl abstract ok", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static abstract class K implements Runnable {} static class L extends K { public void run() {} } static int m() { new L().run(); return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["class missing impl from abstract", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static abstract class K { abstract int f(); } static class L extends K {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /L is not abstract and does not override abstract method f\(\) in K/],
    ["anon missing impl", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static int m() { Runnable r = new Runnable() {}; return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /T\.1 is not abstract and does not override abstract method run\(\) in Runnable/],
    ["class repeated iface", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class K implements Runnable, Runnable { public void run() {} } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /repeated interface/],
    ["class extends iface", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class K extends Runnable {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /no interface expected here/],
    ["class implements class", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class S {} static class K implements S {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /interface expected here/],
    ["iface extends class", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class S {} interface I extends S {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /interface expected here/],
    ["class extends final", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static final class S {} static class K extends S {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /cannot inherit from final S/],
    ["class extends String", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class K extends String {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /cannot inherit from final String/],
    ["class extends record", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { record R() {} static class K extends R {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /cannot inherit from final R/],
    ["class extends enum", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { enum E { X } static class K extends E {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /cannot inherit from final E/],
    ["class unrelated defaults", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A { default int f() { return 1; } } interface B { default int f() { return 2; } } static class K implements A, B {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /types A and B are incompatible; K inherits unrelated defaults for f\(\)/],
    ["class resolves defaults", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A { default int f() { return 1; } } interface B { default int f() { return 2; } } static class K implements A, B { public int f() { return A.super.f() + B.super.f(); } } static int m() { return new K().f(); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["class abstract and default", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A { default int f() { return 1; } } interface B { int f(); } static class K implements A, B {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /types A and B are incompatible; K inherits abstract and default for f\(\)/],
    ["abstract class abstract and default", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A { default int f() { return 1; } } interface B { int f(); } static abstract class K implements A, B {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /types A and B are incompatible; K inherits abstract and default for f\(\)/],
    ["iface unrelated defaults", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A { default int f() { return 1; } } interface B { default int f() { return 2; } } interface C extends A, B {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /types A and B are incompatible; C inherits unrelated defaults for f\(\)/],
    ["iface abstract and default", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A { default int f() { return 1; } } interface B { int f(); } interface C extends A, B {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /types A and B are incompatible; C inherits abstract and default for f\(\)/],
    ["class superclass wins over default", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A { default int f() { return 1; } } interface B { default int f() { return 2; } } static class S { public int f() { return 3; } } static class K extends S implements A, B {} static int m() { return new K().f(); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["class weaker access", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class K implements Runnable { void run() {} } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /run\(\) in K cannot implement run\(\) in Runnable; attempting to assign weaker access privileges; was public/],
    ["class weaker access protected", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class S { public void f() {} } static class K extends S { protected void f() {} } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /f\(\) in K cannot override f\(\) in S; attempting to assign weaker access privileges; was public/],
    ["class inherited weaker access", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface I { void f(); } static class S { void f() {} } static class K extends S implements I {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /f\(\) in S cannot implement f\(\) in I; attempting to assign weaker access privileges; was public/],
    ["class inherited public ok", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface I { int f(); } static class S { public int f() { return 4; } } static class K extends S implements I {} static int m() { I i = new K(); return i.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "4"],
    ["override return incompatible", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class S { int f() { return 0; } } static class K extends S { long f() { return 0; } } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /f\(\) in K cannot override f\(\) in S; return type long is not compatible with int/],
    ["override return covariant", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class S { Object f() { return 0; } } static class K extends S { String f() { return \"k\"; } } static Object m() { S s = new K(); return s.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "k"],
    ["override return primitive vs ref", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class S { Object f() { return 0; } } static class K extends S { int f() { return 0; } } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /f\(\) in K cannot override f\(\) in S; return type int is not compatible with Object/],
    ["implement return incompatible", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface I { int f(); } static class K implements I { public long f() { return 0; } } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /f\(\) in K cannot implement f\(\) in I; return type long is not compatible with int/],
    ["inherited return incompatible", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface I { int f(); } static class S { public long f() { return 0; } } static class K extends S implements I {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /f\(\) in S cannot implement f\(\) in I; return type long is not compatible with int/],
    ["override final", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class S { final void f() {} } static class K extends S { void f() {} } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /f\(\) in K cannot override f\(\) in S; overridden method is final/],
    ["static hides instance", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class S { void f() {} } static class K extends S { static void f() {} } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /f\(\) in K cannot override f\(\) in S; overriding method is static/],
    ["instance overrides static", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class S { static void f() {} } static class K extends S { void f() {} } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /f\(\) in K cannot override f\(\) in S; overridden method is static/],
    ["static hides static ok", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class S { static int f() { return 1; } } static class K extends S { static int f() { return 2; } } static int m() { return K.f() * 10 + S.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "21"],
    ["override throws broader", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class S { void f() throws IOException {} } static class K extends S { void f() throws Exception {} } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /f\(\) in K cannot override f\(\) in S; overridden method does not throw Exception/],
    ["override throws narrower ok", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class S { void f() throws Exception {} } static class K extends S { void f() throws IOException {} } static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["override throws unchecked ok", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class S { void f() {} } static class K extends S { void f() throws RuntimeException {} } static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["implement throws broader", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class K implements Runnable { public void run() throws Exception {} } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /run\(\) in K cannot implement run\(\) in Runnable; overridden method does not throw Exception/],
    ["override generic method ok", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface I { <Q> Q f(Q q); } static class K implements I { public <Q> Q f(Q q) { return q; } } static Object m() { I i = new K(); return i.f(\"g\"); } public static String run() throws Throwable { return \"\" + m(); } }", "g"],
    ["override parameterized ok", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface I<Q> { Q f(Q q); } static class K implements I<String> { public String f(String q) { return q + q; } } static Object m() { I<String> i = new K(); return i.f(\"g\"); } public static String run() throws Throwable { return \"\" + m(); } }", "gg"],
    ["override bridge return", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface I<Q> { Q f(); } static class K implements I<String> { public String f() { return \"b\"; } } static Object m() { I<String> i = new K(); return i.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "b"],
    ["enum constant bodies implement", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface I { int f(); } enum E implements I { X { public int f() { return 7; } } } static int m() { return E.X.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "7"],
    ["enum abstract method bodies", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { enum E { X { int f() { return 8; } }; abstract int f(); } static int m() { return E.X.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "8"],
    ["enum missing impl", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface I { int f(); } enum E implements I { X } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /E is not abstract and does not override abstract method f\(\) in I/],
    ["enum abstract no body", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { enum E { X; abstract int f(); } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /E is not abstract and does not override abstract method f\(\) in E/],
    ["record missing impl", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface I { int f(); } record R() implements I {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /R is not abstract and does not override abstract method f\(\) in I/],
    ["record accessor implements", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface I { int x(); } record R(int x) implements I {} static int m() { I i = new R(5); return i.x(); } public static String run() throws Throwable { return \"\" + m(); } }", "5"],
    ["duplicate method", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static void f() {} static void f() {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /method f\(\) is already defined in T/],
    ["duplicate method return differs", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static int f() { return 0; } static long f() { return 0; } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /method f\(\) is already defined in T/],
    ["duplicate method erasure clash", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static void f(List<String> l) {} static void f(List<Integer> l) {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /name clash: f\(List\) and f\(List\) have the same erasure/],
    ["duplicate ctor", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class K { K(int a) {} K(int b) {} } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /constructor K\(int\) is already defined in K/],
    ["duplicate method tv erasure", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static <X> void f(X x) {} static void f(Object o) {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /name clash: <X>f\(X\) and f\(Object\) have the same erasure/],
    ["overload ok", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static int f(int x) { return 1; } static int f(long x) { return 2; } static int m() { return f(1) * 10 + f(1L); } public static String run() throws Throwable { return \"\" + m(); } }", "12"],
    ["class different parameterizations", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface P<Q> {} interface R2 extends P<Integer> {} static class K implements P<String>, R2 {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /P cannot be inherited with different arguments/],
    ["class same parameterization ok", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface P<Q> {} interface R2 extends P<String> {} static class K implements P<String>, R2 {} static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["default overrides object method", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface I { default String toString() { return \"\"; } } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /default method toString in I overrides a member of java\.lang\.Object/],
    ["isect same sam", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A { int f(); } interface B { int f(); } static int m() { A a = (A & B) () -> 3; return a.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["isect same sam via B", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A { int f(); } interface B { int f(); } static int m() { var x = (A & B) () -> 3; B b = x; return b.f() + x.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "6"],
    ["isect covariant sam", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A { Number f(); } interface B { Integer f(); } static int m() { A a = (A & B) () -> 3; return a.f().intValue(); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["isect covariant sam via B", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A { Number f(); } interface B { Integer f(); } static int m() { var x = (A & B) () -> 3; B b = x; A a = x; return b.f() + a.f().intValue(); } public static String run() throws Throwable { return \"\" + m(); } }", "6"],
    ["isect conflicting sam", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A { int f(); } interface B { int g(); } static int m() { A a = (A & B) () -> 3; return a.f(); } public static String run() throws Throwable { return \"\" + m(); } }", /incompatible types: bad intersection type target for lambda or method reference/],
    ["isect sam and default", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A { int f(); } interface B { default int g() { return 4; } } static int m() { var x = (A & B) () -> 3; return x.f() + x.g(); } public static String run() throws Throwable { return \"\" + m(); } }", "7"],
    ["isect method ref", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A { Number f(); } interface B { Integer f(); } static int k() { return 6; } static int m() { var x = (A & B) T::k; B b = x; A a = x; return b.f() + a.f().intValue(); } public static String run() throws Throwable { return \"\" + m(); } }", "12"],
    ["iface covariant sam bridge", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A { Number f(); } interface B { Integer f(); } interface C extends A, B {} static int m() { C c = () -> 3; A a = c; B b = c; return a.f().intValue() + b.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "6"],
    ["iface generic sam bridge", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A<Q> { Q f(Q q); } interface C extends A<String> { String f(String q); } static Object m() { C c = q -> q + \"!\"; A<String> a = c; return a.f(\"x\"); } public static String run() throws Throwable { return \"\" + m(); } }", "x!"],
    ["iface sam erased conflict", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A { Number f(); } interface B { String f(); } interface C extends A, B {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /types A and B are incompatible; both define f\(\), but with unrelated return types/],
    ["record compact varargs", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { record R(int... values) { R {} } static int m() { return new R(1, 2).values().length; } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["record compact varargs empty", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { record R(int... values) { R {} } static int m() { return new R().values().length; } public static String run() throws Throwable { return \"\" + m(); } }", "0"],
    ["record implicit varargs empty", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { record R(int... values) {} static int m() { return new R().values().length; } public static String run() throws Throwable { return \"\" + m(); } }", "0"],
    ["record explicit varargs", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { record R(int... values) { R(int... values) { this.values = values; } } static int m() { return new R(4, 5, 6).values().length; } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["record noncanonical no this", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { record R(int x) { R() { this.x = 1; } } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /constructor is not canonical, so it must invoke another constructor of class R/],
    ["record noncanonical super", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { record R(int x) { R() { super(); } } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /constructor is not canonical, so it must invoke another constructor of class R/],
    ["record noncanonical this ok", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { record R(int x) { R() { this(9); } } static int m() { return new R().x(); } public static String run() throws Throwable { return \"\" + m(); } }", "9"],
    ["record compact and canonical", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { record R(int x) { R {} R(int x) { this.x = x; } } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /constructor R\(int\) is already defined in R/],
    ["record two canonical", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { record R(int x) { R(int x) { this.x = x; } R(int y) { this.x = y; } } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /Invalid canonical constructor in record R: its parameter names must be those of the components/],
    ["record two compact", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { record R(int x) { R {} R {} } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /constructor R\(int\) is already defined in R/],
    ["record new no ctor", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { record R(int x) {} static Object m() { return new R(); } public static String run() throws Throwable { return \"\" + m(); } }", /Cannot find symbol: constructor T\$R\(\)/],
    ["new missing noarg", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class K { K(int a) {} } static Object m() { return new K(); } public static String run() throws Throwable { return \"\" + m(); } }", /Cannot find symbol: constructor T\$K\(\)/],
    ["implicit super missing", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class S { S(int a) {} } static class K extends S {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /Cannot find symbol: constructor T\$S\(\)/],
    ["explicit ctor implicit super missing", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class S { S(int a) {} } static class K extends S { K() {} } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /Cannot find symbol: constructor T\$S\(\)/],
    ["anon missing noarg", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class S { S(int a) {} } static Object m() { return new S() {}; } public static String run() throws Throwable { return \"\" + m(); } }", /Cannot find symbol: constructor T\$S\(\)/],
    ["anon with args ok", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class S { int a; S(int a) { this.a = a; } } static int m() { return new S(3) {}.a; } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["enum constant missing ctor", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { enum E { X; E(int a) {} } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /Cannot find symbol: constructor T\$E\(Ljava\/lang\/String;I\)/],
    ["enum constant args ok", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { enum E { X(4); final int a; E(int a) { this.a = a; } } static int m() { return E.X.a; } public static String run() throws Throwable { return \"\" + m(); } }", "4"],
    ["super missing private noarg", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class S { private S() {} S(int a) {} } static class K extends S {} static int m() { return new K() != null ? 1 : 0; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["lib class missing noarg", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static Object m() { return new Integer(); } public static String run() throws Throwable { return \"\" + m(); } }", /Cannot find symbol: constructor java\.lang\.Integer\(\)/],
    ["lib super missing noarg", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class K extends Thread {} static Object m() { return new K() != null; } public static String run() throws Throwable { return \"\" + m(); } }", "true"],
    ["lib super no noarg", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class K extends java.io.FilterInputStream {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /Cannot find symbol: constructor java\.io\.FilterInputStream\(\)/],
    ["tv bound generic members", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static <Q extends List<String>> String g(Q q) { return q.get(0); } static String m() { return g(List.of(\"a\")); } public static String run() throws Throwable { return \"\" + m(); } }", "a"],
    ["tv f-bounded max", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static <Q extends Comparable<Q>> Q max(Q a, Q b) { return a.compareTo(b) > 0 ? a : b; } static String m() { return max(\"a\", \"b\"); } public static String run() throws Throwable { return \"\" + m(); } }", "b"],
    ["tv f-bounded out of bounds", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static <Q extends Comparable<Q>> Q max(Q a, Q b) { return a; } static Object m() { return max(new Object(), new Object()); } public static String run() throws Throwable { return \"\" + m(); } }", /Cannot find symbol: method T\.max\(Ljava\/lang\/Object;Ljava\/lang\/Object;\)/],
    ["class tv bound members", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class Box<Q extends Number> { Q v; Box(Q v) { this.v = v; } int g() { return v.intValue(); } } static int m() { return new Box<>(4.5).g(); } public static String run() throws Throwable { return \"\" + m(); } }", "4"],
    ["diamond out of bounds", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class Box<Q extends Number> { Box(Q v) {} } static Object m() { return new Box<>(\"s\"); } public static String run() throws Throwable { return \"\" + m(); } }", /Cannot find symbol: constructor T\$Box\(Ljava\/lang\/String;\)/],
    ["explicit type arg out of bounds", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static <Q extends Number> int g() { return 0; } static int m() { return T.<String>g(); } public static String run() throws Throwable { return \"\" + m(); } }", /Cannot find symbol: method T\.g\(\)/],
    ["parameterized type out of bounds", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class Box<Q extends Number> {} static int m() { Box<String> b = null; return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /type argument String is not within bounds of type-variable Q/],
    ["tv arg two bounds out", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} interface B {} static class OA implements A {} static <X extends A & B> int g(X x) { return 0; } static int m() { return g(new OA()); } public static String run() throws Throwable { return \"\" + m(); } }", /Cannot find symbol: method T\.g\(LT\$OA;\)/],
    ["tv receiver generic bound call", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A<Q> { Q get(); } static <X extends A<String>> int g(X x) { return x.get().length(); } static int m() { return g(() -> \"abc\"); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["isect as argument", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} interface B { int b(); } static class Both implements A, B { public int b() { return 5; } } static int h(B b) { return b.b(); } static int m() { var x = (A & B) (Object) new Both(); return h(x); } public static String run() throws Throwable { return \"\" + m(); } }", "5"],
    ["isect as argument wrong", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} interface B { int b(); } interface C {} static class Both implements A, B { public int b() { return 5; } } static int h(C c) { return 0; } static int m() { var x = (A & B) (Object) new Both(); return h(x); } public static String run() throws Throwable { return \"\" + m(); } }", /Cannot find symbol: method T\.h\(LT\$A;\)/],
    ["isect return", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A {} interface B { int b(); } static class Both implements A, B { public int b() { return 5; } } static B h(Object o) { return (A & B) o; } static int m() { return h(new Both()).b(); } public static String run() throws Throwable { return \"\" + m(); } }", "5"],
    ["generic sam not functional", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface G { <Q> Q f(Q q); } static Object m() { G g = x -> x; return g; } public static String run() throws Throwable { return \"\" + m(); } }", /invalid functional descriptor for lambda expression: method f is generic/],
    ["generic sam method ref ok", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface G { <Q> Q f(Q q); } static <Q> Q id(Q q) { return q; } static Object m() { G g = T::id; return g.f(\"r\"); } public static String run() throws Throwable { return \"\" + m(); } }", "r"],
    ["iface redeclares equals lambda", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface I { boolean equals(Object o); int f(); } static int m() { I i = () -> 7; return i.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "7"],
    ["comparator impl", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class K implements Comparator<String> { public int compare(String a, String b) { return a.length() - b.length(); } } static int m() { return new K().compare(\"aa\", \"b\"); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["raw comparable impl", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class K implements Comparable { public int compareTo(Object o) { return 3; } } static int m() { return new K().compareTo(null); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["comparable self impl", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class K implements Comparable<K> { int v = 2; public int compareTo(K o) { return v - o.v; } } static int m() { Comparable<K> c = new K(); return c.compareTo(new K()); } public static String run() throws Throwable { return \"\" + m(); } }", "0"],
    ["generic method renamed override", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface I { <Q> Q f(Q q); } static class K implements I { public <R> R f(R r) { return r; } } static Object m() { I i = new K(); return i.f(\"n\"); } public static String run() throws Throwable { return \"\" + m(); } }", "n"],
    ["abstract partial impl", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface I { int f(); int g(); } static abstract class S implements I { public int f() { return 1; } } static class K extends S { public int g() { return 2; } } static int m() { I i = new K(); return i.f() + i.g(); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["abstract method in concrete class", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class K { abstract void f(); } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /K is not abstract and does not override abstract method f\(\) in K/],
    ["interface static and default same name", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface I { static int f() { return 1; } } static class K implements I { public int f() { return 2; } } static int m() { return I.f() + new K().f(); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["generic iface via two paths ok", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface P<Q> { Q get(); } interface R2<Q> extends P<Q> {} static class K implements P<String>, R2<String> { public String get() { return \"g\"; } } static Object m() { P<String> p = new K(); return p.get(); } public static String run() throws Throwable { return \"\" + m(); } }", "g"],
    ["generic class extends generic", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static abstract class S<Q> { abstract Q f(); } static class K extends S<String> { String f() { return \"s\"; } } static Object m() { S<String> s = new K(); return s.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "s"],
    ["generic class wrong return", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static abstract class S<Q> { abstract Q f(); } static class K extends S<String> { Integer f() { return 1; } } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /f\(\) in K cannot override f\(\) in S; return type Integer is not compatible with String/],
    ["protected override public ok", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class S { protected Object clone2() { return null; } } static class K extends S { public Object clone2() { return \"c\"; } } static Object m() { return new K().clone2(); } public static String run() throws Throwable { return \"\" + m(); } }", "c"],
    ["toString weaker", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class K { String toString() { return \"\"; } } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /toString\(\) in K cannot override toString\(\) in Object; attempting to assign weaker access privileges; was public/],
    ["object clone override protected ok", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class K implements Cloneable { protected Object clone() throws CloneNotSupportedException { return super.clone(); } } static int m() throws Exception { return new K().clone() != null ? 1 : 0; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["enum implements via constant bodies missing one", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface I { int f(); } enum E implements I { X { public int f() { return 1; } }, Y } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /E is not abstract and does not override abstract method f\(\) in I/],
    ["enum switch still works", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { enum E { A, B } static int m() { E e = E.B; return switch (e) { case A -> 1; case B -> 2; }; } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["enum compareTo", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { enum E { A, B } static int m() { return E.A.compareTo(E.B); } public static String run() throws Throwable { return \"\" + m(); } }", "-1"],
    ["record implements comparable", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { record R(int x) implements Comparable<R> { public int compareTo(R o) { return x - o.x; } } static int m() { return new R(5).compareTo(new R(2)); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["anon generic iface", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static Object m() { Comparator<String> c = new Comparator<String>() { public int compare(String a, String b) { return 9; } }; return c.compare(\"a\", \"b\"); } public static String run() throws Throwable { return \"\" + m(); } }", "9"],
    ["anon generic iface super call", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static Object m() { Comparator<String> c = new Comparator<String>() { public int compare(String a, String b) { return 9; } public String toString() { return super.toString().isEmpty() ? \"e\" : \"t\"; } }; return c.toString(); } public static String run() throws Throwable { return \"\" + m(); } }", "t"],
    ["anon missing generic impl", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static Object m() { Comparator<String> c = new Comparator<String>() { }; return c; } public static String run() throws Throwable { return \"\" + m(); } }", /T\.1 is not abstract and does not override abstract method compare\(T,T\) in Comparator/],
    ["lambda via sub iface default", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A { int f(); } interface B extends A { default int g() { return f() + 1; } } static int m() { B b = () -> 4; return b.g(); } public static String run() throws Throwable { return \"\" + m(); } }", "5"],
    ["iface overrides abstract with default", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A { int f(); } interface B extends A { default int f() { return 6; } } static class K implements B {} static int m() { return new K().f(); } public static String run() throws Throwable { return \"\" + m(); } }", "6"],
    ["iface default and class abstract", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { interface A { default int f() { return 1; } } static abstract class S { public abstract int f(); } static class K extends S implements A {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /K is not abstract and does not override abstract method f\(\) in S/],
    ["sealed not permitted", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { sealed interface S permits X {} static final class X implements S {} static final class Y implements S {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /Y is not allowed to extend sealed class: S/],
    ["sealed subclass no modifier", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { sealed interface S permits X {} static class X implements S {} static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /sealed, non-sealed or final modifiers expected/],
    ["ctor this missing", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class K { K(int a) {} K() { this(\"s\"); } } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /Cannot find symbol: constructor T\$K\(Ljava\/lang\/String;\)/],
    ["super ctor with args ok", "import java.util.*; import java.util.function.*; import java.lang.invoke.*; import java.io.*; public class T { static class S { int a; S(int a) { this.a = a; } } static class K extends S { K() { super(3); } } static int m() { return new K().a; } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["ms generic vs String", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X> int f(X x) { return 1; } static int f(String s) { return 2; } static int m() { return f(\"x\"); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["ms generic vs Integer", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X> int f(X x) { return 1; } static int f(Integer s) { return 2; } static int m() { return f(1); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["ms bounded generic vs Integer", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X extends Number> int f(X x) { return 1; } static int f(Integer s) { return 2; } static int m() { return f(1); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["ms bounded generic vs Integer double", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X extends Number> int f(X x) { return 1; } static int f(Integer s) { return 2; } static int m() { return f(1.0); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["ms generic vs String method ref", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X> int f(X x) { return 1; } static int f(String s) { return 2; } static int m() { Function<String, Integer> g = T::f; return g.apply(\"x\"); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["ms generic vs Integer method ref", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X extends Number> int f(X x) { return 1; } static int f(Integer s) { return 2; } static int m() { ToIntFunction<Integer> g = T::f; return g.applyAsInt(1); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["ms generic vs int strict", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X> int f(X x) { return 1; } static int f(int s) { return 2; } static int m() { return f(1); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["ms comparable generic vs Object", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X extends Comparable<X>> int f(X x) { return 1; } static int f(Object s) { return 2; } static int m() { return f(\"a\"); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["ms two generics bounded wins", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X> int f(X x) { return 1; } static <Y extends Number> int f(Y y) { return 2; } static int m() { return f(1); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["ms two generics string", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X> int f(X x) { return 1; } static <Y extends Number> int f(Y y) { return 2; } static int m() { return f(\"s\"); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["ms generic collection vs list", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X> int f(Collection<X> x) { return 1; } static int f(List<String> s) { return 2; } static int m() { return f(new ArrayList<String>()); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["ms generic two params", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X> int f(X a, X b) { return 1; } static int f(String a, Object b) { return 2; } static int m() { return f(\"a\", \"b\"); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["ms generic varargs vs String varargs", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X> int f(X... x) { return 1; } static int f(String... s) { return 2; } static int m() { return f(\"a\", \"b\"); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["ms generic explicit type args", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X> int f(X x) { return 1; } static int f(String s) { return 2; } static int m() { return T.<String>f(\"x\"); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["ms instance generic vs String", "import java.util.*; import java.util.function.*; import java.io.*; public class T { <X> int f(X x) { return 1; } int f(String s) { return 2; } static int m() { return new T().f(\"x\"); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["ms generic class param vs method", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<E> { int f(E e) { return 1; } <X> int f(X x, int... k) { return 2; } } static int m() { return new G<String>().f(\"x\"); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["ms generic list of X vs list of string", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X> int f(List<X> x) { return 1; } static int f(ArrayList<String> s) { return 2; } static int m() { return f(new ArrayList<String>()); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["ms generic function arg", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X> int f(Supplier<X> s) { return 1; } static int f(Runnable r) { return 2; } static int m() { return f(() -> \"x\"); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["ms generic lambda arg string", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X> int f(Function<X, String> s) { return 1; } static int f(UnaryOperator<String> r) { return 2; } static int m() { return f((String s) -> s); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["ms generic return in bound", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X extends CharSequence> int f(X x) { return 1; } static int f(Object s) { return 2; } static int m() { return f(\"x\"); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["ms generic vs generic same", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X extends Number> int f(X x) { return 1; } static <Y extends Integer> int f(Y y) { return 2; } static int m() { return f(1); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["tv shadow inner class", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class Outer<X extends Number> { X value; Outer(X x) { value = x; } class Inner<X extends CharSequence> { X f() { return Outer.this.value; } } } static int m() { Outer<Integer> o = new Outer<>(1); return o.new Inner<String>().f().length(); } public static String run() throws Throwable { return \"\" + m(); } }", /Type mismatch for return in f: cannot assign Ljava\/lang\/Number; to Ljava\/lang\/CharSequence;/],
    ["tv shadow method infer", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { <X extends CharSequence> int f(X x) { return x.length(); } } static int m() { G<Integer> g = new G<>(); return g.f(\"abc\"); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["tv shadow method explicit", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { <X extends CharSequence> int f(X x) { return x.length(); } } static int m() { G<Integer> g = new G<>(); return g.<String>f(\"abc\"); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["tv shadow method returns class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { X v; <X> X f(X x) { return v; } } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /Type mismatch for return in f: cannot assign X to X/],
    ["tv shadow method uses own var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { X v; <X> X f(X x) { return x; } } static int m() { G<Integer> g = new G<>(); return g.f(\"ab\").length(); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["tv shadow assign class var to method var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { X v; <X> void f(X x) { v = x; } } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /Type mismatch for field 'v': cannot assign X to X/],
    ["tv static nested same name", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class O<X> { X x; static class N<X> { X y; } } static int m() { O.N<String> n = new O.N<>(); n.y = \"ab\"; return n.y.length(); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["tv same name two methods", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X> X id(X x) { return x; } static <X> List<X> one(X x) { return List.of(id(x)); } static int m() { return one(\"a\").get(0).length(); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tv same name mutual", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X extends CharSequence> int a(X x) { return b(x); } static <X extends CharSequence> int b(X x) { return x.length(); } static int m() { return a(\"abc\"); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["tv two methods different vars mixed", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X> X a(X x) { return x; } static <X extends Number> int b(X x) { return a(x).intValue(); } static int m() { return b(7); } public static String run() throws Throwable { return \"\" + m(); } }", "7"],
    ["tv local class shadow", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X extends Number> int f(X x) { class L<X extends CharSequence> { int g(X y) { return y.length(); } } return new L<String>().g(\"ab\") + x.intValue(); } static int m() { return f(1); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["tv local class shadow mix", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X extends Number> int f(X x) { class L<X extends CharSequence> { X g(Object y) { return x; } } return 0; } static int m() { return f(1); } public static String run() throws Throwable { return \"\" + m(); } }", /Type mismatch for return in g: cannot assign Ljava\/lang\/Number; to Ljava\/lang\/CharSequence;/],
    ["tv lambda in generic", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X extends CharSequence> Function<X, Integer> f() { return x -> x.length(); } static int m() { return T.<String>f().apply(\"abc\"); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["tv self bound", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X extends Comparable<X>> X max(X a, X b) { return a.compareTo(b) > 0 ? a : b; } static int m() { return max(3, 5); } public static String run() throws Throwable { return \"\" + m(); } }", "5"],
    ["tv self bound class", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static abstract class Node<N extends Node<N>> { abstract N self(); int depth() { return 1; } } static class Leaf extends Node<Leaf> { Leaf self() { return this; } } static int m() { return new Leaf().self().depth(); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tv inner uses outer var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class Outer<X extends CharSequence> { X v; Outer(X v) { this.v = v; } class Inner { X get() { return v; } } } static int m() { return new Outer<>(\"abc\").new Inner().get().length(); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["tv inner generic method shadows outer", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class Outer<X> { X v; Outer(X v) { this.v = v; } class Inner { <X> X get(X x) { return x; } } } static int m() { return new Outer<>(1).new Inner().get(\"ab\").length(); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["tv generic ctor shadow", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { X v; <X> G(X x, int k) { } G(X v) { this.v = v; } } static int m() { return new G<String>(\"a\", 1).v == null ? 1 : 0; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tv library and source same name", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class Box<E> { E e; Box(E e) { this.e = e; } <E> List<E> wrap(E x) { List<E> l = new ArrayList<>(); l.add(x); return l; } } static int m() { return new Box<>(1).wrap(\"ab\").get(0).length(); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["lambda isect repeated", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { int f(); } interface B { default int g() { return 2; } } interface Bg { default int g() { return 3; } } interface Ag { int f(); default int g() { return 1; } } static int three() { return 3; } static int m() { A a = (A & A) () -> 3; return a.f(); } public static String run() throws Throwable { return \"\" + m(); } }", /repeated interface/],
    ["mref isect repeated", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { int f(); } interface B { default int g() { return 2; } } interface Bg { default int g() { return 3; } } interface Ag { int f(); default int g() { return 1; } } static int three() { return 3; } static int m() { A a = (A & A) T::three; return a.f(); } public static String run() throws Throwable { return \"\" + m(); } }", /repeated interface/],
    ["lambda isect default conflict", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { void f(); default int g() { return 1; } } interface B { default int g() { return 2; } } static Object m() { return (A & B) () -> {}; } public static String run() throws Throwable { return \"\" + m(); } }", /types A and B are incompatible; INT#1 inherits unrelated defaults for g\(\)/],
    ["mref isect default conflict", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { void f(); default int g() { return 1; } } interface B { default int g() { return 2; } } static void z() {} static Object m() { return (A & B) T::z; } public static String run() throws Throwable { return \"\" + m(); } }", /types A and B are incompatible; INT#1 inherits unrelated defaults for g\(\)/],
    ["lambda isect different args", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I<X> { int f(); } interface J extends I<Integer> {} static Object m() { return (I<String> & J) () -> 1; } public static String run() throws Throwable { return \"\" + m(); } }", /I cannot be inherited with different arguments/],
    ["mref isect different args", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I<X> { int f(); } interface J extends I<Integer> {} static int one() { return 1; } static Object m() { return (I<String> & J) T::one; } public static String run() throws Throwable { return \"\" + m(); } }", /I cannot be inherited with different arguments/],
    ["lambda isect class bound", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { int f(); } interface B { default int g() { return 2; } } interface Bg { default int g() { return 3; } } interface Ag { int f(); default int g() { return 1; } } static int three() { return 3; } static Object m() { return (Integer & A) () -> 3; } public static String run() throws Throwable { return \"\" + m(); } }", /incompatible types: bad intersection type target for lambda or method reference/],
    ["lambda isect serializable ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static int m() { Runnable r = (Runnable & Serializable) () -> {}; r.run(); return r instanceof Serializable ? 1 : 0; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["lambda isect object first ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static int m() { Runnable r = (Object & Runnable) () -> {}; r.run(); return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["lambda isect two marker ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { int f(); } interface B { default int g() { return 2; } } interface Bg { default int g() { return 3; } } interface Ag { int f(); default int g() { return 1; } } static int three() { return 3; } interface M {} static int m() { A a = (A & M & Serializable) () -> 4; return a.f() + (a instanceof M ? 1 : 0); } public static String run() throws Throwable { return \"\" + m(); } }", "5"],
    ["lambda isect tv bound", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { int f(); } interface B { default int g() { return 2; } } interface Bg { default int g() { return 3; } } interface Ag { int f(); default int g() { return 1; } } static int three() { return 3; } static <X extends A> Object g() { return (X & A) () -> 3; } static Object m() { return g(); } public static String run() throws Throwable { return \"\" + m(); } }", /a type variable may not be followed by other bounds/],
    ["lambda isect not interface", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { int f(); } interface B { default int g() { return 2; } } interface Bg { default int g() { return 3; } } interface Ag { int f(); default int g() { return 1; } } static int three() { return 3; } static Object m() { return (A & String) () -> 3; } public static String run() throws Throwable { return \"\" + m(); } }", /interface expected here/],
    ["generic call isect bound invalid", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X extends Runnable & Runnable> int g() { return 0; } static int m() { return g(); } public static String run() throws Throwable { return \"\" + m(); } }", /repeated interface/],
    ["lambda isect abstract plus default same", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { int f(); } interface B { default int f() { return 2; } } static Object m() { return (A & B) () -> 3; } public static String run() throws Throwable { return \"\" + m(); } }", /types A and B are incompatible; INT#1 inherits abstract and default for f\(\)/],
    ["ft throws io vs none lambda", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { int f() throws IOException; } interface B { int f(); } static Object m() { return (A & B) () -> { throw new IOException(); }; } public static String run() throws Throwable { return \"\" + m(); } }", /Unhandled checked exception java\.io\.IOException in a lambda body: it must be caught or declared to be thrown/],
    ["ft throws io vs none mref", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { int f() throws IOException; } interface B { int f(); } static int io() throws IOException { return 1; } static Object m() { return (A & B) T::io; } public static String run() throws Throwable { return \"\" + m(); } }", /Unhandled checked exception java\.io\.IOException in a lambda body: it must be caught or declared to be thrown/],
    ["ft throws exception and io ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { int f() throws Exception; } interface B { int f() throws IOException; } static int m() throws Exception { var x = (A & B) () -> { if (false) throw new IOException(); return 1; }; return ((A) x).f(); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["ft throws exception and io bad", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { int f() throws Exception; } interface B { int f() throws IOException; } static Object m() { return (A & B) () -> { throw new Exception(); }; } public static String run() throws Throwable { return \"\" + m(); } }", /Unhandled checked exception java\.lang\.Exception in a lambda body: it must be caught or declared to be thrown/],
    ["ft throws io and eof ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { int f() throws IOException; } interface B { int f() throws EOFException; } static int m() throws Exception { var x = (A & B) () -> { if (false) throw new EOFException(); return 1; }; return ((A) x).f(); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["ft throws io and eof bad", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { int f() throws IOException; } interface B { int f() throws EOFException; } static Object m() { return (A & B) () -> { throw new IOException(); }; } public static String run() throws Throwable { return \"\" + m(); } }", /Unhandled checked exception java\.io\.IOException in a lambda body: it must be caught or declared to be thrown/],
    ["ft throws unrelated", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { int f() throws IOException; } interface B { int f() throws IllegalAccessException; } static Object m() { return (A & B) () -> { throw new IOException(); }; } public static String run() throws Throwable { return \"\" + m(); } }", /Unhandled checked exception java\.io\.IOException in a lambda body: it must be caught or declared to be thrown/],
    ["ft throws unrelated other", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { int f() throws IOException; } interface B { int f() throws IllegalAccessException; } static Object m() { return (A & B) () -> { throw new IllegalAccessException(); }; } public static String run() throws Throwable { return \"\" + m(); } }", /Unhandled checked exception java\.lang\.IllegalAccessException in a lambda body: it must be caught or declared to be thrown/],
    ["ft throws unchecked ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { int f() throws IOException; } interface B { int f(); } static int m() { var x = (A & B) () -> { throw new IllegalStateException(); }; return x != null ? 1 : 0; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["ft declared iface throws io vs none", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { int f() throws IOException; } interface B { int f(); } interface C extends A, B {} static Object m() { C c = () -> { throw new IOException(); }; return c; } public static String run() throws Throwable { return \"\" + m(); } }", /Unhandled checked exception java\.io\.IOException in a lambda body: it must be caught or declared to be thrown/],
    ["ft declared iface throws order", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { int f() throws IOException; } interface B { int f(); } interface C extends B, A {} static Object m() { C c = () -> { throw new IOException(); }; return c; } public static String run() throws Throwable { return \"\" + m(); } }", /Unhandled checked exception java\.io\.IOException in a lambda body: it must be caught or declared to be thrown/],
    ["ft declared iface mref io", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { int f() throws IOException; } interface B { int f(); } interface C extends A, B {} static int io() throws IOException { return 1; } static Object m() { C c = T::io; return c; } public static String run() throws Throwable { return \"\" + m(); } }", /Unhandled checked exception java\.io\.IOException in a lambda body: it must be caught or declared to be thrown/],
    ["ft covariant return A B", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { Number f(); } interface B { Integer f(); } interface C extends A, B {} static int m() { C c = () -> 3; return c.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["ft covariant return B A", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { Number f(); } interface B { Integer f(); } interface C extends B, A {} static int m() { C c = () -> 3; return c.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["ft covariant return lambda double", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { Number f(); } interface B { Integer f(); } interface C extends A, B {} static Object m() { C c = () -> 3.5; return c; } public static String run() throws Throwable { return \"\" + m(); } }", /Type mismatch for return in lambda\$m\$0: cannot assign D to Ljava\/lang\/Integer;/],
    ["ft covariant return isect", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { Number f(); } interface B { Integer f(); } static int m() { var c = (A & B) () -> 3; Integer i = c.f(); return i; } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["ft generic iface and string", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A<X> { X f(); } interface B { String f(); } interface C extends A<String>, B {} static int m() { C c = () -> \"ab\"; return c.f().length(); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["call inherited throws io vs none", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { void f() throws IOException; } interface B { void f(); } interface C extends A, B {} static void g(C c) { c.f(); } static int m() { g(() -> {}); return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["call inherited throws order", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { void f() throws IOException; } interface B { void f(); } interface C extends B, A {} static void g(C c) { c.f(); } static int m() { g(() -> {}); return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["call inherited throws io and eof", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { void f() throws IOException; } interface B { void f() throws EOFException; } interface C extends A, B {} static void g(C c) { try { c.f(); } catch (EOFException e) {} } static int m() { g(() -> {}); return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["call inherited throws io and eof needs io", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { void f() throws IOException; } interface B { void f() throws EOFException; } interface C extends A, B {} static void g(C c) throws EOFException { c.f(); } static int m() throws Exception { g(() -> {}); return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["call inherited covariant", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { Number f(); } interface B { Integer f(); } interface C extends A, B {} static int g(C c) { Integer i = c.f(); return i; } static int m() { return g(() -> 5); } public static String run() throws Throwable { return \"\" + m(); } }", "5"],
    ["call tv isect throws", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { void f() throws IOException; } interface B { void f(); } static <X extends A & B> void g(X x) { x.f(); } static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["call tv isect covariant", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { Number f(); } interface B { Integer f(); } static <X extends A & B> int g(X x) { Integer i = x.f(); return i; } static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["call abstract class and iface throws", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { void f(); } static abstract class B { public abstract void f() throws IOException; } static abstract class C extends B implements A {} static void g(C c) { c.f(); } static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["call abstract class and iface covariant", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { Integer f(); } static abstract class B { public abstract Number f(); } static abstract class C extends B implements A {} static int g(C c) { Integer i = c.f(); return i; } static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["call generic exception iface", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A<E extends Exception> { void f() throws E; } interface B { void f(); } interface C extends A<IOException>, B {} static void g(C c) { c.f(); } static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["clash generic super object", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X> { void f(X x) {} } static class B extends A<String> { void f(Object x) {} } static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /name clash: f\(Object\) in B and f\(X\) in A have the same erasure, yet neither overrides the other/],
    ["clash list string list integer override", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A { void f(List<String> x) {} } static class B extends A { void f(List<Integer> x) {} } static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /name clash: f\(List\) in B and f\(List\) in A have the same erasure, yet neither overrides the other/],
    ["override generic super string ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X> { int f(X x) { return 1; } } static class B extends A<String> { int f(String x) { return 2; } } static int m() { A<String> a = new B(); return a.f(\"x\"); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["clash iface generic and object", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I<X> { void f(X x); } static class C implements I<String> { public void f(String s) {} public void f(Object o) {} } static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /name clash: f\(Object\) in C and f\(X\) in I have the same erasure, yet neither overrides the other/],
    ["clash inherited class and iface lists", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A { public void f(List<String> x) {} } interface I { void f(List<Integer> x); } static abstract class C extends A implements I {} static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /name clash: .* have the same erasure, yet neither overrides the other/],
    ["override generic method by erasure ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A { <X> int f(X x) { return 1; } } static class B extends A { int f(Object o) { return 2; } } static int m() { A a = new B(); return a.f(\"x\"); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["override raw list ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A { int f(List<String> x) { return 1; } } static class B extends A { int f(List x) { return 2; } } static int m() { A a = new B(); return a.f(new ArrayList<>()); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["clash raw super list", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A { int f(List x) { return 1; } } static class B extends A { int f(List<String> x) { return 2; } } static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /name clash: f\(List\) in B and f\(List\) in A have the same erasure, yet neither overrides the other/],
    ["clash two generic supers", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I<X> { void f(X x); } interface J<Y> { void f(Y y); } static abstract class C implements I<String>, J<Integer> {} static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /name clash: f\(X\) in I and f\(Y\) in J have the same erasure, yet neither overrides the other/],
    ["override two generic supers same ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I<X> { int f(X x); } interface J<Y> { int f(Y y); } static class C implements I<String>, J<String> { public int f(String s) { return s.length(); } } static int m() { I<String> i = new C(); return i.f(\"ab\"); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["clash generic method vs list", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A { <X> void f(List<X> x) {} } static class B extends A { void f(List<String> x) {} } static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /name clash: f\(List\) in B and <X>f\(List\) in A have the same erasure, yet neither overrides the other/],
    ["clash static hides by erasure", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X> { static void f(Object x) {} } static class B extends A<String> { void f(String x) {} } static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["clash inherited two class generic", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X> { void f(X x) {} void f(String s) {} } static class B extends A<String> {} static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /methods f\(X\) from A and f\(String\) from A are inherited with the same signature/],
    ["clash generic super same erasure call", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X> { int f(X x) { return 1; } int f(String s) { return 2; } } static int m() { return new A<Integer>().f(\"s\"); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["abstract class iface return conflict", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { String f(); } static abstract class B { public abstract Integer f(); } static abstract class C extends B implements A {} static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /types B and A are incompatible; both define f\(\), but with unrelated return types/],
    ["abstract class concrete iface return conflict", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { String f(); } static abstract class B { public Integer f() { return 1; } } static abstract class C extends B implements A {} static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /f\(\) in B cannot implement f\(\) in A; return type Integer is not compatible with String/],
    ["abstract class iface return ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { String f(); } static abstract class B { public abstract Object f(); } static abstract class C extends B implements A {} static class D extends C { public String f() { return \"ab\"; } } static int m() { C c = new D(); return c.f().length(); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["abstract class iface return narrower in class", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { Object f(); } static abstract class B { public abstract String f(); } static abstract class C extends B implements A {} static class D extends C { public String f() { return \"ab\"; } } static int m() { A a = new D(); return a.f().hashCode() != 0 ? 1 : 0; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["abstract class two ifaces conflict", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { String f(); } interface B { Integer f(); } static abstract class C implements A, B {} static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /types A and B are incompatible; both define f\(\), but with unrelated return types/],
    ["abstract iface two conflict", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { String f(); } interface B { Integer f(); } interface C extends A, B {} static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /types A and B are incompatible; both define f\(\), but with unrelated return types/],
    ["abstract class iface primitive conflict", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { int f(); } static abstract class B { public abstract long f(); } static abstract class C extends B implements A {} static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /types B and A are incompatible; both define f\(\), but with unrelated return types/],
    ["abstract class iface static conflict", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { void f(); } static abstract class B { public static void f() {} } static abstract class C extends B implements A {} static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /f\(\) in B cannot implement f\(\) in A; overriding method is static/],
    ["abstract class concrete weaker access", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { void f(); } static abstract class B { void f() {} } static abstract class C extends B implements A {} static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /f\(\) in B cannot implement f\(\) in A; attempting to assign weaker access privileges; was public/],
    ["abstract class concrete throws", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { void f(); } static abstract class B { public void f() throws IOException {} } static abstract class C extends B implements A {} static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /f\(\) in B cannot implement f\(\) in A; overridden method does not throw IOException/],
    ["abstract class abstract throws ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { void f(); } static abstract class B { public abstract void f() throws IOException; } static abstract class C extends B implements A {} static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["targ wildcard extends out of bound", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static int m() { G<? extends String> g = null; return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /type argument \? extends String is not within bounds of type-variable X/],
    ["targ wildcard super out of bound", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static int m() { G<? super String> g = null; return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /not within bounds of type-variable X/],
    ["targ wildcard extends ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static int m() { G<? extends Integer> g = new G<Integer>(); return g != null ? 1 : 0; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["targ wildcard super ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static int m() { G<? super Integer> g = new G<Number>(); return g != null ? 1 : 0; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["targ wildcard any ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static int m() { G<?> g = new G<Long>(); return g != null ? 1 : 0; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["targ wildcard extends iface ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static int m() { G<? extends Comparable<String>> g = null; return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["targ wildcard extends final unrelated", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static int m() { G<? extends Runnable> g = null; return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["targ non generic", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static int m() { N<String> n = null; return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /type N does not take parameters/],
    ["targ non generic library", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static int m() { String<Integer> s = null; return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /type String does not take parameters/],
    ["targ primitive", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static int m() { G<int> g = null; return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /unexpected type: required reference, found int/],
    ["targ primitive library", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static int m() { List<int> l = null; return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /unexpected type: required reference, found int/],
    ["targ wrong count library", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static int m() { Map<String> l = null; return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /wrong number of type arguments; required 2/],
    ["targ nested bad", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static int m() { List<G<String>> l = null; return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /type argument String is not within bounds of type-variable X/],
    ["targ in new bad", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static Object m() { return new G<String>(); } public static String run() throws Throwable { return \"\" + m(); } }", /type argument String is not within bounds of type-variable X/],
    ["targ in cast bad", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static Object m() { Object o = null; return (G<String>) o; } public static String run() throws Throwable { return \"\" + m(); } }", /type argument String is not within bounds of type-variable X/],
    ["targ in instanceof bad", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static boolean m() { Object o = null; return o instanceof G<String>; } public static String run() throws Throwable { return \"\" + m(); } }", /type argument String is not within bounds of type-variable X/],
    ["targ in field bad", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static G<String> f; static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /type argument String is not within bounds of type-variable X/],
    ["targ in param bad", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static int g(G<String> x) { return 1; } static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /type argument String is not within bounds of type-variable X/],
    ["targ in return bad", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static G<String> g() { return null; } static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /type argument String is not within bounds of type-variable X/],
    ["targ in extends bad", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static class H extends G<String> {} static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /type argument String is not within bounds of type-variable X/],
    ["targ in method explicit bad", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X extends Number> int g() { return 1; } static int m() { return T.<String>g(); } public static String run() throws Throwable { return \"\" + m(); } }", /Cannot find symbol: method T\.g\(\)/],
    ["targ in lambda param bad", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static int m() { Function<G<String>, Integer> f = (G<String> g) -> 1; return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /type argument String is not within bounds of type-variable X/],
    ["targ in array bad", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static int m() { G<String>[] a = null; return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /type argument String is not within bounds of type-variable X/],
    ["targ in tv bound bad", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static <Y extends G<String>> int g() { return 1; } static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /type argument String is not within bounds of type-variable X/],
    ["targ tv within bound ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static <Y extends Integer> int g(G<Y> x) { return 1; } static int m() { return g(new G<Integer>()); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["targ tv outside bound", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static <Y> int g(G<Y> x) { return 1; } static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /type argument Y is not within bounds of type-variable X/],
    ["targ in local class bad", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static int m() { class L { G<String> g; } return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /type argument String is not within bounds of type-variable X/],
    ["targ in anon body bad", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static int m() { Object o = new Object() { G<String> g; }; return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /type argument String is not within bounds of type-variable X/],
    ["targ in catch-less var bad", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class N { } static int m() { var l = new ArrayList<G<String>>(); return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /type argument String is not within bounds of type-variable X/],
    ["targ wildcard inner ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static int m() { List<? extends List<? super Integer>> l = List.of(); return l.size(); } public static String run() throws Throwable { return \"\" + m(); } }", "0"],
    ["sealed permits not subclass", "import java.util.*; import java.util.function.*; import java.io.*; public class T { sealed interface S permits X, Y {} static final class X implements S {} static final class Y {} static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /invalid permits clause: subclass Y must extend sealed class/],
    ["sealed permits indirect", "import java.util.*; import java.util.function.*; import java.io.*; public class T { sealed interface S permits X, Y {} static non-sealed class X implements S {} static final class Y extends X {} static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /invalid permits clause: subclass Y must extend sealed class/],
    ["sealed class permits ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { sealed static abstract class S permits X, Y {} static final class X extends S {} static final class Y extends S {} static int m() { S s = new Y(); return s instanceof Y ? 1 : 0; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["fi explicit lambda void vs value", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface V { void f(int x); } interface R { int f(int x); } static int g(V v) { return 1; } static int g(R r) { return 2; } static int m() { return g((int x) -> x); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["fi implicit lambda void vs value", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface V { void f(int x); } interface R { int f(int x); } static int g(V v) { return 1; } static int g(R r) { return 2; } static int m() { return g(x -> x); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["fi explicit lambda RT void wins any", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface V { void f(String x); } interface R { Object f(String x); } static int g(V v) { return 1; } static int g(R r) { return 2; } static int m() { return g((String x) -> x.length()); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["fi explicit lambda subtype return", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { Object f(); } interface B { String f(); } static int g(A a) { return 1; } static int g(B b) { return 2; } static int m() { return g(() -> \"s\"); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["fi explicit lambda prim vs boxed", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface P { int f(); } interface Q { Integer f(); } static int g(P p) { return 1; } static int g(Q q) { return 2; } static int m() { return g(() -> 3); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["fi explicit lambda boxed result", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface P { int f(); } interface Q { Integer f(); } static int g(P p) { return 1; } static int g(Q q) { return 2; } static int m() { return g(() -> Integer.valueOf(3)); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["fi explicit lambda mixed results", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface P { int f(boolean b); } interface Q { Integer f(boolean b); } static int g(P p) { return 1; } static int g(Q q) { return 2; } static int m() { return g((boolean b) -> { if (b) return 1; return Integer.valueOf(2); }); } public static String run() throws Throwable { return \"\" + m(); } }", /Ambiguous method call: g\(Ljava\/lang\/Object;\) matches T\.g\(LT\$P;\) and T\.g\(LT\$Q;\)/],
    ["fi exact mref prim", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface P { int f(String s); } interface Q { Integer f(String s); } static int g(P p) { return 1; } static int g(Q q) { return 2; } static int m() { return g(String::length); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["fi exact mref boxed", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface P { int f(String s); } interface Q { Integer f(String s); } static Integer len(String s) { return s.length(); } static int g(P p) { return 1; } static int g(Q q) { return 2; } static int m() { return g(T::len); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["fi inexact mref overloaded", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface P { int f(String s); } interface Q { Integer f(String s); } static int len(String s) { return 1; } static Integer len(Object s) { return 2; } static int g(P p) { return 1; } static int g(Q q) { return 2; } static int m() { return g(T::len); } public static String run() throws Throwable { return \"\" + m(); } }", /Ambiguous method call: g\(Ljava\/lang\/Object;\) matches T\.g\(LT\$P;\) and T\.g\(LT\$Q;\)/],
    ["fi mref void vs value", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface V { void f(String s); } interface R { int f(String s); } static int g(V v) { return 1; } static int g(R r) { return 2; } static int m() { return g(String::length); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["fi params differ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { int f(Object o); } interface B { int f(String s); } static int g(A a) { return 1; } static int g(B b) { return 2; } static int m() { return g((String s) -> 1); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["fi related interfaces", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { Object f(); } interface B extends A { String f(); } static int g(A a) { return 1; } static int g(B b) { return 2; } static int m() { return g(() -> \"s\"); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["fi conditional of lambdas", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { Object f(); } interface B { String f(); } static int g(A a) { return 1; } static int g(B b) { return 2; } static int m(boolean c) { return g(c ? () -> \"s\" : () -> \"t\"); } public static String run() throws Throwable { return \"\" + m(true); } }", "2"],
    ["fi nested functional return", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { Supplier<Object> f(); } interface B { Supplier<String> f(); } static int g(A a) { return 1; } static int g(B b) { return 2; } static int m() { return g(() -> () -> \"s\"); } public static String run() throws Throwable { return \"\" + m(); } }", /Ambiguous method call: g\(Ljava\/lang\/Object;\) matches T\.g\(LT\$A;\) and T\.g\(LT\$B;\)/],
    ["fi generic method lambda", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { Object f(); } interface B { String f(); } static <X extends A> int g(X a) { return 1; } static int g(B b) { return 2; } static int m() { return g(() -> \"s\"); } public static String run() throws Throwable { return \"\" + m(); } }", /Ambiguous method call: g\(Ljava\/lang\/Object;\) matches T\.g\(LT\$A;\) and T\.g\(LT\$B;\)/],
    ["fi supplier vs callable", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static int g(Supplier<String> s) { return 1; } static int g(java.util.concurrent.Callable<String> c) { return 2; } static int m() { return g(() -> \"s\"); } public static String run() throws Throwable { return \"\" + m(); } }", /Ambiguous method call: g\(Ljava\/lang\/Object;\) matches T\.g\(Ljava\/util\/function\/Supplier;\) and T\.g\(Ljava\/util\/concurrent\/Callable;\)/],
    ["fi runnable vs callable block", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static int g(Runnable r) { return 1; } static int g(java.util.concurrent.Callable<String> c) { return 2; } static int m() { return g(() -> { throw new RuntimeException(); }); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["fi function vs tofunction", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static int g(Function<String, Integer> f) { return 1; } static int g(ToIntFunction<String> f) { return 2; } static int m() { return g((String s) -> s.length()); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["fi function vs tofunction implicit", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static int g(Function<String, Integer> f) { return 1; } static int g(ToIntFunction<String> f) { return 2; } static int m() { return g(s -> s.length()); } public static String run() throws Throwable { return \"\" + m(); } }", /Ambiguous method call: g\(Ljava\/lang\/Object;\) matches T\.g\(Ljava\/util\/function\/Function;\) and T\.g\(Ljava\/util\/function\/ToIntFunction;\)/],
    ["fi comparator comparing", "import java.util.*; import java.util.function.*; import java.io.*; public class T { record P(String n, int a) {} static int m() { List<P> l = new ArrayList<>(List.of(new P(\"b\", 2), new P(\"a\", 1))); l.sort(Comparator.comparing(P::n)); return l.get(0).a(); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["ms default and abstract isect", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { default int f() { return 1; } } interface B { int f(); } static <X extends A & B> int g(X x) { return x.f(); } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /types A and B are incompatible; INT#1 inherits abstract and default for f\(\)/],
    ["ms two defaults isect", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { default int f() { return 1; } } interface B { default int f() { return 2; } } static <X extends A & B> int g(X x) { return x.f(); } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /types A and B are incompatible; INT#1 inherits unrelated defaults for f\(\)/],
    ["ms abstract erasure differs isect", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A<Q> { int f(Q q); } interface B { int f(String s); } static <X extends A<String> & B> int g(X x) { return x.f(\"s\"); } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", /Ambiguous method call: f\(Ljava\/lang\/String;\) matches T\$A\.f\(Ljava\/lang\/Object;\) and T\$B\.f\(Ljava\/lang\/String;\)/],
    ["ms abstract same erasure isect", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A<Q> { int f(List<Q> q); } interface B { int f(List<String> s); } static <X extends A<String> & B> int g(X x) { return x.f(null); } static int m() { return 0; } public static String run() throws Throwable { return \"\" + m(); } }", "0"],
    ["ms generic method throws adapted", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { <Z> void f(Z z) throws IOException; } interface B { <W> void f(W w); } static <X extends A & B> void g(X x) { x.f(1); } static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["ms throws generic and erased", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { <Z extends Exception> void f() throws Z; } interface B { void f() throws IOException; } static <X extends A & B> void g(X x) throws IOException { x.f(); } static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /name clash: .* have the same erasure, yet neither overrides the other/],
    ["ms class concrete and default", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { default int f() { return 1; } } static class S { public int f() { return 2; } } static class C extends S implements I {} static int m() { return new C().f(); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["ms tv class and default", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { default int f() { return 1; } } static class S { public int f() { return 2; } } static <X extends S & I> int g(X x) { return x.f(); } static class C extends S implements I {} static int m() { return g(new C()); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["ms return preferred raw", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { List f(); } interface B { List<String> f(); } interface C extends A, B {} static int g(C c) { List<String> l = c.f(); return l.size(); } static int m() { return g(() -> List.of(\"a\")); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["va k plus one", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static int f(String... a) { return 1; } static int f(Object... a) { return 2; } static int m() { return f(); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["va k plus one mixed", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static int f(int x, String... a) { return 1; } static int f(int x, Object... a) { return 2; } static int m() { return f(1); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["va generic k plus one", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <Z> int f(Z... a) { return 1; } static int f(String... a) { return 2; } static int m() { return f(); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["va prim vs boxed", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static int f(int... a) { return 1; } static int f(Integer... a) { return 2; } static int m() { return f(1, 2); } public static String run() throws Throwable { return \"\" + m(); } }", /Ambiguous method call: f\(II\) matches T\.f\(\[I\) and T\.f\(\[Ljava\/lang\/Integer;\)/],
    ["va prim vs long", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static int f(int... a) { return 1; } static int f(long... a) { return 2; } static int m() { return f(1, 2); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["gen m1 generic m2 generic chain", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <A extends Number> int f(A a) { return 1; } static <B extends Comparable<B>> int f(B b) { return 2; } static int m() { return f(1); } public static String run() throws Throwable { return \"\" + m(); } }", /Ambiguous method call: f\(I\) matches T\.f\(Ljava\/lang\/Number;\) and T\.f\(Ljava\/lang\/Comparable;\)/],
    ["gen list of tv vs list", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <Z> int f(List<Z> l) { return 1; } static int f(Object o) { return 2; } static int m() { return f(new ArrayList<String>()); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["gen function tv", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <Z> int f(Function<Z, String> fn) { return 1; } static int f(Object o) { return 2; } static int m() { return f((Integer i) -> \"\"); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["gen two param same var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <Z> int f(Z a, Z b) { return 1; } static int f(Integer a, String b) { return 2; } static int m() { return f(1, \"s\"); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["gen bound fails", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <Z extends CharSequence> int f(Z a) { return 1; } static int f(Object a) { return 2; } static int m() { return f(\"s\"); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["wf extends iface ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class H<X extends Runnable> { } static int m() { G<? extends Runnable> g = null; return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["wf extends final unrelated iface", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class H<X extends Runnable> { } static int m() { H<? extends String> h = null; return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /not within bounds of type-variable X/],
    ["wf extends unrelated class", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class H<X extends Runnable> { } static int m() { G<? extends String> g = null; return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /type argument \? extends String is not within bounds of type-variable X/],
    ["wf super ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class H<X extends Runnable> { } static int m() { G<? super Integer> g = null; return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["wf super bad", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class H<X extends Runnable> { } static int m() { G<? super String> g = null; return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /not within bounds of type-variable X/],
    ["wf super object", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class H<X extends Runnable> { } static int m() { G<? super Object> g = null; return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /not within bounds of type-variable X/],
    ["wf extends sub", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class H<X extends Runnable> { } static int m() { G<? extends Integer> g = null; return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["wf extends super class", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G2<X extends Integer> { } static int m() { G2<? extends Number> g = null; return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["wf tv arg", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class H<X extends Runnable> { } static <Y extends Integer> int f() { G<Y> g = null; return 1; } static int m() { return f(); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["wf tv arg bad", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X extends Number> { } static class H<X extends Runnable> { } static <Y> int f() { G<Y> g = null; return 1; } static int m() { return f(); } public static String run() throws Throwable { return \"\" + m(); } }", /type argument Y is not within bounds of type-variable X/],
    ["wf f-bound", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class E<X extends Comparable<X>> {} static int m() { E<String> e = null; E<Object> o = null; return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /type argument Object is not within bounds of type-variable X/],
    ["iface object methods abstract", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { String toString(); int hashCode(); } static int m() { I i = new I() {}; return i.toString() != null ? 1 : 0; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["iface object method call", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { void f(); } static int m() { I i = () -> {}; return i.hashCode() == i.hashCode() ? 1 : 0; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["iface clone not member", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { void f(); } static Object m() throws Exception { I i = () -> {}; return i.clone(); } public static String run() throws Throwable { return \"\" + m(); } }", /Cannot find symbol: method T\$I\.clone\(\)/],
    ["iface default toString bad", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { default String toString() { return \"\"; } } static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /default method toString in I overrides a member of java\.lang\.Object/],
    ["iface getClass call", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { void f(); } static int m() { I i = () -> {}; return i.getClass() != null ? 1 : 0; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["functional with equals", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { void f(); boolean equals(Object o); String toString(); } static int m() { I i = () -> {}; i.f(); return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["class inherits concrete twice abstract", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static abstract class A<Q> { abstract void f(Q q); abstract void f(String s); } static abstract class B extends A<String> {} static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["diamond default via two paths", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface Top { default int f() { return 1; } } interface L extends Top {} interface R extends Top {} static class C implements L, R {} static int m() { return new C().f(); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["diamond default overridden left", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface Top { default int f() { return 1; } } interface L extends Top { default int f() { return 2; } } interface R extends Top {} static class C implements L, R {} static int m() { return new C().f(); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["abstract class default exception", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { default int f() { return 1; } } static abstract class S { public abstract int f(); } static abstract class C extends S implements I {} static class D extends C { public int f() { return 3; } } static int m() { return new D().f(); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["abstract iface default conflict", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { default int f() { return 1; } } interface J { int f(); } static abstract class C implements I, J {} static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /types I and J are incompatible; C inherits abstract and default for f\(\)/],
    ["package private not overridden", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A { int f() { return 1; } } static class B extends A { int f() { return 2; } } static int m() { A a = new B(); return a.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["protected weaker", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A { protected int f() { return 1; } } static class B extends A { int f() { return 2; } } static int m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /f\(\) in B cannot override f\(\) in A; attempting to assign weaker access privileges; was protected/],
    ["bridge generic method class bound", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A<X> { <Y extends X> Y f(Y y); } static class B implements A<Number> { public <Y extends Number> Y f(Y y) { return y; } } static Object m() { A<Number> a = new B(); return a.f(3); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["bridge generic method via superclass", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static abstract class A<X> { abstract <Y extends X> Y f(Y y); } static class B extends A<Number> { <Y extends Number> Y f(Y y) { return y; } } static Object m() { A<Number> a = new B(); return a.f(4); } public static String run() throws Throwable { return \"\" + m(); } }", "4"],
    ["bridge plain generic param", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A<X> { X f(X x); } static class B implements A<String> { public String f(String s) { return s + 1; } } static Object m() { A<String> a = new B(); return a.f(\"q\"); } public static String run() throws Throwable { return \"\" + m(); } }", "q1"],
    ["bridge inherited impl new iface", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A<X> { int f(X x); } static class S { public int f(String s) { return 7; } } static class B extends S implements A<String> {} static Object m() { A<String> a = new B(); return a.f(\"q\"); } public static String run() throws Throwable { return \"\" + m(); } }", "7"],
    ["bridge covariant return", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A { Object f() { return 1; } } static class B extends A { String f() { return \"b\"; } } static Object m() { A a = new B(); return a.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "b"],
    ["bridge covariant via iface", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { Object f(); } static class B implements A { public Integer f() { return 5; } } static Object m() { A a = new B(); return a.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "5"],
    ["bridge two levels", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A<X> { X f(X x); } static class B<Y> implements A<Y> { public Y f(Y y) { return y; } } static class C extends B<String> { public String f(String s) { return s + \"c\"; } } static Object m() { A<String> a = new C(); B<String> b = new C(); return a.f(\"1\") + b.f(\"2\"); } public static String run() throws Throwable { return \"\" + m(); } }", "1c2c"],
    ["bridge comparable", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class P implements Comparable<P> { int v; P(int v) { this.v = v; } public int compareTo(P o) { return v - o.v; } } static Object m() { List<P> l = new ArrayList<>(List.of(new P(3), new P(1))); Collections.sort(l); return l.get(0).v; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["bridge abstract class implements iface", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A<X> { int f(X x); } static abstract class B implements A<String> { public int f(String s) { return 9; } } static class C extends B {} static Object m() { A<String> a = new C(); return a.f(\"\"); } public static String run() throws Throwable { return \"\" + m(); } }", "9"],
    ["bridge default overridden generic", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A<X> { default int f(X x) { return 1; } } static class B implements A<String> { public int f(String s) { return 2; } } static Object m() { A<String> a = new B(); return a.f(\"\"); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["bridge superclass already bridges", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A<X> { int f(X x); } static class B implements A<String> { public int f(String s) { return 3; } } static class C extends B { } static Object m() { A<String> a = new C(); return a.f(\"\"); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["bridge override in subclass of bridged", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A<X> { int f(X x); } static class B implements A<String> { public int f(String s) { return 3; } } static class C extends B { public int f(String s) { return 4; } } static Object m() { A<String> a = new C(); return a.f(\"\"); } public static String run() throws Throwable { return \"\" + m(); } }", "4"],
    ["bridge generic method erased params", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { <Y extends Number> int f(Y y); } static class B implements A { public <Z extends Number> int f(Z z) { return z.intValue() + 1; } } static Object m() { A a = new B(); return a.f(3); } public static String run() throws Throwable { return \"\" + m(); } }", "4"],
    ["override bound differs", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { <X extends Number> int f(X x); } static class B implements A { public <X extends Number & Runnable> int f(X x) { x.run(); return 2; } } static Object m() { A a = new B(); return a.f(3); } public static String run() throws Throwable { return \"\" + m(); } }", /name clash: <X>f\(X\) in B and <X>f\(X\) in A have the same erasure, yet neither overrides the other/],
    ["override bound narrower class", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { <X extends Number> int f(X x); } static class B implements A { public <X extends Integer> int f(X x) { return 2; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /B is not abstract and does not override abstract method <X>f\(X\) in A/],
    ["override bound same intersection order", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { <X extends Number & Runnable> int f(X x); } static class B implements A { public <X extends Runnable & Number> int f(X x) { return 2; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /interface expected here/],
    ["override bound object implicit", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { <X> int f(X x); } static class B implements A { public <X extends Object> int f(X x) { return 2; } } static Object m() { A a = new B(); return a.f(1); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["override bound fbounded", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { <X extends Comparable<X>> int f(X x); } static class B implements A { public <Y extends Comparable<Y>> int f(Y y) { return 2; } } static Object m() { A a = new B(); return a.f(\"s\"); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["override bound fbounded differs", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { <X extends Comparable<X>> int f(X x); } static class B implements A { public <Y extends Comparable<String>> int f(Y y) { return 2; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /name clash: <Y>f\(Y\) in B and <X>f\(X\) in A have the same erasure, yet neither overrides the other/],
    ["override generic by erased", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { <X extends Number> int f(X x); } static class B implements A { public int f(Number x) { return 5; } } static Object m() { A a = new B(); return a.f(3); } public static String run() throws Throwable { return \"\" + m(); } }", "5"],
    ["override bound via class targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A<T> { <X extends T> int f(X x); } static class B implements A<CharSequence> { public <X extends CharSequence> int f(X x) { return x.length(); } } static Object m() { A<CharSequence> a = new B(); return a.f(\"abc\"); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["override bound via class targ wrong", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A<T> { <X extends T> int f(X x); } static class B implements A<CharSequence> { public <X extends String> int f(X x) { return x.length(); } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /B is not abstract and does not override abstract method <X>f\(X\) in A/],
    ["clash bounds differ same erasure", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { <X extends Number> int f(X x); } interface B { <X extends Number & Runnable> int f(X x); } static abstract class C implements A, B {} static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /name clash: <X>f\(X\) in A and <X>f\(X\) in B have the same erasure, yet neither overrides the other/],
    ["two methods bounds differ in class", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class C { <X extends Number> int f(X x) { return 1; } <X extends Number & Runnable> int f(X x) { return 2; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /name clash: <X>f\(X\) and <X>f\(X\) have the same erasure/],
    ["ms class targ bound string", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<T> { <X extends T> int f(X x) { return 1; } int f(String x) { return 2; } } static Object m() { return new G<CharSequence>().f(\"abc\"); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["ms class targ bound number", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<T> { <X extends T> int f(X x) { return 1; } int f(Number x) { return 2; } } static Object m() { return new G<Integer>().f(1); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["ms class targ bound object", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<T> { <X extends T> int f(X x) { return 1; } int f(Object x) { return 2; } } static Object m() { return new G<String>().f(\"s\"); } public static String run() throws Throwable { return \"\" + m(); } }", /name clash: <X>f\(X\) and f\(Object\) have the same erasure/],
    ["ms class targ raw", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<T> { <X extends T> int f(X x) { return 1; } int f(String x) { return 2; } } static Object m() { G g = new G(); return g.f(\"s\"); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["ms class targ this", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<T extends Number> { <X extends T> int f(X x) { return 1; } int f(Number x) { return 2; } int h(T t) { return f(t); } } static Object m() { return new G<Integer>().h(1); } public static String run() throws Throwable { return \"\" + m(); } }", /name clash: <X>f\(X\) and f\(Number\) have the same erasure/],
    ["ms class targ two generic", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<T> { <X extends T> int f(X x) { return 1; } <Y extends CharSequence> int f(Y y) { return 2; } } static Object m() { return new G<String>().f(\"s\"); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["sealed iface lambda", "import java.util.*; import java.util.function.*; import java.io.*; public class T { sealed interface A permits B { int f(); } static final class B implements A { public int f() { return 0; } } static Object m() { A a = () -> 1; return a.f(); } public static String run() throws Throwable { return \"\" + m(); } }", /incompatible types: A is not a functional interface/],
    ["sealed iface method ref", "import java.util.*; import java.util.function.*; import java.io.*; public class T { sealed interface A permits B { int f(); } static final class B implements A { public int f() { return 0; } } static int one() { return 1; } static Object m() { A a = T::one; return a.f(); } public static String run() throws Throwable { return \"\" + m(); } }", /incompatible types: A is not a functional interface/],
    ["sealed iface intersection cast", "import java.util.*; import java.util.function.*; import java.io.*; public class T { sealed interface A permits B { } static final class B implements A, Runnable { public void run() {} } static Object m() { Runnable r = (Runnable & A) () -> {}; return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /incompatible types: bad intersection type target for lambda or method reference/],
    ["non-sealed sub of sealed is functional", "import java.util.*; import java.util.function.*; import java.io.*; public class T { sealed interface A permits B { } non-sealed interface B extends A { int f(); } static Object m() { B b = () -> 4; return b.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "4"],
    ["sealed overload not functional", "import java.util.*; import java.util.function.*; import java.io.*; public class T { sealed interface A permits B { int f(); } static final class B implements A { public int f() { return 0; } } interface R { int f(); } static int g(A a) { return 1; } static int g(R r) { return 2; } static Object m() { return g(() -> 5); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["tv cyclic self", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X extends X> {} static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /cyclic inheritance involving X/],
    ["tv cyclic pair", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X extends Y, Y extends X> {} static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /cyclic inheritance involving X/],
    ["tv forward ref method", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <A extends B, B extends Number> int f(A a) { return a.intValue(); } static Object m() { return f(3); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["tv forward ref class", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<A extends B, B extends CharSequence> { int f(A a) { return a.length(); } } static Object m() { return new G<String, String>().f(\"ab\"); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["tv forward ref in targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <A extends Comparable<B>, B> int f(A a, B b) { return a.compareTo(b); } static Object m() { return f(\"a\", \"b\"); } public static String run() throws Throwable { return \"\" + m(); } }", "-1"],
    ["tv enum fbound", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <E extends Enum<E>> String f(E e) { return e.name(); } enum K { P } static Object m() { return f(K.P); } public static String run() throws Throwable { return \"\" + m(); } }", "P"],
    ["tv bound var then other", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <A, B extends A & Runnable> int f() { return 1; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /a type variable may not be followed by other bounds/],
    ["tv chain three", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <A extends B, B extends C, C extends Integer> int f(A a) { return a + 1; } static Object m() { return f(2); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["tv cyclic method", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <A extends B, B extends A> int f() { return 1; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /cyclic inheritance involving A/],
    ["tv fbound mutual ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <A extends Comparable<B>, B extends Comparable<A>> int f() { return 1; } static Object m() { return f(); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["iface toString int", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { int toString(); } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /toString\(\) in A cannot override toString\(\) in Object; return type int is not compatible with String/],
    ["iface notify", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { void notify(); } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /notify\(\) in A cannot override notify\(\) in Object; overridden method is final/],
    ["iface hashCode throws", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { int hashCode() throws IOException; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /hashCode\(\) in A cannot override hashCode\(\) in Object; overridden method does not throw IOException/],
    ["iface equals ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { boolean equals(Object o); int f(); } static Object m() { A a = () -> 2; return a.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["iface getClass", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { Class<?> getClass(); } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /getClass\(\) in A cannot override getClass\(\) in Object; overridden method is final/],
    ["iface clone ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { Object clone(); } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["iface finalize ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { void finalize(); } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["iface toString default", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { default String toString() { return \"\"; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /default method toString in A overrides a member of java\.lang\.Object/],
    ["iface toString runtime exc ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { String toString() throws RuntimeException; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["iface sub toString int", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface B {} interface A extends B { int toString(); } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /toString\(\) in A cannot override toString\(\) in Object; return type int is not compatible with String/],
    ["iface wait", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { void wait(); } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /wait\(\) in A cannot override wait\(\) in Object; overridden method is final/],
    ["super wildcard class", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X> {} static class B extends A<?> {} static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /unexpected type: required class or interface without bounds, found \?/],
    ["super wildcard iface", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I<X> {} static class C<X> implements I<? extends X> {} static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /unexpected type: required class or interface without bounds, found \?/],
    ["super wildcard iface extends", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I<X> {} interface J extends I<?> {} static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /unexpected type: required class or interface without bounds, found \?/],
    ["super nested wildcard ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I<X> {} static class C implements I<List<?>> {} static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["permits repeated", "import java.util.*; import java.util.function.*; import java.io.*; public class T { sealed interface A permits B, B {} static final class B implements A {} static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /invalid permits clause: repeated class B/],
    ["implements repeated", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I {} static class C implements I, I {} static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /repeated interface I/],
    ["implements repeated generic", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I<X> {} static class C implements I<String>, I<String> {} static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /repeated interface I/],
    ["ibridge default covariant", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { default Number f() { return 1; } } interface B extends A { default Integer f() { return 2; } } static class C implements B {} static Object m() { A a = new C(); return a.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["ibridge default generic", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A<X> { default X f(X x) { return x; } } interface B extends A<String> { default String f(String x) { return \"abc\"; } } static class C implements B {} static Object m() { A<String> a = new C(); return a.f(\"x\"); } public static String run() throws Throwable { return \"\" + m(); } }", "abc"],
    ["ibridge abstract super covariant", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { Number f(); } interface B extends A { default Integer f() { return 2; } } static class C implements B {} static Object m() { A a = new C(); return a.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["ibridge abstract super generic", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A<X> { int f(X x); } interface B extends A<String> { default int f(String s) { return 5; } } static class C implements B {} static Object m() { A<String> a = new C(); return a.f(\"\"); } public static String run() throws Throwable { return \"\" + m(); } }", "5"],
    ["ibridge lambda sub", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A<X> { int f(X x); } interface B extends A<String> { int f(String s); } static Object m() { B b = s -> s.length(); A<String> a = b; return a.f(\"abcd\"); } public static String run() throws Throwable { return \"\" + m(); } }", "4"],
    ["ibridge anonymous", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { default Number f() { return 1; } } interface B extends A { default Integer f() { return 2; } } static Object m() { A a = new B() {}; return a.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["ibridge two levels", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { default Object f() { return 0; } } interface B extends A { default Number f() { return 1; } } interface D extends B { default Integer f() { return 3; } } static class C implements D {} static Object m() { A a = new C(); B b = new C(); return a.f() + \"\" + b.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "33"],
    ["ibridge class overrides default", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { default Number f() { return 1; } } interface B extends A { default Integer f() { return 2; } } static class C implements B { public Integer f() { return 7; } } static Object m() { A a = new C(); return a.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "7"],
    ["ibridge default from other iface", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { Number f(); } interface B { default Integer f() { return 4; } } interface D extends A, B { default Integer f() { return B.super.f(); } } static class C implements D {} static Object m() { A a = new C(); return a.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "4"],
    ["ibridge class gets default for new iface", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { Number f(); } interface B { default Integer f() { return 6; } } static class C implements B, A { public Integer f() { return B.super.f(); } } static Object m() { A a = new C(); return a.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "6"],
    ["ibridge generic method default", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A<X> { default <Y extends X> Y f(Y y) { return null; } } interface B extends A<Number> { default <Y extends Number> Y f(Y y) { return y; } } static class C implements B {} static Object m() { A<Number> a = new C(); return a.f(8); } public static String run() throws Throwable { return \"\" + m(); } }", "8"],
    ["ibridge comparable default", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface K<X> extends Comparable<X> { } interface P extends K<P> { default int compareTo(P o) { return 11; } } static class C implements P {} static Object m() { Comparable<P> c = new C(); return c.compareTo(new C()); } public static String run() throws Throwable { return \"\" + m(); } }", "11"],
    ["border bridge", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class R implements Runnable, Serializable { public void run() {} } interface A { <X extends Runnable & Serializable> int f(X x); } static class B implements A { public <X extends Serializable & Runnable> int f(X x) { return 3; } } static Object m() { A a = new B(); return a.f(new R()); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["border duplicate", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A { <X extends Runnable & Serializable> int f(X x) { return 1; } <X extends Serializable & Runnable> int f(X x) { return 2; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /method <X>f\(X\) is already defined in A/],
    ["border abstract class not implemented", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { <X extends Runnable & Serializable> int f(X x); } static class B implements A { public <X extends Serializable & Runnable> int f(X x) { return 3; } } static class D extends B {} static Object m() { A a = new D(); return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["border class inherit two", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class R implements Runnable, Serializable { public void run() {} } interface A { <X extends Runnable & Serializable> int f(X x); } interface B { <X extends Serializable & Runnable> int f(X x); } static class C implements A, B { public <X extends Runnable & Serializable> int f(X x) { return 9; } } static Object m() { B b = new C(); A a = new C(); return a.f(new R()) + b.f(new R()); } public static String run() throws Throwable { return \"\" + m(); } }", "18"],
    ["border lambda impossible generic", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { <X extends Runnable & Serializable> int f(X x); } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["border call through sub", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class R implements Runnable, Serializable { public void run() {} } interface A { <X extends Runnable & Serializable> int f(X x); } interface B extends A { <X extends Serializable & Runnable> int f(X x); } static class C implements B { public <X extends Serializable & Runnable> int f(X x) { return 12; } } static Object m() { B b = new C(); A a = b; return a.f(new R()) + b.f(new R()); } public static String run() throws Throwable { return \"\" + m(); } }", "24"],
    ["border erased override", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class R implements Runnable, Serializable { public void run() {} } interface A { <X extends Runnable & Serializable> int f(X x); } static class B implements A { public int f(Runnable x) { return 13; } } static Object m() { A a = new B(); return a.f(new R()); } public static String run() throws Throwable { return \"\" + m(); } }", "13"],
    ["border iface clash erased", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { <X extends Runnable & Serializable> int f(X x); } interface B { <X extends Serializable & Runnable> int f(X x); } static abstract class C implements A, B { public int f(Runnable x) { return 1; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["loaded abstract new", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static Object m() { Object o = new AbstractList<String>(); return o; } public static String run() throws Throwable { return \"\" + m(); } }", /java\.util\.AbstractList is abstract; cannot be instantiated/],
    ["loaded abstract anonymous ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static Object m() { List<String> l = new AbstractList<String>() { public String get(int i) { return \"a\"; } public int size() { return 1; } }; return l.get(0); } public static String run() throws Throwable { return \"\" + m(); } }", "a"],
    ["loaded abstract number new", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static Object m() { return new Number(); } public static String run() throws Throwable { return \"\" + m(); } }", /java\.lang\.Number is abstract; cannot be instantiated/],
    ["loaded final extends", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class S extends Integer { S() { super(1); } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /cannot inherit from final Integer/],
    ["ms throws member vars order1", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A<X extends Exception> { <Y extends X> void f() throws Y; } interface B { <Y extends Exception> void f() throws Y; } interface C extends A<Exception>, B {} static class D implements C { public <Y extends Exception> void f() {} } static Object m() { C c = new D(); c.<RuntimeException>f(); return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["ms throws member vars order2", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A<X extends Exception> { <Y extends X> void f() throws Y; } interface B { <Y extends Exception> void f() throws Y; } interface C extends B, A<Exception> {} static class D implements C { public <Y extends Exception> void f() {} } static Object m() { C c = new D(); c.<RuntimeException>f(); return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["ms throws member vars checked", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A<X extends Exception> { <Y extends X> void f() throws Y; } interface B { <Y extends Exception> void f() throws Y; } interface C extends A<Exception>, B {} static void m(C c) { c.<IOException>f(); } public static String run() throws Throwable { return \"\" + 1; } }", /Unhandled checked exception java\.io\.IOException in T\.m: it must be caught or declared to be thrown/],
    ["ms return member vars", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A<X> { <Y extends X> Y f(Y y); } interface B { <Y> Y f(Y y); } interface C extends A<Object>, B {} static class D implements C { public <Y> Y f(Y y) { return y; } } static Object m() { C c = new D(); String s = c.f(\"q\"); return s; } public static String run() throws Throwable { return \"\" + m(); } }", "q"],
    ["tp duplicate class", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X, X> {} static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /type variable X is already defined/],
    ["tp duplicate method", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X, X> X f(X x) { return x; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /type variable X is already defined/],
    ["tp extends var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X> extends X {} static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /unexpected type: required class, found type parameter X/],
    ["tp implements var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X> implements X {} static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /unexpected type: required class, found type parameter X/],
    ["tp shadow ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X> { <X> X f(X x) { return x; } } static Object m() { return new A<Integer>().f(\"s\"); } public static String run() throws Throwable { return \"\" + m(); } }", "s"],
    ["tp iface extends var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I<X> extends X {} static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /unexpected type: required class, found type parameter X/],
    ["loaded sealed extends", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { default Number f() { return 1; } } interface B extends A { default Integer f() { return 2; } } static abstract class Z extends java.time.ZoneId { } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /Z is not allowed to extend sealed class: ZoneId/],
    ["loaded sealed switch exhaustive", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface A { default Number f() { return 1; } } interface B extends A { default Integer f() { return 2; } } static Object m() { java.nio.Buffer b = java.nio.ByteBuffer.allocate(1); return switch (b) { case java.nio.ByteBuffer x -> 1; case java.nio.CharBuffer x -> 2; case java.nio.ShortBuffer x -> 3; case java.nio.IntBuffer x -> 4; case java.nio.LongBuffer x -> 5; case java.nio.FloatBuffer x -> 6; case java.nio.DoubleBuffer x -> 7; }; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["bret object to string", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { String f(); } static class A<X> { X x; A(X x) { this.x = x; } public X f() { return x; } } static class B extends A<String> implements I { B() { super(\"abc\"); } } static Object m() { I i = new B(); return i.f().length(); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["bret number to integer", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { Integer f(); } static class A<X extends Number> { X x; A(X x) { this.x = x; } public X f() { return x; } } static class B extends A<Integer> implements I { B() { super(5); } } static Object m() { I i = new B(); return i.f() + 1; } public static String run() throws Throwable { return \"\" + m(); } }", "6"],
    ["bret array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { String[] f(); } static class A<X> { X[] x; A(X[] x) { this.x = x; } public X[] f() { return x; } } static class B extends A<String> implements I { B() { super(new String[] { \"p\", \"q\" }); } } static Object m() { I i = new B(); return i.f()[1]; } public static String run() throws Throwable { return \"\" + m(); } }", "q"],
    ["bret param and result", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { String f(String s); } static class A<X> { public X f(X x) { return x; } } static class B extends A<String> implements I {} static Object m() { I i = new B(); return i.f(\"ab\").length(); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["bret loaded arraylist", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { String get(int i); } static class B extends ArrayList<String> implements I { B() { add(\"zz\"); } } static Object m() { I i = new B(); return i.get(0).length(); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["bret overridden in subclass", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { String f(); } static class A<X> { X x; A(X x) { this.x = x; } public X f() { return x; } } static class B extends A<String> implements I { B() { super(\"abc\"); } } static class D extends B { public String f() { return \"d\"; } } static Object m() { I i = new D(); A<String> a = new D(); return i.f() + a.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "dd"],
    ["bret interface default", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { String f(); } interface J<X> { default X f() { return null; } } interface K extends J<String>, I { default String f() { return \"k\"; } } static class C implements K {} static Object m() { I i = new C(); J<String> j = new C(); return i.f() + j.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "kk"],
    ["bret iface inherited default to iface", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { String f(); } interface J<X> { X g(); default X f() { return g(); } } static class C implements J<String>, I { public String g() { return \"g\"; } public String f() { return J.super.f(); } } static Object m() { I i = new C(); return i.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "g"],
    ["bret generic iface abstract class", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { Integer f(); } static abstract class A<X> { abstract X g(); public X f() { return g(); } } static class B extends A<Integer> implements I { Integer g() { return 9; } } static Object m() { I i = new B(); return i.f() * 2; } public static String run() throws Throwable { return \"\" + m(); } }", "18"],
    ["bret comparable via generic super", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X> { public int compareTo(X o) { return 4; } } static class B extends A<B> implements Comparable<B> {} static Object m() { Comparable<B> c = new B(); return c.compareTo(new B()); } public static String run() throws Throwable { return \"\" + m(); } }", "4"],
    ["ovr chain return", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { Integer f(); } static class A { public Number f() { return 1; } } static class B extends A { public Integer f() { return 2; } } static class C extends B implements I {} static Object m() { I i = new C(); return i.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["ovr chain throws", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { void f(); } static class A { public void f() throws IOException {} } static class B extends A { public void f() {} } static class C extends B implements I {} static Object m() { I i = new C(); i.f(); return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["ovr chain access", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { void f(); } static class A { protected void f() {} } static class B extends A { public void f() {} } static class C extends B implements I {} static Object m() { I i = new C(); i.f(); return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["ovr chain generic throws", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { void f(); } static class A<E extends Exception> { public void f() throws E {} } static class B extends A<IOException> { public void f() {} } static class C extends B implements I {} static Object m() { I i = new C(); i.f(); return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["ovr chain clone", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { I clone(); } static class B implements Cloneable { public B clone() { return this; } } static class C extends B implements I { public C clone() { return this; } } static Object m() { I i = new C(); return i.clone() == i; } public static String run() throws Throwable { return \"\" + m(); } }", "true"],
    ["ovr chain clone inherited", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { Object clone(); } static class B implements Cloneable { public B clone() { return this; } } static class C extends B implements I {} static Object m() { I i = new C(); return i.clone() == i; } public static String run() throws Throwable { return \"\" + m(); } }", "true"],
    ["ovr declared vs iface return", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { Integer f(); } static class B { public Number f() { return 1; } } static class C extends B implements I { public Number f() { return 2; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /f\(\) in C cannot implement f\(\) in I; return type Number is not compatible with Integer/],
    ["ovr declared vs iface throws", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { void f(); } static class B { public void f() throws IOException {} } static class C extends B implements I { public void f() throws IOException {} } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /f\(\) in C cannot implement f\(\) in I; overridden method does not throw IOException/],
    ["ovr inherited bad return still", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { Integer f(); } static class A { public Number f() { return 1; } } static class C extends A implements I {} static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /f\(\) in A cannot implement f\(\) in I; return type Number is not compatible with Integer/],
    ["ovr inherited protected still", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { void f(); } static class A { protected void f() {} } static class C extends A implements I {} static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /f\(\) in A cannot implement f\(\) in I; attempting to assign weaker access privileges; was public/],
    ["ovr chain abstract middle", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { Integer f(); } static abstract class A { public Number f() { return 1; } } static abstract class B extends A { public abstract Integer f(); } static class C extends B implements I { public Integer f() { return 3; } } static Object m() { I i = new C(); return i.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["ovr chain abstract middle not impl", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { Integer f(); } static abstract class A { public Number f() { return 1; } } static abstract class B extends A { public abstract Integer f(); } static class C extends B implements I {} static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /C is not abstract and does not override abstract method f\(\) in B/],
    ["ovr chain static hides", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { void f(); } static class A { public static void f() {} } static class C extends A implements I {} static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /f\(\) in A cannot implement f\(\) in I; overriding method is static/],
    ["ovr iface sub return", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface I { Number f(); } interface J extends I { Integer f(); } static class A { public Number f() { return 1; } } static class C extends A implements J { public Integer f() { return 2; } } static Object m() { I i = new C(); return i.f(); } public static String run() throws Throwable { return \"\" + m(); } }", "2"],
    ["static method class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X> { static X f(X x) { return x; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["static field class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X> { static X f; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["static method bound class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X> { static <Y extends X> Y f(Y y) { return y; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["static nested class outer var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X> { static class N { X x; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["static initializer class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X> { static { List<X> l = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["inner class outer var ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X> { class N { X x; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["static method own var ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X> { static <X> X f(X x) { return x; } } static Object m() { return A.f(\"s\"); } public static String run() throws Throwable { return \"\" + m(); } }", "s"],
    ["local class in static method outer var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X> { static void f() { class L { X x; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["local class in instance method outer var ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X> { X v; A(X v) { this.v = v; } Object f() { class L { X x = v; } return new L().x; } } static Object m() { return new A<String>(\"w\").f(); } public static String run() throws Throwable { return \"\" + m(); } }", "w"],
    ["nested enum outer var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X> { enum E { P; X x; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["nested record outer var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X> { record R(X x) {} } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["nested interface outer var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X> { interface J { X f(); } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["lambda in static method outer var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X> { static Runnable f() { return () -> { List<X> l = null; }; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["anon in instance method outer var ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class A<X> { X v; A(X v) { this.v = v; } Object f() { return new Object() { X w = v; public String toString() { return \"\" + w; } }; } } static Object m() { return new A<Integer>(4).f(); } public static String run() throws Throwable { return \"\" + m(); } }", "4"],
    ["static method shadow class var ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class X {} static class A<X> { static Object f() { return null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs instance method class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { X v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs instance method class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { List<X> v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs instance method class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { X[] v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs instance method method var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { Y v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs instance method method var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { List<Y> v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs static method class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { X v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs static method class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { List<X> v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs static method class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { X[] v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs static method method var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { Y v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs static method method var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { List<Y> v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs static method return class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> X f() { return null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs static method return class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> List<X> f() { return null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs static method return class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> X[] f() { return null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs static method return method var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> Y f() { return null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs static method return method var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> List<Y> f() { return null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs static field class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static X v; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs static field class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static List<X> v; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs static field class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static X[] v; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs instance field class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { X v; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs instance field class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { List<X> v; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs instance field class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { X[] v; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs static member class class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static class N { X v; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs static member class class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static class N { List<X> v; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs static member class class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static class N { X[] v; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs inner member class class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { class N { X v; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs inner member class class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { class N { List<X> v; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs inner member class class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { class N { X[] v; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs inner of static member class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static class N { class M { X v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs inner of static member class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static class N { class M { List<X> v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs inner of static member class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static class N { class M { X[] v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs local class instance method class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { class L { X v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs local class instance method class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { class L { List<X> v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs local class instance method class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { class L { X[] v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs local class instance method method var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { class L { Y v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs local class instance method method var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { class L { List<Y> v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs local class static method class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { class L { X v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs local class static method class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { class L { List<X> v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs local class static method class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { class L { X[] v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs local class static method method var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { class L { Y v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs local class static method method var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { class L { List<Y> v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs local class ctor class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> G() { class L { X v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs local class ctor class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> G() { class L { List<X> v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs local class ctor class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> G() { class L { X[] v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs local class ctor method var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <Y> Object f(Y y) { class L { Y v; L(Y v) { this.v = v; } } return new L(y).v; } static Object m() { return f(\"cd\"); } public static String run() throws Throwable { return \"\" + m(); } }", "cd"],
    ["tvs local class ctor method var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> G() { class L { List<Y> v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs local class in local class class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { class L { void g() { class K { X v; } } } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs local class in local class class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { class L { void g() { class K { List<X> v; } } } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs local class in local class class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { class L { void g() { class K { X[] v; } } } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs local class in local class method var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { class L { void g() { class K { Y v; } } } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs local class in local class method var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { class L { void g() { class K { List<Y> v; } } } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs static method of local class class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { class L { static void g() { X v = null; } } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs static method of local class class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { class L { static void g() { List<X> v = null; } } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs static method of local class class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { class L { static void g() { X[] v = null; } } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs static method of local class method var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { class L { static void g() { Y v = null; } } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable Y cannot be referenced from a static context/],
    ["tvs static method of local class method var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { class L { static void g() { List<Y> v = null; } } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable Y cannot be referenced from a static context/],
    ["tvs local record class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { record R(X v) {} } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs local record class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { record R(List<X> v) {} } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs local record class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { record R(X[] v) {} } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs local record method var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { record R(Y v) {} } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable Y cannot be referenced from a static context/],
    ["tvs local record method var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { record R(List<Y> v) {} } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable Y cannot be referenced from a static context/],
    ["tvs local interface class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { interface J { X g(); } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs local interface class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { interface J { List<X> g(); } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs local interface class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { interface J { X[] g(); } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs local interface method var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { interface J { Y g(); } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable Y cannot be referenced from a static context/],
    ["tvs local interface method var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { interface J { List<Y> g(); } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable Y cannot be referenced from a static context/],
    ["tvs local enum class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { enum E { P; X v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs local enum class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { enum E { P; List<X> v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs local enum class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { enum E { P; X[] v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs local enum method var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { enum E { P; Y v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable Y cannot be referenced from a static context/],
    ["tvs local enum method var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { enum E { P; List<Y> v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable Y cannot be referenced from a static context/],
    ["tvs anonymous static method class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { new Object() { X v; }; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs anonymous static method class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { new Object() { List<X> v; }; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs anonymous static method class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { new Object() { X[] v; }; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs anonymous static method method var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { new Object() { Y v; }; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs anonymous static method method var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { new Object() { List<Y> v; }; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs anonymous instance method class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { new Object() { X v; }; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs anonymous instance method class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { new Object() { List<X> v; }; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs anonymous instance method class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { new Object() { X[] v; }; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs anonymous instance method method var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { new Object() { Y v; }; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs anonymous instance method method var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { new Object() { List<Y> v; }; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs lambda static method class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { Runnable r = () -> { X v = null; }; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs lambda static method class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { Runnable r = () -> { List<X> v = null; }; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs lambda static method class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { Runnable r = () -> { X[] v = null; }; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs lambda static method method var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { Runnable r = () -> { Y v = null; }; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs lambda static method method var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { Runnable r = () -> { List<Y> v = null; }; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs lambda instance method class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { Runnable r = () -> { X v = null; }; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs lambda instance method class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { Runnable r = () -> { List<X> v = null; }; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs lambda instance method class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { Runnable r = () -> { X[] v = null; }; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs lambda instance method method var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { Runnable r = () -> { Y v = null; }; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs lambda instance method method var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { <Y> void f() { Runnable r = () -> { List<Y> v = null; }; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs lambda static field class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static Runnable r = () -> { X v = null; }; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs lambda static field class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static Runnable r = () -> { List<X> v = null; }; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs lambda static field class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static Runnable r = () -> { X[] v = null; }; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs anonymous static field class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static Object o = new Object() { X v; }; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs anonymous static field class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static Object o = new Object() { List<X> v; }; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs anonymous static field class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static Object o = new Object() { X[] v; }; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs static initializer class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static { X v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs static initializer class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static { List<X> v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs static initializer class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static { X[] v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs instance initializer class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { { X v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs instance initializer class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { { List<X> v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs instance initializer class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { { X[] v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs iface field class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { X v = null; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs iface field class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { List<X> v = null; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs iface field class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { X[] v = null; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs iface default class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { default <Y> void f() { X v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs iface default class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { default <Y> void f() { List<X> v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs iface default class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { default <Y> void f() { X[] v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs iface default method var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { default <Y> void f() { Y v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs iface default method var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { default <Y> void f() { List<Y> v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs iface static method class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { static <Y> void f() { X v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs iface static method class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { static <Y> void f() { List<X> v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs iface static method class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { static <Y> void f() { X[] v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs iface static method method var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { static <Y> void f() { Y v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs iface static method method var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { static <Y> void f() { List<Y> v = null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs iface local class in default class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { default <Y> void f() { class L { X v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs iface local class in default class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { default <Y> void f() { class L { List<X> v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs iface local class in default class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { default <Y> void f() { class L { X[] v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs iface local class in default method var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { default <Y> void f() { class L { Y v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs iface local class in default method var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { default <Y> void f() { class L { List<Y> v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs iface local class in private class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { private <Y> void f() { class L { X v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs iface local class in private class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { private <Y> void f() { class L { List<X> v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs iface local class in private class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { private <Y> void f() { class L { X[] v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs iface local class in private method var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { private <Y> void f() { class L { Y v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs iface local class in private method var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { private <Y> void f() { class L { List<Y> v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs iface member class class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { class N { X v; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs iface member class class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { class N { List<X> v; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs iface member class class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { class N { X[] v; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs iface field lambda class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { Runnable r = () -> { X v = null; }; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs iface field lambda class var targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { Runnable r = () -> { List<X> v = null; }; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs iface field lambda class var array", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { Runnable r = () -> { X[] v = null; }; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs static bound class var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y extends X> Y f(Y y) { return y; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs static bound forward shadow", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y extends X, X extends Number> Y f(Y y) { return y; } } static Object m() { return G.f(3); } public static String run() throws Throwable { return \"\" + m(); } }", "3"],
    ["tvs static shadow own", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <X> X f(X x) { return x; } } static Object m() { return G.f(\"s\"); } public static String run() throws Throwable { return \"\" + m(); } }", "s"],
    ["tvs local class shadow", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static <Y> void f() { class L<X> { X v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs static member class shadow", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static class N<X> { X v; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs static member class header", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { static class N extends ArrayList<X> { } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs inner class header", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { class N extends ArrayList<X> { } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs local class bound method var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <Y> int f(Y y) { class L<Z extends Y> { Z z; } return 1; } static Object m() { return f(1); } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs local class super method var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <Y> Object f(Y y) { class L extends ArrayList<Y> { } L l = new L(); l.add(y); return l.get(0); } static Object m() { return f(\"ab\"); } public static String run() throws Throwable { return \"\" + m(); } }", "ab"],
    ["tvs local class ctor method var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <Y> Object f(Y y) { class L { Y v; L(Y v) { this.v = v; } } return new L(y).v; } static Object m() { return f(\"cd\"); } public static String run() throws Throwable { return \"\" + m(); } }", "cd"],
    ["tvs local class run", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X> X f(X x) { class L { X get() { return x; } } return new L().get(); } static Object m() { return f(\"abc\"); } public static String run() throws Throwable { return \"\" + m(); } }", "abc"],
    ["tvs lambda local class run", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static <X> Supplier<X> f(X x) { return () -> { class L { X get() { return x; } } return new L().get(); }; } static Object m() { return f(\"lam\").get(); } public static String run() throws Throwable { return \"\" + m(); } }", "lam"],
    ["tvs generic ctor local class", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G { <Y> G(Y y) { class L { Y v = y; } o = new L().v; } Object o; } static Object m() { return new G(\"ct\").o; } public static String run() throws Throwable { return \"\" + m(); } }", "ct"],
    ["tvs iface field static explicit", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { static X v = null; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs iface field targ", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { List<X> v = null; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs iface method ok", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { X f(); } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", "1"],
    ["tvs iface field lambda param", "import java.util.*; import java.util.function.*; import java.io.*; public class T { interface G<X> { Function<Object, Object> r = o -> { List<X> l = null; return l; }; } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs enum const body", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { enum E { P { X v; } } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs record component outer", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X> { record R(X x) {} } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
    ["tvs record own var", "import java.util.*; import java.util.function.*; import java.io.*; public class T { record R<X>(X x) { } static Object m() { return new R<>(\"r\").x(); } public static String run() throws Throwable { return \"\" + m(); } }", "r"],
    ["tvs static method of generic record", "import java.util.*; import java.util.function.*; import java.io.*; public class T { record R<X>(X x) { static X f() { return null; } } static Object m() { return 1; } public static String run() throws Throwable { return \"\" + m(); } }", /non-static type variable X cannot be referenced from a static context/],
  ];
  for (const [name, source, expected] of programs) {
    if (expected instanceof RegExp) {
      test(`rejects: ${name}`, () => { assert.throws(() => compile(source), expected); });
    } else {
      test(name, async () => { assert.equal(await runSnippet(source, "T"), expected); });
    }
  }
});

describe("Generic type inference as JLS 18 specifies it", () => {
  // The expected value is what HotSpot prints for the class javac 25 compiles; a RegExp marks a program javac rejects.
  const programs: [string, string, string | RegExp][] = [
    ["lub of the arguments types an element", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { var xs = List.of(1, 2L); return \"\" + (xs.get(0).intValue() + xs.get(1).intValue()); } }", "3"],
    ["List<Number> from mixed numbers by the target", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { List<Number> ln = List.of(1, 2.0); return ln.toString(); } }", "[1, 2.0]"],
    ["nested generic invocations infer from the outer target", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { List<String> l = new ArrayList<>(List.of()); Map<String, List<Integer>> m = new HashMap<>(Map.of(\"a\", List.of(1))); return l.size() + \":\" + m.get(\"a\").get(0); } }", "0:1"],
    ["generic method argument typed by the parameter", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static int len(List<String> l) { return l.size(); } static Optional<String> o() { return Optional.empty(); } public static String run() { return len(Collections.emptyList()) + o().orElse(\"z\"); } }", "0z"],
    ["implicit lambda result infers a later variable", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static <A, R> List<R> map(List<A> xs, Function<? super A, ? extends R> f) { List<R> r = new ArrayList<>(); for (A x : xs) r.add(f.apply(x)); return r; } public static String run() { var s = map(List.of(1, 2), i -> \"x\" + i); String t = s.get(1); return t; } }", "x2"],
    ["collect with a collector whose type has a wildcard", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { Map<Integer, List<String>> g = Stream.of(\"a\", \"bb\", \"cc\").collect(Collectors.groupingBy(String::length)); List<Integer> lens = Stream.of(\"a\", \"bb\").map(String::length).collect(Collectors.toList()); return g.get(2) + \"\" + lens; } }", "[bb, cc][1, 2]"],
    ["thrown type variable inferred unchecked", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { interface TR<E extends Exception> { void run() throws E; } static <E extends Exception> String call(TR<E> r) throws E { r.run(); return \"ran\"; } public static String run() { return call(() -> {}); } }", "ran"],
    ["thrown type variable inferred from the lambda body", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { interface TR<E extends Exception> { void run() throws E; } static <E extends Exception> void call(TR<E> r) throws E { r.run(); } public static String run() { call(() -> { throw new java.io.IOException(); }); return \"\"; } }", /Unhandled checked exception java\.io\.IOException in T\.run: it must be caught or declared to be thrown/],
    ["conditional of unrelated classes is their lub", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static String f(boolean b) { var x = b ? 1 : \"s\"; Comparable<?> c = x; java.io.Serializable s = x; return \"\" + c + s; } public static String run() { return f(true) + f(false); } }", "11ss"],
    ["conditional lub is no String", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static String f(boolean b) { var x = b ? 1 : \"s\"; String s = x; return s; } public static String run() { return f(true); } }", /Type mismatch for local 's': cannot assign Ljava\/lang\/Comparable; to Ljava\/lang\/String;/],
    ["conditional of generic classes keeps type arguments", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static List<String> f(boolean b) { var x = b ? new ArrayList<String>() : new LinkedList<String>(); x.add(\"a\"); return x; } public static String run() { return f(true) + \"\" + f(false); } }", "[a][a]"],
    ["poly conditional takes the target", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { boolean b = true; List<String> l = b ? new ArrayList<>() : List.of(); return l.toString(); } }", "[]"],
    ["List<Integer> is no List<Number>", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { List<Integer> a = new ArrayList<>(); List<Number> b = a; return \"\"; } }", /Type mismatch for local 'b': cannot assign List<Integer> to List<Number>/],
    ["List<Integer> is a List<? extends Number>", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { List<Integer> a = new ArrayList<>(List.of(4)); List<? extends Number> b = a; Collection<? extends Number> c = b; return c.toString(); } }", "[4]"],
    ["cast between provably distinct parameterizations", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { List<String> a = new ArrayList<>(); List<Integer> c = (List<Integer>) a; return \"\"; } }", /Invalid cast from List<String> to List<Integer>/],
    ["cast through a wildcard type", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { @SuppressWarnings(\"unchecked\") public static String run() { List<String> a = new ArrayList<>(); List<Integer> b = (List<Integer>) (List<?>) a; return \"\" + b.size(); } }", "0"],
    ["cast of a generic invocation, which is no poly expression", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { List<String> a = (List<String>) Collections.emptyList(); return \"\"; } }", /Invalid cast from List<Object> to List<String>/],
    ["comparison of provably distinct types", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { List<String> a = null; List<Integer> b = null; return \"\" + (a == b); } }", /Bad operand types for '==': List<String> and List<Integer>/],
    ["add to List<? extends Number>", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { List<? extends Number> l = new ArrayList<Integer>(); l.add(1); return \"\"; } }", /Cannot find symbol: method java\.util\.List\.add\(I\)/],
    ["add to List<? super Integer>", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static void add(List<? super Integer> l) { l.add(1); Object o = l.get(0); } public static String run() { List<Number> l = new ArrayList<>(); add(l); return l.toString(); } }", "[1]"],
    ["element of List<? super Integer> is no Integer", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static void get(List<? super Integer> l) { Integer i = l.get(0); } public static String run() { return \"\"; } }", /Type mismatch for local 'i': cannot assign Ljava\/lang\/Object; to Ljava\/lang\/Integer;/],
    ["set of a captured element type", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { List<?> l = new ArrayList<>(List.of(1, 2)); l.set(0, l.get(1)); return \"\"; } }", /Cannot find symbol: method java\.util\.List\.set\(ILjava\/lang\/Object;\)/],
    ["capture helper method", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static <X> void swap(List<X> l) { X t = l.get(0); l.set(0, l.get(1)); l.set(1, t); } public static String run() { List<?> l = new ArrayList<>(List.of(1, 2)); swap(l); return l.toString(); } }", "[2, 1]"],
    ["var of a wildcard element is its bound", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static List<? extends Number> nums() { return List.of(1, 2); } public static String run() { var n = nums().get(1); for (var x : nums()) n = x; return \"\" + n.intValue(); } }", "2"],
    ["wildcard parameter bounds of a function type", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static class Box<V> { V v; Box(V v) { this.v = v; } <R> Box<R> map(Function<? super V, ? extends R> f) { return new Box<>(f.apply(v)); } } public static String run() { Box<Integer> b = new Box<>(\"abc\").map(String::length); return \"\" + (b.v + 1); } }", "4"],
    ["diamond of an anonymous class takes its target", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static void sort(List<String> l, Comparator<String> c) { l.sort(c); } public static String run() { Comparator<String> c = new Comparator<>() { public int compare(String a, String b) { return b.compareTo(a); } }; List<String> l = new ArrayList<>(List.of(\"bb\", \"a\", \"ccc\")); l.sort(c); sort(l, new Comparator<>() { public int compare(String a, String b) { return a.length() - b.length(); } }); return l.toString(); } }", "[a, bb, ccc]"],
    ["diamond of an anonymous subclass", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static abstract class B<V> { V t; B(V t) { this.t = t; } abstract V get(); } public static String run() { B<String> b = new B<>(\"s\") { String get() { return t + \"!\"; } }; return b.get(); } }", "s!"],
    ["diamond of an anonymous class with a capture", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static abstract class B<V> { B(List<V> t) {} } public static String run() { List<?> l = List.of(); var b = new B<>(l) {}; return \"\"; } }", /cannot infer type arguments for B<>: T\.B<capture#\d+ of \?> is not allowed as the supertype of an anonymous class/],
    ["unchecked invocation erases the result", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static <X> List<X> id(List<X> l) { return l; } @SuppressWarnings(\"unchecked\") public static String run() { List raw = new ArrayList(List.of(\"r\")); List<String> s = id(raw); return s.get(0); } }", "r"],
    ["unchecked invocation result is raw", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static <X> List<X> id(List<X> l) { return l; } public static String run() { List raw = new ArrayList(); String s = id(raw).get(0); return s; } }", /Type mismatch for local 's': cannot assign Ljava\/lang\/Object; to Ljava\/lang\/String;/],
    ["most specific generic method", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static <X> String f(X t) { return \"T\"; } static String f(String s) { return \"S\"; } static <X extends Number> String g(X t) { return \"N\"; } static <X> String g(X t) { return \"O\"; } public static String run() { return f(\"x\") + f(1) + g(1) + g(\"a\"); } }", "STNO"],
    ["recursive bounds", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { enum E { A, B } public static String run() { EnumSet<E> s = EnumSet.of(E.A); var m = new EnumMap<E, String>(E.class); m.put(E.B, \"b\"); return s + \"\" + m + Collections.max(List.of(E.A, E.B)) + Collections.max(List.of(3, 9, 4)); } }", "[A]{B=b}B9"],
    ["comparing chain with an exact method reference", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { record P(String n, int a) {} public static String run() { List<P> l = new ArrayList<>(List.of(new P(\"a\", 1), new P(\"b\", 2))); l.sort(Comparator.comparing(P::a).reversed()); return l.get(0).n(); } }", "b"],
    ["comparing chain with an implicit lambda", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { record P(String n, int a) {} public static String run() { List<P> l = new ArrayList<>(); l.sort(Comparator.comparing(p -> p.a()).reversed()); return \"\"; } }", /Cannot find symbol: method java\.lang\.Object\.a\(\)/],
    ["Arrays.asList of unrelated elements", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { var l = Arrays.asList(1, \"a\"); Comparable<?> c = l.get(0); java.io.Serializable s = l.get(1); return l.toString(); } }", "[1, a]"],
    ["more specific functional parameter against a generic one", "import java.util.*; import java.util.function.*; import java.util.concurrent.*; public class T { static <X> String f(Supplier<X> s) { return \"S\"; } static String f(IntSupplier s) { return \"I\"; } static <X> String g(Function<String, X> s) { return \"F\"; } static String g(ToIntFunction<String> s) { return \"I\"; } static <X> String h(Callable<X> c) { return \"C\"; } static String h(Runnable r) { return \"R\"; } public static String run() { return f(() -> 1) + g((String x) -> x.length()) + g(String::length) + h(() -> { throw new RuntimeException(); }) + h(() -> 1) + h(() -> {}); } }", "IIICCR"],
    ["implicit lambda against a generic functional parameter", "import java.util.*; import java.util.function.*; import java.util.concurrent.*; public class T { static <X> String g(Function<String, X> s) { return \"F\"; } static String g(ToIntFunction<String> s) { return \"I\"; } public static String run() { return g(x -> x.length()); } }", /Ambiguous method call: g\(Ljava\/lang\/Object;\)/],
    ["class literal is a parameterized Class", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { enum E { A, B } public static String run() { Class<String> c = String.class; return Enum.valueOf(E.class, \"B\").name() + c.getSimpleName(); } }", "BString"],
    ["collector with an implicit lambda", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { List<String> w = List.of(\"alpha\", \"beta\", \"gamma\", \"pi\"); Map<Integer, List<String>> g = w.stream().collect(Collectors.groupingBy(s -> s.length())); return new TreeMap<>(g).toString(); } }", "{2=[pi], 4=[beta], 5=[alpha, gamma]}"],
    ["collector nested in a collector", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { List<String> w = List.of(\"alpha\", \"beta\", \"gamma\", \"pi\"); return new TreeMap<>(w.stream().collect(Collectors.groupingBy(s -> s.length(), Collectors.mapping(s -> s.toUpperCase(), Collectors.toList())))).toString(); } }", "{2=[PI], 4=[BETA], 5=[ALPHA, GAMMA]}"],
    ["toMap with a merge function and a map factory", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { List<String> w = List.of(\"alpha\", \"beta\", \"gamma\", \"pi\"); TreeMap<Character, Integer> m = w.stream().collect(Collectors.toMap(s -> s.charAt(0), s -> s.length(), (a, b) -> a + b, TreeMap::new)); return m.toString(); } }", "{a=5, b=4, g=5, p=2}"],
    ["partitioningBy with a downstream collector", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { List<String> w = List.of(\"alpha\", \"beta\", \"gamma\", \"pi\"); Map<Boolean, Long> m = w.stream().collect(Collectors.partitioningBy(s -> s.length() > 4, Collectors.counting())); return m.get(true) + \":\" + m.get(false); } }", "2:2"],
    ["a poly invocation argument gives an implicit lambda its parameter type", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static <A, R, RR> Function<A, RR> andThen(Function<A, R> f, Function<R, RR> g) { return a -> g.apply(f.apply(a)); } static <X> Function<X, List<X>> single() { return x -> List.of(x); } public static String run() { Function<String, Integer> f = andThen(single(), l -> l.size()); return \"\" + f.apply(\"z\"); } }", "1"],
    ["poly argument of a parameter with a proper type", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static String f(Collector<String, ?, Map<Integer, List<String>>> c) { return new TreeMap<>(Stream.of(\"a\", \"bb\").collect(c)).toString(); } public static String run() { return f(Collectors.groupingBy(s -> s.length())); } }", "{1=[a], 2=[bb]}"],
    ["poly argument of a constructor", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { List<String> w = List.of(\"alpha\", \"beta\", \"gamma\", \"pi\"); TreeMap<Integer, Long> m = new TreeMap<>(w.stream().collect(Collectors.groupingBy(s -> s.length(), Collectors.counting()))); return m.toString(); } }", "{2=1, 4=1, 5=2}"],
    ["nested generic methods with implicit lambdas", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static <A, B> Function<A, B> fn(Function<A, B> f) { return f; } static <A, B> List<B> map(List<A> l, Function<? super A, ? extends B> f) { List<B> r = new ArrayList<>(); for (A a : l) r.add(f.apply(a)); return r; } public static String run() { List<Integer> r = map(map(List.of(\"a\", \"bbb\"), s -> s.length()), n -> n * 10); return r.toString(); } }", "[10, 30]"],
    ["reduce with an identity and a combiner", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { List<String> w = List.of(\"alpha\", \"beta\", \"gamma\", \"pi\"); int n = w.stream().reduce(0, (a, s) -> a + s.length(), Integer::sum); return \"\" + n; } }", "16"],
    ["flatMap of a nested stream", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { return Stream.of(1, 2).flatMap(i -> Stream.of(i, i * 10).map(j -> i + \"-\" + j)).collect(Collectors.joining(\",\")); } }", "1-1,1-10,2-2,2-20"],
    ["comparator chain over a poly argument", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { record P(String n, int a) {} public static String run() { List<P> l = new ArrayList<>(List.of(new P(\"b\", 1), new P(\"a\", 1), new P(\"c\", 0))); l.sort(Comparator.comparing(P::a).thenComparing(P::n)); return l.stream().map(P::n).collect(Collectors.joining()); } }", "cab"],
    ["sorted by an entry comparator", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { Map<String, Integer> m = new HashMap<>(Map.of(\"x\", 3, \"y\", 1, \"z\", 2)); return m.entrySet().stream().sorted(Map.Entry.comparingByValue()).map(e -> e.getKey()).collect(Collectors.joining()); } }", "yzx"],
    ["identity in toMap", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { Map<String, Integer> m = Stream.of(\"aa\", \"b\").collect(Collectors.toMap(Function.identity(), String::length)); return new TreeMap<>(m).toString(); } }", "{aa=2, b=1}"],
    ["computeIfAbsent with a diamond in a lambda", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { Map<String, List<Integer>> m = new TreeMap<>(); for (String s : List.of(\"ab\", \"ac\", \"b\")) m.computeIfAbsent(s.substring(0, 1), k -> new ArrayList<>()).add(s.length()); return m.toString(); } }", "{a=[2, 2], b=[1]}"],
    ["orElseThrow of a supplier as an argument", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static String id(String s) { return s; } public static String run() { return id(Optional.of(\"v\").orElseThrow(() -> new IllegalStateException())); } }", "v"],
    ["Optional chain inside an argument", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static int len(Optional<Integer> o) { return o.orElse(-1); } public static String run() { return len(Optional.of(\"abc\").map(s -> s.length())) + \"\" + len(Optional.<String>empty().map(s -> s.length())); } }", "3-1"],
    ["conditional of poly invocations as an argument", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static String f(List<Integer> l) { return l.toString(); } public static String run() { boolean b = true; return f(b ? Stream.of(\"a\", \"bb\").map(s -> s.length()).collect(Collectors.toList()) : List.of()); } }", "[1, 2]"],
    ["anonymous diamond as an argument", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { static String f(List<String> l, Comparator<String> c) { List<String> r = new ArrayList<>(l); r.sort(c); return r.toString(); } public static String run() { return f(List.of(\"b\", \"a\"), new Comparator<>() { public int compare(String x, String y) { return x.compareTo(y); } }); } }", "[a, b]"],
    ["collector result is no String", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { String s = Stream.of(1).collect(Collectors.toList()); return s; } }", /Type mismatch for local 's': cannot assign Ljava\/util\/List; to Ljava\/lang\/String;/],
    ["implicit lambda body checked with the inferred type", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { public static String run() { Map<Integer, List<String>> g = Stream.of(\"a\").collect(Collectors.groupingBy(s -> s.size())); return \"\"; } }", /Cannot find symbol: method java\.lang\.String\.size\(\)/],
    ["array supertype of a captured type", "import java.util.*; import java.util.function.*; import java.util.stream.*; public class T { @SuppressWarnings(\"unchecked\") static <X> X[] copy(X[] a) { Object[] es = { \"p\", \"q\" }; return (X[]) Arrays.copyOf(es, 2, a.getClass()); } public static String run() { String[] r = copy(new String[0]); return r.length + r[1]; } }", "2q"],
    ["upper bounds of no common subtype are rejected", "import java.util.*; import java.util.function.*; public class T { static class A {} static class B {} static <X extends A> X f() { return null; } static B m() { return f(); } public static String run() { return \"\" + m(); } }", /Type mismatch for return in m/],
    ["unchecked conversion of a nested invocation is its own", "import java.util.*; import java.util.function.*; public class T { static class B<X> {} static <X> B<X> f(B<X> a) { return a; } static <X, Y> Y g(X a, Y b) { return b; } static String m(B raw) { return g(f(raw), \"a\"); } public static String run() { return m(new B()); } }", "a"],
    ["unchecked invocation of a nested invocation erases its type", "import java.util.*; import java.util.function.*; public class T { static <X> List<X> f(List<X> a) { return a; } static <Y> Y g(List<Y> a, Y b) { return b; } static String m(List raw) { return g(f(raw), \"a\"); } public static String run() { return m(new ArrayList()); } }", "a"],
    ["unchecked lambda result makes the invocation unchecked", "import java.util.*; import java.util.function.*; public class T { static <X> List<X> h(X t, Function<String, List<X>> f) { return f.apply(\"\"); } static String m(List raw) { return h(\"a\", x -> raw).get(0); } public static String run() { return m(new ArrayList(List.of(\"b\"))); } }", /Type mismatch for return in m/],
    ["wildcard return type against a proper target", "import java.util.*; import java.util.function.*; public class T { static <X> List<? extends X> f(X x) { return List.of(x); } static List<Number> m() { return f(1); } public static String run() { return \"\" + m(); } }", /Type mismatch for return in m/],
    ["nested invocation typed by the outer target", "import java.util.*; import java.util.function.*; public class T { interface F<X, Y> { Y apply(X x); } static class A { String foo() { return \"foo\"; } } static <X, Y> F<X, Y> f(F<X, Y> fn) { return fn; } static F<A, String> g(F<A, String> a) { return a; } static F<A, String> m() { return f(x -> x.foo()); } static F<A, String> n() { return g(f(x -> x.foo())); } public static String run() { return m().apply(new A()) + n().apply(new A()); } }", "foofoo"],
    ["switch expression argument is no pertinent one", "import java.util.*; import java.util.function.*; public class T { interface F<X, Y> { Y run(X x); } static class A { String s() { return \"s\"; } } static <X, Y> F<X, Y> f(F<X, Y> x) { return x; } static F<A, String> m(boolean b, int i) { return f(switch (i) { case 0 -> b ? x -> x.s() : x -> x.s(); default -> { yield x -> x.s() + i; } }); } public static String run() { return m(true, 0).run(new A()) + m(true, 1).run(new A()); } }", "ss1"],
    ["comparison of lists of unrelated interface bounds", "import java.util.*; import java.util.function.*; public class T { interface A {} interface B {} static boolean m(List<? extends A> a, List<? extends B> b) { return a == b; } public static String run() { return \"\" + m(null, null); } }", "true"],
    ["comparison of a list of numbers with a list of objects", "import java.util.*; import java.util.function.*; public class T { static boolean m(List<? extends Number> a, List<Object> b) { return a == b; } public static String run() { return \"\" + m(null, null); } }", /Bad operand types for '=='/],
    ["comparison of a set with a list of a lower bound", "import java.util.*; import java.util.function.*; public class T { static boolean m(Set<String> a, List<? super Integer> b) { return a == b; } public static String run() { return \"\" + m(null, null); } }", "true"],
    ["capture of a nested wildcard return type", "import java.util.*; import java.util.function.*; public class T { static <X> X id(X x) { return x; } static <Y> List<? extends Y> f(Y y) { return List.of(y); } public static String run() { List<Integer> x = id(f(1)); return x.toString(); } }", "[1]"],
    ["capture of a nested wildcard return type is no other type", "import java.util.*; import java.util.function.*; public class T { static <X> X id(X x) { return x; } static <Y> List<? extends Y> f(Y y) { return List.of(y); } public static String run() { List<Number> x = id(f(1)); return x.toString(); } }", /Type mismatch for local 'x'/],
    ["capture of a nested return type with a lower bound", "import java.util.*; import java.util.function.*; public class T { static <X> X id(X x) { return x; } static <Y> List<? super Y> f(Y y) { return new ArrayList<>(List.of(y)); } public static String run() { List<Object> x = id(f(1)); return x.toString(); } }", "[1]"],
    ["element of a captured nested return type", "import java.util.*; import java.util.function.*; public class T { static <Y> List<? extends Y> f(Y y) { return List.of(y); } static <Y> Y g(List<Y> l) { return l.get(0); } static <X> X fromRaw(List<X> l, X x) { return l.get(0); } public static String run() { Integer i = g(f(1)); Integer o = fromRaw(f(2), 3); return i + \" \" + o; } }", "1 2"],
    ["captured nested return type takes no other element", "import java.util.*; import java.util.function.*; public class T { static <Y> List<? extends Y> f(Y y) { return List.of(y); } static <X> X fromRaw(List<X> l, X x) { return x; } public static String run() { Object o = fromRaw(f(1), \"s\"); return \"\" + o; } }", /Cannot find symbol/],
    ["variables that depend on each other resolve a step at a time", "import java.util.*; import java.util.function.*; public class T { interface J {} static class A {} static <X> X both(Class<? super X> a, Class<? super X> b) { return null; } static <X> X pick(X a, X b) { return b; } public static String run() { var v = pick(both(A.class, J.class), List.of(1)); return \"\" + v; } }", "[1]"],
    ["recursive bound resolved after the lambda", "import java.util.*; import java.util.function.*; public class T { static <X extends Comparable<X>> X cmp(X x) { return x; } static <X> X id(X x) { return x; } static <X, Y> Y apply(X x, Function<X, Y> f) { return f.apply(x); } public static String run() { Object v = id(cmp(apply(1.5, x -> x.toString()))); return \"\" + v; } }", "1.5"],
    ["type variable in an intersection counts as a class", "import java.util.*; import java.util.function.*; public class T { static class A {} static <X extends Comparable<X>> X cmp(X x) { return x; } static <X extends A> X onlyA() { return null; } public static String run() { return \"\" + cmp(onlyA()); } }", /Cannot find symbol/],
    ["raw type to a parameterization of variables", "import java.util.*; import java.util.function.*; public class T { static <X> X first(List<X> l) { return l.get(0); } static <X, Y> Y apply(X x, Function<X, Y> f) { return f.apply(x); } public static String run() { List raw = new ArrayList(List.of(\"a\")); Object o = first(apply(raw, x -> x)); return \"\" + o; } }", "a"],
    ["var initializer is standalone", "import java.util.*; import java.util.function.*; public class T { static <X> X pick(X a, X b) { return a; } static <X, Y> Y apply(X x, Function<X, Y> f) { return f.apply(x); } static class A { public String toString() { return \"A\"; } } public static String run() { boolean b = true; var v = pick(apply(new A(), x -> x), b ? 1 : \"s\"); return \"\" + v; } }", "A"],
    ["standalone conditional and switch of generic lists", "import java.util.*; import java.util.function.*; public class T { public static String run() { int n = 0; var x = n == 0 ? List.of(1) : List.of(\"a\"); var y = switch (n) { case 0 -> List.of(2); default -> List.of(\"b\"); }; var z = n == 0 ? 3 : \"s\"; List<? extends java.io.Serializable> l = x; return x + \" \" + y + \" \" + z + \" \" + l; } }", "[1] [2] 3 [1]"],
    ["assignment checks the lambdas of a nested invocation", "import java.util.*; import java.util.function.*; public class T { static <X> List<? extends X> ext(X x) { return List.of(x); } static <X> X firstExt(List<? extends X> l) { return l.get(0); } static <X, Y> Y apply(X x, Function<X, Y> f) { return f.apply(x); } public static String run() { List raw = new ArrayList(List.of(4)); List<Integer> c = firstExt(ext(apply(\"s\", x -> raw))); return \"\" + c; } }", "[4]"],
    ["variables that depend on each other resolve a step at a time, with a raw type", "import java.util.*; import java.util.function.*; public class T { interface J {} static <X> X both(Class<? super X> a, Class<? super X> b) { return null; } static <X> X pick(X a, X b) { return b; } static String m(List raw) { List<?> w = pick(raw, both(J.class, Number.class)); return \"\" + w; } public static String run() { return m(new ArrayList()); } }", "null"],
    ["anonymous class of a diamond takes the constructor's parameter types as a member of its supertype", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static class B<X> { X x; B(X x) { this.x = x; } } public static String run() { B<String> b = new B<>(\"s\") {}; return b.x; } }", "s"],
    ["anonymous class of a generic constructor takes its erased parameter type", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static class C { Object o; <X> C(X x) { o = x; } } public static String run() { C c = new C(\"s\") {}; return \"\" + c.o; } }", "s"],
    ["anonymous class of a variable arity constructor is one too", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static class B<X> { List<X> xs; @SafeVarargs B(X... xs) { this.xs = List.of(xs); } } public static String run() { B<String> b = new B<>(\"s\", \"t\") {}; return \"\" + b.xs; } }", "[s, t]"],
    ["anonymous inner class of a diamond passes its enclosing instance and arguments", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { class B<X> { X x; B(X x) { this.x = x; } } String go() { B<String> b = new B<>(\"s\") {}; return b.x; } public static String run() { return new T().go(); } }", "s"],
    ["anonymous class of a generic constructor throws its type variable", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static class C { Object o; <X extends Exception> C(X x) throws X { o = x; } } static String m() throws IOException { C c = new C(new IOException(\"io\")) {}; return \"\" + c.o; } public static String run() throws Exception { return m(); } }", "java.io.IOException: io"],
    ["anonymous class of a diamond in a generic method", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static class B<X> { X x; B(X x) { this.x = x; } } static <Y> B<Y> mk(Y y) { return new B<>(y) {}; } public static String run() { return \"\" + mk(\"q\").x; } }", "q"],
    ["anonymous class of a variable arity constructor, with and without arguments", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static class B<X> { String s; @SafeVarargs B(int i, X... xs) { s = i + \"\" + xs.getClass().getSimpleName() + xs.length; } } public static String run() { return new B<String>(1, \"a\", \"b\") {}.s + new B<>(2) {}.s + new B<Integer>(3, 4) {}.s; } }", "1String[]22Object[]03Integer[]1"],
    ["variable arity array is of the invocation type's erasure", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { @SafeVarargs static <X> X[] array(X... values) { return values; } public static String run() { String[] s = array(\"x\"); return s[0]; } }", "x"],
    ["empty variable arity array is of the invocation type's erasure", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { @SafeVarargs static <X> X[] array(X... values) { return values; } public static String run() { String[] s = array(); return \"\" + s.length; } }", "0"],
    ["variable arity array of lub of the arguments", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { @SafeVarargs static <X> X[] array(X... values) { return values; } public static String run() { Integer[] s = array(1, 2); Number[] n = array(1, 2.0); return s.getClass().getSimpleName() + n.getClass().getSimpleName(); } }", "Integer[]Number[]"],
    ["variable arity array of a type variable of the caller is its erasure", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { @SafeVarargs static <X> X[] array(X... values) { return values; } static <Y> Y[] wrap(Y y) { return array(y); } public static String run() { Object[] o = wrap(\"s\"); return o.getClass().getSimpleName(); } }", "Object[]"],
    ["variable arity arrays of a bounded type variable", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static String m(String... s) { return s.getClass().getSimpleName() + s.length; } static <X extends Number> String n(X... s) { return s.getClass().getSimpleName() + s.length; } public static String run() { return m() + m(\"a\") + n(1, 2) + n(1, 2.0) + n(); } }", "String[]0String[]1Integer[]2Number[]2Number[]0"],
    ["record of a variable arity component made by a diamond", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { record R<X>(X... xs) {} public static String run() { R<String> r = new R<>(\"a\", \"b\"); return r.xs().getClass().getSimpleName(); } }", "String[]"],
    ["explicit superclass constructor call with variable arity", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static class B<X> { X[] xs; @SafeVarargs B(X... xs) { this.xs = xs; } } static class C extends B<String> { C() { super(\"a\", \"b\"); } } public static String run() { return new C().xs.getClass().getSimpleName(); } }", "String[]"],
    ["method reference to a generic variable arity method", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { @SafeVarargs static <X> X[] array(X... v) { return v; } public static String run() { Function<String, String[]> f = T::array; Supplier<Integer[]> g = T::array; return f.apply(\"a\").getClass().getSimpleName() + g.get().getClass().getSimpleName(); } }", "String[]Integer[]"],
    ["capture variable bounded by an array type is a subtype of it", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static class B<X> { X x; X get() { return x; } } static String[] m(B<? extends String[]> b) { return b.get(); } public static String run() { B<String[]> b = new B<>(); b.x = new String[] {\"a\"}; return m(b)[0]; } }", "a"],
    ["length of a capture variable bounded by an array type", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static class B<X> { X x; X get() { return x; } } static int m(B<? extends String[]> b) { return b.get().length; } public static String run() { B<String[]> b = new B<>(); b.x = new String[2]; return \"\" + m(b); } }", "2"],
    ["var of a capture variable bounded by an array type is the array type", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static class B<X> { X x; X get() { return x; } } static int m(B<? extends String[]> b) { var a = b.get(); return a.length + a.clone().length; } public static String run() { B<String[]> b = new B<>(); b.x = new String[2]; return \"\" + m(b); } }", "4"],
    ["enhanced for over a capture variable bounded by an array type", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static class B<X> { X x; X get() { return x; } } static String m(B<? extends String[]> b) { String s = \"\"; for (String e : b.get()) s += e; return s; } public static String run() { B<String[]> b = new B<>(); b.x = new String[] {\"a\", \"b\"}; return m(b); } }", "ab"],
    ["array access on a capture variable needs an array type", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static class B<X> { X x; X get() { return x; } } static String m(B<? extends String[]> b) { return b.get()[0]; } public static String run() { B<String[]> b = new B<>(); b.x = new String[] {\"a\", \"b\"}; return m(b); } }", /Array required, but/],
    ["clone of a capture variable bounded by an array type returns Object", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static class B<X> { X x; X get() { return x; } } static String m(B<? extends String[]> b) { return b.get().clone()[1]; } public static String run() { B<String[]> b = new B<>(); b.x = new String[] {\"a\", \"b\"}; return m(b); } }", /Array required, but Object found/],
    ["getClass of a capture variable bounded by an array type", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static class B<X> { X x; X get() { return x; } } static String m(B<? extends String[]> b) { return \"\" + b.get().length + b.get().getClass().getSimpleName(); } public static String run() { B<String[]> b = new B<>(); b.x = new String[] {\"a\", \"b\"}; return m(b); } }", "2String[]"],
    ["element of a var of a capture variable bounded by an array type", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static class B<X> { X x; X get() { return x; } } static <A extends Object & Comparable<A>> String m(B<? extends String[]> b) { var a = b.get(); return a[0]; } public static String run() { B<String[]> b = new B<>(); b.x = new String[] {\"a\", \"b\"}; return m(b); } }", "a"],
    ["type parameter bounded by an array type", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static <X extends int[]> int m(X x) { return x.length + x[0]; } public static String run() { return \"\" + m(new int[] {5}); } }", /Expected Ident but got int/],
    ["glb of two provably distinct wildcard parameterizations", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { interface I<X> {} static <X extends I<? extends Number>> X f() { return null; } static I<? extends String> m() { return f(); } public static String run() { return \"\" + m(); } }", /Type mismatch for return in m: cannot assign T\.I<\? extends Number> to/],
    ["glb of an interface and a distinct parameterization of its superinterface", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { interface I<X> {} interface A extends I<String> {} static <X extends A> X f() { return null; } static I<? extends Number> m() { return f(); } public static String run() { return \"\" + m(); } }", /Type mismatch for return in m: cannot assign L/],
    ["glb of a parameterization and a contained one", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { interface I<X> {} static <X extends I<? extends Number>> X f() { return null; } static I<? extends Integer> m() { return f(); } public static String run() { return \"\" + m(); } }", "null"],
    ["capture of an F-bounded type variable keeps its class's parameterization", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static class B<X extends Comparable<X>> { X x; } static String m(B<? extends Integer> b) { Comparable<Integer> c = b.x; return \"\" + c; } public static String run() { B<Integer> b = new B<>(); b.x = 3; return m(b); } }", "3"],
    ["upper bounds with provably distinct parameterizations from lower bounds", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { interface I<X> {} static <X> X f(List<? super X> a, List<? super X> b) { return null; } static String m(List<I<? extends Number>> a, List<I<? extends String>> b) { return \"\" + f(a, b); } public static String run() { return m(null, null); } }", /Cannot find symbol: method T\.f/],
    ["? super of a type outside the bound", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static class B<X extends Number> {} static B<? super String> m() { return null; } public static String run() { return \"\" + m(); } }", /type argument \? super String is not within bounds of type-variable X/],
    ["type argument below a bound that is a wildcard", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static class B<X, Y extends X> {} static B<?, String> m() { return null; } public static String run() { return \"\" + m(); } }", /type argument String is not within bounds of type-variable Y/],
    ["type argument below a ? super bound", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static class B<X, Y extends X> {} static B<? super String, String> m() { return null; } public static String run() { return \"\" + m(); } }", "null"],
    ["? super of a type inside an F-bound", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static class B<X extends Comparable<X>> {} static B<? super Integer> m() { return null; } public static String run() { return \"\" + m(); } }", "null"],
    ["bound naming another type parameter takes its wildcard", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static class B<X, Y extends List<X>> {} static B<?, ArrayList<String>> m() { return null; } public static String run() { return \"\" + m(); } }", "null"],
    ["? extends outside a bound naming another type parameter", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static class B<X, Y extends List<X>> {} static B<String, ? extends ArrayList<Integer>> m() { return null; } public static String run() { return \"\" + m(); } }", /type argument \? extends ArrayList is not within bounds of type-variabl/],
    ["? extends in an Enum F-bound", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static class B<X extends Enum<X>> {} static B<?> m() { return null; } static B<? extends Thread.State> n() { return null; } public static String run() { return \"\" + m(); } }", "null"],
    ["conditional of generic invocations classified without inferring them", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { interface F<X, Y> { Y apply(X x); } static class A { String foo() { return \"foo\"; } } static <X, Y> F<X, Y> f(F<X, Y> x) { return x; } static F<A, String> m(boolean b) { return b ? f(x -> x.foo()) : f(x -> x.foo() + 1); } public static String run() { return m(true).apply(new A()) + m(false).apply(new A()); } }", "foofoo1"],
    ["switch of generic invocations with a lambda each", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { interface F<X, Y> { Y apply(X x); } static class A { String foo() { return \"foo\"; } } static <X, Y> F<X, Y> f(F<X, Y> x) { return x; } static F<A, String> m(int i) { return switch (i) { case 0 -> f(x -> x.foo()); default -> f(x -> x.foo() + i); }; } public static String run() { return m(0).apply(new A()) + m(1).apply(new A()); } }", "foofoo1"],
    ["? extends Object is ? in a nested type argument", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static List<List<?>> m(List<List<? extends Object>> a) { return a; } public static String run() { return \"\" + m(new ArrayList<>()); } }", "[]"],
    ["? is ? extends Object in a nested type argument", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static List<List<? extends Object>> m(List<List<?>> a) { return a; } public static String run() { Object o = (List<List<?>>) (Object) null; return \"\" + m(new ArrayList<>()); } }", "[]"],
    ["? extends Object is ? to inference", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static <X> X id(X x) { return x; } public static String run() { List<List<?>> a = new ArrayList<>(); List<List<? extends Object>> b = id(a); return \"\" + b; } }", "[]"],
    ["array of ? extends Object is reifiable", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { public static String run() { Object a = new List<? extends Object>[1]; return \"\" + ((Object[]) a).length; } }", "1"],
    ["instanceof ? extends Object is reifiable", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { public static String run() { Object a = new ArrayList<String>(); return \"\" + (a instanceof List<? extends Object>) + (a instanceof List<?>); } }", "truetrue"],
    ["thrown type variable inferred from the return target", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static <X extends Exception> X f() throws X { return null; } static IOException m() { return f(); } public static String run() { return \"\" + m(); } }", /Unhandled checked exception java\.io\.IOException in T\.m: it must be cau/],
    ["thrown type variable inferred from the return target, caught", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static <X extends Exception> X f() throws X { return null; } static IOException m() { try { return f(); } catch (IOException e) { return e; } } public static String run() { return \"\" + m(); } }", "null"],
    ["thrown type variable of a nested invocation inferred from the outer target, caught", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static <X extends Exception> X f() throws X { return null; } static <X> X id(X x) { return x; } static IOException m() { try { return id(f()); } catch (IOException e) { return e; } } public static String run() { return \"\" + m(); } }", "null"],
    ["thrown type variable of a nested invocation inferred from the outer target", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static <X extends Exception> X f() throws X { return null; } static <X> X id(X x) { return x; } static IOException m() { return id(f()); } public static String run() { return \"\" + m(); } }", /Unhandled checked exception java\.io\.IOException in T\.m: it must be cau/],
    ["thrown type variable in a lambda body inferred from the function type's return", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { interface Th { IOException get(); } static <X extends Exception> X f() throws X { return null; } static <X> X id(X x) { return x; } static void m() { Th t = () -> f(); } public static String run() { m(); return \"ok\"; } }", /Unhandled checked exception java\.io\.IOException in a lambda body: it m/],
    ["thrown type variable inferred from an assigned variable", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static <X extends Exception> X f() throws X { return null; } static <X> X id(X x) { return x; } static IOException e; static void m() { e = f(); } public static String run() { m(); return \"ok\"; } }", /Unhandled checked exception java\.io\.IOException in T\.m: it must be cau/],
    ["thrown type variable inferred from a field", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static <X extends Exception> X f() throws X { return null; } static <X> X id(X x) { return x; } static IOException e = f(); public static String run() { return \"ok\"; } }", /Unhandled checked exception java\.io\.IOException in T\.<clinit>: it must/],
    ["thrown type variable inferred from an array initializer", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static <X extends Exception> X f() throws X { return null; } static <X> X id(X x) { return x; } static void m() { IOException[] a = { f() }; } public static String run() { return \"ok\"; } }", /Unhandled checked exception java\.io\.IOException in T\.m: it must be cau/],
    ["thrown type variable inferred through a conditional", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static <X extends Exception> X f() throws X { return null; } static <X> X id(X x) { return x; } static void m(boolean b) { IOException c = b ? f() : null; } public static String run() { return \"ok\"; } }", /Unhandled checked exception java\.io\.IOException in T\.m: it must be cau/],
    ["thrown type variable inferred through a switch expression", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static <X extends Exception> X f() throws X { return null; } static <X> X id(X x) { return x; } static void m(int i) { IOException c = switch (i) { default -> f(); }; } public static String run() { return \"ok\"; } }", /Unhandled checked exception java\.io\.IOException in T\.m: it must be cau/],
    ["thrown type variable inferred from a parameter", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static <X extends Exception> X f() throws X { return null; } static <X> X id(X x) { return x; } static void k(IOException e) {} static void m() { k(f()); } public static String run() { return \"ok\"; } }", /Unhandled checked exception java\.io\.IOException in T\.m: it must be cau/],
    ["thrown type variable inferred from an alternate constructor's parameter", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static <X extends Exception> X f() throws X { return null; } static <X> X id(X x) { return x; } T() { this(f()); } T(IOException e) {} public static String run() { return \"ok\"; } }", /Unhandled checked exception java\.io\.IOException in T\.<init>: it must b/],
    ["thrown type variable inferred from an anonymous class constructor's parameter", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static class B { B(IOException e) {} } static <X extends Exception> X f() throws X { return null; } static <X> X id(X x) { return x; } static void m() { new B(f()) {}; } public static String run() { return \"ok\"; } }", /Unhandled checked exception java\.io\.IOException in T\.m: it must be cau/],
    ["condition gives a generic invocation the target boolean", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static <X> X g() { return null; } static int m() { if (g()) return 1; return 0; } public static String run() { try { return \"\" + m(); } catch (NullPointerException e) { return \"npe\"; } } }", "npe"],
    ["array index gives a generic invocation the target int", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static <X> X g() { return null; } static int m() { int[] a = {1}; return a[g()]; } public static String run() { try { return \"\" + m(); } catch (NullPointerException e) { return \"npe\"; } } }", "npe"],
    ["array dimension gives a generic invocation the target int", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static <X> X g() { return null; } static int m() { int[] a = new int[g()]; return 1; } public static String run() { try { return \"\" + m(); } catch (NullPointerException e) { return \"npe\"; } } }", "npe"],
    ["while condition gives a generic invocation the target boolean", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static <X> X g() { return null; } static int m() { while (g()) {} return 1; } public static String run() { try { return \"\" + m(); } catch (NullPointerException e) { return \"npe\"; } } }", "npe"],
    ["assert condition gives a generic invocation the target boolean", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static <X> X g() { return null; } static int m() { assert g(); return 1; } public static String run() { try { return \"\" + m(); } catch (NullPointerException e) { return \"npe\"; } } }", "1"],
    ["operand of ! gives a generic invocation no target", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static <X> X g() { return null; } static int m() { boolean b = !g(); return 1; } public static String run() { try { return \"\" + m(); } catch (NullPointerException e) { return \"npe\"; } } }", /Bad operand type for '!': Ljava\/lang\/Object;/],
    ["operand of && gives a generic invocation no target", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static <X> X g() { return null; } static int m() { boolean b = g() && true; return 1; } public static String run() { try { return \"\" + m(); } catch (NullPointerException e) { return \"npe\"; } } }", /Bad operand types for '&&': Ljava\/lang\/Object; and Z/],
    ["array index of an assigned element gives a generic invocation the target int", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static <X> X g() { return null; } static int m() { int[] a = {1}; a[0] = g(); a[g()] = 2; return a[0]; } public static String run() { try { return \"\" + m(); } catch (NullPointerException e) { return \"npe\"; } } }", "npe"],
    ["conditional's condition gives a generic invocation the target boolean", "import java.util.*; import java.util.function.*; import java.io.IOException; public class T { static <X> X g() { return null; } static int m() { int i = g() ? 1 : 2; return i; } public static String run() { try { return \"\" + m(); } catch (NullPointerException e) { return \"npe\"; } } }", "npe"],
    ["type argument outside a bound naming another type parameter", "import java.util.*; import java.util.function.*; import java.io.*; public class T { static class G<X, Y extends X> { } static int m() { G<?, String> g = null; return 1; } public static String run() { return \"\" + m(); } }", /type argument String is not within bounds of type-variable Y/],
    ["expression types are captured once, so a lambda body sees what inference saw", "import java.util.*; import java.util.function.*;\npublic class T {\n  static <X, Y> Y apply(X x, Function<X, Y> f) { return f.apply(x); }\n  static <X> X firstExt(List<? extends X> l) { return l.get(0); }\n  static <X> X first(List<X> l) { return l.get(0); }\n  public static String run() {\n    List<? extends Number> extNum = List.of(7);\n    List<? super Integer> supInt = new ArrayList<>(List.of(8));\n    List<Integer> ints = List.of(1); List<Number> nums = List.of(2.5);\n    boolean cond = extNum.size() > 1;\n    Object a = firstExt(apply(extNum, x -> x));\n    Object b = first(apply(supInt, x -> x));\n    int c = firstExt(apply(cond ? ints : nums, x -> x)).hashCode();\n    return a + \",\" + b + \",\" + c;\n  }\n}", "7,8,1074003968"],
    ["variables that depend on each other and meet in no candidate resolve as javac's fallback makes them", "public class T {\n  static class A { public String toString() { return \"A\"; } }\n  static <X> X pick(X a, X b) { return b; }\n  static <X extends A> X onlyA() { return null; }\n  public static String run() {\n    Object o = pick(1, onlyA());\n    String s = pick(1.0, onlyA()) + \"\";\n    return o + \",\" + s + \",\" + pick(onlyA(), 1);\n  }\n}", "null,null,1"],
    ["a capture variable's own bounds are not another variable's in the fallback", "import java.util.*; import java.util.function.*;\npublic class T {\n  static <X extends Comparable<X>> X cmp(X x) { return x; }\n  static <X> List<? super X> sup(X x) { return new ArrayList<>(); }\n  static <X, Y> Y apply(X x, Function<X, Y> f) { return f.apply(x); }\n  public static String run() { return \"\" + apply(sup(cmp(null)), x -> 1).hashCode(); }\n}", "1"],
    ["variables bound equal to each other resolve as one in the fallback", "import java.util.*;\npublic class T {\n  static <X extends Comparable<X>> X cmp(X x) { return x; }\n  static <X> X first(List<X> l) { return l == null ? null : l.get(0); }\n  static <X> List<X> rawIn(List<X> l) { return l; }\n  public static String run() { Object v = cmp(first(rawIn(null))); return \"\" + v; }\n}", "null"],
  ];
  for (const [name, source, expected] of programs) {
    if (expected instanceof RegExp) {
      test(`rejects: ${name}`, () => { assert.throws(() => compile(source), expected); });
    } else {
      test(name, async () => { assert.equal(await runSnippet(source, "T"), expected); });
    }
  }
});

describe("Capture variables and well-formed parameterized types (JLS 4.5, 4.10, 5.1.10)", () => {
  // The expected value is what HotSpot prints for the class javac 25 compiles; a RegExp marks a program javac rejects.
  const programs: [string, string, string | RegExp][] = [
    ["a capture variable bounded by an array and another of the same type: an invocation infers the array", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } }\n  static <X> X pick(X a, X b) { return a; }\n  static String m(boolean c, B<? extends String[]> a, B<? extends String[]> a2, B<? extends Integer[]> b, B<? extends int[]> p, B<? extends Object[]> o, String[] s, Integer[] n, int[] i, long[] l) { String[] v = pick(a.get(), a.get()); return \"\" + (v == null); }\n  public static String run() { return m(true, new B<>(new String[]{\"a\"}), new B<>(new String[]{\"b\"}), new B<>(new Integer[]{1}), new B<>(new int[]{1}), new B<>(new Object[]{1}), new String[]{\"s\"}, new Integer[]{2}, new int[]{3}, new long[]{4}); } }", "false"],
    ["a capture variable bounded by String[] and a String[]: an invocation infers String[]", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } }\n  static <X> X pick(X a, X b) { return a; }\n  static String m(boolean c, B<? extends String[]> a, B<? extends String[]> a2, B<? extends Integer[]> b, B<? extends int[]> p, B<? extends Object[]> o, String[] s, Integer[] n, int[] i, long[] l) { String[] v = pick(a.get(), s); return \"\" + (v == null); }\n  public static String run() { return m(true, new B<>(new String[]{\"a\"}), new B<>(new String[]{\"b\"}), new B<>(new Integer[]{1}), new B<>(new int[]{1}), new B<>(new Object[]{1}), new String[]{\"s\"}, new Integer[]{2}, new int[]{3}, new long[]{4}); } }", "false"],
    ["capture variables bounded by String[] and Integer[]: an invocation infers an array of their lub", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } }\n  static <X> X pick(X a, X b) { return a; }\n  static String m(boolean c, B<? extends String[]> a, B<? extends String[]> a2, B<? extends Integer[]> b, B<? extends int[]> p, B<? extends Object[]> o, String[] s, Integer[] n, int[] i, long[] l) { Object[] v = pick(a.get(), b.get()); return \"\" + (v == null); }\n  public static String run() { return m(true, new B<>(new String[]{\"a\"}), new B<>(new String[]{\"b\"}), new B<>(new Integer[]{1}), new B<>(new int[]{1}), new B<>(new Object[]{1}), new String[]{\"s\"}, new Integer[]{2}, new int[]{3}, new long[]{4}); } }", "false"],
    ["capture variables bounded by String[] and Integer[]: the inferred array is Cloneable", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } }\n  static <X> X pick(X a, X b) { return a; }\n  static String m(boolean c, B<? extends String[]> a, B<? extends String[]> a2, B<? extends Integer[]> b, B<? extends int[]> p, B<? extends Object[]> o, String[] s, Integer[] n, int[] i, long[] l) { Cloneable v = pick(a.get(), b.get()); return \"\" + (v == null); }\n  public static String run() { return m(true, new B<>(new String[]{\"a\"}), new B<>(new String[]{\"b\"}), new B<>(new Integer[]{1}), new B<>(new int[]{1}), new B<>(new Object[]{1}), new String[]{\"s\"}, new Integer[]{2}, new int[]{3}, new long[]{4}); } }", "false"],
    ["capture variables bounded by String[] and Integer[]: the inferred array's component is the lub of the components", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } }\n  static <X> X pick(X a, X b) { return a; }\n  static String m(boolean c, B<? extends String[]> a, B<? extends String[]> a2, B<? extends Integer[]> b, B<? extends int[]> p, B<? extends Object[]> o, String[] s, Integer[] n, int[] i, long[] l) { Comparable<?>[] v = pick(a.get(), b.get()); return \"\" + (v == null); }\n  public static String run() { return m(true, new B<>(new String[]{\"a\"}), new B<>(new String[]{\"b\"}), new B<>(new Integer[]{1}), new B<>(new int[]{1}), new B<>(new Object[]{1}), new String[]{\"s\"}, new Integer[]{2}, new int[]{3}, new long[]{4}); } }", "false"],
    ["a capture variable bounded by String[] and an Integer[]: the inferred array is a Serializable[]", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } }\n  static <X> X pick(X a, X b) { return a; }\n  static String m(boolean c, B<? extends String[]> a, B<? extends String[]> a2, B<? extends Integer[]> b, B<? extends int[]> p, B<? extends Object[]> o, String[] s, Integer[] n, int[] i, long[] l) { Serializable[] v = pick(a.get(), n); return \"\" + (v == null); }\n  public static String run() { return m(true, new B<>(new String[]{\"a\"}), new B<>(new String[]{\"b\"}), new B<>(new Integer[]{1}), new B<>(new int[]{1}), new B<>(new Object[]{1}), new String[]{\"s\"}, new Integer[]{2}, new int[]{3}, new long[]{4}); } }", "false"],
    ["a capture variable bounded by int[] and a long[]: an invocation infers Cloneable & Serializable", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } }\n  static <X> X pick(X a, X b) { return a; }\n  static String m(boolean c, B<? extends String[]> a, B<? extends String[]> a2, B<? extends Integer[]> b, B<? extends int[]> p, B<? extends Object[]> o, String[] s, Integer[] n, int[] i, long[] l) { Cloneable v = pick(p.get(), l); return \"\" + (v == null); }\n  public static String run() { return m(true, new B<>(new String[]{\"a\"}), new B<>(new String[]{\"b\"}), new B<>(new Integer[]{1}), new B<>(new int[]{1}), new B<>(new Object[]{1}), new String[]{\"s\"}, new Integer[]{2}, new int[]{3}, new long[]{4}); } }", "false"],
    ["a capture variable bounded by int[] and a long[]: what an invocation infers is no Object[]", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } }\n  static <X> X pick(X a, X b) { return a; }\n  static String m(boolean c, B<? extends String[]> a, B<? extends String[]> a2, B<? extends Integer[]> b, B<? extends int[]> p, B<? extends Object[]> o, String[] s, Integer[] n, int[] i, long[] l) { Object[] v = pick(p.get(), l); return \"\" + (v == null); }\n  public static String run() { return m(true, new B<>(new String[]{\"a\"}), new B<>(new String[]{\"b\"}), new B<>(new Integer[]{1}), new B<>(new int[]{1}), new B<>(new Object[]{1}), new String[]{\"s\"}, new Integer[]{2}, new int[]{3}, new long[]{4}); } }", /Type mismatch for local 'v': cannot assign Ljava\/lang\/Cloneable; to \[Ljava\/lang\/Object;/],
    ["a capture variable bounded by int[] and one bounded by String[]: what an invocation infers is no Object[]", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } }\n  static <X> X pick(X a, X b) { return a; }\n  static String m(boolean c, B<? extends String[]> a, B<? extends String[]> a2, B<? extends Integer[]> b, B<? extends int[]> p, B<? extends Object[]> o, String[] s, Integer[] n, int[] i, long[] l) { Object[] v = pick(p.get(), a.get()); return \"\" + (v == null); }\n  public static String run() { return m(true, new B<>(new String[]{\"a\"}), new B<>(new String[]{\"b\"}), new B<>(new Integer[]{1}), new B<>(new int[]{1}), new B<>(new Object[]{1}), new String[]{\"s\"}, new Integer[]{2}, new int[]{3}, new long[]{4}); } }", /Type mismatch for local 'v': cannot assign Ljava\/lang\/Cloneable; to \[Ljava\/lang\/Object;/],
    ["a capture variable bounded by Object[] and one bounded by String[]: what an invocation infers is no String[]", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } }\n  static <X> X pick(X a, X b) { return a; }\n  static String m(boolean c, B<? extends String[]> a, B<? extends String[]> a2, B<? extends Integer[]> b, B<? extends int[]> p, B<? extends Object[]> o, String[] s, Integer[] n, int[] i, long[] l) { String[] v = pick(o.get(), a.get()); return \"\" + (v == null); }\n  public static String run() { return m(true, new B<>(new String[]{\"a\"}), new B<>(new String[]{\"b\"}), new B<>(new Integer[]{1}), new B<>(new int[]{1}), new B<>(new Object[]{1}), new String[]{\"s\"}, new Integer[]{2}, new int[]{3}, new long[]{4}); } }", /Type mismatch for local 'v': cannot assign \[Ljava\/lang\/Object; to \[Ljava\/lang\/String;/],
    ["a conditional of capture variables bounded by String[] and Integer[] is an array of their lub", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } }\n  static <X> X pick(X a, X b) { return a; }\n  static String m(boolean c, B<? extends String[]> a, B<? extends String[]> a2, B<? extends Integer[]> b, B<? extends int[]> p, B<? extends Object[]> o, String[] s, Integer[] n, int[] i, long[] l) { Object[] v = c ? a.get() : b.get(); return \"\" + (v == null); }\n  public static String run() { return m(true, new B<>(new String[]{\"a\"}), new B<>(new String[]{\"b\"}), new B<>(new Integer[]{1}), new B<>(new int[]{1}), new B<>(new Object[]{1}), new String[]{\"s\"}, new Integer[]{2}, new int[]{3}, new long[]{4}); } }", "false"],
    ["a conditional of capture variables bounded by String[] and Integer[] has a Comparable<?>[] type", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } }\n  static <X> X pick(X a, X b) { return a; }\n  static String m(boolean c, B<? extends String[]> a, B<? extends String[]> a2, B<? extends Integer[]> b, B<? extends int[]> p, B<? extends Object[]> o, String[] s, Integer[] n, int[] i, long[] l) { Comparable<?>[] v = c ? a.get() : b.get(); return \"\" + (v == null); }\n  public static String run() { return m(true, new B<>(new String[]{\"a\"}), new B<>(new String[]{\"b\"}), new B<>(new Integer[]{1}), new B<>(new int[]{1}), new B<>(new Object[]{1}), new String[]{\"s\"}, new Integer[]{2}, new int[]{3}, new long[]{4}); } }", "false"],
    ["a conditional of a capture variable bounded by String[] and a String is no Comparable", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } }\n  static <X> X pick(X a, X b) { return a; }\n  static String m(boolean c, B<? extends String[]> a, B<? extends String[]> a2, B<? extends Integer[]> b, B<? extends int[]> p, B<? extends Object[]> o, String[] s, Integer[] n, int[] i, long[] l) { Comparable<?> v = c ? a.get() : \"x\"; return \"\" + (v == null); }\n  public static String run() { return m(true, new B<>(new String[]{\"a\"}), new B<>(new String[]{\"b\"}), new B<>(new Integer[]{1}), new B<>(new int[]{1}), new B<>(new Object[]{1}), new String[]{\"s\"}, new Integer[]{2}, new int[]{3}, new long[]{4}); } }", /Type mismatch for local 'v': cannot assign Ljava\/io\/Serializable; to Ljava\/lang\/Comparable;/],
    ["a conditional of a capture variable bounded by String[] and null is the capture variable", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } }\n  static <X> X pick(X a, X b) { return a; }\n  static String m(boolean c, B<? extends String[]> a, B<? extends String[]> a2, B<? extends Integer[]> b, B<? extends int[]> p, B<? extends Object[]> o, String[] s, Integer[] n, int[] i, long[] l) { String[] v = c ? a.get() : null; return \"\" + (v == null); }\n  public static String run() { return m(true, new B<>(new String[]{\"a\"}), new B<>(new String[]{\"b\"}), new B<>(new Integer[]{1}), new B<>(new int[]{1}), new B<>(new Object[]{1}), new String[]{\"s\"}, new Integer[]{2}, new int[]{3}, new long[]{4}); } }", "false"],
    ["an invocation over a capture variable bounded by String[] and a String infers no Cloneable", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } }\n  static <X> X pick(X a, X b) { return a; }\n  static String m(boolean c, B<? extends String[]> a, B<? extends String[]> a2, B<? extends Integer[]> b, B<? extends int[]> p, B<? extends Object[]> o, String[] s, Integer[] n, int[] i, long[] l) { Cloneable v = pick(a.get(), \"x\"); return \"\" + (v == null); }\n  public static String run() { return m(true, new B<>(new String[]{\"a\"}), new B<>(new String[]{\"b\"}), new B<>(new Integer[]{1}), new B<>(new int[]{1}), new B<>(new Object[]{1}), new String[]{\"s\"}, new Integer[]{2}, new int[]{3}, new long[]{4}); } }", /Type mismatch for local 'v': cannot assign Ljava\/io\/Serializable; to Ljava\/lang\/Cloneable;/],
    ["an argument whose type is a capture variable is checked by its bound: id of int[] and a capture bounded by int[] is int[]", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } } static <X> X pick(X a, X b) { return a; } static <X> X id(X x) { return x; }\n  static String m(boolean c, B<? extends int[]> p, B<? extends String[]> a, B<? extends Integer[]> b, int[] i, String[] s) { var v = pick(p.get(), i); int[] w = v; return \"\" + w[0]; }\n  public static String run() { return m(true, new B<>(new int[]{7}), new B<>(new String[]{\"s\"}), new B<>(new Integer[]{8}), new int[]{9}, new String[]{\"t\"}); } }", "7"],
    ["a conditional of a capture variable bounded by int[] and an int[] is int[]", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } } static <X> X pick(X a, X b) { return a; } static <X> X id(X x) { return x; }\n  static String m(boolean c, B<? extends int[]> p, B<? extends String[]> a, B<? extends Integer[]> b, int[] i, String[] s) { var v = c ? p.get() : i; int[] w = v; return \"\" + w[0]; }\n  public static String run() { return m(true, new B<>(new int[]{7}), new B<>(new String[]{\"s\"}), new B<>(new Integer[]{8}), new int[]{9}, new String[]{\"t\"}); } }", "7"],
    ["two capture variables bounded by int[] as arguments infer int[]", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } } static <X> X pick(X a, X b) { return a; } static <X> X id(X x) { return x; }\n  static String m(boolean c, B<? extends int[]> p, B<? extends String[]> a, B<? extends Integer[]> b, int[] i, String[] s) { var v = pick(p.get(), p.get()); int[] w = v; return \"\" + w[0]; }\n  public static String run() { return m(true, new B<>(new int[]{7}), new B<>(new String[]{\"s\"}), new B<>(new Integer[]{8}), new int[]{9}, new String[]{\"t\"}); } }", "7"],
    ["a conditional of two capture variables bounded by int[] is no int[]", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } } static <X> X pick(X a, X b) { return a; } static <X> X id(X x) { return x; }\n  static String m(boolean c, B<? extends int[]> p, B<? extends String[]> a, B<? extends Integer[]> b, int[] i, String[] s) { var v = c ? p.get() : p.get(); int[] w = v; return \"\" + w[0]; }\n  public static String run() { return m(true, new B<>(new int[]{7}), new B<>(new String[]{\"s\"}), new B<>(new Integer[]{8}), new int[]{9}, new String[]{\"t\"}); } }", /Type mismatch for local 'w': cannot assign Ljava\/lang\/Cloneable; to \[I/],
    ["a capture variable bounded by an array is no array for an array access", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } } static <X> X pick(X a, X b) { return a; } static <X> X id(X x) { return x; }\n  static String m(boolean c, B<? extends int[]> p, B<? extends String[]> a, B<? extends Integer[]> b, int[] i, String[] s) { return \"\" + p.get()[0] + id(p.get())[0] + id(b.get())[0] + id(a.get())[0].length(); }\n  public static String run() { return m(true, new B<>(new int[]{7}), new B<>(new String[]{\"s\"}), new B<>(new Integer[]{8}), new int[]{9}, new String[]{\"t\"}); } }", /Array required, but capture#\d+ of \? extends int\[\] found/],
    ["an array access on a conditional of a capture variable bounded by int[] and an int[]", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } } static <X> X pick(X a, X b) { return a; } static <X> X id(X x) { return x; }\n  static String m(boolean c, B<? extends int[]> p, B<? extends String[]> a, B<? extends Integer[]> b, int[] i, String[] s) { return \"\" + (c ? p.get() : i)[0]; }\n  public static String run() { return m(true, new B<>(new int[]{7}), new B<>(new String[]{\"s\"}), new B<>(new Integer[]{8}), new int[]{9}, new String[]{\"t\"}); } }", "7"],
    ["an invocation over capture variables bounded by int[] infers int[], which is not castable to Serializable[]", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } } static <X> X pick(X a, X b) { return a; } static <X> X id(X x) { return x; }\n  static String m(boolean c, B<? extends int[]> p, B<? extends String[]> a, B<? extends Integer[]> b, int[] i, String[] s) { Object o = (Serializable[]) pick(p.get(), p.get()); return \"\"; }\n  public static String run() { return m(true, new B<>(new int[]{7}), new B<>(new String[]{\"s\"}), new B<>(new Integer[]{8}), new int[]{9}, new String[]{\"t\"}); } }", /Invalid cast from \[I to \[Ljava\/io\/Serializable;/],
    ["an invocation result of a capture variable's argument is an array for an array access", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } } static <X> X pick(X a, X b) { return a; } static <X> X id(X x) { return x; }\n  static String m(boolean c, B<? extends int[]> p, B<? extends String[]> a, B<? extends Integer[]> b, int[] i, String[] s) { var v = pick(id(p.get()), id(p.get())); return \"\" + v[0]; }\n  public static String run() { return m(true, new B<>(new int[]{7}), new B<>(new String[]{\"s\"}), new B<>(new Integer[]{8}), new int[]{9}, new String[]{\"t\"}); } }", "7"],
    ["an enhanced for over an invocation of a capture variable bounded by int[]", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } } static <X> X pick(X a, X b) { return a; } static <X> X id(X x) { return x; }\n  static String m(boolean c, B<? extends int[]> p, B<? extends String[]> a, B<? extends Integer[]> b, int[] i, String[] s) { for (int x : id(p.get())) return \"\" + x; return \"\"; }\n  public static String run() { return m(true, new B<>(new int[]{7}), new B<>(new String[]{\"s\"}), new B<>(new Integer[]{8}), new int[]{9}, new String[]{\"t\"}); } }", "7"],
    ["clone of a capture variable bounded by String[] is the clone of its bound's member, an Object", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } } static <X> X pick(X a, X b) { return a; } static <X> X id(X x) { return x; }\n  static String m(boolean c, B<? extends int[]> p, B<? extends String[]> a, B<? extends Integer[]> b, int[] i, String[] s) { String[] w = a.get().clone(); return w[0]; }\n  public static String run() { return m(true, new B<>(new int[]{7}), new B<>(new String[]{\"s\"}), new B<>(new Integer[]{8}), new int[]{9}, new String[]{\"t\"}); } }", /Type mismatch for local 'w': cannot assign Ljava\/lang\/Object; to \[Ljava\/lang\/String;/],
    ["length of an invocation result of a capture variable bounded by int[]", "import java.util.*; import java.io.Serializable;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } } static <X> X pick(X a, X b) { return a; } static <X> X id(X x) { return x; }\n  static String m(boolean c, B<? extends int[]> p, B<? extends String[]> a, B<? extends Integer[]> b, int[] i, String[] s) { int n = id(p.get()).length; return \"\" + n; }\n  public static String run() { return m(true, new B<>(new int[]{7}), new B<>(new String[]{\"s\"}), new B<>(new Integer[]{8}), new int[]{9}, new String[]{\"t\"}); } }", "1"],
    ["an argument whose type is a capture variable is checked by its bound: wrap infers List<Number>", "import java.util.*;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } } static <X> List<X> wrap(X x) { List<X> l = new ArrayList<>(); l.add(x); return l; } static <X> X id(X x) { return x; }\n  static String m(B<? extends Number> n, List<? extends Number> ln, B<? extends int[]> p) { var r = wrap(n.get()); r.add(5); return r.toString(); }\n  public static String run() { return m(new B<>(1), List.of(2), new B<>(new int[]{3})); } }", "[1, 5]"],
    ["an element of List<? extends Number> as an argument infers Number", "import java.util.*;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } } static <X> List<X> wrap(X x) { List<X> l = new ArrayList<>(); l.add(x); return l; } static <X> X id(X x) { return x; }\n  static String m(B<? extends Number> n, List<? extends Number> ln, B<? extends int[]> p) { var r = wrap(ln.get(0)); r.add(5); return r.toString(); }\n  public static String run() { return m(new B<>(1), List.of(2), new B<>(new int[]{3})); } }", "[2, 5]"],
    ["an argument of a capture variable bounded by int[] infers int[]", "import java.util.*;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } } static <X> List<X> wrap(X x) { List<X> l = new ArrayList<>(); l.add(x); return l; } static <X> X id(X x) { return x; }\n  static String m(B<? extends Number> n, List<? extends Number> ln, B<? extends int[]> p) { var r = wrap(p.get()); r.add(new int[]{4}); return \"\" + r.size(); }\n  public static String run() { return m(new B<>(1), List.of(2), new B<>(new int[]{3})); } }", "2"],
    ["a field whose type is a capture variable as an argument infers its bound", "import java.util.*;\npublic class T { static class B<X> { X x; B(X x) { this.x = x; } X get() { return x; } } static <X> List<X> wrap(X x) { List<X> l = new ArrayList<>(); l.add(x); return l; } static <X> X id(X x) { return x; }\n  static String m(B<? extends Number> n, List<? extends Number> ln, B<? extends int[]> p) { var r = wrap(n.x); r.add(5); return r.toString(); }\n  public static String run() { return m(new B<>(1), List.of(2), new B<>(new int[]{3})); } }", "[1, 5]"],
    ["a type argument within a bound that names another type parameter", "import java.util.*;\npublic class T { static class B<X, Y extends X> {} static class C<X extends Comparable<X>, Y extends List<X>> {} static class D<X, Y extends List<? super X>> {}\n  static B<Number, ? extends Integer> value; public static String run() { return \"ok\"; } }", "ok"],
    ["an upper-bounded wildcard whose capture has no glb with a bound that is another wildcard's capture", "import java.util.*;\npublic class T { static class B<X, Y extends X> {} static class C<X extends Comparable<X>, Y extends List<X>> {} static class D<X, Y extends List<? super X>> {}\n  static B<? extends Number, ? extends Integer> value; public static String run() { return \"ok\"; } }", /type argument \? extends Integer is not within bounds of type-variable Y/],
    ["an upper-bounded wildcard outside the bound of an unbounded wildcard's capture", "import java.util.*;\npublic class T { static class B<X, Y extends X> {} static class C<X extends Comparable<X>, Y extends List<X>> {} static class D<X, Y extends List<? super X>> {}\n  static B<?, ? extends Integer> value; public static String run() { return \"ok\"; } }", /type argument \? extends Integer is not within bounds of type-variable Y/],
    ["a wildcard whose capture's glb with another capture's bound exists", "import java.util.*;\npublic class T { static class B<X, Y extends X> {} static class C<X extends Comparable<X>, Y extends List<X>> {} static class D<X, Y extends List<? super X>> {}\n  static B<? super Integer, ? extends Number> value; public static String run() { return \"ok\"; } }", "ok"],
    ["an upper-bounded wildcard whose glb with an interface-bounded capture does not exist", "import java.util.*;\npublic class T { static class B<X, Y extends X> {} static class C<X extends Comparable<X>, Y extends List<X>> {} static class D<X, Y extends List<? super X>> {}\n  static B<? extends Comparable<Integer>, ? extends Integer> value; public static String run() { return \"ok\"; } }", /type argument \? extends Integer is not within bounds of type-variable Y/],
    ["an upper-bounded wildcard of an unrelated class and an interface-bounded capture", "import java.util.*;\npublic class T { static class B<X, Y extends X> {} static class C<X extends Comparable<X>, Y extends List<X>> {} static class D<X, Y extends List<? super X>> {}\n  static B<? extends Runnable, ? extends Thread> value; public static String run() { return \"ok\"; } }", /type argument \? extends Thread is not within bounds of type-variable Y/],
    ["an upper-bounded wildcard within a bound naming another type parameter's bound", "import java.util.*;\npublic class T { static class B<X, Y extends X> {} static class C<X extends Comparable<X>, Y extends List<X>> {} static class D<X, Y extends List<? super X>> {}\n  static C<?, ? extends List<String>> value; public static String run() { return \"ok\"; } }", "ok"],
    ["an upper-bounded wildcard of a subclass within a parameterized bound naming another type parameter", "import java.util.*;\npublic class T { static class B<X, Y extends X> {} static class C<X extends Comparable<X>, Y extends List<X>> {} static class D<X, Y extends List<? super X>> {}\n  static C<? extends Integer, ? extends ArrayList<Integer>> value; public static String run() { return \"ok\"; } }", "ok"],
    ["a wildcard for a type parameter in a ? super bound is distinct from Object, as javac finds", "import java.util.*;\npublic class T { static class B<X, Y extends X> {} static class C<X extends Comparable<X>, Y extends List<X>> {} static class D<X, Y extends List<? super X>> {}\n  static D<? extends Number, ? extends List<Object>> value; public static String run() { return \"ok\"; } }", /type argument \? extends List is not within bounds of type-variable Y/],
    ["upper-bounded wildcards of array types whose captures have no glb", "import java.util.*;\npublic class T { static class B<X, Y extends X> {} static class C<X extends Comparable<X>, Y extends List<X>> {} static class D<X, Y extends List<? super X>> {}\n  static B<? extends Object[], ? extends String[]> value; public static String run() { return \"ok\"; } }", /type argument \? extends String\[\] is not within bounds of type-variable Y/],
    ["a wildcard for a type parameter in a ? super bound is castable to a subclass's parameterization, as javac finds", "import java.util.*;\npublic class T { static class D<X, Y extends List<? super X>> {}\n  static D<? extends Number, ? extends ArrayList<Object>> value; public static String run() { return \"ok\"; } }", "ok"],
    ["a wildcard for a type parameter in a ? extends bound", "import java.util.*; import java.io.Serializable;\npublic class T { static class D<X, Y extends List<? super X>> {} static class R<X, Y extends List<? extends X>> {} static class Q<X extends Comparable<? super X>, Y extends X> {}\n  static R<?, ? extends List<Integer>> value; public static String run() { return \"ok\"; } }", "ok"],
    ["a lower-bounded wildcard for a type parameter in a ? super bound is distinct from Integer, as javac finds", "import java.util.*; import java.io.Serializable;\npublic class T { static class D<X, Y extends List<? super X>> {} static class R<X, Y extends List<? extends X>> {} static class Q<X extends Comparable<? super X>, Y extends X> {}\n  static D<? super Integer, ? extends List<Integer>> value; public static String run() { return \"ok\"; } }", /type argument \? extends List is not within bounds of type-variable Y/],
    ["a lower-bounded wildcard for a type parameter in a ? super bound contains ? super Integer", "import java.util.*; import java.io.Serializable;\npublic class T { static class D<X, Y extends List<? super X>> {} static class R<X, Y extends List<? extends X>> {} static class Q<X extends Comparable<? super X>, Y extends X> {}\n  static D<? super Integer, ? extends List<? super Integer>> value; public static String run() { return \"ok\"; } }", "ok"],
    ["a wildcard for a type parameter in a ? super bound is distinct from ? extends Integer, as javac finds", "import java.util.*; import java.io.Serializable;\npublic class T { static class D<X, Y extends List<? super X>> {} static class R<X, Y extends List<? extends X>> {} static class Q<X extends Comparable<? super X>, Y extends X> {}\n  static D<?, ? extends List<? extends Integer>> value; public static String run() { return \"ok\"; } }", /type argument \? extends List is not within bounds of type-variable Y/],
    ["a wildcard for a type parameter in a ? super bound is distinct from a superinterface's parameterization, as javac finds", "import java.util.*; import java.io.Serializable;\npublic class T { static class D<X, Y extends List<? super X>> {} static class R<X, Y extends List<? extends X>> {} static class Q<X extends Comparable<? super X>, Y extends X> {}\n  static D<?, ? extends Collection<Integer>> value; public static String run() { return \"ok\"; } }", /type argument \? extends Collection is not within bounds of type-variable Y/],
    ["a wildcard for a type parameter in a ? super bound is distinct from an unrelated interface's, as javac finds", "import java.util.*; import java.io.Serializable;\npublic class T { static class D<X, Y extends List<? super X>> {} static class R<X, Y extends List<? extends X>> {} static class Q<X extends Comparable<? super X>, Y extends X> {}\n  static D<?, ? extends Set<Integer>> value; public static String run() { return \"ok\"; } }", /type argument \? extends Set is not within bounds of type-variable Y/],
    ["an upper-bounded wildcard for an F-bounded type parameter, as javac rejects it", "import java.util.*; import java.io.Serializable;\npublic class T { static class D<X, Y extends List<? super X>> {} static class R<X, Y extends List<? extends X>> {} static class Q<X extends Comparable<? super X>, Y extends X> {}\n  static Q<? extends Comparable<String>, ?> value; public static String run() { return \"ok\"; } }", /type argument \? extends Comparable is not within bounds of type-variable X/],
    ["a lower-bounded wildcard for an F-bounded type parameter", "import java.util.*; import java.io.Serializable;\npublic class T { static class D<X, Y extends List<? super X>> {} static class R<X, Y extends List<? extends X>> {} static class Q<X extends Comparable<? super X>, Y extends X> {}\n  static Q<? super Integer, ?> value; public static String run() { return \"ok\"; } }", "ok"],
    ["a capture variable bounded by two parameterizations of one interface, the first kept", "import java.util.*; import java.io.Serializable;\npublic class T { static class G<X extends List<? extends Number>> { X x; } static class H<X extends Comparable<String>> { X x; }\n  static G<? extends List<? super Integer>> v; public static String run() { return \"ok\"; } }", "ok"],
    ["a capture variable bounded by Comparable<? super String> and Comparable<String>", "import java.util.*; import java.io.Serializable;\npublic class T { static class G<X extends List<? extends Number>> { X x; } static class H<X extends Comparable<String>> { X x; }\n  static H<? extends Comparable<? super String>> v; public static String run() { return \"ok\"; } }", "ok"],
    ["an upper-bounded wildcard castable to no parameterization of the bound", "import java.util.*; import java.io.Serializable;\npublic class T { static class G<X extends List<? extends Number>> { X x; } static class H<X extends Comparable<String>> { X x; }\n  static H<? extends Comparable<Object>> v; public static String run() { return \"ok\"; } }", /type argument \? extends Comparable is not within bounds of type-variable X/],
    ["a member of a capture variable bounded by two parameterizations of one interface", "import java.util.*; import java.io.Serializable;\npublic class T { static class G<X extends List<? extends Number>> { X x; } static class H<X extends Comparable<String>> { X x; }\n  static Object m(G<? extends List<? super Integer>> g) { return g.x.get(0); }; public static String run() { return \"ok\"; } }", "ok"],
    ["a member of a capture variable bounded by two parameterizations of one interface is the first's", "import java.util.*; import java.io.Serializable;\npublic class T { static class G<X extends List<? extends Number>> { X x; } static class H<X extends Comparable<String>> { X x; }\n  static Number m(G<? extends List<? super Integer>> g) { return g.x.get(0); }; public static String run() { return \"ok\"; } }", /Type mismatch for return in m: cannot assign Ljava\/lang\/Object; to Ljava\/lang\/Number;/],
    ["an intersection keeps the more specific of two parameterizations of one interface", "import java.util.*;\npublic class T { static <X extends Number> X num(X x) { return x; } static <X> X pick(X a, X b) { return a; } static <X> X both(Class<? super X> a, Class<? super X> b) { return null; }\n  static String m(List<Integer> ints) { List<?> v = pick(num(both(Integer.class, Number.class)), ints); return \"\" + v; }\n  public static String run() { return m(List.of(1)); } }", "null"],
    ["a capture variable bounded by int[] and by one with the lower bound Integer[] has the bound int[], the first array (javac's glb)", "public class T { static class B<X, Y extends X> { Y y; B(Y y) { this.y = y; } }\n  static int len(B<? super Integer[], ? extends int[]> b) { return b.y.length; }\n  public static String run() { return \"\" + len(new B<Object, int[]>(new int[3])); } }", "3"],
    ["a capture variable bounded by String[] and by one with the lower bound Integer[] is no Integer[]", "public class T { static class B<X, Y extends X> { Y y; B(Y y) { this.y = y; } }\n  static Integer[] get(B<? super Integer[], ? extends String[]> b) { return b.y; }\n  public static String run() { return \"\" + get(null); } }", /cannot assign \[Ljava\/lang\/String; to \[Ljava\/lang\/Integer;/],
    ["an upper-bounded wildcard for a type parameter bounded by another bounded by an unrelated array type", "public class T { static class B<X, Y extends X> {} static B<? extends Integer[], ? extends String[]> f;\n  public static String run() { return \"\" + f; } }", /type argument \? extends String\[\] is not within bounds of type-variable Y/],
  ];
  for (const [name, source, expected] of programs) {
    if (expected instanceof RegExp) {
      test(`rejects: ${name}`, () => { assert.throws(() => compile(source), expected); });
    } else {
      test(name, async () => { assert.equal(await runSnippet(source, "T"), expected); });
    }
  }
});

describe("Access control (JLS 6.6)", () => {
  // Each program's expected value is what it returns when javac 25 compiles it and HotSpot runs it; a RegExp, that javac rejects it.
  const programs: [string, string, string | RegExp][] = [
    ["a record's private field is not accessible from another class (JLS 6.6.1)", "record Pt(String name, int x) {}\npublic class T { public static String run() { return \"\" + new Pt(\"a\", 1).x; } }", /x has private access in Pt/],
    ["a private method is not accessible from another top level class", "class A { private int f() { return 1; } }\npublic class T { public static String run() { return \"\" + new A().f(); } }", /f\(\) has private access in A/],
    ["a private constructor is not accessible from another top level class", "class A { private A() {} static A make() { return new A(); } }\npublic class T { public static String run() { return \"\" + new A(); } }", /A\(\) has private access in A/],
    ["private members are accessible within the top level class", "public class T { static class A { private int x = 1; private int f() { return 2; } } public static String run() { A a = new A(); return \"\" + a.x + a.f(); } }", "12"],
    ["a private field is not inherited, so a subclass's simple name does not reach it (JLS 8.2)", "class A { private int x = 1; }\nclass B extends A { int g() { return x; } }\npublic class T { public static String run() { return \"\" + new B().g(); } }", /x has private access in A/],
    ["a private field is not a member of a subclass", "class A { private int x = 1; }\nclass B extends A { }\npublic class T { public static String run() { return \"\" + new B().x; } }", /x has private access in A/],
    ["a private field of a nested superclass is not inherited by a nested subclass", "public class T { static class A { private int x = 1; } static class B extends A { int g() { return x; } } public static String run() { return \"\" + new B().g(); } }", /x has private access in A/],
    ["a private field is accessed through a cast to its class and through super", "public class T { static class A { private int x = 1; } static class B extends A { int g() { return ((A) this).x + super.x; } } public static String run() { return \"\" + new B().g(); } }", "2"],
    ["a private field of a loaded class is not accessible", "import java.util.*;\npublic class T { public static String run() { ArrayList<String> l = new ArrayList<>(); return \"\" + l.size; } }", /size has private access in ArrayList/],
    ["a protected method of another package is not accessible through another class's object (JLS 6.6.2.1)", "public class T { public static String run() { Object o = new Object(); try { return \"\" + o.clone(); } catch (Exception e) { return \"x\"; } } }", /clone\(\) has protected access in Object/],
    ["private static members of a nested class are accessible within the top level class", "public class T { static class A { private static int s = 3; private static int m() { return 4; } } public static String run() { return \"\" + A.s + A.m(); } }", "34"],
    ["a private static field is not accessible from another top level class", "class A { private static int s = 3; }\npublic class T { public static String run() { return \"\" + A.s; } }", /s has private access in A/],
    ["a method reference to a private method is not accessible from another class", "import java.util.function.*;\nclass A { private int f() { return 1; } }\npublic class T { public static String run() { Function<A, Integer> g = A::f; return \"\" + g.apply(new A()); } }", /f\(\) has private access in A/],
    ["a protected field of another package is not accessible through a superclass's object", "import java.util.*;\npublic class T { static class L extends ArrayList<String> { int g() { return modCount; } int h(ArrayList<String> o) { return o.modCount; } } public static String run() { return \"\" + new L().g(); } }", /modCount has protected access in AbstractList/],
    ["a protected field of another package is accessible in an inner class of a subclass, through an accessor", "import java.util.*;\npublic class T { static class L extends ArrayList<String> { int g() { return modCount; } int h(L o) { return o.modCount; } class In { int k() { return modCount + h(L.this); } } } public static String run() { L l = new L(); l.add(\"a\"); return \"\" + l.g() + l.new In().k(); } }", "12"],
    ["a protected field of another package is not accessible outside a subclass", "import java.util.*;\npublic class T { public static String run() { return \"\" + new ArrayList<String>().modCount; } }", /modCount has protected access in AbstractList/],
    ["an anonymous class may call a protected constructor of another package (JLS 6.6.2.2)", "import java.io.*;\npublic class T { public static String run() { InputStream in = new FilterInputStream(new ByteArrayInputStream(new byte[]{1})) {}; try { return \"\" + in.read(); } catch (IOException e) { return \"x\"; } } }", "1"],
    ["new may not call a protected constructor of another package", "import java.io.*;\npublic class T { public static String run() { InputStream in = new FilterInputStream(new ByteArrayInputStream(new byte[]{1})); return \"\" + in; } }", /FilterInputStream\(InputStream\) has protected access in FilterInputStream/],
    ["a subclass may use a protected field of another package through itself", "import java.io.*;\npublic class T { static class F extends FilterInputStream { F() { super(new ByteArrayInputStream(new byte[]{7})); } int g() { try { return in.read(); } catch (IOException e) { return -1; } } } public static String run() { return \"\" + new F().g(); } }", "7"],
    ["a subclass may call a protected method of another package from a lambda", "import java.util.*;\npublic class T { static class L extends AbstractList<String> { public String get(int i) { return \"a\"; } public int size() { return 3; } void cut() { removeRange(0, 1); } } public static String run() { L l = new L(); Runnable r = () -> l.cut(); return \"\" + l.size(); } }", "3"],
    ["protected members of another package in lambdas and method references of a subclass", "import java.util.*;\nimport java.util.function.*;\npublic class T { static class L extends ArrayList<String> { Supplier<Integer> s() { return () -> modCount; } IntSupplier t() { return this::size; } } public static String run() { return \"\" + new L().s().get() + new L().t().getAsInt(); } }", "00"],
    ["a protected method is accessible through an enclosing class's object, through an accessor", "public class T implements Cloneable { static class U extends T { Object c(T other) throws Exception { return other.clone(); } } public static String run() throws Exception { return \"\" + (new U().c(new T()) != null); } }", "true"],
    ["a field with package access is not accessible from another package", "import java.util.*;\npublic class T { public static String run() { return \"\" + new ArrayList<String>().elementData; } }", /elementData is not public in ArrayList; cannot be accessed from outside package/],
    ["protected members of another package in lambdas of an inner class of a subclass", "import java.util.*;\nimport java.util.function.*;\npublic class T { static class L extends AbstractList<String> { public String get(int i) { return \"a\"; } public int size() { return 3; } class In { Runnable r() { return () -> removeRange(0, 0); } IntSupplier m() { return () -> modCount; } } } public static String run() { L l = new L(); l.new In().r().run(); return \"\" + l.new In().m().getAsInt(); } }", "0"],
    ["an enum's private method is accessible within it", "enum E { A, B; private int k() { return ordinal(); } static int f() { return A.k() + B.k(); } }\npublic class T { public static String run() { return \"\" + E.f(); } }", "1"],
    ["an interface's private method is accessible within it", "interface I { private int p() { return 4; } default int q() { return p(); } }\npublic class T implements I { public static String run() { return \"\" + new T().q(); } }", "4"],
    ["an interface's private method is not a member of its implementing class", "interface I { private int p() { return 4; } }\npublic class T implements I { public static String run() { return \"\" + new T().p(); } }", /Cannot find symbol: method T\.p\(\)/],
    ["a protected field of another package is read in an inner class of a subclass", "import java.io.*;\npublic class T { static class O extends ByteArrayOutputStream { class In { int n() { return count; } } } public static String run() { O o = new O(); o.write(1); return \"\" + o.new In().n(); } }", "1"],
    ["a protected field of another package is assigned and incremented in an inner class of a subclass", "import java.io.*;\npublic class T { static class O extends ByteArrayOutputStream { class In { void n() { count = 5; buf[0] += 2; count++; } } } public static String run() { O o = new O(); o.write(1); o.new In().n(); return \"\" + o.size() + o.toByteArray()[0]; } }", "63"],
    ["a method reference to a protected method of another package from an inner class of a subclass", "import java.util.*;\nimport java.util.function.*;\npublic class T { static class L extends AbstractList<String> { public String get(int i) { return \"a\"; } public int size() { return 3; } class In { BiConsumer<Integer,Integer> r() { return L.this::removeRange; } } } public static String run() { L l = new L(); try { l.new In().r().accept(0, 1); } catch (UnsupportedOperationException e) { return \"uoe\"; } return \"ok\"; } }", "uoe"],
    ["a private static method is not inherited", "public class T { static class A { private A(int x) {} private static int s() { return 1; } } static class B extends A { B() { super(1); } } public static String run() { return \"\" + new B().s() + A.s(); } }", /Cannot find symbol: method T\$B\.s\(\)/],
    ["a private field reaches an inner subclass's simple name through the enclosing class", "public class T { private int v = 3; static class N { int g(T t) { return t.v; } } class M extends T { int h() { return v; } } public static String run() { return \"\" + new N().g(new T()) + new T().new M().h(); } }", "33"],
    ["a private member class is not accessible from another top level class", "class A { private static class N { static int k = 1; } static int g() { return N.k; } }\npublic class T { public static String run() { return \"\" + A.N.k; } }", /N has private access in A/],
    ["a private member class is accessible within its top level class", "class A { private static class N { static int k = 1; } static int g() { return N.k; } }\npublic class T { public static String run() { return \"\" + A.g(); } }", "1"],
    ["a class with package access is not imported on demand from another package (JLS 7.5.2)", "import java.util.*;\npublic class T { public static String run() { return \"\" + ImmutableCollections.EMPTY_LIST; } }", /Cannot find symbol: variable ImmutableCollections/],
    ["a private field of the superclass does not hide the enclosing class's field", "class P { private int x = 1; }\npublic class T { int x = 7; class Q extends P { int g() { return x; } } public static String run() { return \"\" + new T().new Q().g(); } }", "7"],
    ["a private field of the superclass does not hide a local variable", "class P { private int x = 1; }\npublic class T { public static String run() { int x = 9; class Q extends P { int g() { return x; } } return \"\" + new Q().g(); } }", "9"],
    ["a private member class is not inherited (JLS 8.5)", "class P { private static class N {} }\npublic class T extends P { static class M { N n; } public static String run() { return \"x\"; } }", /Cannot find symbol: class N/],
    ["a protected member class of another package is accessible in a subclass", "class P { protected static class N { int k() { return 2; } } }\npublic class T extends P { public static String run() { return \"\" + new N().k(); } }", "2"],
    ["a subclass of a loaded class with private member classes runs", "import java.util.*;\npublic class T { static class L extends AbstractList<String> { public String get(int i) { return \"a\"; } public int size() { return 1; } } public static String run() { var it = new L().iterator(); return it.next(); } }", "a"],
  ];
  for (const [name, source, expected] of programs) {
    if (expected instanceof RegExp) {
      test(`rejects: ${name}`, () => { assert.throws(() => compile(source), expected); });
    } else {
      test(name, async () => { assert.equal(await runSnippet(source, "T"), expected); });
    }
  }

  test("a package declaration puts the classes in the package, where package access reaches (JLS 7.4.1)", async () => {
    assert.equal(await runSnippet("package com.example;\npublic class T { public static String run() { return \"\" + Helper.x + new Helper().y(); } }\nclass Helper { static int x = 5; int y() { return 6; } }", "com/example/T"), "56");
  });
});

describe("Constant variables in each conversion context", () => {
  // Each program uses one constant in every context; the expected value is what it prints when javac compiles it.
  const constants: [string, string, string, string][] = [
    ["a final int local", "final int K = 7;", "", "K"],
    ["a final char local", "final char K = 'A';", "", "K"],
    ["a final short local", "final short K = 3;", "", "K"],
    ["a static final field", "", "static final int K = 7;", "K"],
    ["a constant of a nested class", "", "static class H { static final int K = 9; }", "H.K"],
    ["a constant of a library class", "", "", "Byte.MAX_VALUE"],
    ["a constant expression of constants", "final int A = 2; final char B = 'a';", "", "(B - A * 45)"],
  ];
  const contexts: [string, (k: string) => string][] = [
    ["assignment", k => `long a = ${k}; float b = ${k}; double c = ${k}; Object o = ${k}; return "" + a + b + c + o + o.getClass().getSimpleName();`],
    ["invocation", k => `return L(${k}) + D(${k}) + O(${k});`],
    ["return", k => `return "" + R(${k});`],
    ["array initializer", k => `long[] a = { ${k} }; Object[] o = { ${k} }; return a[0] + "" + o[0].getClass().getSimpleName();`],
    ["conditional", k => `boolean t = true; long x = t ? ${k} : 2L; Object y = t ? ${k} : "s"; Object z = t ? ${k} : 2L; return "" + x + y + y.getClass().getSimpleName() + z.getClass().getSimpleName();`],
    ["switch result", k => `int s = 1; long x = switch (s) { case 1 -> ${k}; default -> 0L; }; Object y = switch (s) { case 1 -> ${k}; default -> "z"; }; return "" + x + y.getClass().getSimpleName();`],
    ["string concatenation", k => `String s = "v" + ${k}; return s + (s == ("v" + ${k}));`],
    ["compound assignment", k => `long acc = 10; acc += ${k}; byte b = 1; b += ${k}; return "" + acc + b;`],
    ["narrowing", k => `byte b = ${k}; Short s = ${k}; char c = ${k}; return "" + b + s + (int) c;`],
  ];
  const expected: Record<string, string> = {
    "a final int local": "77.07.07Integer|L7D7.0O7Integer|7|7Integer|77IntegerLong|7Integer|v7true|178|777",
    "a final char local": "6565.065.0ACharacter|L65D65.0OACharacter|65|65Character|65ACharacterLong|65Character|vAtrue|7566|656565",
    "a final short local": "33.03.03Short|L3D3.0O3Short|3|3Short|33ShortLong|3Short|v3true|134|333",
    "a static final field": "77.07.07Integer|L7D7.0O7Integer|7|7Integer|77IntegerLong|7Integer|v7true|178|777",
    "a constant of a nested class": "99.09.09Integer|L9D9.0O9Integer|9|9Integer|99IntegerLong|9Integer|v9true|1910|999",
    "a constant of a library class": "127127.0127.0127Byte|L127D127.0O127Byte|127|127Byte|127127ByteLong|127Byte|v127true|137-128|127127127",
    "a constant expression of constants": "77.07.07Integer|L7D7.0O7Integer|7|7Integer|77IntegerLong|7Integer|v7true|178|777",
  };
  for (const [name, local, members, k] of constants) {
    test(name, async () => {
      const methods = contexts.map(([, body], i) => `static String c${i}() { ${local} ${body(k)} }`).join(" ");
      const source = `public class T { ${members} static String L(long x) { return "L" + x; } static String D(double x) { return "D" + x; } static String O(Object x) { return "O" + x + x.getClass().getSimpleName(); } static long R(long x) { return x; } ${methods} public static String run() { return ${contexts.map((_, i) => `c${i}()`).join(' + "|" + ')}; } }`;
      assert.equal(await runSnippet(source, "T"), expected[name]);
    });
  }
});

describe("Members through subclasses, packages and enclosing classes (JLS 6.6, 7.5, 8.4.8, 15.11.2, 15.12.1)", () => {
  // Each expected value is what javac 25 and HotSpot give, but where the name says javac rejects the program; a RegExp marks one javac rejects.
  // A library is compilation units compiled before the program, whose classes it sees as class files of another compilation.
  const L1 = ["package p;\nclass Hidden { public static class Nested { public int value() { return 3; } public static class Deep { public int d() { return 4; } } } public static int s = 5; public static int sm() { return 6; } }\npublic class PublicBase extends Hidden {}", "package p;\npublic class Pub { public static class N2 { public int k() { return 8; } } }", "package p;\npublic class Sub extends Pub {}"];
  const L2 = ["package p;\npublic class Base { int f = 1; int m() { return 2; } static class N { int k() { return 3; } } static int sf = 4; static int sm() { return 5; } public int callM() { return m(); } }", "package q;\npublic class Middle extends p.Base {}", "package p;\npublic class Direct extends Base {}"];
  const withLib: [string, string[], string, string | RegExp][] = [
    ["a public member class of a class with package access, through a public subclass (JLS 6.6.1)", L1, "import p.PublicBase;\npublic class T { public static String run() { return \"\" + new PublicBase.Nested().value(); } }", "3"],
    ["a member class of such a member class, through the public subclass", L1, "import p.PublicBase;\npublic class T { static PublicBase.Nested.Deep d = new PublicBase.Nested.Deep(); public static String run() { return \"\" + d.d(); } }", "4"],
    ["static members of a class with package access, through a public subclass, by a qualified name", L1, "public class T { public static String run() { return \"\" + new p.PublicBase.Nested().value() + p.PublicBase.s + p.PublicBase.sm(); } }", "356"],
    ["a public member class of a class with package access, inherited by a subclass of the public subclass", L1, "import p.PublicBase;\npublic class T extends PublicBase { public static String run() { return \"\" + new Nested().value(); } }", "3"],
    ["a class extends a public member class named through the public subclass", L1, "import p.PublicBase;\npublic class T { static class S extends PublicBase.Nested {} public static String run() { return \"\" + new S().value(); } }", "3"],
    ["a constructor reference and a class literal of a member class named through the public subclass", L1, "import java.util.function.*;\npublic class T { public static String run() { Supplier<p.PublicBase.Nested> s = p.PublicBase.Nested::new; return \"\" + s.get().value() + (Object) p.PublicBase.Nested.class.getSimpleName(); } }", "3Nested"],
    ["a public member class of a public class, through a public subclass", L1, "public class T { public static String run() { return \"\" + new p.Sub.N2().k(); } }", "8"],
    ["an import on demand of a type imports the member classes it declares, not those it inherits (JLS 7.5.2)", L1, "import p.PublicBase.*;\npublic class T { public static String run() { return \"\" + new Nested().value(); } }", /Cannot find symbol: class Nested/],
    ["an import on demand of a public type does not import a member class it inherits", L1, "import p.Sub.*;\npublic class T { public static String run() { return \"\" + new N2().k(); } }", /Cannot find symbol: class N2/],
    ["a member class named through its class with package access is not accessible", L1, "public class T { public static String run() { return \"\" + new p.Hidden.Nested().value(); } }", /Hidden is not public in p/],
    ["a single-type import names a member class by its canonical name (JLS 7.5.1)", L1, "import p.PublicBase.Nested;\npublic class T { public static String run() { return \"\" + new Nested().value(); } }", /import requires canonical name for p\.Hidden\.Nested/],
    ["a method with package access is not inherited across a class of another package (JLS 8.4.8)", L2, "package p;\npublic class T extends q.Middle { public static String run() { return \"\" + new T().m(); } }", /Cannot find symbol: method p\.T\.m\(\)/],
    ["a method with package access inherited across another package is not one by a simple name", L2, "package p;\npublic class T extends q.Middle { int g() { return m(); } public static String run() { return \"\" + new T().g(); } }", /Cannot find symbol: method p\.T\.m\(\)/],
    ["a field with package access is not inherited across a class of another package (JLS 8.3)", L2, "package p;\npublic class T extends q.Middle { int g() { return f; } public static String run() { return \"\" + new T().g(); } }", /f is not public in Base/],
    ["a member class with package access is not inherited across a class of another package (JLS 8.5)", L2, "package p;\npublic class T extends q.Middle { public static String run() { return \"\" + new N().k(); } }", /Cannot find symbol: class N/],
    ["static members with package access are not inherited across a class of another package", L2, "package p;\npublic class T extends q.Middle { public static String run() { return \"\" + sf + sm(); } }", /sf is not public in Base/],
    ["a static field with package access is not a member of a class across another package", L2, "package p;\npublic class T extends q.Middle { public static String run() { return \"\" + T.sf; } }", /sf is not public in Base/],
    ["super.m() finds no method with package access across a class of another package", L2, "package p;\npublic class T extends q.Middle { int g() { return super.m(); } public static String run() { return \"\" + new T().g(); } }", /Cannot find symbol: method q\.Middle\.m\(\)/],
    ["a method of the package overrides one with package access across a class of another package (JLS 8.4.8.1)", L2, "package p;\npublic class T extends q.Middle { int m() { return 9; } public static String run() { return \"\" + ((Base) new T()).m() + new T().callM(); } }", "99"],
    ["@Override on a method that overrides one with package access across another package", L2, "package p;\npublic class T extends q.Middle { @Override int m() { return 9; } public static String run() { return \"\" + new T().m(); } }", "9"],
    ["a nested class of the package overrides a method with package access across another package", L2, "package p;\npublic class T { static class S extends q.Middle { int m() { return 7; } } public static String run() { Base b = new S(); return \"\" + b.m() + new S().m(); } }", "77"],
    ["members with package access are used through a cast to their class", L2, "package p;\npublic class T extends q.Middle { int g() { return ((Base) this).m() + ((Base) this).f; } public static String run() { return \"\" + new T().g(); } }", "3"],
    ["members with package access are inherited through a class of their package", L2, "package p;\npublic class T extends Direct { public static String run() { return \"\" + new T().m() + new T().f + new N().k() + sf; } }", "2134"],
    ["a single-static-import of members a public subclass inherits from a class with package access (JLS 7.5.3)", L1, "import static p.PublicBase.s;\nimport static p.PublicBase.sm;\npublic class T { public static String run() { return \"\" + s + sm(); } }", "56"],
    ["a static-import-on-demand of members a public subclass inherits from a class with package access (JLS 7.5.4)", L1, "import static p.PublicBase.*;\npublic class T { public static String run() { return \"\" + s + sm(); } }", "56"],
    ["a static import of a class with package access is not accessible", L1, "import static p.Hidden.s;\npublic class T { public static String run() { return \"\" + s; } }", /Hidden is not public in p/],
    ["an import on demand of a class with package access is not accessible", L1, "import p.Hidden.*;\npublic class T { public static String run() { return \"x\"; } }", /Hidden is not public in p/],
    ["a static import names a member class by its canonical name", L1, "import static p.PublicBase.Nested.Deep.*;\npublic class T { public static String run() { return \"x\"; } }", /import requires canonical name for p\.Hidden\.Nested\.Deep/],
    ["a single-type import names a member class of a member class by its canonical name", L1, "import p.PublicBase.Nested.Deep;\npublic class T { public static String run() { return \"x\"; } }", /import requires canonical name for p\.Hidden\.Nested\.Deep/],
  ];
  for (const [name, library, source, expected] of withLib) {
    const className = /^package (\w+);/.exec(source) ? `${/^package (\w+);/.exec(source)![1]}/T` : "T";
    if (expected instanceof RegExp) {
      test(`rejects: ${name}`, async () => { await withLibrary(library, () => assert.throws(() => compileSource(source), expected)); });
    } else {
      test(name, async () => { assert.equal(await runWithLibrary(library, source, className), expected); });
    }
  }
  const programs: [string, string, string | RegExp][] = [
    ["T.super.f of a protected field of another package from an inner class, through an accessor (JLS 15.11.2)", "import java.util.ArrayList;\npublic class T extends ArrayList<String> { class In { int m() { return T.super.modCount; } } public static String run() { T t = new T(); t.add(\"a\"); return \"\" + t.new In().m(); } }", "1"],
    ["T.super.m() from an inner class invokes the superclass's method nonvirtually (JLS 15.12.1)", "import java.util.ArrayList;\npublic class T extends ArrayList<String> { class In { int m() { return T.super.size(); } } public int size() { return 42; } public static String run() { T t = new T(); t.add(\"a\"); return \"\" + t.new In().m(); } }", "1"],
    ["T.super.m() of a protected method of another package from an inner class", "import java.util.ArrayList;\npublic class T extends ArrayList<String> { class In { void m() { T.super.removeRange(0, 1); } } public static String run() { T t = new T(); t.add(\"a\"); t.add(\"b\"); t.new In().m(); return \"\" + t; } }", "[b]"],
    ["T.super.f of a protected field assigned and incremented from an inner class", "import java.util.ArrayList;\npublic class T extends ArrayList<String> { class In { void m() { T.super.modCount = 7; T.super.modCount++; } } public static String run() { T t = new T(); t.new In().m(); return \"\" + t.modCount; } }", "8"],
    ["super.f and T.super.m() in a lambda of T", "import java.util.ArrayList; import java.util.function.*;\npublic class T extends ArrayList<String> { IntSupplier s() { return () -> super.modCount + T.super.size(); } public int size() { return 42; } public static String run() { T t = new T(); t.add(\"a\"); return \"\" + t.s().getAsInt(); } }", "2"],
    ["a method reference T.super::m from an inner class", "import java.util.ArrayList; import java.util.function.*;\npublic class T extends ArrayList<String> { class In { IntSupplier s() { return T.super::size; } } public int size() { return 42; } public static String run() { T t = new T(); t.add(\"a\"); return \"\" + t.new In().s().getAsInt(); } }", "1"],
    ["B.super.f and B.super.m() select the superclass's field and method, not the ones B declares", "public class T { static class A { int f = 1; int g() { return 2; } } static class B extends A { int f = 10; int g() { return 20; } class In { int m() { return B.super.f + B.super.g(); } } } public static String run() { return \"\" + new B().new In().m(); } }", "3"],
    ["T.super.f of protected fields of another package from an inner class", "import java.io.*;\npublic class T extends ByteArrayOutputStream { class In { int m() { return T.super.count + T.super.buf.length; } } public static String run() { return \"\" + new T().new In().m(); } }", "32"],
    ["T.super.f from an inner class with a method of another subclass's parameter", "import java.util.ArrayList;\npublic class T extends ArrayList<String> { static class Other extends ArrayList<String> {} class In { int m(Other o) { return T.super.modCount; } } public static String run() { T t = new T(); t.add(\"a\"); t.add(\"b\"); return \"\" + t.new In().m(null); } }", "2"],
    ["B.super.m() in a lambda of an inner class of B", "import java.util.function.*;\npublic class T { static class A { int g() { return 2; } } static class B extends A { int g() { return 5; } class In { IntSupplier m() { return () -> B.super.g() + B.this.g(); } } } public static String run() { return \"\" + new B().new In().m().getAsInt(); } }", "7"],
    ["O.super.m() where O does not enclose the class is rejected", "public class T { static class O { } class In { int m() { return O.super.hashCode(); } } public static String run() { return \"x\"; } }", /Not an enclosing class: T\$O/],
    ["a method named access$000 beside an accessor the compiler adds (javac rejects it for its own access$000)", "import java.util.ArrayList;\npublic class T extends ArrayList<String> { static int access$000(T t) { return -1; } class In { int m() { return modCount; } } public static String run() { T t = new T(); t.add(\"a\"); return \"\" + t.new In().m() + access$000(t); } }", "1-1"],
    ["a method named access$000 that takes the accessor's parameter", "import java.util.ArrayList;\npublic class T extends ArrayList<String> { static int access$000(ArrayList<String> t) { return -1; } class In { int m() { return modCount; } } public static String run() { T t = new T(); t.add(\"a\"); return \"\" + t.new In().m() + access$000(t); } }", "1-1"],
    ["a method named access$000 beside an accessor for B.super.m()", "public class T { static class A { int g() { return 2; } } static class B extends A { class In { int m() { return B.super.g(); } } static int access$000(B b) { return 0; } } public static String run() { return \"\" + new B().new In().m(); } }", "2"],
    ["a method named lambda$run$0 beside a lambda of run (javac writes the method twice)", "import java.util.function.*;\npublic class T { static int lambda$run$0() { return 5; } public static String run() { IntSupplier s = () -> 7; return \"\" + s.getAsInt() + lambda$run$0(); } }", "75"],
    ["an inner class's field named this$0", "public class T { class In { int this$0 = 4; int g() { return this$0 + h(); } } int h() { return 1; } public static String run() { return \"\" + new T().new In().g(); } }", "5"],
    ["a local class's field named val$x beside the captured x (javac rejects it for its own val$x)", "public class T { public static String run() { int x = 3; class L { int val$x = 9; int g() { return x + val$x; } } return \"\" + new L().g(); } }", "12"],
    ["a local variable named $assertionsDisabled does not hide the assertion status", "public class T { static int f(int x) { boolean $assertionsDisabled = true; assert x > 0 : \"neg\"; return x; } public static String run() { try { return \"\" + f(-1); } catch (AssertionError e) { return \"AE \" + e.getMessage(); } } }", "-1"],
    ["a field named $assertionsDisabled beside the one an assertion adds (javac rejects it for its own)", "public class T { static boolean $assertionsDisabled = false; static int f(int x) { assert x > 0; return x; } public static String run() { return \"\" + f(-1) + $assertionsDisabled; } }", "-1false"],
    ["an enum constructor's parameter named name", "public enum T { A(\"a\"), B(\"b\"); final String n; T(String name) { n = name + name(); } public static String run() { return A.n + B.n + valueOf(\"B\").ordinal(); } }", "aAbB1"],
    ["an enum's own static field named $VALUES", "public enum T { A, B; static String $VALUES = \"s\"; public static String run() { return values().length + $VALUES; } }", "2s"],
    ["an enum's own static field named $VALUES of another type", "public enum T { A; static int[] $VALUES; public static String run() { return \"\" + values().length; } }", "1"],
  ];
  for (const [name, source, expected] of programs) {
    if (expected instanceof RegExp) {
      test(`rejects: ${name}`, () => { assert.throws(() => compile(source), expected); });
    } else {
      test(name, async () => { assert.equal(await runSnippet(source, "T"), expected); });
    }
  }
});

describe("Members of intersections, method references, inner classes of generic classes and equivalent wildcards (JLS 4.3.4, 4.5, 4.9, 15.13, 18.5.2.2)", () => {
  // Each expected value is what javac 25 and HotSpot give; a RegExp marks a program javac rejects.
  const L3 = ["package p;\npublic class A { int pk() { return 1; } protected int pr() { return 2; } public int pu() { return 4; } int fk = 10; protected int fr = 20; public int fu = 40; protected static int sr() { return 8; } }", "package p;\npublic class B extends A { }", "package p;\npublic interface I { }"];
  const withLib: [string, string, string | RegExp][] = [
    ["public members through an intersection with a class of another package", "package q; import p.*; public class T { static class AI extends A implements I {} static <X extends A & I> int g(X x) { return x.pu() + x.fu; } public static String run() { return \"\" + g(new AI()); } }", "44"],
    ["a method with package access of another package is not a member of an intersection (JLS 4.9)", "package q; import p.*; public class T { static class AI extends A implements I {} static <X extends A & I> int g(X x) { return x.pk(); } public static String run() { return \"x\"; } }", /Cannot find symbol: method p\.A\.pk\(\)/],
    ["a field with package access of another package is not a member of an intersection", "package q; import p.*; public class T { static <X extends A & I> int g(X x) { return x.fk; } public static String run() { return \"x\"; } }", /fk is not public in A/],
    ["a protected method of another package through an intersection with its class (JLS 6.6.2.1)", "package q; import p.*; public class T { static <X extends A & I> int g(X x) { return x.pr(); } public static String run() { return \"x\"; } }", /pr\(\) has protected access in A/],
    ["a protected field of another package through an intersection with its class", "package q; import p.*; public class T { static <X extends A & I> int g(X x) { return x.fr; } public static String run() { return \"x\"; } }", /fr has protected access in A/],
    ["protected members through an intersection with a subclass of the class using them", "package q; import p.*; public class T extends A { static class S extends T implements I {} static <X extends T & I> int g(X x) { return x.pr() + x.fr + x.sr(); } public static String run() { return \"\" + g(new S()); } }", "30"],
    ["a protected method through an intersection with another subclass", "package q; import p.*; public class T extends A { static class S extends B implements I {} static <X extends B & I> int g(X x) { return x.pr(); } public static String run() { return \"x\"; } }", /pr\(\) has protected access in A/],
    ["public members a bound's superclass of another package declares", "package q; import p.*; public class T { static class AI extends B implements I {} static <X extends B & I> int g(X x) { return x.pu() + x.fu; } public static String run() { return \"\" + g(new AI()); } }", "44"],
    ["members with package access through an intersection in their package", "package p; public class T { static class AI extends B implements I {} static <X extends B & I> int g(X x) { return x.pk() + x.fk + x.pr() + x.fr; } public static String run() { return \"\" + g(new AI()); } }", "33"],
    ["protected members through a type variable bounded by the class using them", "package q; import p.*; public class T extends A { static <X extends T> int g(X x) { return x.pr() + x.fr; } static class S extends T {} public static String run() { return \"\" + g(new S()); } }", "22"],
    ["a method reference to a protected method through an intersection with the class using it", "package q; import p.*; import java.util.function.*; public class T extends A { static class S extends T implements I {} static <X extends T & I> int g(X x) { IntSupplier a = x::pr; return a.getAsInt(); } public static String run() { return \"\" + g(new S()); } }", "2"],
  ];
  for (const [name, source, expected] of withLib) {
    if (expected instanceof RegExp) {
      test(`rejects: ${name}`, async () => { await withLibrary(L3, () => assert.throws(() => compileSource(source), expected)); });
    } else {
      test(name, async () => { assert.equal(await runWithLibrary(L3, source, `${/^package (\w+);/.exec(source)![1]}/T`), expected); });
    }
  }
  const programs: [string, string, string | RegExp][] = [
    ["a method and a field with package access through a type variable bounded by an intersection (JLS 4.4, 4.9)", "class A { int m() { return 1; } int f = 2; } interface I {}\npublic class T { static <X extends A & I> int g(X x) { return x.m() + x.f; } static class AI extends A implements I {} public static String run() { return \"\" + g(new AI()); } }", "3"],
    ["a method with package access a bound's superclass declares, through an intersection", "class A { int m() { return 1; } } class B extends A {} interface I {}\npublic class T { static <X extends B & I> int g(X x) { return x.m(); } static class BI extends B implements I {} public static String run() { return \"\" + g(new BI()); } }", "1"],
    ["a method with package access through a cast to an intersection", "class A { int m() { return 1; } } interface I {}\npublic class T { static class AI extends A implements I {} public static String run() { Object o = new AI(); return \"\" + ((A & I) o).m(); } }", "1"],
    ["a method reference with package access through a type variable bounded by an intersection", "import java.util.function.*; class A { int m() { return 4; } } interface I {}\npublic class T { static class AI extends A implements I {} static <X extends A & I> IntSupplier g(X x) { return x::m; } public static String run() { return \"\" + g(new AI()).getAsInt(); } }", "4"],
    ["a lambda calls a method with package access through an intersection", "import java.util.function.*; class A { int m() { return 5; } } interface I {}\npublic class T { static class AI extends A implements I {} static <X extends A & I> IntSupplier g(X x) { return () -> x.m(); } public static String run() { return \"\" + g(new AI()).getAsInt(); } }", "5"],
    ["an interface's constant and a field with package access through an intersection", "interface I { int K = 7; } class A { int f = 2; } public class T { static class AI extends A implements I {} static <X extends A & I> int g(X x) { return x.K + x.f; } public static String run() { return \"\" + g(new AI()); } }", "9"],
    ["a compound assignment and an increment of a field through an intersection", "class A { int f = 2; } interface I {} public class T { static class AI extends A implements I {} static <X extends A & I> int g(X x) { x.f += 3; x.f++; return x.f; } public static String run() { return \"\" + g(new AI()); } }", "6"],
    ["a field and a method with package access through a wildcard's capture", "import java.util.*; class A { int f = 2; int m() { return 1; } } public class T { static int g(List<? extends A> l) { return l.get(0).f + l.get(0).m(); } public static String run() { return \"\" + g(List.of(new A())); } }", "3"],
    ["a private method is not a member of a type variable bounded by its class (JLS 4.4)", "public class T { private int p() { return 1; } private int pf = 2; static <X extends T> int g(X x) { return x.p(); } public static String run() { return \"\" + g(new T()); } }", /Cannot find symbol: method T\.p\(\)/],
    ["a private field is not a member of a type variable bounded by its class", "public class T { private int pf = 2; static <X extends T> int g(X x) { return x.pf; } public static String run() { return \"\" + g(new T()); } }", /pf has private access in T/],
    ["a private method is not a member of an intersection with its class", "interface I {} public class T { private int p() { return 1; } static <X extends T & I> int g(X x) { return x.p(); } public static String run() { return \"x\"; } }", /Cannot find symbol: method T\.p\(\)/],
    ["a private field is not a member of an intersection with its class", "interface I {} public class T { private int pf = 2; static <X extends T & I> int g(X x) { return x.pf; } public static String run() { return \"x\"; } }", /pf has private access in T/],
    ["a private static method is not a member of a type variable", "public class T { private static int s() { return 6; } static <X extends T> int g(X x) { return x.s(); } public static String run() { return \"\" + g(new T()); } }", /Cannot find symbol: method T\.s\(\)/],
    ["a field two interfaces of an intersection declare is ambiguous", "interface I { int K = 7; } interface J { int K = 8; } public class T { static <X extends I & J> int g(X x) { return x.K; } public static String run() { return \"x\"; } }", /reference to K is ambiguous/],
    ["a private field and method through a wildcard's capture", "public class T { private int pf = 2; private int p() { return 1; } static int g(java.util.List<? extends T> l) { return l.get(0).pf + l.get(0).p(); } public static String run() { return \"x\"; } }", /pf has private access in T/],
    ["B.super::f from an inner class, as the argument of a generic method (JLS 15.13.1)", "import java.util.*; import java.util.function.*; public class T { static <X> X use(Supplier<X> f) { return f.get(); } static class A { String f() { return \"ok\"; } } static class B extends A { String f() { return \"B\"; } class In { String m() { return use(B.super::f); } } } public static String run() { return new B().new In().m(); } }", "ok"],
    ["super::f in an inferred invocation and a var", "import java.util.*; import java.util.function.*; public class T { static <X> X use(Supplier<X> f) { return f.get(); } static class A { String f() { return \"a\"; } } static class B extends A { String f() { return \"b\"; } String m() { var s = use(super::f); return s + use(this::f); } } public static String run() { return new B().m(); } }", "ab"],
    ["I.super::f of a direct superinterface, as the argument of a generic method", "import java.util.*; import java.util.function.*; public class T { interface I { default String f() { return \"i\"; } } static <X> X use(Supplier<X> f) { return f.get(); } static class C implements I { public String f() { return \"c\"; } String m() { return use(I.super::f); } } public static String run() { return new C().m(); } }", "i"],
    ["B.super::f in nested generic invocations", "import java.util.*; import java.util.function.*; public class T { static <X> List<X> wrap(Supplier<X> f) { return List.of(f.get()); } static <Y> Y id(Y y) { return y; } static class A { Integer f() { return 3; } } static class B extends A { class In { int m() { return id(wrap(B.super::f)).get(0) + 1; } } } public static String run() { return \"\" + new B().new In().m(); } }", "4"],
    ["super::f's throws clause is inferred (JLS 18.2.5)", "import java.util.*; import java.util.function.*; public class T { interface TS<X, E extends Exception> { X get() throws E; } static <X, E extends Exception> X call(TS<X, E> s) throws E { return s.get(); } static class A { String f() throws java.io.IOException { return \"io\"; } } static class B extends A { String m() { try { return call(super::f); } catch (java.io.IOException e) { return \"x\"; } } } public static String run() { return new B().m(); } }", "io"],
    ["super::p of a private method of a nest-mate superclass", "import java.util.*; import java.util.function.*; public class T { static <X> X use(Supplier<X> f) { return f.get(); } static class A { private String p() { return \"p\"; } } static class B extends A { String m() { return use(super::p); } } public static String run() { return new B().m(); } }", "p"],
    ["B.super::f in a lambda, in an inferred invocation", "import java.util.*; import java.util.function.*; public class T { static <X> X use(Supplier<X> f) { return f.get(); } static class A { protected String f() { return \"pa\"; } } static class B extends A { Runnable r() { return () -> use(super::f); } String m() { return use(() -> use(B.super::f)); } } public static String run() { return new B().m(); } }", "pa"],
    ["x::m and A::m through a type variable bounded by an intersection", "import java.util.*; import java.util.function.*; class A { int m() { return 1; } } interface I {} public class T { static class AI extends A implements I {} static <X extends A & I> int g(X x) { IntSupplier s = x::m; ToIntFunction<X> t = A::m; return s.getAsInt() + t.applyAsInt(x); } public static String run() { return \"\" + g(new AI()); } }", "2"],
    ["ArrayType::new as the argument of a generic method is exact (JLS 15.13.1)", "import java.util.*; import java.util.function.*; public class T { static <X> X mk(IntFunction<X> s) { return s.apply(2); } public static String run() { String[] a = mk(String[]::new); int[] b = mk(int[]::new); return \"\" + a.length + b.length; } }", "22"],
    ["Box<String>::new reads the constructor's parameters with Box's type arguments", "import java.util.*; import java.util.function.*; public class T { static class Box<V> { V v; Box(V v) { this.v = v; } } static <R> R ap(Function<String, R> f) { return f.apply(\"s\"); } public static String run() { var b = ap(Box<String>::new); String s = b.v; return s; } }", "s"],
    ["ArrayType::new for IntFunction and for Function<Integer, R>", "import java.util.*; import java.util.function.*; public class T { static <R> R ap(IntFunction<R> f) { return f.apply(3); } static <R> R ap2(Function<Integer, R> f) { return f.apply(3); } public static String run() { var a = ap(long[]::new); var b = ap2(String[]::new); return \"\" + a.length + b.length; } }", "33"],
    ["ArrayType::new chooses among overloads by its function type", "import java.util.*; import java.util.function.*; public class T { static String g(Supplier<String> s) { return \"S\"; } static String g(IntFunction<String[]> f) { return \"F\" + f.apply(2).length; } public static String run() { return g(String[]::new); } }", "F2"],
    ["Box::new of a raw generic class infers its type arguments", "import java.util.*; import java.util.function.*; public class T { static <R> R ap(Function<String, R> f) { return f.apply(\"7\"); } static class Box<V> { V v; Box(V v) { this.v = v; } } public static String run() { Box<String> b = ap(Box::new); return b.v; } }", "7"],
    ["B.super::f in a static context", "import java.util.*; import java.util.function.*; public class T { static <X> X use(Supplier<X> f) { return f.get(); } static class A { String f() { return \"a\"; } } static class B extends A { static String m() { return use(B.super::f); } } public static String run() { return \"x\"; } }", /Non-static variable super cannot be referenced from a static/],
    ["O.super::m where O does not enclose the class", "import java.util.*; import java.util.function.*; public class T { static <X> X use(Supplier<X> f) { return f.get(); } static class O { } static class B { class In { String m() { return use(O.super::toString); } } } public static String run() { return \"x\"; } }", /Not an enclosing class: T\$O/],
    ["Box<String>::new with an argument of another type", "import java.util.*; import java.util.function.*; public class T { static class Box<V> { V v; Box(V v) { this.v = v; } } static <R> R ap(Function<Integer, R> f) { return f.apply(1); } public static String run() { var b = ap(Box<String>::new); return \"x\"; } }", /Cannot find symbol: method T\.ap\(Ljava\/lang\/Object;\)/],
    ["a switch on a lambda parameter String inferred from Stream.map", "import java.util.*; import java.util.function.*; import java.util.concurrent.*; public class T { public static String run() { return Arrays.toString(Arrays.stream(\"a b\".split(\" \")).map(t -> { return switch (t) { case \"a\" -> 1; default -> 2; }; }).toArray()); } }", "[1, 2]"],
    ["a conditional result of an implicit lambda reads its parameter (JLS 18.5.2.2)", "import java.util.*; import java.util.function.*; import java.util.concurrent.*; public class T { static final Map<Locale, Locale> c = new ConcurrentHashMap<>(); static Map<String, String> m = Map.of(); static Locale a(Locale loc) { return c.computeIfAbsent(loc, l -> { var alias = m.get(l.toLanguageTag()); return alias != null ? Locale.forLanguageTag(alias) : l; }); } public static String run() { return \"\" + a(Locale.US); } }", "en_US"],
    ["a conditional result of an implicit lambda's block, which calls a method on the parameter", "import java.util.*; import java.util.function.*; public class T { static <K, V> V cia(K k, Function<? super K, ? extends V> f) { return f.apply(k); } static Map<String, String> m = Map.of(); static Locale a(Locale loc) { return cia(loc, l -> { return l.hashCode() > 0 ? Locale.forLanguageTag(l.toLanguageTag()) : l; }); } public static String run() { return \"\" + a(Locale.US); } }", "en_US"],
    ["a conditional result of an implicit lambda's expression body", "import java.util.*; import java.util.function.*; public class T { static <K, V> V cia(K k, Function<? super K, ? extends V> f) { return f.apply(k); } static Map<String, String> m = Map.of(); static Locale a(Locale loc) { return cia(loc, l -> l.hashCode() > 0 ? Locale.forLanguageTag(l.toLanguageTag()) : l); } public static String run() { return \"\" + a(Locale.US); } }", "en_US"],
    ["a switch expression result of an implicit lambda", "import java.util.*; import java.util.function.*; public class T { static <K, V> V cia(K k, Function<? super K, ? extends V> f) { return f.apply(k); } public static String run() { return \"\" + cia(\"ab\", s -> switch (s.length()) { case 2 -> s.toUpperCase(); default -> s; }); } }", "AB"],
    ["nested conditional results of an implicit lambda", "import java.util.*; import java.util.function.*; public class T { static <K, V> V cia(K k, Function<? super K, ? extends V> f) { return f.apply(k); } public static String run() { return \"\" + cia(\"ab\", s -> s.isEmpty() ? 0 : s.length() > 1 ? Integer.valueOf(s.length()) : 7); } }", "2"],
    ["a conditional result of an implicit lambda in another implicit lambda", "import java.util.*; import java.util.function.*; public class T { static <K, V> V cia(K k, Function<? super K, ? extends V> f) { return f.apply(k); } public static String run() { return \"\" + cia(\"ab\", s -> cia(s, t -> t.isEmpty() ? s.length() : t.length() + 1)); } }", "3"],
    ["a conditional in a yield of a switch in an implicit lambda", "import java.util.*; import java.util.function.*; public class T { static <K, V> V cia(K k, Function<? super K, ? extends V> f) { return f.apply(k); } public static String run() { return \"\" + cia(\"ab\", s -> { int k = s.length(); return switch (k) { case 2 -> { yield s.isEmpty() ? \"x\" : s.concat(\"!\"); } default -> s; }; }); } }", "ab!"],
    ["an inner class of a generic class implements Iterator with the outer class's type variable", "import java.util.*; import java.util.function.*; public class T { static class M<K> { abstract class SI<X> implements Iterator<X> { public boolean hasNext() { return false; } } final class KI extends SI<K> { public K next() { return null; } } Iterator<K> it() { return new KI(); } } public static String run() { return \"\" + new M<String>().it().hasNext(); } }", "false"],
    ["a type parameter bounded by the outer class's type variable, through a subclass of a parameterization (JLS 4.5, 8.1.3)", "import java.util.*; import java.util.function.*; public class T { static abstract class P<E> { abstract class B<S extends List<E>> { } } static class I extends P<Integer> { class Sp extends B<ArrayList<Integer>> { } } public static String run() { return \"ok\"; } }", "ok"],
    ["a qualified type L<String>.Sp of an inner class (JLS 4.5)", "import java.util.*; import java.util.function.*; public class T { static class L<E> { class Sp implements Iterator<E> { public boolean hasNext() { return true; } public E next() { return null; } } Sp make() { return new Sp(); } Iterator<E> it() { return make(); } } public static String run() { L<String>.Sp s = new L<String>().make(); Iterator<String> i = s; return \"\" + i.hasNext(); } }", "true"],
    ["a field of the outer class's type variable through L<String>.Sp", "import java.util.*; import java.util.function.*; public class T { static class L<E> { class Sp { E e; } } static String f(L<String>.Sp s) { return s.e; } public static String run() { return \"\" + f(new L<String>().new Sp()); } }", "null"],
    ["an inner class inherited from a parameterized superclass, used as its supertype", "import java.util.*; import java.util.function.*; public class T { static abstract class N<K> { abstract class SI<X> implements Iterator<X> { public boolean hasNext() { return false; } public X next() { return null; } } final class KI extends SI<K> { } } static class A<Q> extends N<Q> { Iterator<Q> it() { return new KI(); } } public static String run() { return \"\" + new A<String>().it().hasNext(); } }", "false"],
    ["a field of an inherited inner class has the superclass's type argument", "import java.util.*; import java.util.function.*; public class T { static class N<K> { class In { K k; } } static class A extends N<String> { String g(In i) { return i.k; } String h() { In i = new In(); i.k = \"z\"; return i.k.toUpperCase(); } } public static String run() { return new A().h(); } }", "Z"],
    ["a method of an inherited inner class returns the superclass's type argument", "import java.util.*; import java.util.function.*; public class T { static class N<K> { class In { K get() { return null; } } } static class A extends N<String> { int g() { In i = new In(); String s = i.get(); return s == null ? 1 : 2; } } public static String run() { return \"\" + new A().g(); } }", "1"],
    ["a type argument within a bound the outer class's type argument gives", "import java.util.*; import java.util.function.*; public class T { static class N<K> { class In<X extends K> { } } static class A extends N<Number> { In<Integer> f; } public static String run() { return \"ok\"; } }", "ok"],
    ["a type argument outside a bound the outer class's type argument gives", "import java.util.*; import java.util.function.*; public class T { static class N<K> { class In<X extends K> { } } static class A extends N<Number> { In<String> f; } public static String run() { return \"ok\"; } }", /type argument String is not within bounds of type-variable X/],
    ["a method returning an inner class, through a parameterized receiver", "import java.util.*; import java.util.function.*; public class T { static class N<K> { class In { K k; } In make() { return new In(); } } public static String run() { N<String> n = new N<>(); var i = n.make(); i.k = \"q\"; String s = i.k; return s; } }", "q"],
    ["a method of an inner class created in a subclass of a parameterization", "public class T { static class N<K> { class In { K get() { return null; } } } static class A extends N<String> { String g() { return new In().get(); } } public static String run() { return \"\" + new A().g(); } }", "null"],
    ["outer.new In<>(x) of a generic inner class of a parameterization", "import java.util.*; import java.util.function.*; public class T { static class N<K> { K v; N(K v) { this.v = v; } class In<X> { X x; K k() { return v; } In(X x) { this.x = x; } } } public static String run() { N<String> n = new N<>(\"k\"); N<String>.In<Integer> i = n.new In<>(3); String s = i.k(); Integer x = i.x; return s + x; } }", "k3"],
    ["new In() and n.new In() of an inner class of a parameterization", "import java.util.*; import java.util.function.*; public class T { static class N<K> { K v; N(K v) { this.v = v; } class In { K k() { return v; } } In mk() { return new In(); } } public static String run() { var n = new N<>(\"k\"); String s = n.mk().k(); String t = n.new In().k(); return s + t; } }", "kk"],
    ["A<String>.B<Integer>.C has both enclosing classes' type arguments", "import java.util.*; import java.util.function.*; public class T { static class A<P> { class B<Q> { class C { P p; Q q; } } } public static String run() { A<String>.B<Integer>.C c = new A<String>().new B<Integer>().new C(); c.p = \"p\"; c.q = 1; String s = c.p; Integer i = c.q; return s + i; } }", "p1"],
    ["a raw outer type N.In erases the outer class's type variables (JLS 4.8)", "import java.util.*; import java.util.function.*; public class T { static class N<K> { class In { K k; } } public static String run() { N.In r = new N<String>().new In(); Object o = r.k; return \"\" + o; } }", "null"],
    ["a member of N.In with the outer class's type variable is Object", "import java.util.*; import java.util.function.*; public class T { static class N<K> { class In { K k; } } public static String run() { N.In r = new N<String>().new In(); String s = r.k; return s; } }", /Type mismatch for local 's': cannot assign Ljava\/lang\/Object/],
    ["an inner class implementing Supplier<K> in inference and in a List", "import java.util.*; import java.util.function.*; public class T { static class N<K> { K v; N(K v) { this.v = v; } class In implements Supplier<K> { public K get() { return v; } } } static <X> X call(Supplier<X> s) { return s.get(); } public static String run() { N<String> n = new N<>(\"q\"); String s = call(n.new In()); List<N<String>.In> l = List.of(n.new In()); return s + l.get(0).get(); } }", "qq"],
    ["In::new in a generic class", "import java.util.*; import java.util.function.*; public class T { static class N<K> { K v; N(K v) { this.v = v; } class In { K g() { return v; } } Supplier<K> f() { Supplier<In> mk = In::new; return () -> mk.get().g(); } } public static String run() { return new N<>(\"m\").f().get(); } }", "m"],
    ["anonymous and local classes of a generic class", "import java.util.*; import java.util.function.*; public class T { static class N<K> { K v = null; Iterator<K> it() { return new Iterator<K>() { public boolean hasNext() { return false; } public K next() { return v; } }; } <Y> List<Y> loc(Y y) { class L { Y y0 = y; K k0 = v; } L l = new L(); return List.of(l.y0); } } public static String run() { return \"\" + new N<String>().it().hasNext() + new N<String>().loc(4); } }", "false[4]"],
    ["N<String>.In<ArrayList<String>> within bounds that mention the outer class's type variable", "import java.util.*; import java.util.function.*; public class T { static class N<K extends Comparable<K>> { class In<X extends List<K>> { } } public static String run() { N<String>.In<ArrayList<String>> a = null; return \"ok\"; } }", "ok"],
    ["N<String>.In<ArrayList<Integer>> outside them", "import java.util.*; import java.util.function.*; public class T { static class N<K extends Comparable<K>> { class In<X extends List<K>> { } } public static String run() { N<String>.In<ArrayList<Integer>> a = null; return \"ok\"; } }", /type argument ArrayList is not within bounds of type-variabl/],
    ["a subclass of an inherited inner class in a subclass of a parameterization", "import java.util.*; import java.util.function.*; public class T { static class N<K> { class In { K k; } } static class M extends N<Integer> { class Sub extends In { int g() { return k + 1; } } } public static String run() { M m = new M(); M.Sub s = m.new Sub(); s.k = 4; return \"\" + s.g(); } }", "5"],
    ["N<String>.In as a type argument", "import java.util.*; import java.util.function.*; public class T { static class N<K> { class In { K k; } } public static String run() { Map<String, N<String>.In> m = new HashMap<>(); N<String> n = new N<>(); N<String>.In i = n.new In(); i.k = \"v\"; m.put(\"a\", i); return m.get(\"a\").k.toUpperCase(); } }", "V"],
    ["Comparator<DT<?>> and Comparator<DT<? extends D>> are one type for DT<X extends D> (JLS 4.3.4)", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { interface D extends Comparable<D> {} interface DT<X extends D> {} static Comparator<DT<?>> c() { return (Comparator<DT<? extends D>> & Serializable) (a, b) -> 0; } public static String run() { return \"\" + c().compare(null, null); } }", "0"],
    ["an assignment between them", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { interface D {} interface DT<X extends D> {} static Comparator<DT<?>> c() { Comparator<DT<? extends D>> x = (a, b) -> 1; return x; } public static String run() { return \"\" + c().compare(null, null); } }", "1"],
    ["List<DT<?>> to List<DT<? extends D>>", "import java.util.*; import java.util.function.*; import java.io.Serializable; public class T { interface D {} interface DT<X extends D> {} static List<DT<? extends D>> c(List<DT<?>> l) { return l; } public static String run() { return \"\" + c(new ArrayList<>()); } }", "[]"],
    ["List<DT<?>> is not List<DT<? extends D2>>", "import java.util.*; import java.util.function.*; public class T { interface D {} interface D2 extends D {} interface DT<X extends D> {} static List<DT<? extends D2>> c(List<DT<?>> l) { return l; } public static String run() { return \"x\"; } }", /Type mismatch for return in c: cannot assign List<T\.DT<\?>> t/],
    ["a method with a parameter List<DT<? extends D>> overrides one with List<DT<?>>", "import java.util.*; import java.util.function.*; public class T { interface D {} interface D2 extends D {} interface DT<X extends D> {} interface I { String m(List<DT<?>> l); } static class C implements I { public String m(List<DT<? extends D>> l) { return \"C\"; } } public static String run() { I i = new C(); return i.m(null); } }", "C"],
    ["an explicitly typed lambda's parameters DT<?> for Comparator<DT<? extends D>>", "import java.util.*; import java.util.function.*; public class T { interface D {} interface D2 extends D {} interface DT<X extends D> {} public static String run() { Comparator<DT<? extends D>> c = (DT<?> a, DT<?> b) -> 3; return \"\" + c.compare(null, null); } }", "3"],
    ["List<DT<?>> is not List<DT<? super D2>>", "import java.util.*; import java.util.function.*; public class T { interface D {} interface D2 extends D {} interface DT<X extends D> {} static List<DT<? super D2>> c(List<DT<?>> l) { return l; } public static String run() { return \"x\"; } }", /Type mismatch for return in c: cannot assign List<T\.DT<\?>> t/],
    ["F<?> and F<? extends Comparable<?>> for F<X extends Comparable<X>>", "import java.util.*; import java.util.function.*; public class T { interface F<X extends Comparable<X>> {} static List<F<?>> c(List<F<? extends Comparable<?>>> l) { return l; } public static String run() { return \"x\"; } }", "x"],
    ["inference with the two as one type", "import java.util.*; import java.util.function.*; public class T { interface D {} interface D2 extends D {} interface DT<X extends D> {} static <Z> List<Z> id(List<Z> l) { return l; } static List<DT<?>> c(List<DT<? extends D>> l) { return id(l); } public static String run() { return \"\" + c(new ArrayList<>()); } }", "[]"],
    ["compareTo(DT<? extends D>) implements Comparable<DT<?>>", "import java.util.*; import java.util.function.*; public class T { interface D {} interface D2 extends D {} interface DT<X extends D> {} static class A implements Comparable<DT<?>> { public int compareTo(DT<? extends D> o) { return 0; } } public static String run() { return \"\" + new A().compareTo(null); } }", "0"],
    ["Map<N<?>, String> and Map<N<? extends Number>, String>", "import java.util.*; import java.util.function.*; public class T { interface N<X extends Number> {} static Map<N<?>, String> c(Map<N<? extends Number>, String> m) { return m; } public static String run() { return \"\" + c(new HashMap<>()); } }", "{}"],
  ];
  for (const [name, source, expected] of programs) {
    if (expected instanceof RegExp) {
      test(`rejects: ${name}`, () => { assert.throws(() => compile(source), expected); });
    } else {
      test(name, async () => { assert.equal(await runSnippet(source, "T"), expected); });
    }
  }
});

describe("Members as sets, wildcard bounds through the parameterization, and outer types (JLS 4.5, 4.8, 6.5.5.1, 8.3, 8.5)", () => {
  // Each expected value is what javac 25 and HotSpot give; a RegExp marks a program javac rejects.
  const L5 = ["package p; public class N { public class In { public int k; public In(int k) { this.k = k; } public int get() { return k; } } public In mk(int k) { return new In(k); } }"];
  const withLib: [string, string, string | RegExp][] = [
    ["the constructor of an inner class of a class file takes the enclosing object (JVMS 4.7.6)", "package q; import p.N; public class T { public static String run() { N n = new N(); N.In i = n.new In(5); return \"\" + i.get() + n.mk(3).k; } }", "53"],
    ["new In() of an inherited inner class of a class file", "package q; import p.N; public class T { static class S extends N { In m() { return new In(7); } } public static String run() { return \"\" + new S().m().get(); } }", "7"],
    ["an inner class of a class file needs an enclosing object", "package q; import p.N; public class T { public static String run() { N.In i = new N.In(5); return \"x\"; } }", /Non-static variable this cannot be referenced from a static context/],
  ];
  for (const [name, source, expected] of withLib) {
    if (expected instanceof RegExp) {
      test(`rejects: ${name}`, async () => { await withLibrary(L5, () => assert.throws(() => compileSource(source), expected)); });
    } else {
      test(name, async () => { assert.equal(await runWithLibrary(L5, source, "q/T"), expected); });
    }
  }
  const programs: [string, string, string | RegExp][] = [
    ["a field two superinterfaces of a class declare is ambiguous (JLS 8.3)", "public class T { interface I { int x = 1; } interface J { int x = 2; } static class C implements I, J {} public static String run() { return \"\" + new C().x; } }", /reference to x is ambiguous/],
    ["a private field of the class of an intersection is not its member, so its interface's is not ambiguous (JLS 4.9)", "public class T { static class A { private int x = 1; } interface I { int x = 2; } static class B extends A implements I {} static <X extends A & I> int f(X x) { return x.x; } public static String run() { return \"\" + f(new B()); } }", "2"],
    ["a static field through an intersection is referred to through the interface that has it (JLS 13.1)", "public class T { static class A { private int x = 1; } interface I { String x = new String(\"i\"); } static class B extends A implements I {} static <X extends A & I> String f(X x) { return x.x; } public static String run() { return \"\" + f(new B()); } }", "i"],
    ["a private field of a superclass is not inherited beside an interface's", "public class T { static class A { private int x = 1; } interface I { int x = 2; } static class B extends A implements I {} public static String run() { return \"\" + new B().x; } }", "2"],
    ["a private field of a superclass hides the interface field it would inherit", "public class T { static class A implements I { private int x = 1; } interface I { int x = 2; } static class B extends A {} public static String run() { return \"\" + new B().x; } }", /x has private access in A/],
    ["an interface constant through a class that implements the interface", "public class T { interface I { int x = 2; } static class B implements I {} public static String run() { B b = null; return \"\" + b.x; } }", "2"],
    ["a field inherited from one interface on two paths is not ambiguous", "public class T { interface I { int x = 1; } interface J extends I {} interface K extends I {} static class C implements J, K {} public static String run() { return \"\" + new C().x; } }", "1"],
    ["a field a superclass declares and an interface's are ambiguous", "public class T { interface I { int x = 1; } static class A implements I { int x = 2; } static class B extends A implements I {} public static String run() { return \"\" + new B().x; } }", /reference to x is ambiguous/],
    ["a member type two superinterfaces declare is ambiguous (JLS 8.5)", "public class T { interface I { class C {} } interface J { class C {} } static class X implements I, J { C c; } public static String run() { return \"x\"; } }", /reference to C is ambiguous/],
    ["a member type inherited from one interface on two paths", "public class T { interface I { class C {} } static class A implements I {} static class B extends A implements I { C c; } public static String run() { return \"\" + new B().c; } }", "null"],
    ["a private member type of a superclass is not inherited beside an interface's", "public class T { static class A { private static class C {} } interface I { class C {} } static class B extends A implements I { C c; } public static String run() { return \"\" + new B().c; } }", "null"],
    ["P<Number, ?> and P<Number, ? extends Number> are one type for P<X, Y extends X> (JLS 4.5, 5.1.10)", "import java.util.*; public class T { static class P<X, Y extends X> {} static class Q<X extends Number, Y extends List<X>> {} public static String run() { List<P<Number, ?>> a = null; List<P<Number, ? extends Number>> b = a; return \"\" + b; } }", "null"],
    ["the bound of ? reads the capture of another wildcard argument", "import java.util.*; public class T { static class P<X, Y extends X> {} static class Q<X extends Number, Y extends List<X>> {} public static String run() { List<P<? extends Number, ?>> a = null; List<P<? extends Number, ? extends Number>> b = a; return \"\" + b; } }", "null"],
    ["the bound of ? reads a type argument that is a subtype of the wildcard's bound", "import java.util.*; public class T { static class P<X, Y extends X> {} static class Q<X extends Number, Y extends List<X>> {} public static String run() { List<P<Integer, ?>> a = null; List<P<Integer, ? extends Number>> b = a; return \"\" + b; } }", "null"],
    ["a bound that mentions another type parameter, in a type argument", "import java.util.*; public class T { static class P<X, Y extends X> {} static class Q<X extends Number, Y extends List<X>> {} public static String run() { List<Q<Integer, ?>> a = null; List<Q<Integer, ? extends List<Integer>>> b = a; return \"\" + b; } }", "null"],
    ["a bound that mentions another wildcard's type parameter", "import java.util.*; public class T { static class P<X, Y extends X> {} static class Q<X extends Number, Y extends List<X>> {} public static String run() { List<Q<?, ?>> a = null; List<Q<?, ? extends List<?>>> b = a; return \"\" + b; } }", "null"],
    ["the bound of ? reads the class type argument String", "import java.util.*; public class T { static class P<X, Y extends X> {} static class Q<X extends Number, Y extends List<X>> {} public static String run() { List<P<String, ?>> a = null; List<P<String, ? extends CharSequence>> b = a; return \"\" + b; } }", "null"],
    ["a method with P<Number, ? extends Number> overrides one with P<Number, ?>", "import java.util.*; public class T { static class P<X, Y extends X> {} interface I { void m(List<P<Number, ?>> x); } static class A implements I { public void m(List<P<Number, ? extends Number>> x) {} } public static String run() { new A().m(null); return \"ok\"; } }", "ok"],
    ["an F-bounded type parameter's ? and ? extends Comparable<?>", "import java.util.*; public class T { static class R<Y extends Comparable<Y>> {} public static String run() { List<R<?>> a = null; List<R<? extends Comparable<?>>> b = a; return \"\" + b; } }", "null"],
    ["N<String>.M.In keeps the type argument of N through M (JLS 4.5)", "public class T { static class N<K> { class M { class In { K k; } } } static String f(N<String>.M.In i) { return i.k; } public static String run() { return \"\" + f(new N<String>().new M().new In()); } }", "null"],
    ["N<String>.In is not N<Integer>.In (JLS 4.3.4, 4.10.2)", "public class T { static class N<K> { class In { K k; } } public static String run() { N<String>.In a = new N<String>().new In(); N<Integer>.In b = a; return \"x\"; } }", /Type mismatch for local 'b': cannot assign T\.N<String>\.In to/],
    ["D.In of a subclass D of N<String> is N<String>.In (JLS 4.5)", "public class T { static class N<K> { class In { K k; } } static class D extends N<String> {} public static String run() { D.In a = new D().new In(); N<String>.In b = a; String s = a.k; return \"\" + s; } }", "null"],
    ["D.In of a subclass D of N<String> is not N<Integer>.In", "public class T { static class N<K> { class In { K k; } } static class D extends N<String> {} public static String run() { D.In a = new D().new In(); N<Integer>.In b = a; return \"x\"; } }", /Type mismatch for local 'b': cannot assign T\.N<String>\.In to/],
    ["new In() in a subclass of N<X> creates N<X>.In", "public class T { static class N<K> { class In { K k; } } static class D<X> extends N<X> { In mk() { return new In(); } } public static String run() { N<String>.In b = new D<String>().mk(); return \"\" + b.k; } }", "null"],
    ["an inner class of a generic class named in a static method (JLS 6.5.5.1)", "public class T { static class N<K> { class In { K k; } static void s() { In i = null; } } public static String run() { return \"ok\"; } }", /non-static class T\.N\.In cannot be referenced from a static c/],
    ["an inner class of a generic class named in a static nested class", "public class T { static class N<K> { class In { } static class S { In i; } } public static String run() { return \"ok\"; } }", /non-static class T\.N\.In cannot be referenced from a static c/],
    ["an inner class of a generic class as the type of a static field", "public class T { static class N<K> { class In { } static In f; } public static String run() { return \"ok\"; } }", /non-static class T\.N\.In cannot be referenced from a static c/],
    ["an inner class of a generic class named in a static initializer", "public class T { static class N<K> { class In { } static { In i = null; } } public static String run() { return \"ok\"; } }", /non-static class T\.N\.In cannot be referenced from a static c/],
    ["an inherited inner class named in a static method of a subclass of a parameterization", "public class T { static class N<K> { class In { } } static class D extends N<String> { static void s() { In i = null; } } public static String run() { return \"ok\"; } }", "ok"],
    ["an inner class of a generic class named in a nested interface", "public class T { static class N<K> { class In { } interface I { In f(); } } public static String run() { return \"ok\"; } }", /non-static class T\.N\.In cannot be referenced from a static c/],
    ["an inner class of a generic class named in a lambda and a local class", "public class T { static class N<K> { class In { } void m() { Runnable r = () -> { In i = null; }; class L { In j; } } } public static String run() { return \"ok\"; } }", "ok"],
    ["a type variable inferred from the outer type of an argument (JLS 18.2.3)", "import java.util.*; public class T { static class N<K> { class In { K k; } } static <A> A get(N<A>.In i) { return i.k; } public static String run() { N<String>.In i = new N<String>().new In(); String s = get(i); return \"\" + s; } }", "null"],
    ["a type variable inferred from the outer type, against the target", "import java.util.*; public class T { static class N<K> { class In { K k; } } static <A> A get(N<A>.In i) { return i.k; } public static String run() { N<String>.In i = new N<String>().new In(); Integer s = get(i); return \"\" + s; } }", /Type mismatch for local 's': cannot assign Ljava\/lang\/String/],
    ["List<N<String>.In> is not List<N<Integer>.In>", "import java.util.*; public class T { static class N<K> { class In { } } public static String run() { List<N<String>.In> a = new ArrayList<>(); List<N<Integer>.In> b = a; return \"x\"; } }", /Type mismatch for local 'b': cannot assign List<T\.N<String>\./],
    ["List<N<String>.In> is a List<? extends N<?>.In>", "import java.util.*; public class T { static class N<K> { class In { } } public static String run() { List<N<String>.In> a = new ArrayList<>(); List<? extends N<?>.In> b = a; return \"\" + b.size(); } }", "0"],
    ["a raw N.In converts to N<Integer>.In unchecked (JLS 4.8, 5.1.9)", "public class T { static class N<K> { class In { } } public static String run() { N<String>.In a = null; N.In r = a; N<Integer>.In c = r; return \"x\"; } }", "x"],
    ["N<String>.In<Integer> has both type arguments", "public class T { static class N<K> { class In<V> { K k; V v; } } public static String run() { N<String>.In<Integer> a = new N<String>().new In<>(); String s = a.k; Integer v = a.v; return s + v; } }", "nullnull"],
    ["N<Q>.In in a generic static method", "public class T { static class N<K> { class In { } static <Q> void s() { N<Q>.In i = null; } } public static String run() { return \"ok\"; } }", "ok"],
    ["a cast between N<String>.In and N<Integer>.In (JLS 5.5)", "public class T { static class N<K> { class In { } } static void s() { N<String>.In x = null; Object o = (N<Integer>.In) x; } public static String run() { return \"ok\"; } }", /Invalid cast from T\.N<String>\.In to T\.N<Integer>\.In/],
    ["N<String>.M.In is not N<Integer>.M.In", "public class T { static class N<K> { class M { class In { K k; } } } public static String run() { N<String>.M.In i = new N<String>().new M().new In(); N<Integer>.M.In j = i; return \"x\"; } }", /Type mismatch for local 'j': cannot assign T\.N<String>\.M\.In /],
    ["a method returning In through N<String> returns N<String>.In", "public class T { static class N<K> { class In { } In self() { return new In(); } } public static String run() { N<String> n = new N<>(); N<String>.In i = n.self(); N<Integer>.In j = n.self(); return \"x\"; } }", /Type mismatch for local 'j': cannot assign T\.N<String>\.In to/],
    ["a method with N<String>.In overrides one with In of N<String>", "public class T { static class N<K> { class In { } void m(In a) {} } static class S extends N<String> { void m(N<String>.In a) {} } public static String run() { new S().m(null); return \"ok\"; } }", "ok"],
    ["the return type of a static method of a generic class names its inner class", "public class T { static class N<K> { class In { } static In mk() { return null; } } public static String run() { return \"ok\"; } }", /non-static class T\.N\.In cannot be referenced from a static c/],
    ["a field of N<?>.In has the capture's type", "public class T { static class N<K> { class In { K k; } } public static String run() { N<?>.In i = new N<String>().new In(); Object o = i.k; return \"\" + o; } }", "null"],
    ["a field of N<? extends CharSequence>.In", "public class T { static class N<K> { class In { K k; } } public static String run() { N<? extends CharSequence>.In i = new N<String>().new In(); CharSequence o = i.k; return \"\" + o; } }", "null"],
    ["a field of N<?>.In is not a String", "public class T { static class N<K> { class In { K k; } } public static String run() { N<?>.In i = new N<String>().new In(); String o = i.k; return \"\" + o; } }", /Type mismatch for local 'o': cannot assign Ljava\/lang\/Object/],
    ["an array of an inner class of a generic class is a generic array (JLS 15.10.1)", "public class T { static class N<K> { class In { } void m() { Object o = new In[3]; } } public static String run() { return \"ok\"; } }", /Generic array creation/],
    ["arrays of N.In and N<?>.In are reifiable (JLS 4.7)", "public class T { static class N<K> { class In { } } static void m() { Object o = new N.In[3]; Object p = new N<?>.In[2]; } public static String run() { return \"ok\"; } }", "ok"],
    ["a conditional of N<String>.In and N<Integer>.In", "public class T { static class N<K> { class In { K k; } } public static String run(){ boolean c = true; var x = c ? new N<String>().new In() : new N<Integer>().new In(); Object k = x.k; return \"\" + k; } }", "null"],
    ["the outer type of a conditional's lub is the first operand's, as javac takes it", "public class T { static class N<K> { class In { K k; } } public static String run(){ boolean c = true; var x = c ? new N<String>().new In() : new N<Integer>().new In(); String k = x.k; return \"\" + k; } }", "null"],
    ["var of a method returning N<?>.In", "public class T { static class N<K> { class In { K k; } } static N<?>.In mk() { return new N<String>().new In(); } public static String run(){ var x = mk(); Object k = x.k; return \"\" + k; } }", "null"],
    ["for-each over List<N<String>.In>", "import java.util.*; public class T { static class N<K> { class In { K k; } } public static String run(){ List<N<String>.In> l = new ArrayList<>(); l.add(new N<String>().new In()); for (var i : l) { String s = i.k; } return \"\" + l.size(); } }", "1"],
    ["instanceof N<?>.In with a pattern", "public class T { static class N<K> { class In { K k; } } public static String run(){ Object o = new N<String>().new In(); if (o instanceof N<?>.In i) { Object k = i.k; return \"y\" + k; } return \"n\"; } }", "ynull"],
    ["instanceof N<String>.In from Object is not checked (JLS 15.20.2)", "public class T { static class N<K> { class In { K k; } } public static String run(){ Object o = new N<String>().new In(); if (o instanceof N<String>.In i) return \"y\"; return \"n\"; } }", /Ljava\/lang\/Object; cannot be safely cast to LT\$N\$In; with it/],
    ["a raw N.In assigned to N<String>.In", "public class T { static class N<K> { class In { } } public static String run(){ N.In r = new N<String>().new In(); N<String>.In s = r; return \"x\"; } }", "x"],
    ["Comparable<In> of an inner class in Collections.sort", "import java.util.*; public class T { static class N<K> { class In implements Comparable<In> { public int compareTo(In o) { return 0; } } } public static String run(){ List<N<String>.In> l = new ArrayList<>(); Collections.sort(l); return \"\" + l; } }", "[]"],
    ["inference with N<String>.In and N<Integer>.In", "public class T { static class N<K> { class In { K k; } } static <X> X pick(X a, X b) { return a; } public static String run(){ N<String>.In a = new N<String>().new In(); N<Integer>.In b = new N<Integer>().new In(); var r = pick(a, b); Object k = r.k; return \"\" + k; } }", /Cannot find symbol: field java\.lang\.Object\.k/],
    ["N<String>.In<?> reads the outer class's type argument", "public class T { static class N<K> { class In<V> { K k; V v; } } public static String run(){ N<String>.In<?> a = new N<String>().new In<Integer>(); String k = a.k; Object v = a.v; return k + v; } }", "nullnull"],
    ["an inner class extending an inherited inner class", "public class T { static class N<K> { class In { K k; } } static class S extends N<String> { class In2 extends In { String g() { return k; } } } public static String run() { S s = new S(); S.In2 i = s.new In2(); return \"\" + i.g(); } }", "null"],
    ["an inner class of a generic subclass extending the inherited inner class", "public class T { static class N<K> { class In { K get() { return null; } } } static class S<X> extends N<X> { class In2 extends In { X get() { return null; } } } public static String run() { S<String> s = new S<>(); S<String>.In2 i = s.new In2(); String r = i.get(); N<String>.In j = i; return \"\" + r + j.get(); } }", "nullnull"],
    ["an override with N<String>.In for N<Q>.In of V<String>", "public class T { static class N<K> { class In { } abstract static class V<Q> { abstract void m(N<Q>.In i); } static class W extends V<String> { void m(N<String>.In i) {} } } public static String run() { new N.W().m(null); return \"ok\"; } }", "ok"],
    ["N<Integer>.In does not override N<Q>.In of V<String> (JLS 8.4.2)", "public class T { static class N<K> { class In { } abstract static class V<Q> { abstract void m(N<Q>.In i); } static class W extends V<String> { void m(N<Integer>.In i) {} } } public static String run() { return \"ok\"; } }", /name clash: m\(In\) in W and m\(In\) in V have the same erasure,/],
    ["an anonymous class of an inner class of a generic class", "public class T { static class N<K> { class In { K k; } Object anon() { return new In() { K z = k; }; } } public static String run() { return \"\" + new N<String>().anon().getClass().getSuperclass().getSimpleName(); } }", "In"],
    ["an inner class implements Iterator<K> as N<String>.In", "import java.util.*; public class T { static class N<K> { class In implements Iterator<K> { public boolean hasNext() { return false; } public K next() { return null; } } } public static String run() { Iterator<String> it = new N<String>().new In(); return \"\" + it.hasNext(); } }", "false"],
    ["N<String>.In is not an Iterator<Integer>", "import java.util.*; public class T { static class N<K> { class In implements Iterator<K> { public boolean hasNext() { return false; } public K next() { return null; } } } public static String run() { Iterator<Integer> it = new N<String>().new In(); return \"\" + it.hasNext(); } }", /Type mismatch for local 'it': cannot assign LT\$N\$In; to Ljav/],
    ["new In() in a subclass of N<String> is N<String>.In", "public class T { static class N<K> { class In { } } static class D extends N<String> { void m() { In i = new In(); N<String>.In j = i; } } public static String run() { new D().m(); return \"ok\"; } }", "ok"],
    ["new In() in a subclass of N<String> is not N<Integer>.In", "public class T { static class N<K> { class In { } } static class D extends N<String> { void m() { In i = new In(); N<Integer>.In j = i; } } public static String run() { return \"ok\"; } }", /Type mismatch for local 'j': cannot assign T\.N<String>\.In to/],
    ["a generic method's type variable through List<N<A>.In>", "import java.util.*; public class T { static class N<K> { class In { K k; } } static <A> List<A> ks(List<N<A>.In> l) { List<A> r = new ArrayList<>(); for (N<A>.In i : l) r.add(i.k); return r; } public static String run() { List<N<String>.In> l = new ArrayList<>(); l.add(new N<String>().new In()); List<String> s = ks(l); return \"\" + s; } }", "[null]"],
    ["an anonymous class of an inner class reads the outer class's type variable", "public class T { static class N<K> { class In { K k; } void m() { Object o = new In() { K g() { return k; } }; } } public static String run() { return \"ok\"; } }", "ok"],
    ["an anonymous class of an inherited inner class in a subclass of a parameterization", "public class T { static class N<K> { class In { K k; } } static class D extends N<String> { Object m() { return new In() { String g() { return k; } }; } } public static String run() { new D().m(); return \"ok\"; } }", "ok"],
    ["In::new in a generic class creates N<K>.In", "import java.util.function.*; public class T { static class N<K> { class In { K k; In() {} } Supplier<In> sup() { return In::new; } } public static String run() { N<String>.In i = new N<String>().sup().get(); return \"\" + i.k; } }", "null"],
  ];
  for (const [name, source, expected] of programs) {
    if (expected instanceof RegExp) {
      test(`rejects: ${name}`, () => { assert.throws(() => compile(source), expected); });
    } else {
      test(name, async () => { assert.equal(await runSnippet(source, "T"), expected); });
    }
  }
});

describe("Type variables of class file signatures in scope, and wildcard bounds in inference (JLS 6.3, 18.2.3, 18.2.4)", () => {
  // What parseClassMeta reads from the class files javac 25 writes for
  // package p;
  // import java.util.function.*;
  // public class N<K> {
  //     public K k;
  //     public N(K k) { this.k = k; }
  //     public class In implements Supplier<K> { public K get() { return k; } }
  //     public class G<X extends K> { public X x; public G(X x) { this.x = x; } public K up() { return x; } }
  //     public class Sh<K> implements Supplier<K> { K mine; public Sh(K m) { mine = m; } public K get() { return mine; } }
  //     public class M<V> { public class Deep implements Function<V, K> { public K apply(V v) { return k; } } }
  //     public static <T> T first(Supplier<T> s) { return s.get(); }
  // }
  const metas = [
    {"name":"p/N","accessFlags":33,"superClass":"java/lang/Object","interfaces":[],"fields":[{"name":"k","descriptor":"Ljava/lang/Object;","accessFlags":1,"signature":"TK;"}],"methods":[{"name":"<init>","descriptor":"(Ljava/lang/Object;)V","accessFlags":1,"signature":"(TK;)V"},{"name":"first","descriptor":"(Ljava/util/function/Supplier;)Ljava/lang/Object;","accessFlags":9,"signature":"<T:Ljava/lang/Object;>(Ljava/util/function/Supplier<TT;>;)TT;"}],"signature":"<K:Ljava/lang/Object;>Ljava/lang/Object;","memberTypes":new Map([["In","p/N$In"],["G","p/N$G"],["Sh","p/N$Sh"],["M","p/N$M"]])},
    {"name":"p/N$In","accessFlags":1,"superClass":"java/lang/Object","interfaces":["java/util/function/Supplier"],"fields":[{"name":"this$0","descriptor":"Lp/N;","accessFlags":4112}],"methods":[{"name":"<init>","descriptor":"(Lp/N;)V","accessFlags":1},{"name":"get","descriptor":"()Ljava/lang/Object;","accessFlags":1,"signature":"()TK;"}],"signature":"Ljava/lang/Object;Ljava/util/function/Supplier<TK;>;","outer":"p/N","declaredIn":"p/N"},
    {"name":"p/N$G","accessFlags":1,"superClass":"java/lang/Object","interfaces":[],"fields":[{"name":"x","descriptor":"Ljava/lang/Object;","accessFlags":1,"signature":"TX;"}],"methods":[{"name":"<init>","descriptor":"(Lp/N;Ljava/lang/Object;)V","accessFlags":1,"signature":"(TX;)V"},{"name":"up","descriptor":"()Ljava/lang/Object;","accessFlags":1,"signature":"()TK;"}],"signature":"<X:TK;>Ljava/lang/Object;","outer":"p/N","declaredIn":"p/N"},
    {"name":"p/N$Sh","accessFlags":1,"superClass":"java/lang/Object","interfaces":["java/util/function/Supplier"],"fields":[{"name":"mine","descriptor":"Ljava/lang/Object;","accessFlags":0,"signature":"TK;"}],"methods":[{"name":"<init>","descriptor":"(Lp/N;Ljava/lang/Object;)V","accessFlags":1,"signature":"(TK;)V"},{"name":"get","descriptor":"()Ljava/lang/Object;","accessFlags":1,"signature":"()TK;"}],"signature":"<K:Ljava/lang/Object;>Ljava/lang/Object;Ljava/util/function/Supplier<TK;>;","outer":"p/N","declaredIn":"p/N"},
    {"name":"p/N$M","accessFlags":1,"superClass":"java/lang/Object","interfaces":[],"fields":[{"name":"this$0","descriptor":"Lp/N;","accessFlags":4112}],"methods":[{"name":"<init>","descriptor":"(Lp/N;)V","accessFlags":1}],"signature":"<V:Ljava/lang/Object;>Ljava/lang/Object;","outer":"p/N","declaredIn":"p/N","memberTypes":new Map([["Deep","p/N$M$Deep"]])},
    {"name":"p/N$M$Deep","accessFlags":1,"superClass":"java/lang/Object","interfaces":["java/util/function/Function"],"fields":[{"name":"this$1","descriptor":"Lp/N$M;","accessFlags":4112}],"methods":[{"name":"<init>","descriptor":"(Lp/N$M;)V","accessFlags":1},{"name":"apply","descriptor":"(Ljava/lang/Object;)Ljava/lang/Object;","accessFlags":1,"signature":"(TV;)TK;"}],"signature":"Ljava/lang/Object;Ljava/util/function/Function<TV;TK;>;","outer":"p/N$M","declaredIn":"p/N$M"},
  ] as ReturnType<typeof parseClassMeta>[];
  test("an inner class of a class file read while another class of its outer class's name was known reads its signatures again once that class is gone", () => {
    const restore = addKnownClasses(buildMethodRegistry(metas), buildClassInfo(metas), metas.map(m => m.name));
    try {
      // While p.N declares X, not K, N.In's get() of type K does not parse.
      const otherN = addKnownClasses({}, buildClassInfo([{ ...metas[0], signature: "<X:Ljava/lang/Object;>Ljava/lang/Object;" }]), []);
      try {
        compileSource(`import p.N; public class T { public static String run() { N<String> n = new N<>("ok"); Object o = n.new In().get(); return "" + o; } }`);
      } finally { otherN(); }
      compileSource(`import p.N; public class T { public static String run() { N<String> n = new N<>("ok"); String s = n.new In().get(); return s; } }`);
    } finally { restore(); }
  });
  // Each expected value is what javac 25 gives (it compiles each program against those class files); a RegExp marks a program it rejects.
  const signatures: [string, string, RegExp | undefined][] = [
    ["an inner class of a class file implements Supplier<K> of its outer class's K (JVMS 4.7.9.1)", "import p.N; import java.util.function.Supplier; public class T { public static String run() { N<String> n = new N<>(\"ok\"); Supplier<String> s = n.new In(); return s.get(); } }", undefined],
    ["Supplier<K> of an inner class of a class file in inference", "import p.N; public class T { public static String run() { N<String> n = new N<>(\"ok\"); String s = N.first(n.new In()); return s; } }", undefined],
    ["a type parameter of an inner class of a class file bounded by the outer class's K", "import p.N; public class T { public static String run() { N<CharSequence> n = new N<>(\"ok\"); N<CharSequence>.G<String> g = n.new G<>(\"x\"); CharSequence c = g.up(); String s = g.x; return s + c; } }", undefined],
    ["an inner class of an inner class of a class file implements Function<V, K> of both outer classes", "import p.N; import java.util.function.Function; public class T { public static String run() { N<String> n = new N<>(\"ok\"); N<String>.M<Integer> m = n.new M<>(); Function<Integer, String> f = m.new Deep(); return f.apply(3); } }", undefined],
    ["an inner class's own K shadows the outer class's (JLS 6.4.1)", "import p.N; import java.util.function.Supplier; public class T { public static String run() { N<String> n = new N<>(\"ok\"); Supplier<Integer> s = n.new Sh<>(7); return \"\" + s.get(); } }", undefined],
    ["an anonymous class of N<String>.In of a class file is a Supplier<String>", "import p.N; import java.util.function.Supplier; public class T { public static String run() { N<String> n = new N<>(\"ok\"); Supplier<String> s = n.new In() { public String get() { return super.get() + \"!\"; } }; return s.get(); } }", undefined],
    ["the anonymous class of N<String>.In of a class file gets String", "import p.N; public class T { public static String run() { N<String> n = new N<>(\"ok\"); Integer i = n.new In() { }.get(); return \"\" + i; } }", /Type mismatch for local 'i'/],
    ["N<String>.In of a class file is no Supplier<Integer>", "import p.N; import java.util.function.Supplier; public class T { public static String run() { N<String> n = new N<>(\"ok\"); Supplier<Integer> s = n.new In(); return \"\" + s.get(); } }", /Type mismatch for local 's'/],
    ["Integer is not within the bound K = CharSequence of a class file's inner class", "import p.N; public class T { public static String run() { N<CharSequence> n = new N<>(\"ok\"); N<CharSequence>.G<Integer> g = n.new G<>(1); return \"\" + g; } }", /type argument Integer is not within bounds of type-variable X/],
  ];
  for (const [name, source, rejected] of signatures) {
    test(rejected ? `rejects: ${name}` : name, () => {
      const restore = addKnownClasses(buildMethodRegistry(metas), buildClassInfo(metas), metas.map(m => m.name));
      try {
        if (rejected) assert.throws(() => compileSource(source), rejected);
        else compileSource(source);
      } finally { restore(); }
    });
  }
  // Each expected value is what javac 25 and HotSpot give; a RegExp marks a program javac rejects.
  const programs: [string, string, string | RegExp][] = [
    ["? of P<Integer, ?> is ? extends Number for P<X, Y extends X> when inference equates it (JLS 18.2.4)", "import java.util.List; public class T { static class P<X, Y extends X> {} static <A extends Number> A f(List<P<A, ? extends Number>> l) { return null; } public static String run() { List<P<Integer, ?>> x = null; Integer i = f(x); return \"\" + i; } }", "null"],
    ["? of P<String, ?> is ? extends Number for P<X, Y extends Number> when inference equates it", "import java.util.List; public class T { static class P<X, Y extends Number> {} static <A> A f(List<P<A, ? extends Number>> l) { return null; } public static String run() { List<P<String, ?>> x = null; String i = f(x); return \"\" + i; } }", "null"],
    ["? super Integer of P<String, ? super Integer> is itself in inference", "import java.util.List; public class T { static class P<X, Y extends Number> {} static <A> A f(List<P<A, ? super Integer>> l) { return null; } public static String run() { List<P<String, ? super Integer>> x = null; String i = f(x); return \"\" + i; } }", "null"],
    ["the bound of ? in a parameter type reads the method's type parameter, not its inference variable", "import java.util.List; public class T { static class P<X, Y extends X> {} static <A> A f(List<P<A, ?>> l) { return null; } public static String run() { List<P<Integer, ? extends Integer>> x = null; Integer i = f(x); return \"\" + i; } }", /Cannot find symbol: method T.f/],
    ["? extends Number is not ? of P<A, ?> for P<X, Y extends X> in inference", "import java.util.List; public class T { static class P<X, Y extends X> {} static <A> A f(List<P<A, ?>> l) { return null; } public static String run() { List<P<Integer, ? extends Number>> x = null; Integer i = f(x); return \"\" + i; } }", /Cannot find symbol: method T.f/],
    ["? extends A of a parameter type is not ? of P<Number, ?>", "import java.util.List; public class T { static class P<X, Y extends X> {} static <A> A g(List<P<A, ? extends A>> l) { return null; } public static String run() { List<P<Number, ?>> x = null; Number a = g(x); return \"\" + a; } }", /Cannot find symbol: method T.g/],
    ["? = ? extends A gives A the bound Object, as javac's isSameType of wildcards takes ? (JLS 18.2.4)", "import java.util.List; public class T { static class P<Y> {} static <A> A f(List<P<? extends A>> l) { return null; } public static String run() { List<P<?>> x = null; Object n = f(x); return \"\" + n; } }", "null"],
    ["? = ? extends A gives A = Object, not ? of P<?>'s bound Number", "import java.util.List; public class T { static class P<Y extends Number> {} static <A extends Number> A f(List<P<? extends A>> l) { return null; } public static String run() { List<P<?>> x = null; Number n = f(x); return \"\" + n; } }", /Cannot find symbol: method T.f/],
    ["the lub of P<Number, ?> and P<Number, ? extends Integer> contains both (JLS 4.10.4)", "public class T { static class P<X, Y extends X> {} public static String run() { P<Number, ?> a = null; P<Number, ? extends Integer> b = null; P<Number, ? extends Number> c = true ? a : b; return \"ok\"; } }", "ok"],
  ];
  for (const [name, source, expected] of programs) {
    if (expected instanceof RegExp) {
      test(`rejects: ${name}`, () => { assert.throws(() => compile(source), expected); });
    } else {
      test(name, async () => { assert.equal(await runSnippet(source, "T"), expected); });
    }
  }
});

describe("Anonymous classes of qualified class instance creations (JLS 15.9.1, 15.9.5)", () => {
  // Each expected value is what javac 25 and HotSpot give; a RegExp marks a program javac rejects.
  test("an anonymous class of an inner class of a class file", async () => {
    assert.equal(await runWithLibrary(["package p; public class N { public class In { public int k; public In(int k) { this.k = k; } public int get() { return k; } } public In mk(int k) { return new In(k); } }"], "package q; import p.N; public class T { public static String run() { N n = new N(); N.In i = n.new In(5) { public int get() { return k + 1; } }; return \"\" + i.get(); } }", "q/T"), "6");
  });
  const programs: [string, string, string | RegExp][] = [
    ["o.new In() {...} extends the member class In of the type of o (JLS 15.9.1, 15.9.5)", "public class T { static class N<K> { K k; N(K k) { this.k = k; } class In { K kv = k; K g() { return kv; } In() {} In(int x) {} } class G<V> { V v; } } public static String run() { String loc = \"L\"; N<String> n = new N<>(\"a\"); N<String>.In i = n.new In() { String g() { return loc + kv; } }; return i.g(); } }", "La"],
    ["an anonymous class of a qualified creation in an instance method reads this class's fields", "public class T { static class N<K> { K k; N(K k) { this.k = k; } class In { K kv = k; K g() { return kv; } In() {} In(int x) {} } class G<V> { V v; } } String tag = \"t\"; String m() { N<String> n = new N<>(\"a\"); N<String>.In i = n.new In() { K2 x; String g() { return tag + kv; } }; return i.g(); } static class K2 {} public static String run() { return new T().m(); } }", "ta"],
    ["the qualifier of an anonymous class is any expression", "public class T { static class N<K> { K k; N(K k) { this.k = k; } class In { K kv = k; K g() { return kv; } In() {} In(int x) {} } class G<V> { V v; } } static N<String> mk() { return new N<>(\"m\"); } public static String run() { return mk().new In() { String g() { return kv + kv; } }.g(); } }", "mm"],
    ["the qualifier of an anonymous class is an implicitly typed lambda parameter", "import java.util.*; public class T { static class N<K> { K k; N(K k) { this.k = k; } class In { K kv = k; K g() { return kv; } In() {} In(int x) {} } class G<V> { V v; } } public static String run() { List<N<String>> l = List.of(new N<>(\"x\"), new N<>(\"y\")); StringBuilder sb = new StringBuilder(); l.forEach(n -> sb.append(n.new In() { String g() { return kv.toUpperCase(); } }.g())); return sb.toString(); } }", "XY"],
    ["a null qualifier of an anonymous class throws NullPointerException (JLS 15.9.4)", "public class T { static class N<K> { K k; N(K k) { this.k = k; } class In { K kv = k; K g() { return kv; } In() {} In(int x) {} } class G<V> { V v; } } public static String run() { N<String> n = null; try { Object o = n.new In() {}; return \"no\"; } catch (NullPointerException e) { return \"npe\"; } } }", "npe"],
    ["an anonymous class passes its arguments to the inner class's constructor (JLS 15.9.5.1)", "public class T { static class N<K> { K k; N(K k) { this.k = k; } class In { K kv = k; K g() { return kv; } In() {} In(int x) {} } class G<V> { V v; } } public static String run() { N<String> n = new N<>(\"c\"); return n.new In(5) { String g() { return \"5\" + kv; } }.g(); } }", "5c"],
    ["an anonymous class of a qualified creation in a local class captures a local variable", "public class T { static class N<K> { K k; N(K k) { this.k = k; } class In { K kv = k; K g() { return kv; } In() {} In(int x) {} } class G<V> { V v; } } public static String run() { String loc = \"q\"; N<String> n = new N<>(\"c\"); class L { String f() { return n.new In() { String g() { return loc + kv; } }.g(); } } return new L().f(); } }", "qc"],
    ["an anonymous class of a qualified creation in a lambda body captures a local variable", "import java.util.function.*; public class T { static class N<K> { K k; N(K k) { this.k = k; } class In { K kv = k; K g() { return kv; } In() {} In(int x) {} } class G<V> { V v; } } public static String run() { String loc = \"z\"; N<String> n = new N<>(\"c\"); Supplier<String> s = () -> n.new In() { String g() { return loc + kv; } }.g(); return s.get(); } }", "zc"],
    ["the qualifier of an anonymous class is a subclass D of N<String>", "public class T { static class N<K> { K k; N(K k) { this.k = k; } class In { K kv = k; K g() { return kv; } In() {} In(int x) {} } class G<V> { V v; } } static class D extends N<String> { D() { super(\"d\"); } } public static String run() { D d = new D(); N<String>.In i = d.new In() { String g() { return kv + \"D\"; } }; return i.g(); } }", "dD"],
    ["the qualifier of an anonymous class has a type variable's type", "public class T { static class N<K> { K k; N(K k) { this.k = k; } class In { K kv = k; K g() { return kv; } In() {} In(int x) {} } class G<V> { V v; } } static <X extends N<String>> String f(X x) { return x.new In() { String g() { return kv + \"X\"; } }.g(); } public static String run() { return f(new N<>(\"v\")); } }", "vX"],
    ["an anonymous class of a qualified creation in a field initializer", "public class T { static class N<K> { K k; N(K k) { this.k = k; } class In { K kv = k; K g() { return kv; } In() {} In(int x) {} } class G<V> { V v; } } N<String> n = new N<>(\"f\"); Object o = n.new In() { public String toString() { return \"F\" + kv; } }; public static String run() { return new T().o.toString(); } }", "Ff"],
    ["var takes the type of an anonymous class of a qualified creation, with its own members", "public class T { static class N<K> { K k; N(K k) { this.k = k; } class In { K kv = k; K g() { return kv; } In() {} In(int x) {} } class G<V> { V v; } } public static String run() { N<String> n = new N<>(\"c\"); var o = n.new In() { int extra = 3; }; return \"\" + o.extra + o.g(); } }", "3c"],
    ["an anonymous class of a private inner class", "public class T { static class N { private class In { int v = 6; } } public static String run() { N n = new N(); return \"\" + n.new In() { int w() { return v; } }.w(); } }", "6"],
    ["an anonymous class of a qualified creation in a constructor's prologue", "public class T { static class N<K> { K k; N(K k) { this.k = k; } class In { K kv = k; K g() { return kv; } In() {} In(int x) {} } class G<V> { V v; } } final String s; T() { this(new N<>(\"p\").new In() { public String toString() { return \"P\" + kv; } }.toString()); } T(String s) { this.s = s; } public static String run() { return new T().s; } }", "Pp"],
    ["a field the inner class declares hides a local variable in the anonymous class's body (JLS 6.4.1)", "public class T { static class N { int k = 4; class In { int k = 9; } } public static String run() { int k = 1; N n = new N(); Object o = n.new In() { public String toString() { return \"\" + k; } }; return o.toString(); } }", "9"],
    ["a member class of the inner class is in scope in the anonymous class's body", "public class T { static class N { class In { class Deep {} } } public static String run() { N n = new N(); N.In i = n.new In() { Deep d() { return new Deep(); } }; return \"\" + (i != null); } }", "true"],
    ["a field of the outer class is not a member of the anonymous class of its inner class", "public class T { static class N<K> { K k; class In { K g() { return k; } } } public static String run() { N<String> n = new N<>(); n.k = \"v\"; N<String>.In i = n.new In() { String g() { return k.toUpperCase(); } }; return i.g(); } }", /Cannot find symbol: variable k/],
    ["a local variable declared after the creation is not in scope in the anonymous class's body (JLS 6.3)", "public class T { static class N<K> { K k; N(K k) { this.k = k; } class In { K kv = k; K g() { return kv; } In() {} In(int x) {} } class G<V> { V v; } } public static String run() { N<String> n = new N<>(\"c\"); Object o = n.new In() { int h() { return y; } }; int y = 2; return \"x\"; } }", /Cannot find symbol: variable y/],
    ["a local class declared after the creation is not in scope in the anonymous class's body", "public class T { static class N<K> { K k; N(K k) { this.k = k; } class In { K kv = k; K g() { return kv; } In() {} In(int x) {} } class G<V> { V v; } } public static String run() { N<String> n = new N<>(\"c\"); Object o = n.new In() { L h() { return null; } }; class L {} return \"x\"; } }", /Cannot find symbol: class L/],
    ["a field of the outer class does not hide a local variable, which must be effectively final", "public class T { static class N { int k = 7; class In {} } public static String run() { int k = 1; k++; N n = new N(); return n.new In() { public String toString() { return \"\" + k; } }.toString(); } }", /Local variable k referenced from an inner class must be final or effectively final/],
    ["a local variable the anonymous class of a qualified creation reads must be effectively final", "public class T { static class N { class In {} } public static String run() { int j = 1; j++; N n = new N(); return n.new In() { public String toString() { return \"\" + j; } }.toString(); } }", /Local variable j referenced from an inner class must be final or effectively final/],
    ["a local variable the anonymous class of a qualified creation reads must be definitely assigned (JLS 16)", "public class T { static class N { class In {} } public static String run() { int j; N n = new N(); return n.new In() { public String toString() { return \"\" + j; } }.toString(); } }", /Variable j might not have been initialized/],
    ["a qualified creation of a static member class with a body", "public class T { static class N { static class In {} } public static String run() { N n = new N(); return n.new In() {}.toString(); } }", /Qualified new of static class/],
    ["the anonymous class of N<?>'s inner class extends a type that cannot be written (JLS 15.9.5)", "public class T { static class N<K> { K k; N(K k) { this.k = k; } class In { K kv = k; K g() { return kv; } In() {} In(int x) {} } class G<V> { V v; } } public static String run() { N<?> n = new N<>(\"w\"); Object o = n.new In() { Object h() { return kv; } }; return \"\" + o.getClass().getSuperclass().getSimpleName(); } }", /enclosing class type: .* is non-denotable/],
    ["the anonymous class of N<String>.In is not N<Integer>.In", "public class T { static class N<K> { K k; N(K k) { this.k = k; } class In { K kv = k; K g() { return kv; } In() {} In(int x) {} } class G<V> { V v; } } public static String run() { N<String> n = new N<>(\"c\"); N<Integer>.In i = n.new In() {}; return \"x\"; } }", /Type mismatch for local 'i'/],
  ];
  for (const [name, source, expected] of programs) {
    if (expected instanceof RegExp) {
      test(`rejects: ${name}`, () => { assert.throws(() => compile(source), expected); });
    } else {
      test(name, async () => { assert.equal(await runSnippet(source, "T"), expected); });
    }
  }
});

describe("Enclosing instances, lexically and as an object holds them (JLS 8.1.3, 8.8.7.1, 15.8.4, 15.9.2)", () => {
  // Each expected value is what javac 25 and HotSpot give; a RegExp marks a program javac rejects.
  const programs: [string, string, string | RegExp][] = [
    ["a lambda body in a constructor's prologue reads a field of an enclosing instance (JLS 8.8.7.1, 15.8.4)", "import java.util.function.*; public class T { int ov = 8; class I { int y; I() { IntSupplier s = () -> ov; super(); y = s.getAsInt(); } } public static String run() { return \"\" + new T().new I().y; } }", "8"],
    ["a lambda body in a constructor's prologue takes the enclosing instance before the variables it captures", "import java.util.function.*; public class T { int ov = 8; class I { int y; I(int v) { int w = v + 1; IntBinaryOperator s = (p, q) -> ov + w * 10 + p * 100 + q * 1000; super(); y = s.applyAsInt(2, 3); } } public static String run() { return \"\" + new T().new I(4).y; } }", "3258"],
    ["a lambda body in a lambda body of a constructor's prologue reaches the enclosing instances", "import java.util.function.*; public class T { int ov = 3; class A { int av = 4; class B { int y; B() { Supplier<IntSupplier> s = () -> () -> ov * 10 + av; super(); y = s.get().getAsInt(); } } } public static String run() { return \"\" + new T().new A().new B().y; } }", "34"],
    ["a lambda body in an argument of this(...) reads a field of an enclosing instance", "import java.util.function.*; public class T { int ov = 7; class I { int y; I(int v) { y = v; } I() { this(((IntSupplier) () -> ov).getAsInt()); } } public static String run() { return \"\" + new T().new I().y; } }", "7"],
    ["an anonymous class in a constructor's prologue calls a method of an enclosing instance", "import java.util.function.*; public class T { int k() { return 4; } class I { int y; I() { IntSupplier t = new IntSupplier() { public int getAsInt() { return k(); } }; super(); y = t.getAsInt(); } } public static String run() { return \"\" + new T().new I().y; } }", "4"],
    ["an anonymous class created in a lambda body of a constructor's prologue reads T.this", "import java.util.function.*; public class T { int ov = 8; class I { int y; I() { Supplier<IntSupplier> s = () -> new IntSupplier() { public int getAsInt() { return T.this.ov * 2; } }; super(); y = s.get().getAsInt(); } } public static String run() { return \"\" + new T().new I().y; } }", "16"],
    ["a local class of a constructor's prologue, created after super(), reads a field of an enclosing instance", "public class T { int ov = 6; class I { int y; I() { class L { int g() { return ov; } } super(); y = new L().g(); } } public static String run() { return \"\" + new T().new I().y; } }", "6"],
    ["an anonymous class in a constructor's prologue extends a local class of the prologue", "public class T { int ov = 2; class I { int y; I() { class L { int g() { return ov; } } L l = new L() { int g() { return super.g() + 10; } }; super(); y = l.g(); } } public static String run() { return \"\" + new T().new I().y; } }", "12"],
    ["T.this in an inner class that extends T is the enclosing instance, not this (JLS 15.8.4)", "public class T { class I extends T { boolean same() { return T.this == this; } } public static String run() { return \"\" + new T().new I().same(); } }", "false"],
    ["a field an inner class inherits from T and the same field of T.this are two fields", "public class T { int x = 5; class I extends T { I() { x = 9; } int g() { return x + T.this.x * 10; } } public static String run() { return \"\" + new T().new I().g(); } }", "59"],
    ["this(...) of an inner class that extends T passes on the enclosing instance its constructor took", "public class T { int x = 1; class I extends T { int y; I() { this(2); } I(int v) { y = v + T.this.x * 10; } } public static String run() { T t = new T(); t.x = 4; return \"\" + t.new I().y; } }", "42"],
    ["a local class created in an anonymous subclass of T takes T.this, not the anonymous object (JLS 15.9.2)", "public class T { int id; T(int id) { this.id = id; } int m() { class L { int g() { return id; } } return new T(7) { int h() { return new L().g(); } }.h(); } public static String run() { return \"\" + new T(3).m(); } }", "3"],
    ["an inner class created in an inner class that has it as a member by inheritance takes this (JLS 15.9.2)", "public class T { int id; T(int id) { this.id = id; } class N { int g() { return id; } } class I extends T { I() { super(9); } int h() { return new N().g(); } } public static String run() { return \"\" + new T(3).new I().h(); } }", "9"],
    ["a lambda body in a constructor's prologue reads a field of the object being constructed", "import java.util.function.*; public class T { class I { int k = 1; I() { IntSupplier s = () -> k; super(); } } }", /Cannot reference k before supertype constructor has been called/],
    ["an anonymous class in a constructor's prologue reads a field of the object being constructed", "import java.util.function.*; public class T { class I { int k = 1; I() { IntSupplier t = new IntSupplier() { public int getAsInt() { return k; } }; super(); } } }", /Cannot reference k before supertype constructor has been called/],
    ["a local class in a constructor's prologue names I.this of the class being constructed", "public class T { class I { int k; I() { class L { int g() { return I.this.k; } } super(); } } }", /Cannot reference this before supertype constructor has been called/],
    ["a local class in a constructor's prologue creates an inner class of the class being constructed", "public class T<E> { class N { E e; } T(E e) { class L { N n = new N(); } super(); } }", /Cannot reference this before supertype constructor has been called/],
    ["a lambda body in a constructor's prologue of a static class reads a field of the class around it", "import java.util.function.*; public class T { int ov; static class I { I() { IntSupplier s = () -> ov; super(); } } }", /Non-static variable 'ov' cannot be referenced from a static context/],
    ["U.super in a lambda body of a constructor's prologue of an inner class of U, which U's early construction context alone restricts (JLS 15.12.3)", "import java.util.function.*; public class T { static class S { int x = 7; int f() { return 5; } } static class U extends S { class I { int y; I() { IntSupplier s = () -> U.super.x * 100 + U.super.f() * 10; IntSupplier r = U.super::f; super(); y = s.getAsInt() + r.getAsInt(); } } } public static String run() { return \"\" + new U().new I().y; } }", "755"],
    ["T.this.x is assigned in the prologue of T (JLS 15.8.4)", "public class T { int x; T(int v) { T.this.x = v; super(); } public static String run() { return \"\" + new T(4).x; } }", "4"],
    ["a lambda body in the prologue of a local class declared in a prologue reaches the enclosing instance beyond both", "import java.util.function.*; public class T { int ov = 5; class I { int y; I() { class L { int z; L() { IntSupplier s = () -> ov + 1; super(); z = s.getAsInt(); } } int q = new L().z; super(); y = q; } } public static String run() { return \"\" + new T().new I().y; } }", "6"],
    ["a lambda body in a constructor's prologue captures a parameter named this$0 besides the enclosing instance", "import java.util.function.*; public class T { int ov = 2; class I { int y; I(int this$0) { IntSupplier s = () -> ov * 10 + this$0; super(); y = s.getAsInt(); } } public static String run() { return \"\" + new T().new I(3).y; } }", "23"],
    ["an anonymous class of a qualified creation in a lambda body of a constructor's prologue tells its two enclosing instances apart", "import java.util.function.*; public class T { int v; T(int v) { this.v = v; } class N { int v() { return v; } } class I { int y; I(T other) { IntSupplier s = () -> other.new N() { int v() { return super.v() * 10 + T.this.v; } }.v(); super(); y = s.getAsInt(); } } public static String run() { return \"\" + new T(3).new I(new T(7)).y; } }", "73"],
    ["a lambda body in a constructor's prologue assigns a field of the object being constructed (JLS 6.5.6.1)", "public class T { int x; T() { Runnable r = () -> { x = 1; }; super(); } }", /Cannot reference x before supertype constructor has been called/],
    ["a lambda body in a constructor's prologue assigns this.x (JLS 15.8.3)", "public class T { int x; T() { Runnable r = () -> { this.x = 1; }; super(); } }", /Cannot reference this before supertype constructor has been called/],
    ["super.x in a lambda body of a constructor's prologue (JLS 15.11.2)", "public class T { static class S { int x = 7; } static class U extends S { U() { java.util.function.IntSupplier s = () -> super.x; super(); } } }", /Cannot reference super before supertype constructor has been called/],
    ["a static method of a local class declared in a constructor's prologue creates it (JLS 15.9.2)", "public class T { T() { class L { static L create() { return new L(); } } super(); } }", /local class L cannot be instantiated from a static context/],
    ["a static method of a local class declared in a constructor's prologue refers to its constructor (JLS 15.13.1)", "import java.util.function.*; public class T { T() { class L { static Supplier<L> create() { return L::new; } } super(); } }", /local class L cannot be instantiated from a static context/],
    ["a local class of a static method is created in another static method (JLS 15.9.2)", "public class T { static void m() { class L {} class M { static L mk() { return new L(); } } } }", /local class L cannot be instantiated from a static context/],
    ["an anonymous subclass of a local class of a static method is created in another static method (JLS 15.9.2)", "public class T { static void m() { class L {} class M { static Object mk() { return new L() {}; } } } }", /local class L cannot be instantiated from a static context/],
    ["a local record creates an inner local class of the method around it (JLS 15.9.2)", "public class T { void m() { class L {} record R() { L mk() { return new L(); } } } }", /No enclosing instance of type T is in scope/],
    ["S.this where S is a superclass that does not enclose the class (JLS 15.8.4)", "public class T { static class S {} static class U extends S { Object f() { return S.this; } } }", /Not an enclosing class: T\$S/],
  ];
  for (const [name, source, expected] of programs) {
    if (expected instanceof RegExp) {
      test(`rejects: ${name}`, () => { assert.throws(() => compile(source), expected); });
    } else {
      test(name, async () => { assert.equal(await runSnippet(source, "T"), expected); });
    }
  }
});

describe("Type declarations at top level, as members and in blocks (JLS 7.6, 8.1.3, 8.5, 8.9, 8.10, 9.5, 9.6, 13.1, 14.3)", () => {
  // Each program compiles to the classes javac 25 writes for it, which load through the HotSpot verifier (see "Class files").
  const classes: [string, string, string[]][] = [
    ["a member record and a member enum (#100)", "public class T { record P(String name, int x) {} enum Level { LOW, HIGH } public static String run() { return new P(\"a\", 1).name(); } }", ["T", "T$Level", "T$P"]],
    ["member types of one simple name in different classes", "public class T { static class A { record R(int x) {} } static class B { enum R { K } } }", ["T", "T$A", "T$A$R", "T$B", "T$B$R"]],
    ["a member record and enum of a record, and member types of an interface", "public class T { record O(int a) { record I(int b) {} enum K { P } } interface I { record R(int x) {} enum E { X } class C {} interface J {} } }", ["T", "T$I", "T$I$C", "T$I$E", "T$I$J", "T$I$R", "T$O", "T$O$I", "T$O$K"]],
    ["local classes of one name in blocks that do not enclose each other", "public class T { void f() { { class A {} } { class A {} } } }", ["T", "T$1A", "T$2A"]],
    ["a local class, which is inner, names the type variable of its static method", "public class T { static <X> X f(X v) { class L { X get() { return v; } } return new L().get(); } }", ["T", "T$1L"]],
  ];
  for (const [name, source, expected] of classes) {
    test(name, () => { assert.deepEqual(classFilesOf(compile(source)).map(readClassName).sort(), expected); });
  }

  // A local or anonymous class takes the lowest number no class of the unit has, declared before or after it, as javac numbers it.
  const binaryNames: [string, string, string[]][] = [
    ["a top-level class after", "public class T { void f() { class A {} Object o = new Object() {}; } }\nclass T$1A {}\nclass T$1 {}", ["T$2A", "T$2"]],
    ["a top-level class before", "class T$1A {}\nclass T$1 {}\npublic class T { void f() { class A {} Object o = new Object() {}; } }", ["T$2A", "T$2"]],
  ];
  for (const [name, source, expected] of binaryNames) {
    test(`local and anonymous classes are named apart from ${name}`, () => {
      const t = parseAll(lex(source)).find(d => d.simpleName === "T")!;
      assert.deepEqual(t.nestedClasses.map(d => d.name), expected);
    });
  }

  // Each program javac 25 rejects.
  const rejected: [string, string, RegExp][] = [
    ["a local record names the type variable of its method", "public class T { static <X> void f(X v) { record L(X x) {} } }", /non-static type variable X cannot be referenced from a static context/],
    ["a member record names the type variable of its class", "public class T<X> { record R(X x) {} }", /non-static type variable X cannot be referenced from a static context/],
    ["a member enum uses an instance field of its class", "public class T { int f = 1; enum E { A; int g() { return f; } } }", /Non-static variable 'f' cannot be referenced from a static context/],
    ["a local interface calls an instance method of its class", "public class T { int k() { return 1; } void f() { interface I { default int g() { return k(); } } } }", /Non-static method 'k' cannot be referenced from a static context/],
    ["an anonymous class in a constructor's prologue calls an instance method of the class (JLS 8.8.7.1)", "public class T { int k() { return 1; } T() { Object o = new Object() { int g() { return k(); } }; super(); } }", /No enclosing instance of type T is in scope/],
    ["a local record uses a local of its method", "public class T { void f() { int x = 1; record R() { int g() { return x; } } } }", /Non-static variable 'x' cannot be referenced from a static context/],
    ["a static method of a local class uses a local of the method around it", "public class T { void f() { int x = 1; class L { static int g() { return x; } } } }", /Non-static variable 'x' cannot be referenced from a static context/],
    ["a private member record of an interface", "interface I { private record R() {} }", /modifier private not allowed here/],
    ["a protected member enum of an interface", "interface I { protected enum E { A } }", /modifier protected not allowed here/],
    ["a static top-level class", "static class T {}", /modifier static not allowed here/],
    ["a private top-level record", "private record R() {}", /modifier private not allowed here/],
    ["a static local record", "public class T { void f() { static record L() {} } }", /modifier static not allowed here/],
    ["a public local enum", "public class T { void f() { public enum L { A } } }", /modifier public not allowed here/],
    ["a sealed local interface", "public class T { void f() { sealed interface L permits L.M { final class M implements L {} } } }", /modifier sealed not allowed here/],
    ["a non-sealed local class", "public class T { void f() { non-sealed class L {} } }", /modifier non-sealed not allowed here/],
    ["a sealed annotation interface", "public class T { sealed @interface A permits B {} non-sealed interface B extends A {} }", /modifier sealed not allowed here/],
    ["a local annotation interface", "public class T { void f() { @interface A {} } }", /annotation interface declaration not allowed here/],
    ["an annotation interface in a local class", "public class T { void f() { class L { @interface A {} } } }", /annotation interface declaration not allowed here/],
    ["an annotation interface in a member class of a local class", "public class T { void f() { class L { static class M { @interface A {} } } } }", /annotation interface declaration not allowed here/],
    ["an annotation interface in an anonymous class", "public class T { Object f() { return new Object() { @interface A {} }; } }", /annotation interface declaration not allowed here/],
    ["a generic enum", "public enum T<X> { A }", /enums cannot be generic/],
    ["a generic annotation interface", "public @interface T<X> {}", /annotation interface T cannot be generic/],
    ["a member record named as its class", "public class T { record T() {} }", /record T has the name of the class it is declared in/],
    ["a member interface of a member class named as the top-level class", "public class T { static class A { interface T {} } }", /interface T has the name of the class it is declared in/],
    ["a local class in an anonymous class named as the top-level class", "public class T { Object o = new Object() { void g() { class T {} } }; }", /class T has the name of the class it is declared in/],
    ["a member class and a member record of one name", "public class T { static class R {} record R() {} }", /record R is already defined in class T/],
    ["a member enum and a member interface of one name", "public class T { enum R { A } interface R {} }", /interface R is already defined in class T/],
    ["two top-level classes of one name", "class A {}\nclass A {}", /duplicate class: A/],
    ["a local class named as a local class of an enclosing block", "public class T { void f() { class A {} { class A {} } } }", /class A is already defined in the scope/],
  ];
  for (const [name, source, expected] of rejected) {
    test(`rejects: ${name}`, () => { assert.throws(() => compile(source), expected); });
  }

  test("member types of an interface are public, so another package uses them and their implicit constructors (JLS 8.8.9, 8.10.4, 9.5)", async () => {
    await withLibrary(["package p;\npublic interface I { record R(int x) {} enum E { X } class C { public int k() { return 5; } } }"], () => {
      compile("public class T { static String run() { return \"\" + new p.I.R(1).x() + p.I.E.X + new p.I.C().k(); } }");
    });
  });

  test("each InnerClasses entry of each class file is what javac writes (JVMS 4.7.6)", () => {
    const source = "public class T { record P(int x) {} enum L { A } class In {} interface I { record R(int x) {} enum E { X } class C {} interface J {} }"
      + " static void f() { class C {} record R(int x) {} enum E { X } interface I {} Object o = new Object() {}; } void g() { Object o = new Object() {}; } }";
    // Of each class: its outer class and simple name, none for a local or anonymous class, and its flags.
    const expected: Record<string, [string, string, number]> = {
      "T$P": ["T", "P", 0x0018], "T$L": ["T", "L", 0x4018], "T$In": ["T", "In", 0x0000], "T$I": ["T", "I", 0x0608],
      "T$I$R": ["T$I", "R", 0x0019], "T$I$E": ["T$I", "E", 0x4019], "T$I$C": ["T$I", "C", 0x0009], "T$I$J": ["T$I", "J", 0x0609],
      "T$1C": ["", "C", 0x0000], "T$1R": ["", "R", 0x0018], "T$1E": ["", "E", 0x4018], "T$1I": ["", "I", 0x0608],
      "T$1": ["", "", 0x0000], "T$2": ["", "", 0x0000],
    };
    const seen = new Set<string>();
    for (const file of classFilesOf(compile(source))) {
      const { name, classAttrs, utf8Strings, classEntries } = parseClassFile(file);
      const data = classAttrs.get("InnerClasses")!;
      const u2 = (at: number) => (data[at] << 8) | data[at + 1];
      const className = (i: number) => i === 0 ? "" : utf8Strings.get(classEntries.get(i)!)!;
      for (let k = 0; k < u2(0); k++) {
        const at = 2 + k * 8;
        const inner = className(u2(at));
        if (!(inner in expected)) continue;
        assert.deepEqual([className(u2(at + 2)), u2(at + 4) === 0 ? "" : utf8Strings.get(u2(at + 4)), u2(at + 6)], expected[inner], `${inner} in ${name}`);
        seen.add(inner);
      }
    }
    assert.deepEqual([...seen].sort(), Object.keys(expected).sort());
  });
});

describe("Type names the source writes: classes, type variables, imports, and binary names (JLS 6.4.1, 6.5.2, 6.5.5, 6.7, 7.5, 13.1)", () => {
  // The class each program's T.f creates, as javac 25 compiles it: a name means the declaration in scope,
  // in a package or not, and the classes the compiler names for its own code are those whatever the source declares.
  const created: [string, string, string][] = [
    ["a local class hides a top-level class of its name", "public class T { static Object f() { class A {} return new A(); } } class A {}", "T$1A"],
    ["a member class hides a top-level class of its name", "public class T { static class A {} static Object f() { return new A(); } } class A {}", "T$A"],
    ["a local class in a package hides a top-level class of its name", "package p; public class T { static Object f() { class A {} return new A(); } } class A {}", "p/T$1A"],
    ["a single-type import of a member class of another class of the unit", "package p; import p.U.M; public class T { static Object f() { return new M(); } } class U { static class M {} }", "p/U$M"],
    // A class and a type parameter of one name: the innermost declaration is meant, and a class's own member before its type parameter.
    ["a member class hides the class's type parameter", "public class T<X> { class X {} Object f() { return new X(); } }", "T$X"],
    ["a static member class hides the class's type parameter, in a static method", "public class T<X> { static class X {} static Object f() { return new X(); } }", "T$X"],
    ["a local class hides the method's type parameter", "public class T { <X> Object f() { class X {} return new X(); } }", "T$1X"],
    // A static member type a static import imports (JLS 7.5.3, 7.5.4).
    ["a single-static-import of a member class", "package p; import static p.U.M; public class T { static Object f() { return new M(); } } class U { static class M {} }", "p/U$M"],
    ["a static-import-on-demand of a member class", "package p; import static p.U.*; public class T { static Object f() { return new M(); } } class U { static class M {} }", "p/U$M"],
    // An import imports only the members accessible where it is (JLS 7.5.4): a private one is no candidate.
    ["a static-import-on-demand of a member class, beside one of a private class of its name", "package p; import static p.A.*; import static p.B.*; public class T { static Object f() { return new X(); } } class A { private static class X {} } class B { static class X {} }", "p/B$X"],
    // A type variable's member types are its bounds' (JLS 4.9), as javac takes them.
    ["a member class of a type variable's bound", "public class T { static <X extends B> Object f() { return new X.M(); } } class B { static class M {} }", "B$M"],
  ];
  for (const [name, source, cls] of created) {
    test(name, () => {
      const t = compileToClassFiles(source).find(c => c.name.endsWith("T"))!;
      assert.deepEqual(disassemble(t.bytes).match(/new +#\d+ \/\/ class (\S+)/)?.[1], cls.replace(/\//g, "."));
    });
  }
  // What javac 25 compiles though the source declares a class named java, which a qualified name java.lang.X in scope would mean.
  const compiled: [string, string][] = [
    ["an enum", "public class T { enum E { A } } class java {}"],
    ["a record", "public class T { record R(int x, Object o) {} } class java {}"],
    ["an assertion", "public class T { static void f(Object o) { assert o != null; } } class java {}"],
    ["try-with-resources", "public class T { static void f(AutoCloseable c) throws Exception { try (c) {} } } class java {}"],
  ];
  for (const [name, source] of compiled) test(`${name}, with a class named java`, () => { compile(source); });
  test("a member class that hides the class's type parameter is the type of a method's parameter and result", () => {
    const t = compileToClassFiles("public class T<X> { class X {} X f(X x) { return x; } }").find(c => c.name === "T")!;
    assert.equal(parseClassMeta(t.bytes).methods.find(m => m.name === "f")?.descriptor, "(LT$X;)LT$X;");
  });
  test("an import of the same class twice, and an unused import of a package this compiler has no classes of", () => {
    compile("import java.util.List; import java.util.List; import foo.bar.Baz; import foo.bar.*; public class T { List<String> l; }");
  });
  // Two single-static-imports of a name are ambiguous only where it is used, as javac 25 takes them.
  test("two unused single-static-imports of classes of one name", () => {
    compile("package p; import static p.A.X; import static p.B.X; public class T {} class A { static class X {} } class B { static class X {} }");
  });
  // The binder decides what a name a static import imports denotes, and the code refers to that, whatever order the imports are in (JLS 6.4.1).
  test("a single-static-import shadows a static-import-on-demand of a field and a method, and an on-demand import imports no private member", () => {
    const lib = "class A { static int x = 1; static int m() { return 1; } } class B { static int x = 2; static int m() { return 2; } } class C { private static int x = 3; private static int m() { return 3; } }";
    expectOnHotSpot(`package p; import static p.A.*; import static p.B.x; import static p.B.m; public class T { public static String run() { return "" + x + m(); } } ${lib}`, "p.T", "22");
    expectOnHotSpot(`package p; import static p.C.*; import static p.B.*; public class T { public static String run() { return "" + x + m(); } } ${lib}`, "p.T", "22");
  });
  test("a field a single-static-import imports, though the class has two member types of its name", () => {
    expectOnHotSpot("package p; import static p.C.X; public class V { public static String run() { return \"\" + X; } } interface A { class X {} } interface B { class X {} } class C implements A, B { static int X = 7; }", "p.V", "7");
  });
  // A name that names a type variable qualifies its members, which are its bounds' (JLS 4.4, 4.9, 15.13.1).
  test("a type variable qualifies a method reference and a static field of its bound", () => {
    expectOnHotSpot("import java.util.function.*; public class T { static <X extends CharSequence> ToIntFunction<X> f() { return X::length; } static <X extends B & I> int g() { return X.K + X.v; } public static String run() { return T.<String>f().applyAsInt(\"abc\") + \"\" + T.<C>g(); } } class B { static int v = 1; } interface I { int K = 7; } class C extends B implements I {}", "T", "38");
  });
  // A binary name is no name of the source, as javac 25 rejects it.
  const rejected: [string, string][] = [
    ["of a local class", "public class T { static void f() { class L {} } static Object g() { return new T$1L(); } }"],
    ["of a member class", "public class T { static class M {} static Object g() { return new T$M(); } }"],
    ["of a member class, qualified by its package", "package p; public class T { static class M {} static Object g() { return new p.T$M(); } }"],
    ["of a member class of a class file", "public class T { static Object g(java.util.Map$Entry<String, String> e) { return e; } }"],
    ["of a member class of a class file, imported", "import java.util.Map$Entry; public class T { }"],
    // A local class is a class of the unit by its binary name before its block is bound, though no scope has it yet.
    ["of a local class, imported", "package p; import p.T$1L; public class T { static void f() { class L {} } }"],
    ["of a member class of a local class, imported", "package p; import p.T$1L$M; public class T { static void f() { class L { static class M {} } } }"],
    ["of a local class, imported on demand", "package p; import p.T$1L.*; public class T { static void f() { class L { static class M {} } } }"],
  ];
  for (const [name, source] of rejected) {
    test(`rejects the binary name ${name}`, () => { assert.throws(() => compile(source), /Cannot find symbol: class/); });
  }
  // What javac 25 rejects as well.
  const wrong: [string, string, RegExp][] = [
    ["an inherited member class, where the class's type parameter of its name is meant", "public class T { static class S { static class X {} } static class U<X> extends S { Object f() { return new X(); } } }", /unexpected type: required class, found type parameter X/],
    ["a type variable as a catch type", "public class T { <X extends Exception> void f() { try { } catch (X e) { } } }", /unexpected type: required class, found type parameter X/],
    ["a type variable's class literal", "public class T<X> { Object f() { return X.class; } }", /cannot select from a type variable/],
    ["the class literal of an array of a type variable", "public class T<X> { Object f() { return X[][].class; } }", /cannot select from a type variable/],
    ["a type variable qualifying this", "public class T<X> { Object f() { return X.this; } }", /cannot select from a type variable/],
    ["a constructor reference to a type variable", "public class T { static <X> java.util.function.Supplier<X> f() { return X::new; } }", /unexpected type: required class, found type parameter X/],
    ["an array constructor reference to an array of a type variable", "public class T { static <X> java.util.function.IntFunction<X[]> f() { return X[]::new; } }", /Generic array creation/],
    // A name two imports of one kind import as different types is ambiguous where it is used (JLS 6.4.1, 7.5.3).
    ["a class two single-static-imports import", "package p; import static p.A.X; import static p.B.X; public class T { X f; } class A { static class X {} } class B { static class X {} }", /reference to X is ambiguous/],
    ["a class a single-type-import and a single-static-import import", "package p; import java.util.Map.Entry; import static p.A.Entry; public class T { Entry f; } class A { static class Entry {} }", /reference to Entry is ambiguous/],
    ["a field two single-static-imports import", "package p; import static p.A.x; import static p.B.x; public class T { int f() { return x; } } class A { static int x; } class B { static int x; }", /reference to x is ambiguous/],
    ["a single-static-import of a class named as a class of the unit", "package p; import static p.A.X; public class T {} class X {} class A { static class X {} }", /X is already defined in this compilation unit/],
    // An import imports only members accessible where it is (JLS 6.6.1, 7.5.3).
    ["a single-static-import of a private class", "package p; import static p.A.X; public class T {} class A { private static class X {} }", /Cannot find symbol: static X/],
    ["a single-static-import of a private field", "package p; import static p.A.x; public class T {} class A { private static int x; }", /Cannot find symbol: static x/],
    ["a single-static-import of a private method", "package p; import static p.A.m; public class T {} class A { private static void m() {} }", /Cannot find symbol: static m/],
    ["a class only a static-import-on-demand of a private class has", "package p; import static p.A.*; public class T { X f; } class A { private static class X {} }", /Cannot find symbol: class X/],
    // The bounds of a type variable are in no order for its members (JLS 4.9).
    ["a member class two bounds of a type variable declare", "public class T { interface I { class A {} } interface J { class A {} } static <X extends I & J> void f() { X.A a = null; } }", /reference to A is ambiguous/],
    ["a member class a bound declares and another hides", "public class T { interface I { class A { static int x; } } interface J extends I { class A { static int x; } } static <X extends I & J> int f() { return X.A.x; } }", /reference to A is ambiguous/],
    ["a field two bounds of a type variable declare", "public class T { interface I { int K = 1; } interface J { int K = 2; } static <X extends I & J> int f() { return X.K; } }", /reference to K is ambiguous/],
    ["a member class in a type parameter's bound, where it is not in scope", "public class T<X extends M> { static class M {} }", /Cannot find symbol: class M/],
    ["a single-type-import of a class named as a class of the unit", "import java.util.List; public class T {} class List {}", /List is already defined in this compilation unit/],
    ["two single-type-imports of classes of one simple name", "package p; import p.A.M; import p.B.M; public class T {} class A { static class M {} } class B { static class M {} }", /a type with the same simple name M is already defined by the single-type-import of p.A.M/],
    ["a single-static-import of no static member", "import static java.lang.Math.nope; public class T {}", /Cannot find symbol: static nope/],
    ["a single-static-import of an inner class", "package p; import static p.T.In; public class T { class In {} }", /Cannot find symbol: static In/],
    ["a class a single-type-import of a package this compiler has no classes of names", "import foo.bar.Baz; public class T { Baz b; }", /Cannot find symbol: class foo.bar.Baz/],
    // A variable in scope is meant by a name before a package of its name (JLS 6.5.2).
    ["a field named as a package, qualifying a name", "public class T { static int java = 42; static int f() { return java.lang.Integer.MAX_VALUE; } }", /int cannot be dereferenced/],
    ["an inherited field named as a package, qualifying a name", "public class T { static class S { static int java = 1; } static class U extends S { int f() { return java.lang.Integer.MAX_VALUE; } } }", /int cannot be dereferenced/],
  ];
  for (const [name, source, expected] of wrong) test(`rejects ${name}`, () => { assert.throws(() => compile(source), expected); });
  // Whether an import imports a member is asked of the class that declares it, not of the class the import names (JLS 6.6.2, 7.5.3).
  test("a single-static-import of a protected member a class of another package inherits", async () => {
    await withLibrary(["package a; public class Base { protected static int x = 1; protected static void m() {} protected static class N {} }", "package b; public class Sub extends a.Base {}"], () => {
      for (const member of ["x", "m", "N"]) {
        compileSource(`package a; import static b.Sub.${member}; public class T {}`);
        assert.throws(() => compileSource(`package b; import static b.Sub.${member}; public class T {}`), new RegExp(`Cannot find symbol: static ${member}`));
      }
    });
  });
  test("a member class or field of a class file named as a property of every JavaScript object", async () => {
    await withLibrary(["package p; public class Lib { public static class __proto__ {} public static int constructor = 3; }"], () => {
      compileSource("public class T { p.Lib.__proto__ f; static int g() { return p.Lib.constructor; } }");
      assert.throws(() => compileSource("public class T { p.Lib.toString f; }"), /Cannot find symbol: class p.Lib.toString/);
      assert.throws(() => compileSource("public class T { static Object g() { return p.Lib.hasOwnProperty; } }"), /Cannot find symbol: field p.Lib.hasOwnProperty/);
    });
  });
});

describe("Variables a class declared in a body uses, and the classes that create or extend it pass on (JLS 8.1.3, 8.8.7.1, 15.9.2, 15.13.3)", () => {
  // What T.run() returns on HotSpot, as javac 25 compiles it: the variable reaches the member class through each class it is declared in.
  const used: [string, string, string][] = [
    ["a member class of a local class", "public class T { public static String run() { int v = 7; class L { class M { int g() { return v; } } int h() { return new M().g(); } } return \"\" + new L().h(); } }", "7"],
    ["a member class of an anonymous class", "public class T { public static String run() { int v = 6; Object o = new Object() { class M { int g() { return v; } } public String toString() { return \"\" + new M().g(); } }; return \"\" + o; } }", "6"],
    ["a member class of a member class of a local class", "public class T { public static String run() { int v = 4; class L { class M { class N { int g() { return v; } } } } return \"\" + new L().new M().new N().g(); } }", "4"],
    ["a member class of a local class created outside it", "public class T { public static String run() { int v = 3; String w = \"w\"; class L { class M { String g() { return w + v; } } } return new L().new M().g(); } }", "w3"],
    // A class that creates or extends a class that captures a variable captures it too, to pass it on.
    ["a local class that creates another", "public class T { public static String run() { int v = 5; class L { int g() { return v; } } class M { int h() { return new L().g(); } } return \"\" + new M().h(); } }", "5"],
    ["a local class that extends another", "public class T { public static String run() { int v = 6; class L { int g() { return v; } } class M extends L {} return \"\" + new M().g(); } }", "6"],
    ["a local class that extends one that extends another", "public class T { public static String run() { int a = 1, b = 2; class L { int g() { return a; } } class M extends L { int h() { return b + g(); } } class N extends M {} return \"\" + new N().h(); } }", "3"],
    ["an anonymous class that extends a local class", "public class T { public static String run() { int v = 7; class L { int g() { return v; } } return \"\" + new L() {}.g(); } }", "7"],
    ["a lambda that creates a local class", "public class T { public static String run() { int v = 8; class L { int g() { return v; } } java.util.function.IntSupplier s = () -> new L().g(); return \"\" + s.getAsInt(); } }", "8"],
    ["a constructor reference to a local class", "public class T { public static String run() { int v = 9; class L { int g() { return v; } } java.util.function.Supplier<L> s = L::new; return \"\" + s.get().g(); } }", "9"],
    ["a local class that creates itself before it uses the variable", "public class T { public static String run() { int v = 11; class L { L make() { return new L(); } int g() { return v; } } return \"\" + new L().make().g(); } }", "11"],
    ["a member class that creates its local class before that uses the variable", "public class T { public static String run() { int v = 12; class L { class N { L mk() { return new L(); } } int g() { return v; } } return \"\" + new L().new N().mk().g(); } }", "12"],
    // `o.new M()` creates a member class of the type of o, which typing the code finds; every class is typed before code is generated.
    ["a local class that creates a member class of another, qualified", "public class T { public static String run() { int v = 7; class L { class M { int g() { return v; } } } class N { int h(L l) { return l.new M().g(); } } return \"\" + new N().h(new L()); } }", "7"],
    ["a member class of a local class that creates its sibling, qualified", "public class T { public static String run() { int v = 8; class L { class M { int g() { return v; } } class N { int h(L l) { return l.new M().g(); } } } L l = new L(); return \"\" + l.new N().h(l); } }", "8"],
    ["a local class that creates one that creates a member class, qualified, declared before it", "public class T { public static String run() { int v = 9; class L { class M { int g() { return v; } } } class N { int h(L l) { return l.new M().g(); } } class P { int k() { return new N().h(new L()); } } return \"\" + new P().k(); } }", "9"],
    // Typing a creation needs no code generated: a lambda in a lambda has its function type before its body's code is.
    ["a lambda in a lambda that creates a member class of a local class, qualified", "public class T { public static String run() { int v = 26; class L { class M { int g() { return v; } } } L l = new L(); java.util.function.Supplier<java.util.function.IntSupplier> a = () -> () -> l.new M().g(); return \"\" + a.get().getAsInt(); } }", "26"],
    ["an anonymous class in a lambda in a lambda, qualified", "public class T { public static String run() { int v = 27; class L { class M { int g() { return 0; } } } L l = new L(); java.util.function.Supplier<java.util.function.IntSupplier> a = () -> () -> l.new M() { int g() { return v; } }.g(); return \"\" + a.get().getAsInt(); } }", "27"],
    // Classes a bound body declares are classes of the unit for what is typed after it.
    ["a member class of a local class in a qualified anonymous body, created through a method of it", "public class T { public static String run() { int v = 28; class L { class M {} } L l = new L(); return \"\" + l.new M() { int h() { class N { class I { int g() { return v; } } N self() { return this; } N me = this; } N n = new N(); return n.self().new I().g() + n.me.new I().g(); } }.h(); } }", "56"],
    // A cast is the target of a lambda (JLS 15.16), as it is of one that is not on the way to a creation.
    ["a lambda cast to its function type that creates a member class of a local class, qualified", "public class T { public static String run() { int v = 29; class L { class M { int g() { return v; } } } L l = new L(); return \"\" + ((java.util.function.IntSupplier) () -> l.new M() {}.g()).getAsInt(); } }", "29"],
    // The type of a lambda parameter a class in the lambda body uses is the one the lambda's target gives it.
    ["a local class in a lambda body that creates a member class of the lambda's parameter, of an inferred type", "public class T { public static String run() { int v = 30; class L { class M { int g() { return v; } } } java.util.function.ToIntFunction<L> a = x -> { class N { int h() { return x.new M().g(); } } return new N().h(); }; return \"\" + a.applyAsInt(new L()); } }", "30"],
    ["a lambda in a local class that creates a member class, qualified twice", "public class T { public static String run() { int v = 10; class L { class M { class O { int g() { return v; } } } } class N { int h(L l) { java.util.function.IntSupplier s = () -> l.new M().new O().g(); return s.getAsInt(); } } return \"\" + new N().h(new L()); } }", "10"],
  ];
  for (const [name, source, result] of used) test(name, () => { expectOnHotSpot(source, "T", result); });
  test("rejects a variable a static member class of a local class uses", () => {
    assert.throws(() => compile("public class T { static void f() { int v = 4; class L { record R() { int g() { return v; } } } } }"), /Non-static variable 'v' cannot be referenced from a static context/);
  });
});

describe("Class headers in any order, and cyclic inheritance (JLS 8.1.4, 9.1.3)", () => {
  // What javac 25 compiles: a header names a member type a class declared later inherits.
  const compiled: [string, string][] = [
    ["a superclass's member class, inherited from a class declared later", "public class T extends B { static class D extends C {} } class B extends A {} class A { static class C {} }"],
    ["a superinterface's member interface, inherited from an interface declared later", "public class T implements I { static class D implements J {} } interface I extends K {} interface K { interface J {} }"],
    ["a member class the class inherits, in a type parameter's bound", "public class T<X extends T.F> extends G {} class G { static class F {} }"],
    ["a member class the class inherits, in a type argument of its superclass", "public class T extends java.util.ArrayList<T.F> implements H {} interface H { class F {} }"],
    ["a sealed class that permits a class declared later", "public class T {} sealed class S permits Y {} final class Y extends S {}"],
  ];
  for (const [name, source] of compiled) test(name, () => { compile(source); });
  // A class depends on its supertypes and the classes their canonical names are qualified by; javac 25 names the class it finds first.
  const cyclic: [string, string, string][] = [
    ["two classes", "class A extends B {} class B extends A {} public class T {}", "A"],
    ["a class and itself", "public class T extends T {}", "T"],
    ["a class and its member class", "public class T extends T.M { static class M {} }", "T"],
    ["a class and a class that extends its member class", "public class T extends Q { static class N {} } class Q extends T.N {}", "T"],
    ["two member classes", "public class T { static class A extends B {} static class B extends A {} }", "T.A"],
    ["two interfaces", "interface I extends J {} interface J extends I {} public class T {}", "I"],
    ["a local class and itself", "public class T { void f() { class L extends L {} } }", "L"],
  ];
  for (const [name, source, cls] of cyclic) {
    test(`rejects ${name} that depend on each other`, () => { assert.throws(() => compile(source), new RegExp(`cyclic inheritance involving ${cls}$`)); });
  }
});

describe("Modifiers each declaration may have (JLS 8.1.1, 8.3.1, 8.4.3, 8.8.3, 8.9.2, 9.3, 9.4, 9.6.1, 14.4)", () => {
  // Each program javac 25 rejects for its modifiers, one for each kind of declaration and each pair no declaration may have both of.
  const rejected: [string, string, RegExp][] = [
    ["synchronized on a field", "class T { synchronized int x; }", /modifier synchronized not allowed here/],
    ["abstract on a field", "class T { abstract int x; }", /modifier abstract not allowed here/],
    ["private on an interface field", "interface T { private int X = 1; }", /modifier private not allowed here/],
    ["transient on an interface field", "interface T { transient int X = 1; }", /modifier transient not allowed here/],
    ["default on a method of a class", "class T { default void m() {} }", /modifier default not allowed here/],
    ["synchronized on an interface method", "interface T { synchronized default void m() {} }", /modifier synchronized not allowed here/],
    ["static on an annotation interface element", "@interface T { static int v(); }", /modifier static not allowed here/],
    ["static on a constructor", "class T { static T() {} }", /modifier static not allowed here/],
    ["public on an enum constructor", "enum T { A; public T() {} }", /modifier public not allowed here/],
    ["static on a local variable", "class T { void f() { static int x = 1; } }", /modifier static not allowed here/],
    ["private on a parameter", "class T { void m(private int x) {} }", /modifier private not allowed here/],
    ["static on a catch parameter", "class T { void f() { try {} catch (static Exception e) {} } }", /modifier static not allowed here/],
    ["final and volatile on a field", "class T { final volatile int x = 1; }", /illegal combination of modifiers: final and volatile/],
    ["abstract and static on a method", "abstract class T { abstract static void m(); }", /illegal combination of modifiers: abstract and static/],
    ["abstract and synchronized on a method", "abstract class T { abstract synchronized void m(); }", /illegal combination of modifiers: abstract and synchronized/],
    ["native and strictfp on a method", "class T { native strictfp void m(); }", /illegal combination of modifiers: native and strictfp/],
    ["static and default on an interface method", "interface T { static default void m() {} }", /illegal combination of modifiers: static and default/],
    ["private and default on an interface method", "interface T { private default void m() {} }", /illegal combination of modifiers: private and default/],
    ["a native method with a body", "class T { native void m() {} }", /native methods cannot have a body/],
    ["a default method without a body", "interface T { default void m(); }", /missing method body, or declare abstract/],
    // A pair is checked with the modifiers a declaration has without their being written.
    ["strictfp on an interface method, which is abstract", "interface T { strictfp void m(); }", /modifier strictfp not allowed here/],
    // Modifiers precede only what declares a variable.
    ["final on a receiver parameter", "class T { void m(final T this) {} }", /modifier final not allowed here/],
    ["final before the expressions of a for statement", "class T { void f() { int x; for (final x = 0; x < 1; x++) {} } }", /modifier final not allowed here/],
    ["final on a record pattern of a case label", "class T { record R(int x) {} int f(Object o) { return switch (o) { case final R(int x) -> x; default -> 0; }; } }", /final/],
    ["final on a record pattern of instanceof", "class T { record R(int x) {} boolean f(Object o) { return o instanceof final R(int x); } }", /final/],
    // Lambda parameters are all inferred, all var, or all typed.
    ["a typed lambda parameter with an inferred one", "class T { java.util.function.BinaryOperator<Integer> f = (final Integer a, b) -> a; }", /invalid lambda parameter declaration/],
    ["a var lambda parameter with a typed one", "class T { java.util.function.BinaryOperator<Integer> f = (var a, Integer b) -> a; }", /invalid lambda parameter declaration/],
  ];
  for (const [name, source, expected] of rejected) {
    test(`rejects ${name}`, () => { assert.throws(() => parse(lex(source)), expected); });
  }
  // A variable declared final is final wherever it is declared (JLS 4.12.4), as javac 25 rejects assigning it.
  const assigned: [string, string][] = [
    ["an explicitly typed lambda parameter", "class T { java.util.function.IntUnaryOperator x = (final int a) -> a = 1; }"],
    ["a lambda parameter declared var", "class T { java.util.function.IntUnaryOperator x = (final var a) -> a = 1; }"],
    ["a catch parameter", "class T { void f() { try { } catch (final RuntimeException e) { e = null; } } }"],
    ["a pattern variable declared var in a record pattern", "class T { record R(Object x) {} void f(Object o) { if (o instanceof R(final var x)) x = null; } }"],
  ];
  for (const [name, source] of assigned) {
    test(`rejects assigning a final ${name}`, () => { assert.throws(() => compile(source), /Cannot assign a value to final variable/); });
  }
  test("a native method has ACC_NATIVE and no code, as javac 25 writes it (JLS 8.4.3.4, JVMS 4.7.3)", () => {
    const cf = parseClassFile(compile("class T { native int f(); static native void g(long x); }"));
    assert.equal(cf.methodFlags.get("f"), 0x0100);
    assert.equal(cf.methodFlags.get("g"), 0x0108);
    assert.deepEqual(cf.attributes.filter(a => a.kind === "method" && a.name === "Code" && !a.location.includes("<init>")), []);
  });
  test("the modifiers each declaration may have are accepted", () => {
    parse(lex("public abstract strictfp class T { public static final transient int a = 1; protected static volatile int b; private static synchronized strictfp void m(final int p) { final int x = 1; }"
      + " protected abstract void n(); private T() {} enum E { A; private E() {} } interface I { public static final int X = 1; private static void s() {} public default void d() {} public abstract void a(); }"
      + " @interface A { public abstract int v(); } }"));
  });
});

describe("Signature attributes (JVMS 4.7.9)", () => {
  test("a class and its members have the Signature and MethodParameters attributes javac 25 writes", () => {
    const source = `import java.util.*;
import java.util.function.*;
public class S<T extends Comparable<T>, U extends T> implements Iterable<T> {
  List<String> names; Map<String, List<? extends Number>> m; T[] arr; int plain; List<?>[] wild; Function<? super T, ? extends List<T>> fn;
  S(List<T> init) {}
  static <A, B extends A> B id(A a, B b) { return b; }
  <X extends Exception> void boom(X x) throws X, java.io.IOException { throw x; }
  <V extends Runnable & Comparable<V>> V both(V v) { return v; }
  public Iterator<T> iterator() { return null; }
  class In<Q> { Q q; In<Q> self; In(String s) {} }
  private class PrivI { PrivI(T t) {} }
  protected class ProtI { ProtI(T t) {} }
  public class PubI { PubI(T t) {} }
  private static class PrivS { PrivS(T2 t) {} static class T2 {} }
  static class N { class NI<Q> {} }
  S<T, U>.In<String> in; N.NI<String> ni;
  enum E { A(List.of()); E(List<String> l) {} }
  enum F { A; F() {} }
  <W> void local(W w, int cap) { class L { L(String s) { System.out.println(cap); } } class L2 { L2(W w) {} } }
  ArrayList<String> anon = new ArrayList<>() { };
  record R<Z extends Comparable<? super Z>>(Z z, int i) {}
  record C(List<String> s) { C {} }
  enum G { A { }; }
  S<T, U> self; Object qa = self.new In<String>("") { };
  interface J<P> extends Function<P, P>, Runnable {}
  abstract static class Base<E> { abstract E get(); }
  static class Sub extends Base<String> { String get() { return ""; } }
}`;
    // Every Signature and MethodParameters attribute of the class files javac 25 writes for `source`, at each place
    // one may be, as the Class-File API reads them. An enum constructor and the constructor of a class that captures
    // variables have a Signature for the parameters they declare, even when erased.
    const expected = [
      ["S", "<T::Ljava/lang/Comparable<TT;>;U:TT;>Ljava/lang/Object;Ljava/lang/Iterable<TT;>;"],
      ["S$1", "Ljava/util/ArrayList<Ljava/lang/String;>;"],
      ["S$1.<init>(LS;)V", "MethodParameters _ final|mandated"],
      ["S$1L.<init>(LS;Ljava/lang/String;I)V", "(Ljava/lang/String;)V"],
      ["S$1L.<init>(LS;Ljava/lang/String;I)V", "MethodParameters _ final|mandated, _, _ final|synthetic"],
      ["S$1L2.<init>(LS;Ljava/lang/Object;)V", "(TW;)V"],
      ["S$1L2.<init>(LS;Ljava/lang/Object;)V", "MethodParameters _ final|mandated, _"],
      ["S$2", "LS<TT;TU;>.In<Ljava/lang/String;>;"],
      ["S$2.<init>(LS;LS;Ljava/lang/String;)V", "MethodParameters _ final|mandated, _, _"],
      ["S$Base", "<E:Ljava/lang/Object;>Ljava/lang/Object;"],
      ["S$Base.get()Ljava/lang/Object;", "()TE;"],
      ["S$C.<init>(Ljava/util/List;)V", "(Ljava/util/List<Ljava/lang/String;>;)V"],
      ["S$C.<init>(Ljava/util/List;)V", "MethodParameters s mandated"],
      ["S$C.s", "Ljava/util/List<Ljava/lang/String;>;"],
      ["S$C.s (component)", "Ljava/util/List<Ljava/lang/String;>;"],
      ["S$C.s()Ljava/util/List;", "()Ljava/util/List<Ljava/lang/String;>;"],
      ["S$E", "Ljava/lang/Enum<LS$E;>;"],
      ["S$E.<init>(Ljava/lang/String;ILjava/util/List;)V", "(Ljava/util/List<Ljava/lang/String;>;)V"],
      ["S$E.<init>(Ljava/lang/String;ILjava/util/List;)V", "MethodParameters _ synthetic, _ synthetic, _"],
      ["S$E.valueOf(Ljava/lang/String;)LS$E;", "MethodParameters _ mandated"],
      ["S$F", "Ljava/lang/Enum<LS$F;>;"],
      ["S$F.<init>(Ljava/lang/String;I)V", "()V"],
      ["S$F.<init>(Ljava/lang/String;I)V", "MethodParameters _ synthetic, _ synthetic"],
      ["S$F.valueOf(Ljava/lang/String;)LS$F;", "MethodParameters _ mandated"],
      ["S$G", "Ljava/lang/Enum<LS$G;>;"],
      ["S$G$1.<init>(Ljava/lang/String;I)V", "MethodParameters _ synthetic, _ synthetic"],
      ["S$G.<init>(Ljava/lang/String;I)V", "()V"],
      ["S$G.<init>(Ljava/lang/String;I)V", "MethodParameters _ synthetic, _ synthetic"],
      ["S$G.valueOf(Ljava/lang/String;)LS$G;", "MethodParameters _ mandated"],
      ["S$In", "<Q:Ljava/lang/Object;>Ljava/lang/Object;"],
      ["S$In.<init>(LS;Ljava/lang/String;)V", "MethodParameters _ final|mandated, _"],
      ["S$In.q", "TQ;"],
      ["S$In.self", "LS<TT;TU;>.In<TQ;>;"],
      ["S$J", "<P:Ljava/lang/Object;>Ljava/lang/Object;Ljava/util/function/Function<TP;TP;>;Ljava/lang/Runnable;"],
      ["S$N$NI", "<Q:Ljava/lang/Object;>Ljava/lang/Object;"],
      ["S$N$NI.<init>(LS$N;)V", "MethodParameters _ final|mandated"],
      ["S$PrivI.<init>(LS;Ljava/lang/Comparable;)V", "(TT;)V"],
      ["S$PrivI.<init>(LS;Ljava/lang/Comparable;)V", "MethodParameters _ final|synthetic, _"],
      ["S$ProtI.<init>(LS;Ljava/lang/Comparable;)V", "(TT;)V"],
      ["S$ProtI.<init>(LS;Ljava/lang/Comparable;)V", "MethodParameters _ final|mandated, _"],
      ["S$PubI.<init>(LS;Ljava/lang/Comparable;)V", "(TT;)V"],
      ["S$PubI.<init>(LS;Ljava/lang/Comparable;)V", "MethodParameters _ final|mandated, _"],
      ["S$R", "<Z::Ljava/lang/Comparable<-TZ;>;>Ljava/lang/Record;"],
      ["S$R.<init>(Ljava/lang/Comparable;I)V", "(TZ;I)V"],
      ["S$R.<init>(Ljava/lang/Comparable;I)V", "MethodParameters z, i"],
      ["S$R.z", "TZ;"],
      ["S$R.z (component)", "TZ;"],
      ["S$R.z()Ljava/lang/Comparable;", "()TZ;"],
      ["S$Sub", "LS$Base<Ljava/lang/String;>;"],
      ["S.<init>(Ljava/util/List;)V", "(Ljava/util/List<TT;>;)V"],
      ["S.anon", "Ljava/util/ArrayList<Ljava/lang/String;>;"],
      ["S.arr", "[TT;"],
      ["S.boom(Ljava/lang/Exception;)V", "<X:Ljava/lang/Exception;>(TX;)V^TX;^Ljava/io/IOException;"],
      ["S.both(Ljava/lang/Runnable;)Ljava/lang/Runnable;", "<V::Ljava/lang/Runnable;:Ljava/lang/Comparable<TV;>;>(TV;)TV;"],
      ["S.fn", "Ljava/util/function/Function<-TT;+Ljava/util/List<TT;>;>;"],
      ["S.id(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;", "<A:Ljava/lang/Object;B:TA;>(TA;TB;)TB;"],
      ["S.in", "LS<TT;TU;>.In<Ljava/lang/String;>;"],
      ["S.iterator()Ljava/util/Iterator;", "()Ljava/util/Iterator<TT;>;"],
      ["S.local(Ljava/lang/Object;I)V", "<W:Ljava/lang/Object;>(TW;I)V"],
      ["S.m", "Ljava/util/Map<Ljava/lang/String;Ljava/util/List<+Ljava/lang/Number;>;>;"],
      ["S.names", "Ljava/util/List<Ljava/lang/String;>;"],
      ["S.ni", "LS$N$NI<Ljava/lang/String;>;"],
      ["S.self", "LS<TT;TU;>;"],
      ["S.wild", "[Ljava/util/List<*>;"],
    ];
    const FLAGS: [number, string][] = [[0x0010, "final"], [0x1000, "synthetic"], [0x8000, "mandated"]];
    const actual: string[][] = [];
    for (const f of classFilesOf(compile(source))) {
      const { attributes, utf8Strings } = parseClassFile(f);
      for (const { kind, location, name, data } of attributes) {
        const where = kind === "component" ? `${location} (component)` : location;
        if (name === "Signature") actual.push([where, utf8Strings.get(u16(data, 0))!]);
        if (name === "MethodParameters") {
          const parameters = Array.from({ length: data[0] }, (_, i) => {
            const nameIndex = u16(data, 1 + i * 4), flags = u16(data, 3 + i * 4);
            const words = FLAGS.filter(([bit]) => flags & bit).map(([, word]) => word);
            return (nameIndex ? utf8Strings.get(nameIndex)! : "_") + (words.length ? ` ${words.join("|")}` : "");
          });
          actual.push([where, `MethodParameters ${parameters.join(", ")}`]);
        }
      }
    }
    assert.deepEqual(actual.sort(), expected.sort());
  });
  test("another compilation reads the generic types of a class file the compiler writes", async () => {
    const box = `package lib;
import java.util.function.Function;
public class Box<T> {
  private final T value;
  public Box(T value) { this.value = value; }
  public T get() { return value; }
  public <R> Box<R> map(Function<? super T, ? extends R> f) { return new Box<>(f.apply(value)); }
  public class Ref { public T peek() { return value; } }
}`;
    const user = `import lib.Box;
public class T { public static String run() { Box<String> b = new Box<>("a"); String s = b.map(x -> x + "b").get(); Box<String>.Ref r = b.new Ref(); return s + r.peek().length(); } }`;
    assert.equal(await runWithLibrary([box], user, "T"), "ab1");
  });
  test("reflection reads the generic types of the Signature and MethodParameters attributes, as on HotSpot", async () => {
    // What HotSpot prints for the class javac 25 compiles; VerifyClasses runs it on HotSpot too.
    const source = `import java.lang.reflect.*;
import java.util.*;
import java.util.function.*;
import java.io.Serializable;
public class Refl {
  static class Box<T extends Comparable<T>> implements Supplier<List<T>> {
    List<String> names; Map<String, ? extends Number> m; T[] arr; T one;
    Box(List<T> init) {}
    public List<T> get() { return null; }
    <R extends Runnable & Serializable> R both(R r, List<? super T> l) throws IllegalStateException { return r; }
    <X extends Exception> void boom() throws X {}
    class In { T t; In(T t) {} }
  }
  record Pair<L, R>(L left, List<R> rights) {}
  enum E { A; E() {} }
  public static String run() throws Exception {
    StringBuilder sb = new StringBuilder();
    Class<?> b = Box.class;
    sb.append(Arrays.toString(b.getTypeParameters())).append('|');
    sb.append(Arrays.toString(b.getTypeParameters()[0].getBounds())).append('|');
    sb.append(b.getGenericSuperclass()).append('|');
    sb.append(Arrays.toString(b.getGenericInterfaces())).append('|');
    for (String f : new String[] {"names", "m", "arr", "one"}) sb.append(b.getDeclaredField(f).getGenericType()).append('|');
    sb.append(b.getDeclaredField("names").toGenericString()).append('|');
    Method both = null, boom = null, get = null;
    for (Method x : b.getDeclaredMethods()) { if (x.getName().equals("both")) both = x; if (x.getName().equals("boom")) boom = x; if (x.getName().equals("get") && !x.isBridge()) get = x; }
    sb.append(both.toGenericString()).append('|').append(both.toString()).append('|');
    sb.append(boom.toGenericString()).append('|');
    sb.append(get.getGenericReturnType()).append('|');
    Constructor<?> c = b.getDeclaredConstructors()[0];
    sb.append(c.toGenericString()).append('|').append(Arrays.toString(c.getGenericParameterTypes())).append('|');
    sb.append(Box.In.class.getDeclaredField("t").getGenericType()).append('|');
    Constructor<?> in = Box.In.class.getDeclaredConstructors()[0];
    sb.append(Arrays.toString(in.getGenericParameterTypes())).append(' ').append(in.getParameters()[1].getParameterizedType()).append(' ').append(in.getParameters()[0].isImplicit()).append('|');
    for (RecordComponent rc : Pair.class.getRecordComponents()) sb.append(rc.getGenericType()).append(' ').append(rc.getAccessor().getName()).append('|');
    sb.append(Arrays.toString(E.class.getDeclaredConstructors()[0].getGenericParameterTypes())).append('|');
    sb.append(Arrays.toString(E.class.getDeclaredConstructors()[0].getParameters())).append('|');
    TypeVariable<?> tv = (TypeVariable<?>) b.getDeclaredField("one").getGenericType();
    sb.append(tv.getGenericDeclaration() == b).append('|');
    sb.append(both.equals(both) + "," + both.equals(get)).append('|');
    ParameterizedType pt = (ParameterizedType) b.getDeclaredField("names").getGenericType();
    sb.append(pt.getRawType() == List.class).append(pt.getActualTypeArguments()[0] == String.class);
    return sb.toString();
  }
}`;
    const expected = "[T]|[java.lang.Comparable<T>]|class java.lang.Object|[java.util.function.Supplier<java.util.List<T>>]|java.util.List<java.lang.String>|java.util.Map<java.lang.String, ? extends java.lang.Number>|T[]|T|java.util.List<java.lang.String> Refl$Box.names|<R extends java.lang.Runnable & java.io.Serializable> R Refl$Box.both(R,java.util.List<? super T>) throws java.lang.IllegalStateException|java.lang.Runnable Refl$Box.both(java.lang.Runnable,java.util.List) throws java.lang.IllegalStateException|<X extends java.lang.Exception> void Refl$Box.boom() throws X|java.util.List<T>|Refl$Box(java.util.List<T>)|[java.util.List<T>]|T|[T] T true|L left|java.util.List<R> rights|[]|[ java.lang.String arg0,  int arg1]|true|true,false|truetrue";
    assert.equal(await runSnippet(source, "Refl"), expected);
  });
});

describe("Class files", () => {
  // VerifyClasses.java uses the Class-File API, final since JDK 24.
  const bin = (tool: string) => process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", tool) : tool;
  const java = bin("java");
  const javaVersion = Number(/version "(\d+)/.exec(spawnSync(java, ["-version"], { encoding: "utf8" }).stderr ?? "")?.[1] ?? 0);

  const skip = javaVersion < 24 && "needs JDK 24 or later";
  // VerifyClasses.java and VerifyClassesTest.java compiled once for their contents and the JDK, where the source
  // launcher compiles them at each run; each compilation goes to a directory of its own, renamed into place.
  const verifierClasses = (): string => {
    const sources = ["VerifyClasses.java", "VerifyClassesTest.java"].map(f => new URL(`./${f}`, import.meta.url).pathname);
    const hash = createHash("sha256").update(`${javaVersion}\n`);
    for (const source of sources) hash.update(readFileSync(source));
    const dir = join(tmpdir(), `199xvm-verify-${hash.digest("hex").slice(0, 16)}`);
    if (!existsSync(dir)) {
      const made = mkdtempSync(`${dir}-`);
      execFileSync(bin("javac"), ["-d", made, ...sources]);
      try { renameSync(made, dir); } catch { rmSync(made, { recursive: true, force: true }); }
    }
    return dir;
  };
  // One JVM checks the class files of every compilation above, sent as VerifyClasses reads them, and runs VerifyClassesTest.
  let report: string[] = [];
  before(() => {
    if (skip) return;
    const parts: Buffer[] = [];
    const int = (n: number) => { const b = Buffer.alloc(4); b.writeInt32BE(n); parts.push(b); };
    const bytes = (b: Uint8Array) => { int(b.length); parts.push(Buffer.from(b)); };
    const text = (s: string) => bytes(Buffer.from(s, "utf8"));
    for (const [i, files] of compilations.entries()) {
      text(String(i));
      int(files.length);
      for (const f of files) { text(readClassName(f).replaceAll("/", ".")); bytes(f); }
      const run = runs.get(i);
      if (run) text(`${run.className}\n${run.result}`); else int(-1);
    }
    report = execFileSync(java, ["-XX:TieredStopAtLevel=1", "-cp", verifierClasses(), "VerifyClassesTest"], { input: Buffer.concat(parts), encoding: "utf8", maxBuffer: 1 << 30 }).split("\n");
  });
  test("classes compiled by the tests above have frames large enough and load through the HotSpot verifier", { skip }, () => {
    assert.deepEqual(report.filter(line => !line.startsWith("VerifyClassesTest") && line.includes(" FAIL ")), []);
  });
  test("the checks above fail what they are to find wrong in class files javac writes", { skip }, () => {
    assert.deepEqual(report.filter(line => line.startsWith("VerifyClassesTest")), ["VerifyClassesTest: ok"]);
  });
  test("classes known for a while are known no more once taken back, and what they replaced is again", () => {
    const sig: MethodSig = { owner: "lib/Gone", paramTypes: [], returnType: "int", isStatic: true, isPublic: true };
    const source = `public class U { static int x() { return lib.Gone.m() + Integer.valueOf(1).intValue(); } }`;
    const restore = addKnownClasses(
      { "lib/Gone.m()": sig, "java/lang/Integer.intValue()": { ...sig, owner: "java/lang/Integer", isStatic: false, returnType: { className: "java/lang/String" } } },
      new Map([["lib/Gone", { isInterface: false, isPublic: true, superClass: "java/lang/Object", interfaces: [], fields: new Map() }]]), ["lib/Gone"]);
    try {
      // lib.Gone.m() is known, and Integer.intValue() is the one added, which returns a String.
      assert.throws(() => compileSource(source), /cannot assign Ljava\/lang\/String; to I/);
    } finally { restore(); }
    assert.throws(() => compileSource(source), /Cannot find symbol: variable lib/);
    compileSource(`public class U { static int x() { return Integer.valueOf(1).intValue(); } }`);
    // A class known by its name alone, given by an iterator, which gives it once.
    const empty = `public class U { static Object x() { lib.Empty e = null; return e; } }`;
    const restoreEmpty = addKnownClasses({}, new Map(), (function* () { yield "lib/Empty"; })());
    try {
      compileSource(empty);
    } finally { restoreEmpty(); }
    assert.throws(() => compileSource(empty), /Empty/);
  });
  test("a loaded method's type parameter bound may name a later one (JLS 6.3)", () => {
    // The Signature attribute javac writes for
    // `public class Forward { public static <A extends B, B extends Number> A id(A a) }`.
    const id: MethodSig = {
      owner: "lib/Forward", paramTypes: [{ className: "java/lang/Number" }], returnType: { className: "java/lang/Number" },
      isStatic: true, isPublic: true, signature: "<A:TB;B:Ljava/lang/Number;>(TA;)TA;",
    };
    const restore = addKnownClasses({ "lib/Forward.id(Ljava/lang/Number;)": id }, new Map([["lib/Forward", { isInterface: false, isPublic: true, superClass: "java/lang/Object", interfaces: [], fields: new Map() }]]), ["lib/Forward"]);
    try {
      compileSource(`public class UseForward { public static String run() { Integer x = lib.Forward.id(3); return "" + x; } }`);
      assert.throws(() => compileSource(`public class UseForward { public static String run() { String s = lib.Forward.id(3); return s; } }`));
    } finally { restore(); }
  });
});
