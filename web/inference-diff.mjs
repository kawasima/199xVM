// Differential test of generic type inference against the JDK's javac.
//
//   node web/inference-diff.mjs [seed] [count] [compiler]
//
// Generates `count` small programs from `seed`, each an assignment of a nested
// generic invocation to a target, or a comparison, cast or instanceof of two
// wildcard-parameterized types. Every program is compiled by javac (from
// JAVA_HOME, else on the PATH) and by web/javac.js, or the build of it at the
// path `compiler`, and each one that one of the two accepts and the other
// rejects is printed, with what ours said. With ECJ set to the path of an
// Eclipse compiler jar, each such program also gets ecj's verdict, a second
// reading of JLS 18 where javac's own order of resolution decides. Run
// `make javac` first, or `make inference-diff SEED=n COUNT=n`.
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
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

function program(name) {
  if (random() < 0.25) {
    const s = pick(WILDCARDS), t = pick(WILDCARDS);
    const body = pick(["boolean r = p == q;", `Object r = (${t}) p;`, `boolean r = p instanceof ${t.split("<")[0]};`]);
    return `import java.util.*; import java.io.Serializable;\nclass ${name} { static class A {} interface I {} interface J {} static final class F {}\n  static <T extends Number> void m(${s} p, ${t} q) { ${body} } }\n`;
  }
  const target = pick(TARGETS);
  let suffix = pick(["", "", "", ".toString()", ".get(0)", ".hashCode()"]);
  if (suffix === ".get(0)" && target === "var") suffix = "";
  const e = call(2) + suffix;
  const stmt = suffix === ".hashCode()" ? `int v = ${e};` : `${target} v = ${e};`;
  return `import java.util.*; import java.util.function.*; import java.io.Serializable;\nclass ${name} {${DECLS}\n  static void t(boolean cond, List<Integer> ints, List<String> strs, List raw, List<Number> nums, List<? extends Number> extNum, List<? super Integer> supInt) { ${stmt} } }\n`;
}

const dir = mkdtempSync(join(tmpdir(), "inference-diff-"));
const sources = new Map();
for (let i = 0; i < count; i++) {
  const name = `G${String(i).padStart(4, "0")}`;
  sources.set(name, program(name));
  writeFileSync(join(dir, `${name}.java`), sources.get(name));
}

// Each compiler reports every file it rejects in one run.
const files = [...sources.keys()].map(n => join(dir, `${n}.java`));
function rejectedBy(command, args, pattern) {
  try {
    execFileSync(command, [...args, ...files], { encoding: "utf8", stdio: "pipe", maxBuffer: 1 << 28 });
    return new Set();
  } catch (e) {
    return new Set((String(e.stdout ?? "") + String(e.stderr ?? "")).match(pattern) ?? []);
  }
}
const bin = (tool) => process.env.JAVA_HOME ? join(process.env.JAVA_HOME, "bin", tool) : tool;
const rejectedByJavac = rejectedBy(bin("javac"), ["-Xmaxerrs", "100000", "-nowarn", "-d", join(dir, "out")], /G\d{4}(?=\.java:)/g);
const rejectedByEcj = process.env.ECJ
  && rejectedBy(bin("java"), ["-jar", process.env.ECJ, "--release", "25", "-proc:none", "-nowarn", "-d", "none"], /(?<=ERROR in \S*)G\d{4}(?=\.java)/g);

const j = await import(process.argv[4] ? new URL(process.argv[4], `file://${process.cwd()}/`).href : new URL("./javac.js", import.meta.url).href);
const metas = await j.parseJarMeta(new Uint8Array(readFileSync(new URL("../jdk-shim/bundle.bin", import.meta.url))));
j.setKnownClassOwners(metas.map(m => m.name));
j.setMethodRegistry(j.buildMethodRegistry(metas));
j.setClassInfo(j.buildClassInfo(metas));

let differences = 0;
for (const [name, source] of sources) {
  let ours;
  try { j.compile(source, name); ours = undefined; } catch (e) { ours = e.message.split("\n")[0]; }
  if ((ours !== undefined) === rejectedByJavac.has(name)) continue;
  differences++;
  const ecj = rejectedByEcj ? `, ecj ${rejectedByEcj.has(name) ? "rejects" : "accepts"}` : "";
  console.log(`${name}: javac ${rejectedByJavac.has(name) ? "rejects" : "accepts"}${ecj}, ours ${ours === undefined ? "accepts" : `rejects: ${ours}`}`);
  console.log(source.split("\n").filter(l => /static (void|<T)/.test(l)).join("\n"));
}
console.log(`seed ${seed}: javac rejects ${rejectedByJavac.size}${rejectedByEcj ? `, ecj ${rejectedByEcj.size},` : ""} of ${count} programs; ${differences} differ from javac`);
