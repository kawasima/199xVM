// Differential test of generic type inference against the JDK's javac.
//
//   node web/inference-diff.mjs [seed] [count] [compiler]
//
// Generates `count` small programs from `seed`, each an assignment of a nested
// generic invocation to a target, a comparison, cast or instanceof of two
// wildcard-parameterized types, an expression over capture variables bounded
// by arrays (lub, conditional, cast, var), or a parameterized type of a class
// whose type parameter is bounded by another. Every program is compiled by
// javac (from JAVA_HOME, else on the PATH) and by web/javac.js, or the build
// of it at the path `compiler`, and each one that one of the two accepts and
// the other rejects is printed, with what ours said. With ECJ set to the path of an
// Eclipse compiler jar, each such program also gets ecj's verdict, a second
// reading of JLS 18 where javac's own order of resolution decides. A compiler
// that fails to run, or whose output names none of the programs when it fails,
// fails the run: no verdict is taken from it. Run `make javac` first, or
// `make inference-diff SEED=n COUNT=n`.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const seed = Number(process.argv[2] ?? 1), count = Number(process.argv[3] ?? 400);

// mulberry32: the same programs for the same seed on every machine.
let state = seed >>> 0;
const random = () => {
  state = (state + 0x6d2b79f5) >>> 0;
  let t = state;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (xs) => xs[Math.floor(random() * xs.length)];

const DECLS = `
  static class A {} static class B {} static class AA extends A {} interface I {} interface J {} static final class F {}
  static <X> X id(X x) { return x; }
  static <X extends Number> X num(X x) { return x; }
  static <X extends Comparable<X>> X cmp(X x) { return x; }
  static <X> List<X> lst(X x) { return null; }
  static <X> List<? extends X> ext(X x) { return null; }
  static <X> List<? super X> sup(X x) { return null; }
  static <X> X first(List<X> l) { return null; }
  static <X> X firstExt(List<? extends X> l) { return null; }
  static <X> X pick(X a, X b) { return a; }
  static <X, Y> Y apply(X x, Function<X, Y> f) { return null; }
  static <X, Y> Function<X, Y> fn(Function<X, Y> f) { return f; }
  static <X> X make(Supplier<X> s) { return null; }
  static <X extends A> X onlyA() { return null; }
  static <X extends I> X onlyI() { return null; }
  static <X> X both(Class<? super X> a, Class<? super X> b) { return null; }
  static <X> List<X> rawIn(List<X> l) { return l; }
  static <X> X fromRaw(List<X> l, X x) { return x; }
`;
const ARGS = ["1", '"s"', "1.0", "ints", "strs", "raw", "nums", "extNum", "supInt", "new A()", "new B()", "new AA()", "null", 'cond ? 1 : "s"', "cond ? ints : nums"];
const LAMBDAS = ["x -> x", "x -> 1", "x -> x.toString()", "(String x) -> x.length()", "x -> raw", "x -> cond ? x : null"];
const SUPPLIERS = ["() -> 1", '() -> "s"', "() -> raw", "() -> ints", "() -> cond ? 1 : 2L"];
const TARGETS = ["Object", "Integer", "Number", "String", "Comparable<Integer>", "List<Integer>", "List<Number>", "List<? extends Number>", "List<?>", "List", "var", "A", "B", "I", "Function<String, Integer>", "Function<Integer, String>", "Serializable"];
const WILDCARDS = ["List<? extends A>", "List<? extends I>", "List<? extends J>", "List<? extends F>", "List<? extends Number>", "List<? super Integer>", "List<? super Number>", "List<String>", "List<Object>", "List<Integer>", "List<?>", "List", "ArrayList<? extends I>", "Collection<? extends A>", "Set<String>", "List<T>", "List<? extends T>", "List<A>", "List<? extends Comparable<String>>"];

function call(depth) {
  const arg = () => depth > 0 && random() < 0.45 ? call(depth - 1) : pick(ARGS);
  switch (Math.floor(random() * 16)) {
    case 0: return `id(${arg()})`;
    case 1: return `num(${arg()})`;
    case 2: return `cmp(${arg()})`;
    case 3: return `lst(${arg()})`;
    case 4: return `ext(${arg()})`;
    case 5: return `sup(${arg()})`;
    case 6: return `first(${arg()})`;
    case 7: return `firstExt(${arg()})`;
    case 8: return `pick(${arg()}, ${arg()})`;
    case 9: return `apply(${arg()}, ${pick(LAMBDAS)})`;
    case 10: return `fn(${pick(LAMBDAS)})`;
    case 11: return `make(${pick(SUPPLIERS)})`;
    case 12: return pick(["onlyA()", "onlyI()"]);
    case 13: return `both(${pick(["Integer", "String", "Number", "Comparable", "A", "I"])}.class, ${pick(["Integer", "String", "Number", "Serializable", "B", "J"])}.class)`;
    case 14: return `rawIn(${arg()})`;
    default: return `fromRaw(${arg()}, ${arg()})`;
  }
}

// Types over arrays, and the capture variables of `B<? extends String[]>` and the like, whose upper bounds are arrays (JLS 4.10.3, 5.1.10, 15.25).
const ARRAY_ATOMS = ["a.get()", "a2.get()", "b.get()", "p.get()", "o.get()", "q.get()", "s", "n", "i", "l", '"x"', "1", "null"];
const ARRAY_TARGETS = ["Object", "Object[]", "String[]", "Integer[]", "Number[]", "Comparable<?>[]", "Serializable[]", "Cloneable", "Serializable", "int[]", "long[]", "Comparable<?>", "String", "var"];
function arrayStatement() {
  const atom = () => pick(ARRAY_ATOMS);
  const expr = () => pick([`pick(${atom()}, ${atom()})`, `c ? ${atom()} : ${atom()}`, `id(${atom()})`, atom()]);
  const target = pick(ARRAY_TARGETS);
  switch (Math.floor(random() * 4)) {
    case 0: return target === "var" ? `var v = ${expr()}; ${pick(ARRAY_TARGETS.slice(0, -1))} w = v;` : `${target} v = ${expr()};`;
    case 1: return `Object v = (${target === "var" ? "Object[]" : target}) ${expr()};`;
    case 2: return `boolean v = ${expr()} instanceof ${pick(["Object[]", "String[]", "Integer[]", "Cloneable", "Serializable", "int[]", "Number"])};`;
    default: return `${pick(["int v = (", "Object v = ("])}${expr()})${pick([".length", ".clone()", "[0]"])};`;
  }
}

// Classes whose type parameters are bounded by one another, and the type arguments their parameterizations may have (JLS 4.5).
const BOUNDED = { B: "<X, Y extends X>", C: "<X extends Comparable<X>, Y extends List<X>>", D: "<X, Y extends List<? super X>>", E: "<X extends Number, Y extends X>", Q: "<X extends Comparable<? super X>, Y extends X>" };
const ARG_TYPES = ["Object", "Number", "Integer", "String", "Comparable<Integer>", "Comparable<String>", "Runnable", "Thread", "List<Object>", "List<Integer>", "List<? super Integer>", "ArrayList<Number>", "Object[]", "String[]", "Integer[]", "int[]", "Serializable"];
function typeArgument() {
  const t = pick(ARG_TYPES);
  return pick([t, t, `? extends ${t}`, `? extends ${t}`, `? super ${t}`, "?"]);
}

function program(name) {
  const r = random();
  if (r < 0.2) {
    const s = pick(WILDCARDS), t = pick(WILDCARDS);
    const body = pick(["boolean r = p == q;", `Object r = (${t}) p;`, `boolean r = p instanceof ${t.split("<")[0]};`]);
    return { focus: `${s} p, ${t} q: ${body}`, source: `import java.util.*; import java.io.Serializable;\nclass ${name} { static class A {} interface I {} interface J {} static final class F {}\n  static <T extends Number> void m(${s} p, ${t} q) { ${body} } }\n` };
  }
  if (r < 0.35) {
    const stmt = arrayStatement();
    return { focus: stmt, source: `import java.util.*; import java.io.Serializable;\nclass ${name} { static class B<X> { X get() { return null; } }\n  static <X> X pick(X a, X b) { return a; } static <X> X id(X x) { return x; }\n  static void m(boolean c, B<? extends String[]> a, B<? extends String[]> a2, B<? extends Integer[]> b, B<? extends int[]> p, B<? extends Object[]> o, B<? super String[]> q, String[] s, Integer[] n, int[] i, long[] l) { ${stmt} } }\n` };
  }
  if (r < 0.45) {
    const cls = pick(Object.keys(BOUNDED));
    const type = `${cls}<${typeArgument()}, ${typeArgument()}>`;
    return { focus: `${cls}${BOUNDED[cls]}: ${type}`, source: `import java.util.*; import java.io.Serializable;\nclass ${name} { ${Object.entries(BOUNDED).map(([k, v]) => `static class ${k}${v} {}`).join(" ")}\n  static ${type} f; }\n` };
  }
  const target = pick(TARGETS);
  let suffix = pick(["", "", "", ".toString()", ".get(0)", ".hashCode()"]);
  if (suffix === ".get(0)" && target === "var") suffix = "";
  const e = call(2) + suffix;
  const stmt = suffix === ".hashCode()" ? `int v = ${e};` : `${target} v = ${e};`;
  return { focus: stmt, source: `import java.util.*; import java.util.function.*; import java.io.Serializable;\nclass ${name} {${DECLS}\n  static void t(boolean cond, List<Integer> ints, List<String> strs, List raw, List<Number> nums, List<? extends Number> extNum, List<? super Integer> supInt) { ${stmt} } }\n` };
}

const dir = mkdtempSync(join(tmpdir(), "inference-diff-"));
process.on("exit", () => rmSync(dir, { recursive: true, force: true }));
// Our class files, a directory for each program.
const classDir = join(dir, "ours");
mkdirSync(classDir);
const programs = new Map();
for (let i = 0; i < count; i++) {
  const name = `G${i}`;
  programs.set(name, program(name));
  writeFileSync(join(dir, `${name}.java`), programs.get(name).source);
}

/**
 * The programs `command` rejects, compiling them in batches. A batch whose
 * compiler does not run to an exit, exits with a status other than 0 or
 * `failed`, the one it reports compile errors with, or fails without naming
 * one of its programs in an error, ends the run.
 */
function rejectedBy(tool, command, args, failed, error) {
  const names = [...programs.keys()], rejected = new Set();
  for (let k = 0; k < names.length; k += 500) {
    const batch = names.slice(k, k + 500);
    const run = spawnSync(command, [...args, ...batch.map(n => join(dir, `${n}.java`))], { encoding: "utf8", maxBuffer: 1 << 30 });
    const output = `${run.stdout ?? ""}${run.stderr ?? ""}`;
    const named = new Set([...output.matchAll(error)].map(m => m[1]).filter(n => programs.has(n)));
    if (run.error || run.status !== 0 && run.status !== failed || (run.status === failed) !== (named.size > 0)) {
      throw new Error(`${tool} failed on ${batch[0]}..${batch.at(-1)}: ${run.error?.message ?? `status ${run.status}, signal ${run.signal}`}\n${output.slice(0, 2000)}`);
    }
    for (const n of named) rejected.add(n);
  }
  return rejected;
}
const bin = (tool) => process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", tool) : tool;
const rejectedByJavac = rejectedBy("javac", bin("javac"), ["-J-Duser.language=en", "-Xmaxerrs", "100000", "-nowarn", "-d", join(dir, "out")], 1, /(?:^|[\\/])(G\d+)\.java:\d+: error:/gm);
const rejectedByEcj = process.env.ECJ
  && rejectedBy("ecj", bin("java"), ["-jar", process.env.ECJ, "--release", "25", "-proc:none", "-nowarn", "-d", "none"], 255, /ERROR in \S*?(G\d+)\.java/g);

const j = await import(process.argv[4] ? new URL(process.argv[4], `file://${process.cwd()}/`).href : new URL("./javac.js", import.meta.url).href);
const metas = await j.parseJarMeta(new Uint8Array(readFileSync(new URL("../jdk-shim/bundle.bin", import.meta.url))));
j.setKnownClassOwners(metas.map(m => m.name));
j.setMethodRegistry(j.buildMethodRegistry(metas));
j.setClassInfo(j.buildClassInfo(metas));

// What ours says of each program: undefined where it accepts it, else its error.
const verdicts = new Map();
for (const [name, { source }] of programs) {
  try {
    const out = join(classDir, name);
    mkdirSync(out);
    for (const c of j.compileToClassFiles(source, name)) writeFileSync(join(out, `${c.name.replaceAll("/", ".")}.class`), c.bytes);
    verdicts.set(name, undefined);
  } catch (e) { verdicts.set(name, e.message.split("\n")[0]); }
}

// The classes of each program ours accepts go through HotSpot's verifier (web/VerifyClasses.java): accepting a
// program javac accepts is no agreement when its class files do not load.
const unverified = new Map();
const accepted = [...verdicts].filter(([, v]) => v === undefined).map(([n]) => n);
for (let k = 0; k < accepted.length; k += 500) {
  const run = spawnSync(bin("java"), [new URL("./VerifyClasses.java", import.meta.url).pathname, ...accepted.slice(k, k + 500).map(n => join(classDir, n))], { encoding: "utf8", maxBuffer: 1 << 30 });
  if (run.error || run.status !== 0) throw new Error(`VerifyClasses failed: ${run.error?.message ?? `status ${run.status}`}\n${(run.stderr ?? "").slice(0, 2000)}`);
  for (const line of run.stdout.split("\n")) {
    const [n, cls, result, ...reason] = line.split(" ");
    if (result === "FAIL" && !unverified.has(n)) unverified.set(n, `${cls}: ${reason.join(" ").slice(0, 200)}`);
  }
}

let differences = 0;
for (const [name, { focus }] of programs) {
  const ours = verdicts.get(name), bad = unverified.get(name);
  if (!bad && (ours !== undefined) === rejectedByJavac.has(name)) continue;
  differences++;
  const ecj = rejectedByEcj ? `, ecj ${rejectedByEcj.has(name) ? "rejects" : "accepts"}` : "";
  const what = bad ? `accepts, and HotSpot rejects ${bad}` : ours === undefined ? "accepts" : `rejects: ${ours}`;
  console.log(`${name}: javac ${rejectedByJavac.has(name) ? "rejects" : "accepts"}${ecj}, ours ${what}`);
  console.log(`  ${focus}`);
}
console.log(`seed ${seed}: javac rejects ${rejectedByJavac.size}${rejectedByEcj ? `, ecj ${rejectedByEcj.size},` : ""} of ${count} programs; ${differences} differ from javac`);
