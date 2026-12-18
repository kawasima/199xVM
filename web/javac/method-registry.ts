import type { Expr, Type } from "./ast.js";

/** Class shape the compiler needs to emit valid member references. */
export interface KnownClassInfo {
  isInterface: boolean;
  superClass?: string;
  interfaces: string[];
  /** Field name → declared descriptor and static flag. */
  fields: Record<string, { descriptor: string; isStatic: boolean }>;
}

export interface MethodSig {
  owner: string;
  returnType: Type;
  paramTypes: Type[];
  isInterface?: boolean;
  isStatic?: boolean;
  isAbstract?: boolean;
  /** ACC_VARARGS: the last parameter is an array that a call may fill from trailing arguments. */
  isVarargs?: boolean;
}

// VM-specific methods that are not in jdk-shim/bundle.bin.
// Standard JDK classes are registered dynamically before calling compile():
// method signatures via setMethodRegistry(), and owner class names via
// setKnownClassOwners(). The latter lets wildcard import resolution recognize
// shim classes even when a class contributes no callable methods.
// In the browser this happens in loadClassBundle() (index.html).
// In tests this happens at module init (javac.test.ts top-level block).
// Without a loaded shim registry, compile() will fail to resolve JDK method calls.
const BASE_KNOWN_METHODS: Record<string, MethodSig> = {
  // IO (java.lang.IO — JEP 463/512 compact source helper, 199xVM native stub)
  "java/lang/IO.println(Ljava/lang/Object;)": { owner: "java/lang/IO", returnType: "void", paramTypes: [{ className: "java/lang/Object" }], isStatic: true },
  "java/lang/IO.println()": { owner: "java/lang/IO", returnType: "void", paramTypes: [], isStatic: true },
  "java/lang/IO.print(Ljava/lang/Object;)": { owner: "java/lang/IO", returnType: "void", paramTypes: [{ className: "java/lang/Object" }], isStatic: true },
};

let knownMethods: Record<string, MethodSig> = { ...BASE_KNOWN_METHODS };

// ---- Performance indexes (rebuilt on registry mutation) ----
/** Maps "owner.method" → array of {key, sig} for O(1) method group lookup. */
let methodIndex = new Map<string, { key: string; sig: MethodSig }[]>();
/** Set of all known owner class names (internal form) for O(1) hasKnownMethodOwnerPrefix(). */
let ownerSet = new Set<string>();

function rebuildIndexes(): void {
  methodIndex = new Map();
  ownerSet = new Set();
  addToIndexes(knownMethods);
}

/** Add entries to the indexes incrementally (avoids full rebuild). */
function addToIndexes(entries: Record<string, MethodSig>): void {
  for (const key of Object.keys(entries)) {
    const dotIdx = key.indexOf(".");
    if (dotIdx < 0) continue;
    const owner = key.slice(0, dotIdx);
    ownerSet.add(owner);
    const parenIdx = key.indexOf("(", dotIdx);
    const groupKey = parenIdx > 0 ? key.slice(0, parenIdx) : key;
    let group = methodIndex.get(groupKey);
    if (!group) {
      group = [];
      methodIndex.set(groupKey, group);
    }
    // Avoid duplicate entries when the same key is registered again
    if (!group.some(e => e.key === key)) {
      group.push({ key, sig: entries[key] });
    }
  }
}

function addKnownOwners(owners: Iterable<string>): void {
  for (const owner of owners) {
    ownerSet.add(owner);
  }
}

// Build initial indexes
rebuildIndexes();

/** Merge an externally-built method registry into the known methods table. */
export function setMethodRegistry(reg: Record<string, MethodSig>): void {
  knownMethods = { ...knownMethods, ...reg };
  addToIndexes(reg);
}

/** Merge known owner class names into the lookup set. */
export function setKnownClassOwners(owners: Iterable<string>): void {
  addKnownOwners(owners);
}

/** Interface flag, supertypes and fields of classes from loaded bundles and JARs. */
let knownClassInfo: Record<string, KnownClassInfo> = {};

/** Merge class information built by `buildClassInfo`. */
export function setClassInfo(info: Record<string, KnownClassInfo>): void {
  Object.assign(knownClassInfo, info);
}

/** Return class information for a loaded class, or undefined if unknown. */
export function getKnownClassInfo(cls: string): KnownClassInfo | undefined {
  return knownClassInfo[cls];
}

/** Reset the method registry to the built-in defaults (useful for test isolation). */
export function resetMethodRegistry(): void {
  knownMethods = { ...BASE_KNOWN_METHODS };
  knownClassInfo = {};
  rebuildIndexes();
}

export interface FunctionalSig {
  samMethod: string;
  params: Type[];
  returnType: Type;
}

const OBJECT_PUBLIC_INSTANCE_METHODS = new Set([
  "toString()",
  "hashCode()",
  "equals(Ljava/lang/Object;)",
  "getClass()",
  "notify()",
  "notifyAll()",
  "wait()",
  "wait(J)",
  "wait(JI)",
]);

/** Look up a method in knownMethods, falling back to name-only match if exact arg types don't match. */
export function lookupKnownMethod(owner: string, method: string, argDescs: string): MethodSig | undefined {
  const exact = knownMethods[`${owner}.${method}(${argDescs})`];
  if (exact) return exact;
  // Fallback: choose compatible overload by arity and primitive/ref compatibility.
  const group = methodIndex.get(`${owner}.${method}`);
  if (!group) return undefined;
  const wantedArgs = splitDescriptorArgs(argDescs);
  for (const entry of group) {
    const keyArgs = entryArgs(entry.key);
    if (keyArgs.length !== wantedArgs.length) continue;
    if (keyArgs.every((a, i) => argAccepts(a, wantedArgs[i]))) return entry.sig;
  }
  return undefined;
}

/**
 * Find a variable-arity method (JLS 15.12.2.4) whose fixed parameters accept
 * the leading arguments and whose array element type accepts the rest.
 */
export function lookupKnownVarargsMethod(owner: string, method: string, argDescs: string, wantStatic: boolean): MethodSig | undefined {
  const group = methodIndex.get(`${owner}.${method}`);
  if (!group) return undefined;
  const wantedArgs = splitDescriptorArgs(argDescs);
  for (const entry of group) {
    if (!entry.sig.isVarargs || !!entry.sig.isStatic !== wantStatic) continue;
    const keyArgs = entryArgs(entry.key);
    const fixed = keyArgs.length - 1;
    if (wantedArgs.length < fixed) continue;
    const elem = keyArgs[fixed].slice(1);
    const accepted = wantedArgs.every((b, i) => argAccepts(i < fixed ? keyArgs[i] : elem, b));
    if (accepted) return entry.sig;
  }
  return undefined;
}

function entryArgs(key: string): string[] {
  return splitDescriptorArgs(key.slice(key.indexOf("(") + 1, key.indexOf(")")));
}

/** Loose method invocation compatibility of an argument descriptor with a parameter descriptor. */
function argAccepts(param: string, arg: string): boolean {
  if (param === arg) return true;
  const paramRef = param.startsWith("L") || param.startsWith("[");
  const argRef = arg.startsWith("L") || arg.startsWith("[");
  if (paramRef && argRef) return true;
  // Boxing: a primitive argument fits a class-typed parameter (int → Object), never an array.
  return param.startsWith("L") && !argRef;
}

export function findKnownMethodByArity(owner: string, method: string, arity: number, wantStatic: boolean): MethodSig | undefined {
  const group = methodIndex.get(`${owner}.${method}`);
  if (!group) return undefined;
  for (const entry of group) {
    const isStatic = entry.sig.isStatic ?? false;
    if (isStatic !== wantStatic) continue;
    if (entry.sig.paramTypes.length === arity) return entry.sig;
  }
  return undefined;
}

export function findKnownFunctionalInterface(owner: string): FunctionalSig | undefined {
  const prefix = `${owner}.`;
  const candidates: { name: string; sig: MethodSig }[] = [];
  // Filter method groups by owner prefix (still iterates all groups)
  for (const [groupKey, group] of methodIndex) {
    if (!groupKey.startsWith(prefix)) continue;
    const methodName = groupKey.slice(prefix.length);
    for (const entry of group) {
      const open = entry.key.indexOf("(");
      const end = entry.key.indexOf(")");
      if (open < 0 || end < 0) continue;
      const signatureKey = `${methodName}(${entry.key.slice(open + 1, end)})`;
      if (methodName === "<init>" || OBJECT_PUBLIC_INSTANCE_METHODS.has(signatureKey)) continue;
      const sig = entry.sig;
      if (!sig.isInterface || sig.isStatic) continue;
      if (sig.isAbstract === false) continue;
      candidates.push({ name: methodName, sig });
    }
  }
  if (candidates.length !== 1) return undefined;
  return {
    samMethod: candidates[0].name,
    params: candidates[0].sig.paramTypes,
    returnType: candidates[0].sig.returnType,
  };
}

function splitDescriptorArgs(descs: string): string[] {
  const args: string[] = [];
  for (let i = 0; i < descs.length;) {
    if (descs[i] === "[") {
      let j = i;
      while (descs[j] === "[") j++;
      if (descs[j] === "L") {
        const semi = descs.indexOf(";", j);
        args.push(descs.slice(i, semi + 1));
        i = semi + 1;
      } else {
        args.push(descs.slice(i, j + 1));
        i = j + 1;
      }
      continue;
    }
    if (descs[i] === "L") {
      const semi = descs.indexOf(";", i);
      args.push(descs.slice(i, semi + 1));
      i = semi + 1;
      continue;
    }
    args.push(descs[i]);
    i++;
  }
  return args;
}

export function hasFunctionalArg(args: Expr[]): boolean {
  return args.some(a => a.kind === "lambda" || a.kind === "methodRef");
}

export function hasKnownMethodOwnerPrefix(owner: string): boolean {
  return ownerSet.has(owner);
}

/** Return all known class names (internal form, e.g. "java/util/ArrayList"). */
export function getKnownClassNames(): string[] {
  return [...ownerSet];
}

/** Return all known classes under a given package prefix. */
export function getKnownClassesByPackage(pkg: string): string[] {
  const prefix = pkg + "/";
  return [...ownerSet].filter(c => c.startsWith(prefix) && !c.includes("/", prefix.length));
}

/** Return all methods for a given owner class. */
export function getMethodsForClass(owner: string): { name: string; sig: MethodSig }[] {
  const prefix = `${owner}.`;
  const results: { name: string; sig: MethodSig }[] = [];
  for (const [groupKey, group] of methodIndex) {
    if (!groupKey.startsWith(prefix)) continue;
    const methodName = groupKey.slice(prefix.length);
    for (const entry of group) {
      results.push({ name: methodName, sig: entry.sig });
    }
  }
  return results;
}
