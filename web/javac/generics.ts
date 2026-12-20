// ============================================================================
// Generic types: signatures, substitution and inference of type arguments.
//
// The compiler erases generic types when it emits code (JLS 4.6), but it keeps
// them while typing expressions, so that `list.get(0)` on a `List<P>` has type
// `P` (JLS 4.5.2) and a lambda passed for `Function<? super T, ? extends R>`
// gets parameter types (JLS 15.27.3). A `ClassType`'s `className` is always the
// erasure, so code that only needs descriptors can ignore everything here.
// ============================================================================

import type { ClassType, Type, TypeArg, TypeParam, Wildcard } from "./ast.js";

/** Type parameters and generic supertypes of a class (JLS 8.1.2, 8.1.4, 8.1.5). */
export interface GenericClass {
  typeParams: TypeParam[];
  superType?: ClassType;
  interfaces: ClassType[];
  /** Of an inner member class whose enclosing classes declare type parameters, the class that declares it, whose type parameters it may use (JLS 8.1.3). */
  outer?: string;
}

/** Type parameters and generic parameter and return types of a method (JLS 8.4.4). */
export interface GenericMethod {
  typeParams: TypeParam[];
  params: Type[];
  returnType: Type;
  /** The throws clause, when it names a type variable (JVMS 4.7.9.1). */
  throwsTypes?: ClassType[];
}

/** What the generic algorithms need to know about classes. */
export interface GenericEnv {
  /** The internal name a class name in a type stands for. */
  resolve(className: string): string;
  /** Generic shape of a class, or undefined when the class is unknown. */
  genericClass(className: string): GenericClass | undefined;
}

/** Type arguments for type variables, which are told apart by the type parameters that declare them. */
export type Bindings = Map<TypeParam, TypeArg>;

const OBJECT: ClassType = { className: "java/lang/Object" };

/** The classes and interfaces every array type is a subtype of (JLS 4.10.3). */
export const ARRAY_SUPERTYPES = ["java/lang/Object", "java/lang/Cloneable", "java/io/Serializable"];

const WRAPPERS: Record<string, string> = {
  int: "java/lang/Integer", long: "java/lang/Long", short: "java/lang/Short", byte: "java/lang/Byte",
  char: "java/lang/Character", float: "java/lang/Float", double: "java/lang/Double", boolean: "java/lang/Boolean",
};

export function isWildcard(a: TypeArg): a is Wildcard {
  return typeof a === "object" && "wildcard" in a;
}

const UNBOUNDED: Wildcard = { wildcard: "any" };

/**
 * The wildcard `? kind bound`, as every wildcard is made: `? extends Object`
 * is `?` (JLS 4.5.1), so that the two are one type to every relation.
 */
export function wildcardOf(kind: Wildcard["wildcard"], bound: Type | undefined): Wildcard {
  if (kind === "any" || bound === undefined) return UNBOUNDED;
  const c = kind === "extends" ? classTypeOf(bound) : undefined;
  if (c?.className === "java/lang/Object" && !c.typeVar && !c.bounds) return UNBOUNDED;
  return { wildcard: kind, bound };
}

/** The class type `t` denotes, treating the `"String"` shorthand as java/lang/String. */
export function classTypeOf(t: Type): ClassType | undefined {
  if (t === "String") return { className: "java/lang/String" };
  if (typeof t === "object" && "className" in t) return t;
  return undefined;
}

/** A primitive type's wrapper class (JLS 5.1.7); other types are returned as they are. */
export function boxed(t: Type): Type {
  return typeof t === "string" && WRAPPERS[t] ? { className: WRAPPERS[t] } : t;
}

/** The type a wildcard stands for when its value is read: its upper bound. */
export function upperBound(a: TypeArg): Type {
  if (!isWildcard(a)) return a;
  return a.wildcard === "extends" && a.bound ? a.bound : OBJECT;
}

/**
 * The type a wildcard stands for in a lambda's function type (JLS 9.9): the
 * bound of `? extends B` and `? super B`, or Object for `?`.
 */
export function functionTypeArg(a: TypeArg): Type {
  if (!isWildcard(a)) return a;
  return a.bound ?? OBJECT;
}

/** Erase type variables that `bindings` does not bind (JLS 4.6), keeping everything else. */
export function eraseVars(t: Type, keep: (p: TypeParam) => boolean = () => false): Type {
  if (typeof t !== "object") return t;
  if ("array" in t) return { array: eraseVars(t.array, keep) };
  if (t.typeVar && !keep(t.typeVar)) return { className: t.className };
  const outer = t.outer && eraseVars(t.outer, keep) as ClassType;
  if (!t.typeArgs) return outer ? { className: t.className, outer } : t;
  const typeArgs = t.typeArgs.map(a => isWildcard(a)
    ? wildcardOf(a.wildcard, a.bound && eraseVars(a.bound, keep))
    : eraseVars(a, keep));
  return outer ? { className: t.className, typeArgs, outer } : { className: t.className, typeArgs };
}

/** Replace type variables by their bindings; a variable bound to a wildcard reads as its upper bound. */
export function substitute(t: Type, bindings: Bindings): Type {
  if (bindings.size === 0 || typeof t !== "object") return t;
  if ("array" in t) return { array: substitute(t.array, bindings) };
  if (t.typeVar) {
    const b = bindings.get(t.typeVar);
    return b === undefined ? t : upperBound(b);
  }
  if (t.outer) {
    const outer = substitute(t.outer, bindings) as ClassType;
    return t.typeArgs ? { ...t, typeArgs: t.typeArgs.map(a => substituteArg(a, bindings)), outer } : { ...t, outer };
  }
  if (!t.typeArgs) return t;
  return { ...t, typeArgs: t.typeArgs.map(a => substituteArg(a, bindings)) };
}

function substituteArg(a: TypeArg, bindings: Bindings): TypeArg {
  if (isWildcard(a)) return a.bound ? wildcardOf(a.wildcard, substitute(a.bound, bindings)) : a;
  if (typeof a === "object" && "className" in a && a.typeVar) {
    const b = bindings.get(a.typeVar);
    if (b !== undefined) return b;
  }
  return substitute(a, bindings);
}

/**
 * Bind the type parameters of `className` to the type arguments of `t`; a
 * raw `t` binds them to their erasures. Those of the classes an inner class
 * is declared in are bound as `t.outer`, the type it is a member of, has
 * them (JLS 4.5, 8.1.3), and stand for themselves where it has none.
 */
export function classBindings(env: GenericEnv, t: ClassType, className: string): Bindings {
  const g = env.genericClass(className);
  const bindings = g?.outer && t.outer ? outerBindings(env, t, className) : new Map<TypeParam, TypeArg>();
  const params = g?.typeParams ?? [];
  const args = t.typeArgs;
  params.forEach((p, i) => {
    const arg = args && args.length === params.length ? args[i] : undefined;
    bindings.set(p, arg ?? erasureOfParam(p));
  });
  return bindings;
}

/** The bindings of the type parameters of the classes inner class `className` is declared in, as `t.outer` has them (JLS 4.5, 8.1.3); none where it has no outer type. */
export function outerBindings(env: GenericEnv, t: ClassType, className: string): Bindings {
  const outer = env.genericClass(className)?.outer;
  return outer && t.outer ? classBindings(env, asSuper(env, t.outer, outer) ?? { className: outer }, outer) : new Map();
}

// A class, not an object literal with a getter: all type variables then share one shape, which keeps reading
// `className` as fast as a data property is.
class TypeVariable implements ClassType {
  constructor(readonly typeVar: TypeParam) {}
  get className(): string { return erasedName(this.typeVar); }
}

/**
 * The type variable a type parameter declares, bounded by its bound or by the
 * intersection of its bounds (JLS 4.4, 4.9). Its class name is its erasure
 * (JLS 4.6), read from the bounds the parameter has when it is asked for:
 * a type parameter gets its bounds after types that name it are made, those
 * of its own section and the variables of a capture or of inference.
 */
export function typeVariable(p: TypeParam): ClassType {
  return new TypeVariable(p);
}

/**
 * The upper bound of a type variable: its one bound, the intersection of its
 * bounds, or Object (JLS 4.4). A capture variable's may be an array type
 * (JLS 5.1.10); a declared type variable's is not (JLS 4.4).
 */
export function boundOf(p: TypeParam): Type {
  if (p.bounds.length === 0) return OBJECT;
  if (p.bounds.length === 1) return p.bounds[0] === "String" ? { className: "java/lang/String" } : p.bounds[0];
  const bounds = p.bounds.map(b => classTypeOf(b)!);
  return { className: bounds[0].className, bounds };
}

/**
 * The upper bound of capture variable `t`, through capture variables bound
 * by one, and any other type itself (javac's `Types.cvarUpperBound`). A
 * capture variable, as `synthetic` marks it, stands for some type below it.
 */
export function cvarUpperBound(t: Type): Type {
  for (let v = classTypeOf(t)?.typeVar; v?.synthetic; v = classTypeOf(t)?.typeVar) t = boundOf(v);
  return t;
}

/**
 * The types that are not type variables or intersections which `t` is a
 * subtype of through its bounds (JLS 4.10.2): an intersection's types, a
 * type variable's bound's, each in turn taken apart; a class type itself.
 * Capture conversion may give a type variable an array type as bound
 * (JLS 5.1.10), which stays an array type here. Every supertype of a type
 * variable or intersection, and so every relation between it and another
 * type, goes through these; see `memberTypes` for its members.
 */
export function boundTypes(t: ClassType): Type[] {
  if (t.typeVar) {
    const bound = boundOf(t.typeVar);
    const c = classTypeOf(bound);
    return c ? boundTypes(c) : [bound];
  }
  return t.bounds ? t.bounds.flatMap(boundTypes) : [t];
}

/**
 * The class and interface types whose members `t` has (JLS 4.4, 4.9): its
 * bound types, an array type standing as Object, whose members an array
 * has besides `length` and `clone` (JLS 10.7). Only for looking members up:
 * an array bound's supertypes are not Object's alone.
 */
export function memberTypes(t: ClassType): ClassType[] {
  return boundTypes(t).map(b => classTypeOf(b) ?? OBJECT);
}

/**
 * The array type that `t` is or, as a type variable or intersection, is a
 * subtype of through its bounds (JLS 4.10.2, 10.7): the array type whose
 * component and members a value of type `t` has.
 */
export function arrayView(t: Type): { array: Type } | undefined {
  if (typeof t !== "object") return undefined;
  if ("array" in t) return t;
  for (const b of boundTypes(t)) if (typeof b === "object" && "array" in b) return b;
  return undefined;
}

/** Whether `a` and `b` are the same type or type argument, type arguments included (JLS 4.3.4, 4.9). */
export function identicalTypes(a: TypeArg, b: TypeArg): boolean {
  const norm = (t: TypeArg): TypeArg => t === "String" ? { className: "java/lang/String" } : t;
  a = norm(a);
  b = norm(b);
  if (typeof a !== "object" || typeof b !== "object") return a === b;
  if (isWildcard(a) || isWildcard(b)) {
    return isWildcard(a) && isWildcard(b) && a.wildcard === b.wildcard
      && (a.bound === undefined ? b.bound === undefined : b.bound !== undefined && identicalTypes(a.bound, b.bound));
  }
  if ("array" in a || "array" in b) return "array" in a && "array" in b && identicalTypes(a.array, b.array);
  if (a.typeVar || b.typeVar) return a.typeVar === b.typeVar;
  if (a.bounds || b.bounds) {
    const [x, y] = [a.bounds ?? [a], b.bounds ?? [b]];
    return x.length === y.length && x.every(t => y.some(u => identicalTypes(t, u)));
  }
  const aArgs = a.typeArgs ?? [];
  const bArgs = b.typeArgs ?? [];
  return a.className === b.className && aArgs.length === bArgs.length && aArgs.every((x, i) => identicalTypes(x, bArgs[i]))
    && sameOuter(a, b, identicalTypes);
}

/**
 * Whether two types of one class have the same outer type (JLS 4.5, 8.1.3)
 * as `same` compares them. A type without one, as erasure and a class
 * file's descriptor make it, has a raw outer type (JLS 4.8).
 */
export function sameOuter(a: ClassType, b: ClassType, same: (x: ClassType, y: ClassType) => boolean): boolean {
  if (a.outer && b.outer) return same(a.outer, b.outer);
  const one = a.outer ?? b.outer;
  return !one || !isParameterized(one);
}

/**
 * Whether class type `t` is parameterized: it or its outer type has type
 * arguments (JLS 4.5). A type of a generic class, or of an inner class of
 * one, that is not is raw (JLS 4.8), as javac's `allparams` tells.
 */
export function isParameterized(t: ClassType): boolean {
  return !!t.typeArgs?.length || !!t.outer && isParameterized(t.outer);
}

/** A type that is fully available at run time (JLS 4.7), as an array creation needs for its component (JLS 15.10.1). */
export function isReifiable(t: Type): boolean {
  if (typeof t !== "object") return true;
  if ("array" in t) return isReifiable(t.array);
  if (t.typeVar || t.bounds) return false;
  return (!t.typeArgs || (t.typeArgs.length > 0 && t.typeArgs.every(a => isWildcard(a) && a.wildcard === "any")))
    && (!t.outer || isReifiable(t.outer));
}

/** The erasure of a type (JLS 4.6): a type variable's is its bound's, which `className` holds unless it is an array type. */
export function erasure(t: Type): Type {
  if (typeof t !== "object") return t;
  if ("typeVar" in t && t.typeVar) {
    const array = arrayView(t);
    if (array) return erasure(array);
  }
  return "array" in t ? { array: erasure(t.array) } : { className: t.className };
}

/** The erasure of a type parameter: the erasure of its leftmost bound (JLS 4.6). */
export function erasureOfParam(p: TypeParam): ClassType {
  return { className: erasedName(p) };
}

/**
 * The class name of erasureOfParam(p): a bound that is a type variable gives
 * the erasure of its own leftmost bound. A cycle, which bind rejects, gives
 * Object. Allocates only for a chain of type variables.
 */
function erasedName(p: TypeParam): string {
  let seen: Set<TypeParam> | undefined;
  for (let v = p; ;) {
    const bound = v.bounds[0] ? classTypeOf(v.bounds[0]) : undefined;
    if (!bound?.typeVar) return bound?.className ?? "java/lang/Object";
    if (bound.typeVar === p || seen?.has(bound.typeVar)) return "java/lang/Object";
    (seen ??= new Set()).add(v);
    v = bound.typeVar;
  }
}

/**
 * The supertype of `t` whose class is `target`, with `t`'s type arguments
 * carried up through the declared supertypes (JLS 4.10.2). A raw `t` has raw
 * supertypes. Undefined when `target` is not a supertype of `t`.
 */
export function asSuper(env: GenericEnv, t: ClassType, target: string, seen = new Set<string>()): ClassType | undefined {
  // An intersection type and a type variable have the supertypes of each of their types (JLS 4.10.2), an array type those of JLS 4.10.3.
  if (t.typeVar || t.bounds) {
    for (const b of boundTypes(t)) {
      const c = classTypeOf(b);
      const found = c ? asSuper(env, c, target, seen) : ARRAY_SUPERTYPES.includes(env.resolve(target)) ? { className: env.resolve(target) } : undefined;
      if (found) return found;
    }
    return undefined;
  }
  const cls = env.resolve(t.className);
  if (cls === env.resolve(target)) return t;
  if (seen.has(cls)) return undefined;
  seen.add(cls);
  const g = env.genericClass(cls);
  if (!g) return undefined;
  // A raw type's supertypes are erased (JLS 4.8): that of an inner class of a generic class too, named through a raw type.
  const raw = g.typeParams.length > 0 ? !t.typeArgs || t.typeArgs.length !== g.typeParams.length : !!g.outer && !!t.outer && !isParameterized(t.outer);
  const bindings: Bindings = raw ? new Map() : classBindings(env, t, cls);
  for (const sup of [g.superType, ...g.interfaces]) {
    if (!sup) continue;
    const view = raw ? { className: sup.className } : substitute(sup, bindings) as ClassType;
    const found = asSuper(env, view, target, seen);
    if (found) return found;
  }
  return undefined;
}

// ----------------------------------------------------------------------------
// Signature attributes (JVMS 4.7.9.1)
// ----------------------------------------------------------------------------

/**
 * Parse a class signature; `outerVars` are the type parameters of the classes
 * an inner class is in, by name, which its own shadow (JLS 6.3, 6.4.1).
 */
export function parseClassSignature(signature: string, outerVars: Map<string, TypeParam>): GenericClass {
  const r = new SignatureReader(signature, new Map(outerVars));
  const typeParams = r.typeParams();
  const superType = r.referenceType() as ClassType;
  const interfaces: ClassType[] = [];
  while (!r.done()) interfaces.push(r.referenceType() as ClassType);
  return { typeParams, superType, interfaces };
}

/** Parse a method signature; `classVars` are the class's type parameters by name. */
export function parseMethodSignature(signature: string, classVars: Map<string, TypeParam>): GenericMethod {
  const r = new SignatureReader(signature, new Map(classVars));
  const typeParams = r.typeParams();
  r.expect("(");
  const params: Type[] = [];
  while (r.peek() !== ")") params.push(r.javaType());
  r.expect(")");
  const returnType = r.peek() === "V" ? (r.expect("V"), "void" as Type) : r.javaType();
  const throwsTypes: ClassType[] = [];
  while (r.peek() === "^") {
    r.expect("^");
    throwsTypes.push(r.javaType() as ClassType);
  }
  return { typeParams, params, returnType, ...(throwsTypes.length ? { throwsTypes } : {}) };
}

/** Parse a field signature. */
export function parseFieldSignature(signature: string, classVars: Map<string, TypeParam>): Type {
  return new SignatureReader(signature, new Map(classVars)).javaType();
}

// Signatures as a class file writes them (JVMS 4.7.9.1), the inverse of the parsers above. `isInterface` tells an
// interface from a class: a type parameter's first bound is written after an empty class bound when it is an interface.

/** The signature of a class: its type parameters, superclass and superinterfaces. */
export function writeClassSignature(g: GenericClass, isInterface: (cls: string) => boolean): string {
  return typeParamsSignature(g.typeParams, isInterface) + typeSignature(g.superType ?? { className: "java/lang/Object" }) + g.interfaces.map(typeSignature).join("");
}

/** The signature of a method; the throws clause is in it when it names a type variable, as javac writes it. */
export function writeMethodSignature(m: GenericMethod, isInterface: (cls: string) => boolean): string {
  const throwsTypes = m.throwsTypes?.some(t => t.typeVar) ? m.throwsTypes.map(t => "^" + typeSignature(t)).join("") : "";
  return `${typeParamsSignature(m.typeParams, isInterface)}(${m.params.map(typeSignature).join("")})${typeSignature(m.returnType)}${throwsTypes}`;
}

/** The signature of a field or record component. */
export function writeFieldSignature(t: Type): string {
  return typeSignature(t);
}

function typeParamsSignature(params: TypeParam[], isInterface: (cls: string) => boolean): string {
  if (params.length === 0) return "";
  return "<" + params.map(p => {
    const bounds = p.bounds.length > 0 ? p.bounds : [{ className: "java/lang/Object" }];
    const first = classTypeOf(bounds[0]);
    const classBound = first && !first.typeVar && isInterface(first.className) ? ":" : "";
    return p.name + classBound + bounds.map(b => ":" + typeSignature(b)).join("");
  }).join("") + ">";
}

const BASE_TYPE_CODES: Record<string, string> = {
  byte: "B", char: "C", double: "D", float: "F", int: "I", long: "J", short: "S", boolean: "Z", void: "V",
};

/**
 * A type as a signature writes it (JVMS 4.7.9.1). A member class of a
 * parameterized type is written after that type, `LO<TT;>.I;`; of a raw one,
 * by its binary name. A type no declaration can have, an intersection or a
 * type variable the compiler made, has no signature.
 */
function typeSignature(t: TypeArg): string {
  if (isWildcard(t)) return t.bound === undefined ? "*" : (t.wildcard === "extends" ? "+" : "-") + typeSignature(t.bound);
  if (typeof t === "string") {
    if (t === "String") return "Ljava/lang/String;";
    const code = BASE_TYPE_CODES[t];
    if (!code) throw new Error(`the type ${t} has no signature`);
    return code;
  }
  if ("array" in t) return "[" + typeSignature(t.array);
  if (t.typeVar) {
    if (t.typeVar.synthetic) throw new Error(`the type variable ${t.typeVar.name} the compiler made has no signature`);
    return `T${t.typeVar.name};`;
  }
  if (t.bounds) throw new Error("an intersection type has no signature");
  return `L${classSignature(t)};`;
}

function classSignature(t: ClassType): string {
  const args = t.typeArgs?.length ? `<${t.typeArgs.map(typeSignature).join("")}>` : "";
  if (!t.outer || !isParameterized(t.outer)) return t.className + args;
  return `${classSignature(t.outer)}.${t.className.slice(t.outer.className.length + 1)}${args}`;
}

/** A class's type parameters by name, for parsing the signatures of its members. */
export function typeParamsByName(params: TypeParam[]): Map<string, TypeParam> {
  return new Map(params.map(p => [p.name, p]));
}

const BASE_TYPES: Record<string, Type> = {
  B: "byte", C: "char", D: "double", F: "float", I: "int", J: "long", S: "short", Z: "boolean",
};

class SignatureReader {
  private pos = 0;

  /** Reading a section of type parameters for their names only, whose bounds' variables are not looked up. */
  private naming = false;

  constructor(private readonly s: string, private readonly vars: Map<string, TypeParam>) {}

  done(): boolean { return this.pos >= this.s.length || this.s[this.pos] === "^"; }

  peek(): string { return this.s[this.pos]; }

  expect(c: string): void {
    if (this.s[this.pos] !== c) throw new Error(`Malformed signature ${this.s} at ${this.pos}: expected '${c}'`);
    this.pos++;
  }

  /** A type parameter section, whose names are in scope in all of its bounds (JLS 6.3): the names first, then the bounds. */
  typeParams(): TypeParam[] {
    if (this.peek() !== "<") return [];
    const start = this.pos;
    // The names first, as a bound may mention a parameter declared after it.
    this.naming = true;
    const names = this.section().map(p => p.name);
    this.naming = false;
    this.pos = start;
    const params = names.map(name => ({ name, bounds: [] }));
    for (const p of params) this.vars.set(p.name, p);
    this.section(params);
    return params;
  }

  private section(params?: TypeParam[]): TypeParam[] {
    this.pos++;
    const out: TypeParam[] = [];
    while (this.peek() !== ">") {
      const colon = this.s.indexOf(":", this.pos);
      const name = this.s.slice(this.pos, colon);
      const param: TypeParam = params?.[out.length] ?? { name, bounds: [] };
      if (!params) this.vars.set(name, param);
      this.pos = colon;
      while (this.peek() === ":") {
        this.pos++;
        if (this.peek() === ":") continue; // no class bound; an interface bound follows
        param.bounds.push(this.referenceType());
      }
      out.push(param);
    }
    this.pos++;
    return out;
  }

  javaType(): Type {
    const base = BASE_TYPES[this.peek()];
    if (base) {
      this.pos++;
      return base;
    }
    return this.referenceType();
  }

  referenceType(): Type {
    const c = this.peek();
    if (c === "[") {
      this.pos++;
      return { array: this.javaType() };
    }
    if (c === "T") {
      const end = this.s.indexOf(";", this.pos);
      const name = this.s.slice(this.pos + 1, end);
      this.pos = end + 1;
      // A variable no class or method around declares is not one of this signature's: it does not parse.
      const param = this.vars.get(name);
      if (!param && !this.naming) throw new Error(`type variable ${name} is not in scope`);
      return typeVariable(param ?? { name, bounds: [] });
    }
    this.expect("L");
    let name = "";
    let typeArgs: TypeArg[] | undefined;
    // `LO<TK;>.I;` is the member class I of O<K> (JVMS 4.7.9.1, JLS 4.5): from a segment with type arguments on, each
    // segment is the outer type of the rest, as the parser keeps it.
    let outer: ClassType | undefined;
    for (;;) {
      const start = this.pos;
      while (!"<;.".includes(this.s[this.pos])) this.pos++;
      name += this.s.slice(start, this.pos);
      if (this.peek() === "<") typeArgs = this.typeArgs();
      if (this.peek() === ".") {
        this.pos++;
        if (typeArgs || outer) outer = typeArgs ? (outer ? { className: name, typeArgs, outer } : { className: name, typeArgs }) : { className: name, outer: outer! };
        name += "$";
        typeArgs = undefined;
        continue;
      }
      this.expect(";");
      break;
    }
    if (name === "java/lang/String" && !typeArgs && !outer) return "String";
    if (outer) return typeArgs ? { className: name, typeArgs, outer } : { className: name, outer };
    return typeArgs ? { className: name, typeArgs } : { className: name };
  }

  private typeArgs(): TypeArg[] {
    this.expect("<");
    const out: TypeArg[] = [];
    while (this.peek() !== ">") {
      const c = this.peek();
      if (c === "*") {
        this.pos++;
        out.push(wildcardOf("any", undefined));
      } else if (c === "+" || c === "-") {
        this.pos++;
        out.push(wildcardOf(c === "+" ? "extends" : "super", this.referenceType()));
      } else {
        out.push(this.referenceType());
      }
    }
    this.pos++;
    return out;
  }
}
