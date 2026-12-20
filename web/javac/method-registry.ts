import type { Type, TypeParam } from "./ast.js";
import { parseClassSignature, typeParamsByName, type GenericClass } from "./generics.js";

/** Class shape the compiler needs to emit valid member references. */
export interface KnownClassInfo {
  isInterface: boolean;
  /** The access the class is declared with: as a member class, any of the three (JLS 6.6.1). */
  isPublic?: boolean;
  isPrivate?: boolean;
  isProtected?: boolean;
  isFinal?: boolean;
  isAbstract?: boolean;
  superClass?: string;
  interfaces: string[];
  /**
   * Field name → declared descriptor, static flag, access, generic signature,
   * ConstantValue and ACC_ENUM. A table keyed by names a Java source may
   * write is a Map, which has no keys but those put in it: an object has
   * those of Object.prototype too (`constructor`, `toString`, `__proto__`).
   */
  fields: Map<string, KnownField>;
  /** Class Signature attribute: type parameters and generic supertypes (JVMS 4.7.9.1). */
  signature?: string;
  /** A sealed class's PermittedSubclasses attribute (JVMS 4.7.31). */
  permittedSubclasses?: string[];
  /** For an inner member class, the class whose object encloses its objects (JLS 8.1.3), which its constructors take first. */
  outer?: string;
  /** For a member class, the class that declares it (JLS 8.5). */
  declaredIn?: string;
  /** A local or anonymous class (JLS 14.3, 15.9.5), which no name of the source names. */
  isLocal?: boolean;
  /** The member classes the class declares, by simple name (JLS 8.5). */
  memberTypes?: Map<string, string>;
}

export interface KnownField {
  descriptor: string;
  isStatic: boolean;
  isPublic?: boolean;
  isPrivate?: boolean;
  isProtected?: boolean;
  isFinal?: boolean;
  signature?: string;
  constant?: number | bigint | string;
  isEnumConstant?: boolean;
}

export interface MethodSig {
  owner: string;
  returnType: Type;
  paramTypes: Type[];
  isInterface?: boolean;
  isStatic?: boolean;
  /** Private methods are not inherited (JLS 8.4.8). */
  isPrivate?: boolean;
  isPublic?: boolean;
  isProtected?: boolean;
  isFinal?: boolean;
  isAbstract?: boolean;
  /** ACC_VARARGS: the last parameter is an array that a call may fill from trailing arguments. */
  isVarargs?: boolean;
  /** Signature polymorphic (JVMS 2.9.3): a call passes its own argument types. */
  isSignaturePolymorphic?: boolean;
  /** Method Signature attribute: type parameters and generic parameter and return types. */
  signature?: string;
  /** The classes of the throws clause (JVMS 4.7.5). */
  throws?: string[];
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

// ---- Performance indexes ----
/** Maps "owner.method" → array of {key, sig} for O(1) method group lookup. */
const methodIndex = new Map<string, { key: string; sig: MethodSig }[]>();
/** Maps owner → the methods it declares, with their names. */
const ownerMethods = new Map<string, Map<string, { name: string; sig: MethodSig }>>();
/** Set of all known owner class names (internal form) for O(1) hasKnownMethodOwnerPrefix(). */
const ownerSet = new Set<string>();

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
    // A key registered again replaces the earlier entry.
    const existing = group.findIndex(e => e.key === key);
    if (existing >= 0) {
      group[existing] = { key, sig: entries[key] };
    } else {
      group.push({ key, sig: entries[key] });
    }
    let declared = ownerMethods.get(owner);
    if (!declared) {
      declared = new Map();
      ownerMethods.set(owner, declared);
    }
    declared.set(key, { name: groupKey.slice(dotIdx + 1), sig: entries[key] });
  }
}

addToIndexes(BASE_KNOWN_METHODS);

/** Merge an externally-built method registry into the known methods table. */
export function setMethodRegistry(reg: Record<string, MethodSig>): void {
  addToIndexes(reg);
}

/** Merge known owner class names into the lookup set. */
export function setKnownClassOwners(owners: Iterable<string>): void {
  for (const owner of owners) ownerSet.add(owner);
}

/** Interface flag, supertypes and fields of classes from loaded bundles and JARs, by binary name. */
const knownClassInfo = new Map<string, KnownClassInfo>();

/** Merge class information built by `buildClassInfo`. */
export function setClassInfo(info: ReadonlyMap<string, KnownClassInfo>): void {
  for (const [cls, i] of info) knownClassInfo.set(cls, i);
  classesChanged++;
}

/** Changes to the classes known, which KnownClassesCache counts. */
let classesChanged = 0;

/**
 * A cache of what is derived from loaded classes, by an object of the
 * registry: a class's information, a method's or a field's. What is derived
 * from one depends on other classes, by name, as an inner class's signatures
 * on the type parameters of the classes it is in, so every change to the
 * classes known empties every cache.
 */
export class KnownClassesCache<K extends object, V> {
  private values = new WeakMap<K, V>();
  private madeAt = classesChanged;

  get(key: K): V | undefined {
    return this.current().get(key);
  }

  set(key: K, value: V): void {
    this.current().set(key, value);
  }

  private current(): WeakMap<K, V> {
    if (this.madeAt !== classesChanged) {
      this.values = new WeakMap();
      this.madeAt = classesChanged;
    }
    return this.values;
  }
}

/** Return class information for a loaded class, or undefined if unknown. */
export function getKnownClassInfo(cls: string): KnownClassInfo | undefined {
  return knownClassInfo.get(cls);
}

/**
 * Know the classes of `owners`, `reg` and `info` as well, as the set functions
 * do, and return what takes them back: what was known before, and no more. It
 * costs what the classes added take, not what was known before, so that a
 * compilation may see classes of its own for a while (test isolation).
 */
export function addKnownClasses(reg: Record<string, MethodSig>, info: ReadonlyMap<string, KnownClassInfo>, ownerNames: Iterable<string>): () => void {
  const owners = [...ownerNames];
  const groups = new Map<string, { key: string; sig: MethodSig }[] | undefined>();
  const declared = new Map<string, Map<string, { name: string; sig: MethodSig }> | undefined>();
  const classes = new Map<string, KnownClassInfo | undefined>();
  const named = [...owners, ...Object.keys(reg).map(key => key.slice(0, key.indexOf(".")))].filter(owner => !ownerSet.has(owner));
  for (const key of Object.keys(reg)) {
    const groupKey = key.slice(0, key.indexOf("(") >= 0 ? key.indexOf("(") : key.length);
    if (!groups.has(groupKey)) groups.set(groupKey, methodIndex.get(groupKey)?.slice());
    const owner = key.slice(0, key.indexOf("."));
    if (!declared.has(owner)) declared.set(owner, ownerMethods.has(owner) ? new Map(ownerMethods.get(owner)) : undefined);
  }
  for (const cls of info.keys()) if (!classes.has(cls)) classes.set(cls, knownClassInfo.get(cls));
  setKnownClassOwners(owners);
  setMethodRegistry(reg);
  setClassInfo(info);
  return () => {
    for (const [groupKey, group] of groups) group ? methodIndex.set(groupKey, group) : methodIndex.delete(groupKey);
    for (const [owner, methods] of declared) methods ? ownerMethods.set(owner, methods) : ownerMethods.delete(owner);
    for (const [cls, before] of classes) before ? knownClassInfo.set(cls, before) : knownClassInfo.delete(cls);
    classesChanged++;
    for (const owner of named) ownerSet.delete(owner);
  };
}

/** Methods named `method` that `owner` itself declares, as loaded from class files. */
export function knownMethodsOf(owner: string, method: string): MethodSig[] {
  return (methodIndex.get(`${owner}.${method}`) ?? []).map(entry => entry.sig);
}

/** Every method that `owner` itself declares, as loaded from class files. */
export function knownMethodsDeclaredBy(owner: string): { name: string; sig: MethodSig }[] {
  return [...(ownerMethods.get(owner)?.values() ?? [])];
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

// The generic form of a loaded class, one for each declaration, since a type variable is the type parameter that
// declares it (JLS 4.4): two classes with one Signature attribute declare type parameters of their own.
const parsedClassSignatures = new KnownClassesCache<KnownClassInfo, GenericClass | null>();

/** The generic form of a loaded class from its Signature attribute; none without one or when it does not parse. */
export function knownClassGeneric(info: KnownClassInfo): GenericClass | undefined {
  if (!info.signature) return undefined;
  let g = parsedClassSignatures.get(info);
  if (g === undefined) {
    try {
      g = parseClassSignature(info.signature, info.outer ? knownClassVars(info.outer) : new Map());
    } catch {
      g = null;
    }
    parsedClassSignatures.set(info, g);
  }
  return g ?? undefined;
}

/**
 * The type variables in scope in a loaded class, by name, for parsing its
 * own and its members' signatures: its own type parameters, and those of the
 * classes an inner class is in, which its own shadow (JLS 6.3).
 */
export function knownClassVars(cls: string): Map<string, TypeParam> {
  const info = getKnownClassInfo(cls);
  const own = typeParamsByName(info ? knownClassGeneric(info)?.typeParams ?? [] : []);
  return info?.outer ? new Map([...knownClassVars(info.outer), ...own]) : own;
}

const loadedGenericClasses = new KnownClassesCache<KnownClassInfo, GenericClass>();

/**
 * The generic form of a class of a class file: from its Signature attribute,
 * or its erased supertypes without one; an inner class of a generic class has
 * the class it is declared in as `outer`, as one of the source has.
 */
export function loadedGenericClass(cls: string): GenericClass | undefined {
  const info = getKnownClassInfo(cls);
  if (!info) return undefined;
  let g = loadedGenericClasses.get(info);
  if (g) return g;
  const parsed = knownClassGeneric(info) ?? { typeParams: [], superType: info.superClass ? { className: info.superClass } : undefined, interfaces: info.interfaces.map(className => ({ className })) };
  const enclosing = info.outer ? loadedGenericClass(info.outer) : undefined;
  g = enclosing && (enclosing.typeParams.length || enclosing.outer) ? { ...parsed, outer: info.outer! } : parsed;
  loadedGenericClasses.set(info, g);
  return g;
}
