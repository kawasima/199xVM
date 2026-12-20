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
  if (!t.typeArgs) return t;
  return {
    className: t.className,
    typeArgs: t.typeArgs.map(a => isWildcard(a)
      ? wildcardOf(a.wildcard, a.bound && eraseVars(a.bound, keep))
      : eraseVars(a, keep)),
  };
}

/** Replace type variables by their bindings; a variable bound to a wildcard reads as its upper bound. */
export function substitute(t: Type, bindings: Bindings): Type {
  if (bindings.size === 0 || typeof t !== "object") return t;
  if ("array" in t) return { array: substitute(t.array, bindings) };
  if (t.typeVar) {
    const b = bindings.get(t.typeVar);
    return b === undefined ? t : upperBound(b);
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

/** Bind the type parameters of `className` to the type arguments of `t`; a raw `t` binds them to their erasures. */
export function classBindings(env: GenericEnv, t: ClassType, className: string): Bindings {
  const bindings: Bindings = new Map();
  const params = env.genericClass(className)?.typeParams ?? [];
  const args = t.typeArgs;
  params.forEach((p, i) => {
    const arg = args && args.length === params.length ? args[i] : undefined;
    bindings.set(p, arg ?? erasureOfParam(p));
  });
  return bindings;
}

/** The type variable a type parameter declares, bounded by its bound or by the intersection of its bounds (JLS 4.4, 4.9). */
export function typeVariable(p: TypeParam): ClassType {
  return { className: erasureOfParam(p).className, typeVar: p };
}

/**
 * `t` with each type variable's erasure as its type parameter's bounds now
 * give it: a type variable made while the bounds of its section were read
 * has the erasure they had then.
 */
export function refreshTypeVars<T extends TypeArg>(t: T): T {
  if (typeof t !== "object") return t;
  if ("wildcard" in t) return (t.bound ? wildcardOf(t.wildcard, refreshTypeVars(t.bound)) : t) as T;
  if ("array" in t) return { array: refreshTypeVars(t.array) } as T;
  if (t.typeVar) return typeVariable(t.typeVar) as T;
  return { ...t, ...t.typeArgs ? { typeArgs: t.typeArgs.map(refreshTypeVars) } : {}, ...t.bounds ? { bounds: t.bounds.map(refreshTypeVars) } : {} } as T;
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
 * The class and interface types whose members `t` has: itself, an
 * intersection's types, or a type variable's bound's (JLS 4.4, 4.9). An
 * array type's are Object's (JLS 10.7).
 */
export function memberTypes(t: ClassType): ClassType[] {
  if (t.typeVar) {
    const bound = classTypeOf(boundOf(t.typeVar));
    return bound ? memberTypes(bound) : [OBJECT];
  }
  return t.bounds ? t.bounds.flatMap(memberTypes) : [t];
}

/** The array type a value of type `t` is (JLS 10.7, 15.10.3): `t` itself, or a type variable's bound's. */
export function arrayView(t: Type): { array: Type } | undefined {
  if (typeof t !== "object") return undefined;
  if ("array" in t) return t;
  return t.typeVar ? arrayView(boundOf(t.typeVar)) : undefined;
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
  return a.className === b.className && aArgs.length === bArgs.length && aArgs.every((x, i) => identicalTypes(x, bArgs[i]));
}

/** A type that is fully available at run time (JLS 4.7), as an array creation needs for its component (JLS 15.10.1). */
export function isReifiable(t: Type): boolean {
  if (typeof t !== "object") return true;
  if ("array" in t) return isReifiable(t.array);
  if (t.typeVar || t.bounds) return false;
  return !t.typeArgs || (t.typeArgs.length > 0 && t.typeArgs.every(a => isWildcard(a) && a.wildcard === "any"));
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
export function erasureOfParam(p: TypeParam, seen = new Set<TypeParam>()): ClassType {
  const bound = p.bounds[0] ? classTypeOf(p.bounds[0]) : undefined;
  if (bound?.typeVar && !seen.has(bound.typeVar)) return erasureOfParam(bound.typeVar, seen.add(p));
  return { className: bound?.className ?? "java/lang/Object" };
}

/**
 * The supertype of `t` whose class is `target`, with `t`'s type arguments
 * carried up through the declared supertypes (JLS 4.10.2). A raw `t` has raw
 * supertypes. Undefined when `target` is not a supertype of `t`.
 */
export function asSuper(env: GenericEnv, t: ClassType, target: string, seen = new Set<string>()): ClassType | undefined {
  // An intersection type and a type variable have the supertypes of each of their types (JLS 4.10.2).
  if (t.typeVar || t.bounds) {
    for (const b of memberTypes(t)) {
      const found = asSuper(env, b, target, seen);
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
  const raw = g.typeParams.length > 0 && (!t.typeArgs || t.typeArgs.length !== g.typeParams.length);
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

/** Parse a class signature. */
export function parseClassSignature(signature: string): GenericClass {
  const r = new SignatureReader(signature, new Map());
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

/** A class's type parameters by name, for parsing the signatures of its members. */
export function typeParamsByName(params: TypeParam[]): Map<string, TypeParam> {
  return new Map(params.map(p => [p.name, p]));
}

const BASE_TYPES: Record<string, Type> = {
  B: "byte", C: "char", D: "double", F: "float", I: "int", J: "long", S: "short", Z: "boolean",
};

class SignatureReader {
  private pos = 0;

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
    const names = this.section().map(p => p.name);
    this.pos = start;
    const params = names.map(name => ({ name, bounds: [] }));
    for (const p of params) this.vars.set(p.name, p);
    this.section(params);
    for (const p of params) p.bounds = p.bounds.map(refreshTypeVars);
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
      const param = this.vars.get(name);
      return typeVariable(param ?? { name, bounds: [] });
    }
    this.expect("L");
    let name = "";
    let typeArgs: TypeArg[] | undefined;
    for (;;) {
      const start = this.pos;
      while (!"<;.".includes(this.s[this.pos])) this.pos++;
      name += this.s.slice(start, this.pos);
      if (this.peek() === "<") typeArgs = this.typeArgs();
      if (this.peek() === ".") {
        // Inner class of a parameterized outer class: the outer arguments are dropped.
        this.pos++;
        name += "$";
        typeArgs = undefined;
        continue;
      }
      this.expect(";");
      break;
    }
    if (name === "java/lang/String" && !typeArgs) return "String";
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
