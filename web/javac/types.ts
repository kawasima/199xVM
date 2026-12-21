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
  ARRAY_SUPERTYPES,
  arrayView,
  asSuper,
  boundOf,
  boundTypes,
  classTypeOf,
  identicalTypes,
  isParameterized,
  isWildcard,
  outerBindings,
  sameOuter,
  substitute,
  typeVariable,
  wildcardOf,
} from "./generics.js";
import type { Bindings, GenericEnv } from "./generics.js";

/** What the type relations need to know about classes. */
export interface TypeEnv extends GenericEnv {
  /** The classes and interfaces `cls` is a subclass of (JLS 8.1.4, 8.1.5): itself first, Object last. */
  supertypesOf(cls: string): readonly string[];
  isInterface(cls: string): boolean;
  isFinal(cls: string): boolean;
  /** Whether the compiler knows class `cls`; one it does not know may be an interface, and is a subtype only of what it is written as. */
  isKnown(cls: string): boolean;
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
  return (t.typeArgs ?? []).some(a => mentions(a, test)) || (t.bounds ?? []).some(b => mentions(b, test))
    || t.outer !== undefined && mentions(t.outer, test);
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
  const own = t.typeArgs?.length ? `${t.className}<${t.typeArgs.map(typeKey).join(",")}>` : t.className;
  return t.outer ? `${typeKey(t.outer)}.${own}` : own;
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
  if (!t.typeArgs?.length && !t.outer) return true;
  const view = asSuper(env, capture(env, s) as ClassType, t.className);
  if (!view) return false;
  // The outer type of the supertype is a subtype of the other's (javac's `isSubtype` of class types); a raw one is not.
  if (t.outer && isParameterized(t.outer) && !(view.outer && isSubtype(env, t.outer, view.outer))) return false;
  if (!t.typeArgs?.length) return true;
  if (!view.typeArgs || view.typeArgs.length !== t.typeArgs.length) return false;
  return t.typeArgs.every((a, i) => contains(env, a, view.typeArgs![i], { type: view, index: i }));
}

/** `? extends Object` is `?` (JLS 4.5.1). */
function isUnbounded(w: Wildcard): boolean {
  return w.wildcard === "any" || (w.wildcard === "extends" && (!w.bound || isObject(w.bound)));
}

/** The type Object itself, not a type variable or intersection whose erasure it is. */
function isObject(t: Type): boolean {
  const c = classTypeOf(t);
  return !!c && c.className === OBJECT.className && !c.typeVar && !c.bounds;
}

/**
 * Whether `a` and `b` are the same type (JLS 4.3.4), as javac takes it
 * (`Types.isSameType`): their type arguments are the same, or wildcards that
 * contain each other (`containsTypeEquivalent`), where the upper bound of `?`
 * and `? super` is the declared bound of its type parameter
 * (`wildUpperBound`), so that `C<?>` and `C<? extends B>` are one type for
 * `C<X extends B>`.
 */
export function sameType(env: TypeEnv, a: TypeArg, b: TypeArg): boolean {
  if (a === b) return true;
  if (isWildcard(a) || isWildcard(b)) return isWildcard(a) && isWildcard(b) && identicalTypes(a, b);
  [a, b] = [norm(a), norm(b)];
  if (typeof a !== "object" || typeof b !== "object") return a === b;
  if (isArray(a) || isArray(b)) return isArray(a) && isArray(b) && sameType(env, a.array, b.array);
  if (a.typeVar || b.typeVar || a.bounds || b.bounds) return identicalTypes(a, b);
  if (a.className !== b.className || !sameOuter(a, b, (x, y) => sameType(env, x, y))) return false;
  const [xs, ys] = [a.typeArgs ?? [], b.typeArgs ?? []];
  if (xs.length !== ys.length) return false;
  if (xs.length === 0) return true;
  // javac's `containsTypeEquivalent`: the same wildcards, or wildcards that contain each other.
  return xs.every((s, i) => {
    const t = ys[i];
    if (!isWildcard(s) || !isWildcard(t)) return !isWildcard(s) && !isWildcard(t) && sameType(env, s, t);
    return identicalTypes(s, t) || contains(env, s, t, { type: b, index: i }) && contains(env, t, s, { type: a, index: i });
  });
}

/** Where a type argument is: the parameterized type it is argument `index` of. */
export interface ArgumentSite {
  type: ClassType;
  index: number;
}

/**
 * The upper bound of a type argument as javac's `wildUpperBound` reads it:
 * a type's own; a wildcard `? extends B`'s B; and of `?` and `? super`, the
 * bound its type parameter is declared with, in terms of the capture of the
 * type it is an argument of (`site`), as javac's `Check` gives each wildcard
 * that variable, so that `?` of `P<Number, ?>` for `P<X, Y extends X>` has
 * the bound Number (JLS 4.5, 5.1.10). Object where `site` is not known.
 */
export function argumentUpper(env: TypeEnv, w: TypeArg, site?: ArgumentSite): Type {
  if (!isWildcard(w)) return w;
  if (w.wildcard === "extends" && w.bound) return w.bound;
  const c = site && captureOf(env, site.type);
  const v = typeof c === "object" ? classTypeOf(c)?.typeArgs?.[site!.index] : undefined;
  const bounds = v && !isWildcard(v) ? classTypeOf(v)?.typeVar?.bounds ?? [] : [];
  return bounds.length === 0 ? OBJECT : bounds.length === 1 ? bounds[0] : { className: classTypeOf(bounds[0])!.className, bounds: bounds as ClassType[] };
}

/**
 * Type argument `inner` is contained by `outer`, `inner <= outer` (JLS
 * 4.5.1), as javac's `containsType` takes it: the upper bound of a wildcard
 * `inner` is the one argumentUpper reads at `site`, where it is.
 */
export function contains(env: TypeEnv, outer: TypeArg, inner: TypeArg, site?: ArgumentSite): boolean {
  if (!isWildcard(outer)) return !isWildcard(inner) && sameType(env, inner, outer);
  if (isUnbounded(outer)) return true;
  if (outer.wildcard === "extends") return isSubtype(env, outer.bound!, argumentUpper(env, inner, site));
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
  if (!t || !isParameterized(t) || t.typeVar || t.bounds || isArray(sub) || !isReference(sub) || sub === "null") return false;
  const view = classTypeOf(sub) && asSuper(env, classTypeOf(sub)!, t.className);
  return !!view && !isParameterized(view);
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
  // An inner class's type is written as a member of its outer type, as javac writes it: `N<String>.In`.
  const name = t.outer ? `${typeText(t.outer)}.${t.className.slice(t.outer.className.length + 1)}` : t.className.replace(/^.*\//, "").replace(/\$/g, ".");
  return t.typeArgs?.length ? `${name}<${t.typeArgs.map(typeText).join(",")}>` : name;
}

/**
 * The capture of `t` (JLS 5.1.10): each wildcard type argument of a
 * parameterized type replaced by a fresh type variable whose upper bound is
 * the type parameter's bound, met with a `? extends` bound, and whose lower
 * bound is a `? super` bound. Any other type is its own capture; capture is
 * not applied to nested type arguments. A type that has no capture, as
 * `illFormedArgument` finds, is its own; it is an error where it is written.
 */
export function capture(env: TypeEnv, t: Type): Type {
  const c = captureOf(env, t);
  return typeof c === "number" ? t : c;
}

/**
 * The index of the first type argument of parameterized type `t` whose
 * capture variable has no upper bound, the glb of its bounds not being
 * well-formed (JLS 4.5, 5.1.10), as for `B<? extends Number, ? extends
 * Integer>` of `B<X, Y extends X>`; none when `t` has a capture.
 */
export function illFormedArgument(env: TypeEnv, t: ClassType): number | undefined {
  const c = captureOf(env, t);
  return typeof c === "number" ? c : undefined;
}

/**
 * The capture of `t`, or the index of the type argument whose capture
 * variable has no upper bound. An inner class's outer type is captured
 * first, and its type parameters' bounds read through it, as javac's
 * `capture` takes the enclosing type.
 */
function captureOf(env: TypeEnv, t: Type): Type | number {
  const c = classTypeOf(t);
  if (!c || c.typeVar || c.bounds) return t;
  const outer = c.outer && captureOf(env, c.outer);
  if (typeof outer === "number") return outer;
  if (!c.typeArgs?.some(isWildcard)) return outer === c.outer ? t : { ...c, outer: outer as ClassType };
  const params = env.genericClass(env.resolve(c.className))?.typeParams;
  if (!params || params.length !== c.typeArgs.length) return t;
  const fresh = c.typeArgs.map(a => isWildcard(a)
    ? { name: `capture#${++captures} of ${wildcardText(a)}`, bounds: [] as Type[], synthetic: true } as TypeParam
    : undefined);
  const theta: Bindings = outer ? outerBindings(env, { className: c.className, outer: outer as ClassType }, env.resolve(c.className)) : new Map();
  params.forEach((p, i) => theta.set(p, fresh[i] ? typeVariable(fresh[i]!) : c.typeArgs![i]));
  for (let i = 0; i < fresh.length; i++) {
    const v = fresh[i];
    if (!v) continue;
    const a = c.typeArgs[i] as Wildcard;
    const declared = params[i].bounds.map(b => substitute(b, theta));
    const bounds = a.wildcard === "extends" && a.bound ? glbList(env, [a.bound, ...declared]) : declared;
    if (!bounds) return i;
    v.bounds = bounds;
    if (a.wildcard === "super" && a.bound) v.lower = a.bound;
  }
  const typeArgs = c.typeArgs.map((a, i) => fresh[i] ? typeVariable(fresh[i]!) : a);
  return outer ? { className: c.className, typeArgs, outer: outer as ClassType } : { className: c.className, typeArgs };
}

// ----------------------------------------------------------------------------
// Greatest lower bound (JLS 5.1.10) and least upper bound (JLS 4.10.4)
// ----------------------------------------------------------------------------

/**
 * The types of `glb(types)`, an intersection's types (JLS 4.9, 5.1.10), as
 * javac's `Types.glb` computes them, taking the types in turn: the minimal
 * types of the union of their supertype closures, the class, type variable
 * or array type before the interfaces. A type that is a supertype of another
 * of them is left out first. A closure has one parameterization of each
 * generic class, the first type's where two have one (javac's `union`), so
 * that glb(I<String>, I<Integer>) is I<String>, which is then no subtype of
 * I<Integer>: a bound set that asks for both fails where the instantiation
 * is checked against its bounds, not here. javac's order of the types, which
 * this does not follow, then decides only between parameterizations neither
 * of which is a subtype of the other. None when two types that are not
 * interfaces remain, a class this compiler does not know counted as one that
 * may be an interface, neither a subtype of the other (JLS 5.1.10), unless a
 * capture variable with a lower bound is among them, which is then taken as
 * its lower bound (javac's `glbFlattened`). Every intersection this compiler
 * forms is made here.
 */
export function glbList(env: TypeEnv, types: Type[]): Type[] | undefined {
  const all = types.map(norm).flatMap(t => classTypeOf(t)?.bounds ?? [t]);
  // A type with a subtype among them adds nothing, whichever comes first.
  const flat = all.filter((t, i) => !all.some((u, j) => j !== i && isSubtype(env, t, u) && (j < i || !isSubtype(env, u, t))));
  let acc: Type[] | undefined = [flat[0] ?? OBJECT];
  for (const t of flat.slice(1)) {
    acc = glbOf(env, acc, t);
    if (!acc) return undefined;
  }
  return acc;
}

/** glb(left, t), `left` an intersection's types (javac's `Types.glb(Type, Type)`). */
function glbOf(env: TypeEnv, left: Type[], t: Type): Type[] | undefined {
  const l = left.length === 1 ? left[0] : intersection(left);
  if (isSubtype(env, t, l)) return left;
  if (isSubtype(env, l, t)) return [t];
  const closure = new Map<string, Type>();
  for (const x of [...left, t]) for (const [k, v] of supertypeClosure(env, x)) if (!closure.has(k)) closure.set(k, v);
  return glbFlattened(env, [...closure.values()]);
}

/** The minimal types of a closure, met: classes, type variables and arrays before interfaces; none when two of them are not interfaces. */
function glbFlattened(env: TypeEnv, closure: Type[]): Type[] | undefined {
  const min = closure.filter(v => !closure.some(w => w !== v && isSubtype(env, v, w)));
  if (min.length === 0) return [OBJECT];
  if (min.length === 1) return min;
  const isIface = (x: Type) => { const c = classTypeOf(x); return !!c && !c.typeVar && !c.bounds && (!env.isKnown(c.className) || env.isInterface(c.className)); };
  const classes = min.filter(x => !isIface(x));
  if (classes.length > 1) {
    // A capture variable with a lower bound may be a type as low as that: try again with it in its place.
    const lowered = classes.filter(x => classTypeOf(x)?.typeVar?.lower !== undefined);
    if (lowered.length === 0) return undefined;
    return glbList(env, [...min.filter(x => !lowered.includes(x)), ...lowered.map(x => classTypeOf(x)!.typeVar!.lower!)]);
  }
  return [...classes, ...min.filter(isIface)];
}

/**
 * The supertypes of `t` (JLS 4.10), `t` among them, by the class, type
 * variable or array type they are: for a class or interface its
 * parameterization of each of its supertype classes, for a type variable
 * itself and its bound's, for an array type itself and Object, Cloneable
 * and Serializable (javac's `Types.closure`). All array types are one class
 * there, javac's `Array`, so that a closure has one of them, the first: javac
 * takes glb(int[], Integer[]) to be int[].
 */
function supertypeClosure(env: TypeEnv, t: Type): Map<string, Type> {
  const out = new Map<string, Type>();
  const add = (x: Type) => {
    if (isArray(x)) {
      if (!out.has("[")) out.set("[", x);
      for (const a of ARRAY_SUPERTYPES) if (!out.has(a)) out.set(a, { className: a });
      return;
    }
    const c = classTypeOf(x);
    if (!c) return;
    if (c.typeVar) {
      out.set(typeKey(c), c);
      for (const b of boundTypes(c)) add(b);
      return;
    }
    if (c.bounds) { for (const b of c.bounds) add(b); return; }
    for (const cls of env.supertypesOf(c.className)) {
      if (out.has(cls)) continue;
      out.set(cls, cls === c.className ? c : asSuper(env, c, cls) ?? { className: cls });
    }
  };
  add(t);
  return out;
}

/** `glb(types)`, the intersection of `types`, or the one type left when the others are its supertypes (JLS 5.1.10); none when no type is a subtype of all of them. */
export function glb(env: TypeEnv, types: Type[]): Type | undefined {
  const list = glbList(env, types);
  return list && intersection(list);
}

function intersection(types: Type[]): Type {
  if (types.length === 1) return types[0];
  const first = classTypeOf(types[0])!;
  return { className: first.className, bounds: types.map(t => classTypeOf(t)!) };
}

/** The erased supertypes of `t` (JLS 4.10.4): the classes and interfaces it is a subtype of. */
function erasedSupertypes(env: TypeEnv, t: Type): readonly string[] {
  if (isArray(t)) return ARRAY_SUPERTYPES;
  const c = classTypeOf(t);
  if (!c) return [];
  if (c.typeVar || c.bounds) return [...new Set(boundTypes(c).flatMap(b => erasedSupertypes(env, b)))];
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
  // Of types that are all arrays, or type variables bounded by one, the supertypes that are arrays have the
  // supertypes of the components as components (JLS 4.10.3): the lub is the array of the components' lub, as javac
  // computes it. Primitive components have no common supertype but the array supertypes, the intersection below.
  const arrays = refs.map(arrayView);
  if (arrays.every(a => a && isReference(a.array))) return { array: lubOf(env, arrays.map(a => a!.array), pairs) };
  const erased = refs.map(t => new Set(erasedSupertypes(env, t)));
  const ec = [...erased[0]].filter(c => erased.every(e => e.has(c)));
  const mec = ec.filter(v => !ec.some(w => w !== v && env.supertypesOf(w).includes(v)));
  const best = mec.map(g => candidate(env, g, refs, pairs));
  return intersection([...best.filter(b => !env.isInterface(b.className)), ...best.filter(b => env.isInterface(b.className))]);
}

/** The parameterization of `g` that contains those the types `refs` have of it (JLS 4.10.4, Candidate(G)); raw when one of them has it raw. */
function candidate(env: TypeEnv, g: string, refs: Type[], pairs: Set<string>): ClassType {
  const generic = env.genericClass(g);
  const params = generic?.typeParams ?? [];
  const views = refs.map(t => isArray(t) ? undefined : asSuper(env, classTypeOf(t)!, g));
  // An inner class's outer type is the first type's, as javac's `merge` keeps it; JLS 4.10.4 does not say.
  const outer = generic?.outer ? views[0]?.outer : undefined;
  if (params.length === 0 || views.some(v => !v?.typeArgs || v.typeArgs.length !== params.length)) return outer ? { className: g, outer } : { className: g };
  const c = views.reduce((x, y) => lcp(env, x!, y!, pairs))!;
  return outer ? { className: c.className, typeArgs: c.typeArgs, outer } : { className: c.className, typeArgs: c.typeArgs };
}

/** The least containing parameterization of two parameterizations of one class (JLS 4.10.4). */
function lcp(env: TypeEnv, x: ClassType, y: ClassType, pairs: Set<string>): ClassType {
  if (identicalTypes(x, y)) return x;
  const key = `${typeKey(x)}|${typeKey(y)}`;
  const again = pairs.has(key);
  pairs.add(key);
  try {
    return { className: x.className, typeArgs: x.typeArgs!.map((a, i) => lcta(env, { type: x, index: i }, { type: y, index: i }, again, pairs)) };
  } finally {
    if (!again) pairs.delete(key);
  }
}

const ANY: Wildcard = { wildcard: "any" };

/** The least containing type argument of two type arguments (JLS 4.10.4); `?` where the lub it takes would recur. */
function lcta(env: TypeEnv, x: ArgumentSite, y: ArgumentSite, again: boolean, pairs: Set<string>): TypeArg {
  const [a, b] = [x.type.typeArgs![x.index], y.type.typeArgs![y.index]];
  if (contains(env, a, b, y)) return a;
  if (contains(env, b, a, x)) return b;
  const lowerOf = (w: TypeArg) => isWildcard(w) ? (w.wildcard === "super" ? w.bound : undefined) : w;
  const [la, lb] = [lowerOf(a), lowerOf(b)];
  const superA = isWildcard(a) && a.wildcard === "super";
  const superB = isWildcard(b) && b.wildcard === "super";
  if (superA || superB) {
    // lcta(U, ? super V) and lcta(? super U, ? super V) are ? super glb(U, V); with an upper-bounded wildcard, ?.
    // Where no type is below both lower bounds, only `?` contains them both.
    const l = (isWildcard(a) && !superA) || (isWildcard(b) && !superB) || !la || !lb ? undefined : glb(env, [la, lb]);
    return l === undefined ? ANY : wildcardOf("super", l);
  }
  if (again) return ANY;
  const u = lubOf(env, [argumentUpper(env, a, x), argumentUpper(env, b, y)], pairs);
  return isObject(u) ? ANY : wildcardOf("extends", u);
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
  // Each type's projection is a supertype of it, so where they meet in no type their intersection's supertype Object stands.
  if (c.bounds) return glb(env, c.bounds.map(b => upward(env, b, restricted, seen))) ?? OBJECT;
  const params = env.genericClass(env.resolve(c.className))?.typeParams ?? [];
  const outer = c.outer && upward(env, c.outer, restricted, seen) as ClassType;
  if (!c.typeArgs) return { className: c.className, outer: outer! };
  const projected: ClassType = {
    className: c.className,
    typeArgs: c.typeArgs.map((a, i): TypeArg => {
      if (!mentions(a, restricted)) return a;
      if (isWildcard(a)) {
        if (a.wildcard === "extends") return wildcardOf("extends", upward(env, a.bound!, restricted, seen));
        const l = downward(env, a.bound!, restricted);
        return l === undefined ? ANY : wildcardOf("super", l);
      }
      const u = upward(env, a, restricted, seen);
      const p = params[i];
      const bound = p ? boundOf(p) : OBJECT;
      const boundMentionsParams = p !== undefined && mentions(bound, q => params.includes(q));
      if (!isObject(u)) {
        if (boundMentionsParams || !isSubtype(env, u, bound)) return wildcardOf("extends", u);
      }
      const l = downward(env, a, restricted);
      return l === undefined ? ANY : wildcardOf("super", l);
    }),
  };
  return outer ? { ...projected, outer } : projected;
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
  const outer = c.outer && downward(env, c.outer, restricted) as ClassType | undefined;
  if (c.outer && !outer) return undefined;
  const args: TypeArg[] = [];
  for (const a of c.typeArgs ?? []) {
    if (!mentions(a, restricted)) args.push(a);
    else if (!isWildcard(a)) return undefined;
    else if (a.wildcard === "extends") {
      const u = downward(env, a.bound!, restricted);
      if (u === undefined) return undefined;
      args.push(wildcardOf("extends", u));
    } else {
      args.push(wildcardOf("super", upward(env, a.bound!, restricted)));
    }
  }
  if (!c.typeArgs) return { className: c.className, outer: outer! };
  return outer ? { className: c.className, typeArgs: args, outer } : { className: c.className, typeArgs: args };
}

/** The upward projection of `t` with respect to the synthetic type variables it mentions (JLS 4.10.5, 14.4.1). */
export function upwardSynthetic(env: TypeEnv, t: Type): Type {
  return upward(env, t, p => !!p.synthetic);
}

// ----------------------------------------------------------------------------
// Casts between classes (JLS 5.5.1) and provably distinct parameterizations (JLS 4.5, 5.1.6.1)
// ----------------------------------------------------------------------------

/**
 * Whether a cast between classes or interfaces `s` and `t` may succeed (JLS
 * 5.5.1): one is a subclass of the other, both are interfaces, or one is an
 * interface and the other a class that is not final, which a subclass of it
 * may implement. A class this compiler does not know may be either.
 */
export function classesCastable(env: TypeEnv, s: string, t: string): boolean {
  if (!env.isKnown(s) || !env.isKnown(t)) return true;
  if (env.supertypesOf(s).includes(t) || env.supertypesOf(t).includes(s)) return true;
  const [si, ti] = [env.isInterface(s), env.isInterface(t)];
  return si && ti || (ti ? !env.isFinal(s) : si && !env.isFinal(t));
}

/** Whether some type may be a subtype of both reference types `s` and `t`, as far as their erasures tell: a cast between them may succeed. */
function mayMeet(env: TypeEnv, s: Type, t: Type): boolean {
  const [sc, tc] = [classTypeOf(s), classTypeOf(t)];
  if (sc && (sc.typeVar || sc.bounds)) return boundTypes(sc).every(b => mayMeet(env, b, t));
  if (tc && (tc.typeVar || tc.bounds)) return boundTypes(tc).every(b => mayMeet(env, s, b));
  if (isArray(s) && isArray(t)) return isPrimitive(s.array) || isPrimitive(t.array) ? s.array === t.array : mayMeet(env, s.array, t.array);
  if (isArray(s) || isArray(t)) return ARRAY_SUPERTYPES.includes((isArray(s) ? tc : sc)?.className ?? "");
  return !!sc && !!tc && classesCastable(env, sc.className, tc.className);
}

/**
 * The types a type argument stands for (JLS 4.5.1): a type only itself; a
 * wildcard or a type variable those between its lower bound, if it has one,
 * and its upper bound, a wildcard's from capture conversion at `site`, where
 * it is (JLS 4.5, argumentUpper).
 */
function rangeOf(env: TypeEnv, a: TypeArg, site?: ArgumentSite): { exact: boolean; lower?: Type; upper: Type } {
  if (isWildcard(a)) return { exact: false, lower: a.wildcard === "super" ? a.bound : undefined, upper: argumentUpper(env, a, site) };
  const c = classTypeOf(a);
  if (c?.typeVar) return { exact: false, lower: c.typeVar.lower, upper: boundOf(c.typeVar) };
  return { exact: true, lower: a as Type, upper: a as Type };
}

/**
 * Type arguments `a` and `b` are provably distinct (JLS 4.5): no type can be
 * both. Two types are distinct unless they are the same; otherwise one's
 * lower bound must be able to lie below the other's upper bound, and two
 * upper bounds must have a type below both. JLS 4.5 asks instead that
 * neither erased upper bound be a subtype of the other, which would part two
 * interfaces a class can implement both of; this follows javac, which asks
 * whether a cast between them may succeed. Without `lowerBounds` a type
 * variable's lower bound, as capture gives one, is not looked at.
 */
export function provablyDistinct(env: TypeEnv, a: TypeArg, b: TypeArg, lowerBounds = true, sites?: [ArgumentSite, ArgumentSite]): boolean {
  if (isWildcard(a) && a.substituted) return !isWildcard(b) || b.wildcard === "extends";
  if (isWildcard(b) && b.substituted) return !isWildcard(a) || a.wildcard === "extends";
  const [x, y] = [rangeOf(env, a, sites?.[0]), rangeOf(env, b, sites?.[1])];
  if (x.exact && y.exact) return !identicalTypes(a, b);
  if (!lowerBounds) [x.lower, y.lower] = [isTypeVar(a) ? undefined : x.lower, isTypeVar(b) ? undefined : y.lower];
  if (x.lower !== undefined && !mayBeBelow(env, x.lower, y.upper)) return true;
  if (y.lower !== undefined && !mayBeBelow(env, y.lower, x.upper)) return true;
  return !x.exact && !y.exact && !mayMeet(env, x.upper, y.upper);
}

function isTypeVar(a: TypeArg): boolean {
  return !isWildcard(a) && !!classTypeOf(a)?.typeVar;
}

/**
 * Whether `lower` may be a subtype of `upper` (JLS 4.5): a type variable
 * stands for a type that is not known, so it may be any type below its bound,
 * and the other any type a cast from it may give.
 */
function mayBeBelow(env: TypeEnv, lower: Type, upper: Type): boolean {
  if (classTypeOf(lower)?.typeVar) return mayMeet(env, lower, upper);
  let u = upper;
  for (let c = classTypeOf(u); c?.typeVar; c = classTypeOf(u)) u = boundOf(c.typeVar);
  return isSubtype(env, u, lower);
}

/**
 * Whether a parameterization of a generic class that is a supertype of `s` and
 * one that is a supertype of `t` are provably distinct, so that no cast from
 * one to the other is allowed (JLS 5.1.6.1). Where neither class is a
 * subclass of the other, javac compares their common supertypes as the
 * captured types give them, taking a captured type variable by its upper
 * bound alone; between subclasses it compares them with wildcards again.
 */
export function hasDistinctParameterizations(env: TypeEnv, s: ClassType, t: ClassType): boolean {
  const [ss, ts] = [env.supertypesOf(s.className), env.supertypesOf(t.className)];
  const related = ss.includes(t.className) || ts.includes(s.className);
  for (const g of ss) {
    const generic = ts.includes(g) ? env.genericClass(g) : undefined;
    if (!generic?.typeParams.length && !generic?.outer) continue;
    const [x, y] = [asSuper(env, s, g), asSuper(env, t, g)];
    if (x?.outer && y?.outer && hasDistinctParameterizations(env, x.outer, y.outer)) return true;
    if (!x?.typeArgs?.length || !y?.typeArgs?.length || x.typeArgs.length !== y.typeArgs.length) continue;
    if (x.typeArgs.some((a, i) => provablyDistinct(env, a, y.typeArgs![i], related, [{ type: x, index: i }, { type: y, index: i }]))) return true;
  }
  return false;
}
