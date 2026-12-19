// ============================================================================
// Relations between types: subtyping with type arguments (JLS 4.10), type
// argument containment (JLS 4.5.1), capture conversion (JLS 5.1.10), least
// upper and greatest lower bounds (JLS 4.10.4, 5.1.10), type projections (JLS
// 4.10.5) and provably distinct type arguments (JLS 4.5).
//
// A wildcard stands for a type that is not known. These functions keep it
// unknown: capture conversion gives it a fresh type variable with the
// wildcard's bounds, so that what is true of every type the wildcard stands
// for is all that can be shown of it.
// ============================================================================

import type { ArrayType, ClassType, Type, TypeArg, TypeParam, Wildcard } from "./ast.js";
import {
  asSuper,
  boundOf,
  classTypeOf,
  erasure,
  identicalTypes,
  isWildcard,
  memberTypes,
  refreshTypeVars,
  substitute,
  typeVariable,
} from "./generics.js";
import type { Bindings, GenericEnv } from "./generics.js";

/** What the type relations need to know about classes. */
export interface TypeEnv extends GenericEnv {
  /** The classes and interfaces `cls` is a subclass of (JLS 8.1.4, 8.1.5): itself first, Object last. */
  supertypesOf(cls: string): string[];
  isInterface(cls: string): boolean;
}

export const OBJECT: ClassType = { className: "java/lang/Object" };

const PRIMITIVES = new Set(["int", "long", "short", "byte", "char", "float", "double", "boolean"]);

const PRIMITIVE_WIDENING: Record<string, string[]> = {
  byte: ["short", "int", "long", "float", "double"],
  short: ["int", "long", "float", "double"],
  char: ["int", "long", "float", "double"],
  int: ["long", "float", "double"],
  long: ["float", "double"],
  float: ["double"],
};

export function isPrimitive(t: TypeArg): boolean {
  return typeof t === "string" && PRIMITIVES.has(t);
}

/** A reference type: neither primitive nor void. */
export function isReference(t: TypeArg): boolean {
  return !isPrimitive(t) && t !== "void";
}

function isArray(t: TypeArg): t is ArrayType {
  return typeof t === "object" && "array" in t;
}

/** `t` with the `"String"` shorthand written out as the class type it stands for. */
function norm<T extends TypeArg>(t: T): T {
  return (t === "String" ? { className: "java/lang/String" } : t) as T;
}

/** Whether `t` mentions a type variable that `test` holds for, inside its type arguments, wildcard bounds and intersection types. */
export function mentions(t: TypeArg, test: (p: TypeParam) => boolean): boolean {
  if (typeof t !== "object") return false;
  if (isWildcard(t)) return t.bound !== undefined && mentions(t.bound, test);
  if (isArray(t)) return mentions(t.array, test);
  if (t.typeVar) return test(t.typeVar);
  return (t.typeArgs ?? []).some(a => mentions(a, test)) || (t.bounds ?? []).some(b => mentions(b, test));
}

// ----------------------------------------------------------------------------
// Keys: a string for a type, the same for the same type, for sets of types.
// ----------------------------------------------------------------------------

const typeParamIds = new WeakMap<TypeParam, number>();
let nextTypeParamId = 0;

function idOf(p: TypeParam): number {
  let id = typeParamIds.get(p);
  if (id === undefined) typeParamIds.set(p, id = nextTypeParamId++);
  return id;
}

/** A string that is the same for two types exactly when `identicalTypes` holds for them. */
export function typeKey(t: TypeArg): string {
  t = norm(t);
  if (typeof t !== "object") return t;
  if (isWildcard(t)) return t.bound ? `?${t.wildcard === "extends" ? "+" : "-"}${typeKey(t.bound)}` : "?";
  if (isArray(t)) return `${typeKey(t.array)}[]`;
  if (t.typeVar) return `#${idOf(t.typeVar)}`;
  if (t.bounds) return `(${t.bounds.map(typeKey).sort().join("&")})`;
  return t.typeArgs?.length ? `${t.className}<${t.typeArgs.map(typeKey).join(",")}>` : t.className;
}

// ----------------------------------------------------------------------------
// Subtyping (JLS 4.10) and containment (JLS 4.5.1)
// ----------------------------------------------------------------------------

/** Widening primitive conversion, or identity (JLS 5.1.1, 5.1.2). */
export function isPrimitiveWidening(to: Type, from: Type): boolean {
  return to === from || (typeof from === "string" && !!PRIMITIVE_WIDENING[from]?.includes(to as string));
}

/**
 * `sub` is a subtype of `sup` (JLS 4.10). A parameterized type is a subtype of
 * a parameterization of a supertype class when its own type arguments, read
 * through that class (JLS 4.10.2) after capture (JLS 5.1.10), are contained by
 * the other's (JLS 4.5.1). A raw type is a subtype only of raw types: converting
 * it to a parameterized one is an unchecked conversion (JLS 5.1.9).
 */
export function isSubtype(env: TypeEnv, sup: Type, sub: Type): boolean {
  sup = norm(sup);
  sub = norm(sub);
  if (identicalTypes(sup, sub)) return true;
  if (isPrimitive(sup) || isPrimitive(sub)) return isPrimitive(sup) && isPrimitive(sub) && isPrimitiveWidening(sup, sub);
  if (sup === "void" || sub === "void") return false;
  if (sub === "null") return sup !== "null";
  if (sup === "null") return false;
  const [t, s] = [classTypeOf(sup), classTypeOf(sub)];
  // An intersection type is a subtype of each of its types and a supertype of what is a subtype of all of them;
  // a type variable is a subtype of its bound, and a supertype of its lower bound (JLS 4.10.2).
  if (t?.bounds) return t.bounds.every(b => isSubtype(env, b, sub));
  if (s?.typeVar && isSubtype(env, sup, boundOf(s.typeVar))) return true;
  if (s?.bounds && s.bounds.some(b => isSubtype(env, sup, b))) return true;
  if (t?.typeVar) return t.typeVar.lower !== undefined && isSubtype(env, t.typeVar.lower, sub);
  if (s?.typeVar || s?.bounds) return false;
  if (isArray(sub)) {
    if (isArray(sup)) {
      return isPrimitive(sup.array) || isPrimitive(sub.array) ? sup.array === sub.array : isSubtype(env, sup.array, sub.array);
    }
    return !!t && ARRAY_SUPERTYPES.includes(t.className);
  }
  if (isArray(sup) || !t || !s) return false;
  if (!env.supertypesOf(s.className).includes(t.className)) return false;
  if (!t.typeArgs?.length) return true;
  const view = asSuper(env, capture(env, s) as ClassType, t.className);
  if (!view?.typeArgs || view.typeArgs.length !== t.typeArgs.length) return false;
  return t.typeArgs.every((a, i) => contains(env, a, view.typeArgs![i]));
}

const ARRAY_SUPERTYPES = ["java/lang/Object", "java/lang/Cloneable", "java/io/Serializable"];

/** `? extends Object` is `?` (JLS 4.5.1). */
function isUnbounded(w: Wildcard): boolean {
  return w.wildcard === "any" || (w.wildcard === "extends" && (!w.bound || isObject(w.bound)));
}

/** The type Object itself, not a type variable or intersection whose erasure it is. */
function isObject(t: Type): boolean {
  const c = classTypeOf(t);
  return !!c && c.className === OBJECT.className && !c.typeVar && !c.bounds;
}

/** Type argument `inner` is contained by `outer`, `inner <= outer` (JLS 4.5.1). */
export function contains(env: TypeEnv, outer: TypeArg, inner: TypeArg): boolean {
  if (!isWildcard(outer)) return !isWildcard(inner) && identicalTypes(inner, outer);
  if (isUnbounded(outer)) return true;
  if (outer.wildcard === "extends") {
    const u = outer.bound!;
    if (!isWildcard(inner)) return isSubtype(env, u, inner);
    if (isUnbounded(inner)) return isSubtype(env, u, OBJECT);
    if (inner.wildcard === "extends") return isSubtype(env, u, inner.bound!);
    return isSubtype(env, u, OBJECT);
  }
  const l = outer.bound!;
  if (!isWildcard(inner)) return isSubtype(env, inner, l);
  return inner.wildcard === "super" && isSubtype(env, inner.bound!, l);
}

/**
 * Whether `sub` converts to `sup` by unchecked conversion (JLS 5.1.9): `sup`
 * is a parameterization of a generic class whose raw type, and no
 * parameterization, is a supertype of `sub`, or an array of such.
 */
export function isUncheckedConvertible(env: TypeEnv, sup: Type, sub: Type): boolean {
  [sup, sub] = [norm(sup), norm(sub)];
  if (isArray(sup) && isArray(sub)) return isUncheckedConvertible(env, sup.array, sub.array);
  const t = classTypeOf(sup);
  if (!t?.typeArgs?.length || t.typeVar || t.bounds || isArray(sub) || !isReference(sub) || sub === "null") return false;
  const view = classTypeOf(sub) && asSuper(env, classTypeOf(sub)!, t.className);
  return !!view && !view.typeArgs?.length;
}

// ----------------------------------------------------------------------------
// Capture conversion (JLS 5.1.10)
// ----------------------------------------------------------------------------

let captures = 0;

function wildcardText(w: Wildcard): string {
  return w.bound ? `? ${w.wildcard} ${typeText(w.bound)}` : "?";
}

/** A type as Java source writes it, for messages and the names of capture variables. */
export function typeText(t: TypeArg): string {
  t = norm(t);
  if (typeof t !== "object") return t;
  if (isWildcard(t)) return wildcardText(t);
  if (isArray(t)) return `${typeText(t.array)}[]`;
  if (t.typeVar) return t.typeVar.name;
  if (t.bounds) return t.bounds.map(typeText).join("&");
  const name = t.className.replace(/^.*\//, "").replace(/\$/g, ".");
  return t.typeArgs?.length ? `${name}<${t.typeArgs.map(typeText).join(",")}>` : name;
}

/**
 * The capture of `t` (JLS 5.1.10): each wildcard type argument of a
 * parameterized type replaced by a fresh type variable whose upper bound is
 * the type parameter's bound, met with a `? extends` bound, and whose lower
 * bound is a `? super` bound. Any other type is its own capture; capture is
 * not applied to nested type arguments.
 */
export function capture(env: TypeEnv, t: Type): Type {
  const c = classTypeOf(t);
  if (!c?.typeArgs?.some(isWildcard) || c.typeVar || c.bounds) return t;
  const params = env.genericClass(env.resolve(c.className))?.typeParams;
  if (!params || params.length !== c.typeArgs.length) return t;
  const fresh = c.typeArgs.map(a => isWildcard(a)
    ? { name: `capture#${++captures} of ${wildcardText(a)}`, bounds: [] as Type[], synthetic: true } as TypeParam
    : undefined);
  const theta: Bindings = new Map(params.map((p, i) => [p, fresh[i] ? typeVariable(fresh[i]!) : c.typeArgs![i]]));
  fresh.forEach((v, i) => {
    if (!v) return;
    const a = c.typeArgs![i] as Wildcard;
    const declared = params[i].bounds.map(b => substitute(b, theta));
    v.bounds = a.wildcard === "extends" && a.bound ? glbList(env, [a.bound, ...declared]) : declared;
    if (a.wildcard === "super" && a.bound) v.lower = a.bound;
  });
  for (const v of fresh) if (v) v.bounds = v.bounds.map(refreshTypeVars);
  return { className: c.className, typeArgs: c.typeArgs.map((a, i) => fresh[i] ? typeVariable(fresh[i]!) : a) };
}

// ----------------------------------------------------------------------------
// Greatest lower bound (JLS 5.1.10) and least upper bound (JLS 4.10.4)
// ----------------------------------------------------------------------------

/**
 * The types of `glb(types)`, an intersection's types: each type once, none a
 * supertype of another, the class or type variable before the interfaces
 * (JLS 4.9). Object goes with any other type.
 */
export function glbList(env: TypeEnv, types: Type[]): Type[] {
  const flat = types.map(norm).flatMap(t => classTypeOf(t)?.bounds ?? [t]);
  const out: Type[] = [];
  for (const t of flat) {
    if (out.some(u => isSubtype(env, t, u))) continue;
    for (let i = out.length - 1; i >= 0; i--) if (isSubtype(env, out[i], t)) out.splice(i, 1);
    out.push(t);
  }
  const isIface = (t: Type) => { const c = classTypeOf(t); return !!c && !c.typeVar && env.isInterface(c.className); };
  return out.length ? [...out.filter(t => !isIface(t)), ...out.filter(isIface)] : [OBJECT];
}

/** `glb(types)`, the intersection of `types`, or the one type left when the others are its supertypes (JLS 5.1.10). */
export function glb(env: TypeEnv, types: Type[]): Type {
  return intersection(glbList(env, types));
}

function intersection(types: Type[]): Type {
  if (types.length === 1) return types[0];
  const first = classTypeOf(types[0])!;
  return { className: first.className, bounds: types.map(t => classTypeOf(t)!) };
}

/** The erased supertypes of `t` (JLS 4.10.4): the classes and interfaces it is a subtype of. */
function erasedSupertypes(env: TypeEnv, t: Type): string[] {
  if (isArray(t)) return ARRAY_SUPERTYPES;
  const c = classTypeOf(t);
  if (!c) return [];
  if (c.typeVar || c.bounds) return [...new Set(memberTypes(c).flatMap(b => erasedSupertypes(env, b)))];
  return env.supertypesOf(c.className);
}

/**
 * The least upper bound of reference types (JLS 4.10.4): the intersection of
 * the minimal classes and interfaces all of them are subtypes of, each
 * parameterized to contain the parameterizations they have of it. Where `lub`
 * recurs into the same pair of parameterizations, as for Integer and Long,
 * whose Comparable arguments are Integer and Long again, the type argument is
 * `?`, which is how the infinite type is cut, as javac does. The null type
 * is a subtype of every other, and arrays of references have the lub of their
 * components as component.
 */
export function lub(env: TypeEnv, types: Type[]): Type {
  return lubOf(env, types, new Set());
}

function lubOf(env: TypeEnv, types: Type[], pairs: Set<string>): Type {
  const refs: Type[] = [];
  for (const t of types.map(norm)) if (t !== "null" && !refs.some(u => identicalTypes(t, u))) refs.push(t);
  if (refs.length === 0) return "null";
  if (refs.length === 1) return refs[0];
  if (refs.every(isArray) && refs.every(a => isReference(a.array))) {
    return { array: lubOf(env, refs.map(a => a.array), pairs) };
  }
  const erased = refs.map(t => new Set(erasedSupertypes(env, t)));
  const ec = [...erased[0]].filter(c => erased.every(e => e.has(c)));
  const mec = ec.filter(v => !ec.some(w => w !== v && env.supertypesOf(w).includes(v)));
  const best = mec.map(g => candidate(env, g, refs, pairs));
  return intersection([...best.filter(b => !env.isInterface(b.className)), ...best.filter(b => env.isInterface(b.className))]);
}

/** The parameterization of `g` that contains those the types `refs` have of it (JLS 4.10.4, Candidate(G)); raw when one of them has it raw. */
function candidate(env: TypeEnv, g: string, refs: Type[], pairs: Set<string>): ClassType {
  const params = env.genericClass(g)?.typeParams ?? [];
  if (params.length === 0) return { className: g };
  const views = refs.map(t => isArray(t) ? undefined : asSuper(env, classTypeOf(t)!, g));
  if (views.some(v => !v?.typeArgs || v.typeArgs.length !== params.length)) return { className: g };
  return views.reduce((x, y) => lcp(env, x!, y!, pairs))!;
}

/** The least containing parameterization of two parameterizations of one class (JLS 4.10.4). */
function lcp(env: TypeEnv, x: ClassType, y: ClassType, pairs: Set<string>): ClassType {
  if (identicalTypes(x, y)) return x;
  const key = `${typeKey(x)}|${typeKey(y)}`;
  const again = pairs.has(key);
  pairs.add(key);
  try {
    return { className: x.className, typeArgs: x.typeArgs!.map((a, i) => lcta(env, a, y.typeArgs![i], again, pairs)) };
  } finally {
    if (!again) pairs.delete(key);
  }
}

const ANY: Wildcard = { wildcard: "any" };

/** The least containing type argument of two type arguments (JLS 4.10.4); `?` where the lub it takes would recur. */
function lcta(env: TypeEnv, a: TypeArg, b: TypeArg, again: boolean, pairs: Set<string>): TypeArg {
  if (contains(env, a, b)) return a;
  if (contains(env, b, a)) return b;
  const upperOf = (w: TypeArg) => isWildcard(w) ? (w.wildcard === "extends" ? w.bound! : OBJECT) : w;
  const lowerOf = (w: TypeArg) => isWildcard(w) ? (w.wildcard === "super" ? w.bound : undefined) : w;
  const [la, lb] = [lowerOf(a), lowerOf(b)];
  const superA = isWildcard(a) && a.wildcard === "super";
  const superB = isWildcard(b) && b.wildcard === "super";
  if (superA || superB) {
    // lcta(U, ? super V) and lcta(? super U, ? super V) are ? super glb(U, V); with an upper-bounded wildcard, ?.
    if ((isWildcard(a) && !superA) || (isWildcard(b) && !superB) || !la || !lb) return ANY;
    return { wildcard: "super", bound: glb(env, [la, lb]) };
  }
  if (again) return ANY;
  const u = lubOf(env, [upperOf(a), upperOf(b)], pairs);
  return isObject(u) ? ANY : { wildcard: "extends", bound: u };
}

// ----------------------------------------------------------------------------
// Type projections (JLS 4.10.5)
// ----------------------------------------------------------------------------

/**
 * The upward projection of `t` with respect to the type variables `restricted`
 * holds for (JLS 4.10.5): a close supertype of `t` that does not mention them,
 * as the type of a `var` local is (JLS 14.4.1).
 */
export function upward(env: TypeEnv, t: Type, restricted: (p: TypeParam) => boolean, seen = new Set<TypeParam>()): Type {
  if (!mentions(t, restricted)) return t;
  if (isArray(t)) return { array: upward(env, t.array, restricted, seen) };
  const c = classTypeOf(t)!;
  if (c.typeVar) {
    if (seen.has(c.typeVar)) return OBJECT;
    return upward(env, boundOf(c.typeVar), restricted, new Set(seen).add(c.typeVar));
  }
  if (c.bounds) return glb(env, c.bounds.map(b => upward(env, b, restricted, seen)));
  const params = env.genericClass(env.resolve(c.className))?.typeParams ?? [];
  return {
    className: c.className,
    typeArgs: c.typeArgs!.map((a, i): TypeArg => {
      if (!mentions(a, restricted)) return a;
      if (isWildcard(a)) {
        if (a.wildcard === "extends") return { wildcard: "extends", bound: upward(env, a.bound!, restricted, seen) };
        const l = downward(env, a.bound!, restricted);
        return l === undefined ? ANY : { wildcard: "super", bound: l };
      }
      const u = upward(env, a, restricted, seen);
      const p = params[i];
      const bound = p ? boundOf(p) : OBJECT;
      const boundMentionsParams = p !== undefined && mentions(bound, q => params.includes(q));
      if (!isObject(u)) {
        if (boundMentionsParams || !isSubtype(env, u, bound)) return { wildcard: "extends", bound: u };
      }
      const l = downward(env, a, restricted);
      return l === undefined ? ANY : { wildcard: "super", bound: l };
    }),
  };
}

/** The downward projection of `t` (JLS 4.10.5): a close subtype that does not mention the restricted variables, when there is one. */
export function downward(env: TypeEnv, t: Type, restricted: (p: TypeParam) => boolean): Type | undefined {
  if (!mentions(t, restricted)) return t;
  if (isArray(t)) {
    const c = downward(env, t.array, restricted);
    return c === undefined ? undefined : { array: c };
  }
  const c = classTypeOf(t)!;
  if (c.typeVar) return c.typeVar.lower === undefined ? undefined : downward(env, c.typeVar.lower, restricted);
  if (c.bounds) {
    const parts = c.bounds.map(b => downward(env, b, restricted));
    return parts.every(p => p !== undefined) ? glb(env, parts as Type[]) : undefined;
  }
  const args: TypeArg[] = [];
  for (const a of c.typeArgs!) {
    if (!mentions(a, restricted)) args.push(a);
    else if (!isWildcard(a)) return undefined;
    else if (a.wildcard === "extends") {
      const u = downward(env, a.bound!, restricted);
      if (u === undefined) return undefined;
      args.push({ wildcard: "extends", bound: u });
    } else {
      args.push({ wildcard: "super", bound: upward(env, a.bound!, restricted) });
    }
  }
  return { className: c.className, typeArgs: args };
}

/** The upward projection of `t` with respect to the synthetic type variables it mentions (JLS 4.10.5, 14.4.1). */
export function upwardSynthetic(env: TypeEnv, t: Type): Type {
  return upward(env, t, p => !!p.synthetic);
}

// ----------------------------------------------------------------------------
// Provably distinct parameterizations (JLS 4.5, 5.1.6.1)
// ----------------------------------------------------------------------------

/** The upper bound of a type variable or wildcard type argument, as capture would give it. */
function upperOfArg(a: TypeArg): Type {
  if (isWildcard(a)) return a.wildcard === "extends" && a.bound ? a.bound : OBJECT;
  const c = classTypeOf(a);
  return c?.typeVar ? boundOf(c.typeVar) : a;
}

/** Type arguments `a` and `b` are provably distinct (JLS 4.5). */
export function provablyDistinct(env: TypeEnv, a: TypeArg, b: TypeArg): boolean {
  const isVar = (x: TypeArg) => isWildcard(x) || !!classTypeOf(x)?.typeVar;
  if (!isVar(a) && !isVar(b)) return !identicalTypes(a, b);
  const [s, t] = [erasure(upperOfArg(a)), erasure(upperOfArg(b))];
  return !isSubtype(env, s, t) && !isSubtype(env, t, s);
}

/**
 * Whether a parameterization of a generic class that is a supertype of `s` and
 * one that is a supertype of `t` are provably distinct, so that no cast from
 * one to the other is allowed (JLS 5.1.6.1).
 */
export function hasDistinctParameterizations(env: TypeEnv, s: ClassType, t: ClassType): boolean {
  const ts = new Set(env.supertypesOf(t.className));
  for (const g of env.supertypesOf(s.className)) {
    if (!ts.has(g) || !env.genericClass(g)?.typeParams.length) continue;
    const [x, y] = [asSuper(env, s, g), asSuper(env, t, g)];
    if (!x?.typeArgs?.length || !y?.typeArgs?.length || x.typeArgs.length !== y.typeArgs.length) continue;
    if (x.typeArgs.some((a, i) => provablyDistinct(env, a, y.typeArgs![i]))) return true;
  }
  return false;
}
