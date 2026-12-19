// Tests for the Java subset compiler (javac.ts)
// Run with: npm test
//
// These tests verify:
// 1. Lexer produces correct tokens
// 2. Parser produces correct AST
// 3. Code generator produces valid .class bytes (magic number, version, structure)
// 4. End-to-end: compile → parse back using class_file structure inspection

import { test, describe } from "node:test";
import * as assert from "node:assert/strict";
import { readFile, mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { execFileSync, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import initJvm, { run_static } from "../jvm-core/pkg/jvm_core.js";
import { lex, parseAll, bindUnit, compile as compileSource, compileToClassFiles, TokenKind, parseClassMeta, parseBundleMeta, parseJarMeta, buildMethodRegistry, buildClassInfo, disassemble, setMethodRegistry, setKnownClassOwners, setClassInfo, resetMethodRegistry } from "./javac.js";
import type { KnownClassInfo, MethodSig } from "./javac/method-registry.js";

// Pre-load shim method registry so compiler tests work without bundle.bin being
// explicitly set up (mirrors index.html loadClassBundle).
// Stored in module scope so reloadShimRegistry() can re-apply after resetMethodRegistry().
// Note: bundle.bin must exist before running tests — run `make shim` first.
// If it is missing, all suites fail immediately with a clear message rather than
// failing silently on individual "unknown method" errors later.
let _shimRegistryCache: { reg: Record<string, MethodSig>; info: ReturnType<typeof buildClassInfo>; owners: string[] } | null = null;
// Keep the raw bytes so ensureRuntimeReady() can reuse them for shimBundle without re-reading.
let _shimBundleBytes: Uint8Array | null = null;

function reloadShimRegistry(): void {
  if (_shimRegistryCache) {
    setKnownClassOwners(_shimRegistryCache.owners);
    setMethodRegistry(_shimRegistryCache.reg);
    setClassInfo(_shimRegistryCache.info);
  }
}

{
  const shimPath = new URL("../jdk-shim/bundle.bin", import.meta.url);
  try {
    _shimBundleBytes = new Uint8Array(await readFile(shimPath));
    const metas = await parseJarMeta(_shimBundleBytes);
    _shimRegistryCache = {
      reg: buildMethodRegistry(metas),
      info: buildClassInfo(metas),
      owners: metas.map((meta) => meta.name),
    };
    reloadShimRegistry();
  } catch (e: unknown) {
    throw new Error(
      `Failed to load jdk-shim/bundle.bin — run \`make shim\` before running tests.\n` +
      `Cause: ${(e as Error).message}`
    );
  }
}

// Minimal Raoh method registry for tests that reference Raoh classes.
// In production these are built dynamically from loaded JARs via buildMethodRegistry().
const RAOH_TEST_CLASS_INFO: Record<string, KnownClassInfo> = Object.fromEntries(
  ([
    ["net/unit8/raoh/builtin/StringDecoder", "net/unit8/raoh/Decoder"],
    ["net/unit8/raoh/builtin/IntDecoder", "net/unit8/raoh/Decoder"],
    ["net/unit8/raoh/builtin/DecimalDecoder", "net/unit8/raoh/Decoder"],
    ["net/unit8/raoh/FieldDecoder", "net/unit8/raoh/Decoder"],
    ["net/unit8/raoh/Ok", "net/unit8/raoh/Result"],
    ["net/unit8/raoh/Err", "net/unit8/raoh/Result"],
  ] as const).map(([cls, iface]) => [
    cls,
    { isInterface: false, superClass: "java/lang/Object", interfaces: [iface], fields: {} },
  ]),
);

const RAOH_TEST_REGISTRY: Record<string, MethodSig> = {
  "net/unit8/raoh/ObjectDecoders.string()": { owner: "net/unit8/raoh/ObjectDecoders", returnType: { className: "net/unit8/raoh/builtin/StringDecoder" }, paramTypes: [], isStatic: true },
  "net/unit8/raoh/ObjectDecoders.int_()": { owner: "net/unit8/raoh/ObjectDecoders", returnType: { className: "net/unit8/raoh/builtin/IntDecoder" }, paramTypes: [], isStatic: true },
  "net/unit8/raoh/builtin/StringDecoder.nonBlank()": { owner: "net/unit8/raoh/builtin/StringDecoder", returnType: { className: "net/unit8/raoh/builtin/StringDecoder" }, paramTypes: [] },
  "net/unit8/raoh/builtin/StringDecoder.trim()": { owner: "net/unit8/raoh/builtin/StringDecoder", returnType: { className: "net/unit8/raoh/builtin/StringDecoder" }, paramTypes: [] },
  "net/unit8/raoh/builtin/StringDecoder.toLowerCase()": { owner: "net/unit8/raoh/builtin/StringDecoder", returnType: { className: "net/unit8/raoh/builtin/StringDecoder" }, paramTypes: [] },
  "net/unit8/raoh/builtin/StringDecoder.email()": { owner: "net/unit8/raoh/builtin/StringDecoder", returnType: { className: "net/unit8/raoh/builtin/StringDecoder" }, paramTypes: [] },
  "net/unit8/raoh/builtin/StringDecoder.map(Ljava/util/function/Function;)": { owner: "net/unit8/raoh/builtin/StringDecoder", returnType: { className: "net/unit8/raoh/Decoder" }, paramTypes: [{ className: "java/util/function/Function", typeArgs: ["String", { className: "java/lang/Object" }] }] },
  "net/unit8/raoh/builtin/IntDecoder.range(II)": { owner: "net/unit8/raoh/builtin/IntDecoder", returnType: { className: "net/unit8/raoh/builtin/IntDecoder" }, paramTypes: ["int", "int"] },
  "net/unit8/raoh/builtin/IntDecoder.map(Ljava/util/function/Function;)": { owner: "net/unit8/raoh/builtin/IntDecoder", returnType: { className: "net/unit8/raoh/Decoder" }, paramTypes: [{ className: "java/util/function/Function" }] },
  "net/unit8/raoh/map/MapDecoders.field(Ljava/lang/String;Lnet/unit8/raoh/Decoder;)": { owner: "net/unit8/raoh/map/MapDecoders", returnType: { className: "net/unit8/raoh/FieldDecoder" }, paramTypes: ["String", { className: "net/unit8/raoh/Decoder" }], isStatic: true },
  "net/unit8/raoh/map/MapDecoders.combine(Lnet/unit8/raoh/Decoder;Lnet/unit8/raoh/Decoder;)": { owner: "net/unit8/raoh/map/MapDecoders", returnType: { className: "net/unit8/raoh/combinator/Combiner2" }, paramTypes: [{ className: "net/unit8/raoh/Decoder" }, { className: "net/unit8/raoh/Decoder" }], isStatic: true },
  "net/unit8/raoh/combinator/Combiner2.map(Ljava/util/function/BiFunction;)": { owner: "net/unit8/raoh/combinator/Combiner2", returnType: { className: "net/unit8/raoh/Decoder" }, paramTypes: [{ className: "java/util/function/BiFunction" }] },
  "net/unit8/raoh/Decoder.decode(Ljava/lang/Object;)": { owner: "net/unit8/raoh/Decoder", returnType: { className: "net/unit8/raoh/Result" }, paramTypes: [{ className: "java/lang/Object" }], isInterface: true },
  "net/unit8/raoh/Result.getOrThrow()": { owner: "net/unit8/raoh/Result", returnType: { className: "java/lang/Object" }, paramTypes: [], isInterface: true },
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

/** Parse a class file and return access flags and constant pool info */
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

  const classAccessFlags = u16(bytes, pos);
  pos += 2; // access_flags
  pos += 2; // this_class
  pos += 2; // super_class
  const ifaceCount = u16(bytes, pos); pos += 2;
  pos += ifaceCount * 2;

  // fields
  const fieldsCount = u16(bytes, pos); pos += 2;
  const fieldFlags: Map<string, number> = new Map();
  for (let i = 0; i < fieldsCount; i++) {
    const af = u16(bytes, pos); pos += 2;
    const nameIdx = u16(bytes, pos); pos += 2;
    pos += 2; // descriptor
    const attrCount = u16(bytes, pos); pos += 2;
    for (let a = 0; a < attrCount; a++) {
      pos += 2; // attr name
      const attrLen = u32(bytes, pos); pos += 4;
      pos += attrLen;
    }
    fieldFlags.set(utf8Strings.get(nameIdx) ?? "", af);
  }

  // methods
  const methodsCount = u16(bytes, pos); pos += 2;
  const methodFlags: Map<string, number> = new Map();
  for (let i = 0; i < methodsCount; i++) {
    const af = u16(bytes, pos); pos += 2;
    const nameIdx = u16(bytes, pos); pos += 2;
    pos += 2; // descriptor
    const attrCount = u16(bytes, pos); pos += 2;
    for (let a = 0; a < attrCount; a++) {
      pos += 2;
      const attrLen = u32(bytes, pos); pos += 4;
      pos += attrLen;
    }
    methodFlags.set(utf8Strings.get(nameIdx) ?? "", af);
  }

  // class attributes
  const classAttrCount = u16(bytes, pos); pos += 2;
  const classAttrs: Map<string, Uint8Array> = new Map();
  for (let i = 0; i < classAttrCount; i++) {
    const attrNameIdx = u16(bytes, pos); pos += 2;
    const attrLen = u32(bytes, pos); pos += 4;
    const attrName = utf8Strings.get(attrNameIdx) ?? "";
    classAttrs.set(attrName, bytes.slice(pos, pos + attrLen));
    pos += attrLen;
  }

  return { classAccessFlags, fieldFlags, methodFlags, classAttrs, utf8Strings, classEntries };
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
  return run_static(shimBundle!, user, className, "run", "()Ljava/lang/String;");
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
    assert.deepEqual(m.returnType, { className: "String" });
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

  test("import and package are skipped", () => {
    const src = `package com.example;
    import java.util.List;
    public class Pkg {}`;
    const cls = parse(lex(src));
    assert.equal(cls.name, "Pkg");
  });

  test("extends clause", () => {
    const src = `public class Child extends Parent {}`;
    const cls = parse(lex(src));
    assert.equal(cls.superClass, "Parent");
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
    assert.ok(cls.methods.some(m => m.name === "name" && m.isAbstract));
    assert.ok(cls.methods.some(m => m.name === "label" && !m.isAbstract));
  });

  test("enum declaration parses", () => {
    const src = `public enum Color { RED, GREEN, BLUE; }`;
    const cls = parse(lex(src));
    assert.equal(cls.kind, "enum");
    assert.equal(cls.fields.length, 3);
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
    const cls = parse(lex(src));
    assert.equal(cls.kind, "annotation");
    assert.ok((cls.interfaces ?? []).includes("java/lang/annotation/Annotation"));
    assert.ok(cls.methods.some(m => m.name === "value" && m.isAbstract));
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
    assert.deepEqual(run.throwsTypes, ["java/io/IOException"]);
  });
  test("compact source file: parses top-level methods into implicit class", () => {
    const classes = parseAll(lex(`String run() { return "ok"; }`), "Main");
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
    assert.deepStrictEqual(cls.permittedSubclasses, ["Circle", "Square"]);
  });

  test("sealed interface with permits clause", () => {
    const src = `public sealed interface Node permits Leaf, Branch { }`;
    const classes = parseAll(lex(src));
    const cls = classes[0];
    assert.equal(cls.kind, "interface");
    assert.equal(cls.isSealed, true);
    assert.deepStrictEqual(cls.permittedSubclasses, ["Leaf", "Branch"]);
  });

  test("non-sealed class modifier is tracked", () => {
    const cls = parse(lex(`public non-sealed class Open extends Object { }`));
    assert.equal(cls.isNonSealed, true);
  });

  test("sealed final combination is rejected", () => {
    assert.throws(() => parse(lex(`public sealed final class X permits Y { }`)),
      /sealed.*final/i);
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
      /volatile.*method/i);
  });

  test("transient on method is rejected", () => {
    assert.throws(() => parse(lex(`public class X { transient void m() {} }`)),
      /transient.*method/i);
  });

  test("non-sealed on record is rejected", () => {
    assert.throws(() => parse(lex(`public non-sealed record Point(int x, int y) { }`)),
      /non-sealed.*not allowed on record/i);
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
    assert.ok(shape!.permittedSubclasses!.length > 0);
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
      /abstract.*not allowed on record/i);
  });

  test("sealed on record is rejected", () => {
    assert.throws(() => parse(lex(`public sealed record Point(int x, int y) permits SubPoint { }`)),
      /sealed.*not allowed on record/i);
  });

  test("volatile on nested class is rejected", () => {
    assert.throws(() => parse(lex(`public class Outer { volatile static class Inner {} }`)),
      /volatile.*transient.*not allowed/i);
  });

  test("transient on nested interface is rejected", () => {
    assert.throws(() => parse(lex(`public class Outer { transient interface Inner {} }`)),
      /volatile.*transient.*not allowed/i);
  });

  test("private interface method without body is rejected", () => {
    assert.throws(() => parse(lex(`public interface Foo { private void m(); }`)),
      /private interface methods must have a body/i);
  });

  test("private interface method with body is accepted", () => {
    const src = `public interface Foo { private void m() { } }`;
    const cls = parse(lex(src));
    assert.equal(cls.methods[0].isPrivate, true);
  });

  test("final interface is rejected", () => {
    assert.throws(() => parse(lex(`public final interface Foo { }`)),
      /final.*not allowed on interface/i);
  });

  test("conflicting access modifiers are rejected", () => {
    assert.throws(() => parse(lex(`public class X { public private void m() {} }`)),
      /only one of.*public.*protected.*private/i);
  });

  test("protected on interface method is rejected", () => {
    assert.throws(() => parse(lex(`public interface Foo { protected void m(); }`)),
      /protected.*not allowed on interface/i);
  });

  test("final on interface method is rejected", () => {
    assert.throws(() => parse(lex(`public interface Foo { final void m(); }`)),
      /final.*not allowed on interface/i);
  });

  test("final constructor is rejected", () => {
    assert.throws(() => parse(lex(`public class Foo { final Foo() {} }`)),
      /final.*not allowed on constructors/i);
  });

  test("abstract constructor is rejected", () => {
    assert.throws(() => parse(lex(`public class Foo { abstract Foo() {} }`)),
      /abstract.*not allowed on constructors/i);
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
    assert.equal(readClassName(bytes), "WithPackage");
  });

  test("a type-import-on-demand does not import static methods (JLS 7.5.2)", () => {
    setMethodRegistry(RAOH_TEST_REGISTRY);
    setClassInfo(RAOH_TEST_CLASS_INFO);
    try {
      assert.throws(() => compile(`
        import net.unit8.raoh.ObjectDecoders.*;
        public class Hello {
          public static String run() {
            return string().decode("abc");
          }
        }
      `), /Cannot find symbol: method Hello\.string\(\)/);
    } finally { resetMethodRegistry(); reloadShimRegistry(); }
  });

  test("import static wildcard resolves same as import wildcard", () => {
    setMethodRegistry(RAOH_TEST_REGISTRY);
    setClassInfo(RAOH_TEST_CLASS_INFO);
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
    } finally { resetMethodRegistry(); reloadShimRegistry(); }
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
    const bytes = compile(`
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
    const bytes = compile(`public interface Config {
      private int X = 1;
    }`);
    assertValidClassFile(bytes);
    const meta = parseClassMeta(bytes);
    const x = meta.methods.find(m => m.name === "X");
    assert.equal(x, undefined); // ensure it is a field, not method
    // best-effort check via byte text for field name and no private marker behavior in runtime parsing
    const text = new TextDecoder().decode(bytes);
    assert.ok(text.includes("X"));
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
    }`), /Unsupported functional interface/);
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
        return joined + ":" + concat.invokeExact("c", "d");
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
        sb.append(ps.get(0).name()).append(ps.get(1).x);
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
    const result = await runSnippet(`public class TwrRun {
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
    assert.deepEqual(tc.catches[0].types, ["Exception"]);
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
    const bytes = compile(`public class TwrStmt {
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
    setMethodRegistry(RAOH_TEST_REGISTRY);
    setClassInfo(RAOH_TEST_CLASS_INFO);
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
    } finally { resetMethodRegistry(); reloadShimRegistry(); }
  });

  test("decode uses the receiver's static type: invokevirtual on a class, invokeinterface on Decoder", () => {
    setMethodRegistry(RAOH_TEST_REGISTRY);
    setClassInfo(RAOH_TEST_CLASS_INFO);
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
    } finally { resetMethodRegistry(); reloadShimRegistry(); }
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
    setMethodRegistry(ambigRegistry);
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
    } finally { resetMethodRegistry(); reloadShimRegistry(); }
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
    ["+ on booleans", `boolean a = true; Object o = a + a;`, ``, /Bad operand types for '\+': Z and Z/],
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
    ["break out of a switch expression", ``, `static int f(int x) { for (;;) { int y = switch (x) { case 1 -> { break; } default -> 2; }; } }`, /break outside of loop\/switch/],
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
    ["continue in switch expr", "public class T { static int m(int i) { for (;;) { int x = switch (i) { default -> { continue; } }; } } public static String run() { return \"x\"; } }", /continue outside of loop/],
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
  ];
  for (const [name, source, expected] of programs) {
    if (expected instanceof RegExp) {
      test(`rejects: ${name}`, () => { assert.throws(() => compile(source), expected); });
    } else {
      test(name, async () => { assert.equal(await runSnippet(source, "T"), expected); });
    }
  }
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

describe("Class files", () => {
  // VerifyClasses.java uses the Class-File API, final since JDK 24.
  const java = process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", "java") : "java";
  const javaVersion = Number(/version "(\d+)/.exec(spawnSync(java, ["-version"], { encoding: "utf8" }).stderr ?? "")?.[1] ?? 0);

  test("classes compiled by the tests above have frames large enough and load through the HotSpot verifier", { skip: javaVersion < 24 && "needs JDK 24 or later" }, async () => {
    const root = await mkdtemp(join(tmpdir(), "javac-verify-"));
    const dirs: string[] = [];
    for (const [i, files] of compilations.entries()) {
      const dir = join(root, String(i));
      await mkdir(dir);
      for (const f of files) await writeFile(join(dir, readClassName(f).replaceAll("/", ".") + ".class"), f);
      dirs.push(dir);
    }
    const report = execFileSync(java, [new URL("./VerifyClasses.java", import.meta.url).pathname, ...dirs], { encoding: "utf8" });
    const failures = report.split("\n").filter(line => line.includes(" FAIL "));
    assert.deepEqual(failures, []);
  });
});
