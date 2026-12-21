// bind.ts — Names (JLS 6): the declaration each simple name denotes, and the type each type name names.
//
// One walk over a compilation unit, with the scopes of JLS 6.3, binds each
// local variable name to its declaration, records what lambdas and local
// classes capture, and resolves every type written in the source to its
// binary name (JLS 13.1). Later passes look these up instead of names.

import type {
  ArrayType, CatchClause, ClassDecl, ClassType, Expr, FieldDecl, LambdaParam, MethodDecl, ParamDecl, Pattern, StaticImport, Stmt, SwitchCase, Type, TypeArg, TypeParam,
} from "./ast.js";
import { completion } from "./flow.js";
import { lowerRecord, resourceReferences } from "./lower.js";
import { asSuper, isReifiable, typeVariable, wildcardOf, type GenericClass, type GenericEnv } from "./generics.js";
import { getKnownClassInfo, hasKnownMethodOwnerPrefix, knownMethodsOf, loadedGenericClass } from "./method-registry.js";
import { accessOf, importable, isInherited, membersNamed, packageOf, staticallyImported } from "./access.js";

/** A local variable, parameter, exception parameter or pattern variable (JLS 4.12.3). */
export interface LocalSym {
  name: string;
  /** The declared type; absent for `var` and an implicitly typed lambda parameter. */
  type?: Type;
  isFinal: boolean;
  /** The initializer of a local variable declaration, which a `var` takes its type from. */
  init?: Expr;
  /** Declared without a value: a local variable declaration without an initializer (JLS 4.12.4, 16). */
  blank?: boolean;
  /** The array or Iterable of an enhanced for, whose elements a `var` takes its type from (JLS 14.14.2). */
  iterable?: Expr;
  /** The method, lambda or initializer body that declares it. */
  frame: Frame;
}

/** A body that has its own local variables: a method or initializer of a class, or a lambda. */
export interface Frame {
  cls: ClassDecl;
  /** A lambda expression, or a constructor reference, which is compiled as the lambda that creates the object. */
  lambda?: Expr & { kind: "lambda" | "methodRef" };
  /** A case label's guard, which may use only effectively final variables from around it (JLS 14.11.1). */
  guard?: boolean;
  /** A constructor body while its prologue is bound: its object is not yet initialized (JLS 8.8.7.1). */
  early?: boolean;
  parent?: Frame;
}

/**
 * Where code is in the source, as the rules on using an object read it,
 * apart from how it is compiled: a lambda body is where its lambda
 * expression is, though the JVM method it becomes may be static.
 */
export interface Place {
  /** In a static context (JLS 8.1.3). */
  isStatic: boolean;
  /**
   * In the early construction context of the current class (JLS 8.8.7):
   * `body` in the prologue or explicit constructor invocation itself,
   * `lambda` in a lambda body there, which may not assign a field of the
   * object as the prologue may (JLS 6.5.6.1, 15.8.4).
   */
  early?: "body" | "lambda";
  /**
   * The nearest static method, static field or static initializer whose
   * declaration encloses the code, across the classes around it, which a
   * local class declared in a static context must be created in (JLS 15.9.2).
   */
  staticDecl?: object;
}

/**
 * Where each expression of the source that may use an object or create
 * one is (Place): a method invocation, `this`, `super`, a class instance
 * creation, an explicit constructor invocation and a method reference; a
 * simple name of a field has its own in fieldOf. One Place stands for every
 * expression where code is alike.
 */
export const placeOf = new WeakMap<Expr, Place>();
const PLACED: ReadonlySet<Expr["kind"]> = new Set(["call", "this", "super", "newExpr", "ctorCall", "methodRef"]);
/** The left-hand operand of each simple assignment `v = e` (JLS 15.26.1), which the prologue may write and not read (JLS 6.5.6.1, 15.8.4). */
export const simplyAssigned = new WeakSet<Expr>();
/** Of each class, the nearest static method, static field or static initializer whose declaration encloses its declaration (Place.staticDecl). */
const staticDeclOfClass = new WeakMap<ClassDecl, object>();

/** The nearest static method, static field or static initializer whose declaration encloses the declaration of `decl` (Place.staticDecl). */
export function staticDeclOf(decl: ClassDecl): object | undefined {
  return staticDeclOfClass.get(decl);
}

/**
 * Where the code a class's constructor has without its source is: its
 * implicit `super()` (JLS 8.8.7), and the constructor of an anonymous
 * class (JLS 15.9.5.1), in the early construction context of the class.
 */
export function constructorPlace(decl: ClassDecl): Place {
  const staticDecl = staticDeclOfClass.get(decl);
  return { isStatic: false, early: "body", ...staticDecl ? { staticDecl } : {} };
}

/** The variable each simple name denotes, and the declaration of each variable. */
export const symOf = new WeakMap<object, LocalSym>();
/** The binary name of the class a name in an expression names, such as `Math` in `Math.abs(x)` (JLS 6.5.2). */
export const typeNameOf = new WeakMap<Expr, string>();
/**
 * The type variable each name in an expression names that names one, such
 * as `X` in `X.f`, `X.m()` or `X::m` (JLS 6.5.2): its members are those of
 * its bounds (JLS 4.4, 4.9), and typeNameOf gives its erasure. What a name
 * names and what each form may name are apart: a class literal, a qualified
 * `this` and a constructor reference require a class (JLS 15.8.2, 15.8.4,
 * 15.13.1), and each of them refuses a type variable.
 */
export const typeVarNameOf = new WeakMap<Expr, ClassType>();
/** The parameterized and intersection types written in each class, its members and their bodies (JLS 4.5, 4.9). */
export const writtenTypesOf = new WeakMap<ClassDecl, ClassType[]>();
/** Of a class instance creation `new I()` of an inner member class that names it unqualified, the type I is a member of there (see `ClassType.outer`). */
export const createdOuterOf = new WeakMap<Expr, ClassType>();

/**
 * The class that declares inner member class `decl`, where it or a class
 * enclosing it declares type parameters, which a type of `decl` then has
 * as its `outer` type has them (JLS 4.5, 8.1.3). Not a local or anonymous
 * class, which is named only where those type parameters stand for
 * themselves.
 */
export function genericOuterOf(decl: ClassDecl, lookup: (cls: string) => ClassDecl | undefined): string | undefined {
  if (!decl.outer || decl.isStatic || decl.isLocal) return undefined;
  const o = lookup(decl.outer);
  return o && (o.typeParams?.length || genericOuterOf(o, lookup)) ? decl.outer : undefined;
}

/** The generic form of class `decl` of the source (JLS 8.1.2, 8.1.4, 8.1.5); `lookup` finds the source's other classes. */
export function genericClassOfDecl(decl: ClassDecl, lookup: (cls: string) => ClassDecl | undefined): GenericClass {
  const typeParams = decl.typeParams ?? [];
  const superType = decl.superType ?? { className: decl.superClass };
  const interfaces = decl.interfaceTypes ?? (decl.interfaces ?? []).map(className => ({ className }));
  // Only an inner class has `outer`, so that the classes of the source have the shape those of class files have.
  const outer = genericOuterOf(decl, lookup);
  return outer ? { typeParams, superType, interfaces, outer } : { typeParams, superType, interfaces };
}
/** The local variables a lambda body or a local class uses from around it, in the order of first use. */
export const capturesOf = new WeakMap<object, LocalSym[]>();
/** Variables that must be final or effectively final where they are used, with why (JLS 6.5.6.1, 14.11.1, 14.20.3). */
export const mustBeEffectivelyFinal: { sym: LocalSym; reason: string }[] = [];

/** A field: the class that declares it, and its declaration when the compilation unit has it. */
export interface FieldRef {
  owner: string;
  name: string;
  decl?: FieldDecl;
  /**
   * Of a simple name, the class it is a field of where it is used: the
   * enclosing class it is a member of, or the class a static import names,
   * which code refers to it through (JLS 6.5.6.1, 13.1).
   */
  via?: string;
  /** Of a simple name of a field of an enclosing class, where it is used (Place): an instance field uses an object. */
  place?: Place;
}

/**
 * Of each method invocation by a simple name, the classes whose static
 * methods of the name the static imports import (JLS 6.4.1, 7.5.3, 7.5.4,
 * 15.12.1): those of the single-static-imports, then those of the
 * static-imports-on-demand, which are searched when no enclosing class has a
 * member method of the name. Only an importable method is imported
 * (importable): `importedMethod` says which of a class's.
 */
export const importedMethodsOf = new WeakMap<Expr, { single: string[]; onDemand: string[] }>();

/**
 * The field each name denotes that is a simple name, `this.name` or
 * `Type.name` (JLS 6.5.6): the binder decides it, and code generation
 * refers to the field it says, not to one it looks up again.
 */
export const fieldOf = new WeakMap<Expr, FieldRef>();

let prepare: ((f: FieldDecl) => void) | undefined;

/**
 * A qualified class instance creation `o.new C(...)` (JLS 15.9.1): C is a
 * member class of the type of `o`, which is known only once `o` is typed.
 * `memberClass` finds C in the class of that type, in the scope of the
 * expression; `bindBody` binds the body of an anonymous class that extends
 * it, which until then is not bound, as javac attributes it then.
 */
interface QualifiedCreation {
  memberClass(owner: string): string;
  bindBody(created: ClassType): void;
}
const qualifiedCreations = new WeakMap<Expr, QualifiedCreation>();

/**
 * The qualified class instance creations `o.new C()` not bound yet, each
 * with the class whose code has it: which class C is, and the body of an
 * anonymous class that extends it, wait until `o` is typed, which typing
 * that code does (createdMemberClass, bindCreatedBody). What they bind
 * decides the variables classes and lambdas capture, so the compiler types
 * every class that has one before it generates code (`closeBinding`).
 */
export const pendingCreations = new Map<Expr, ClassDecl>();

/**
 * Whether the binding of the unit may still change: until the compiler has
 * typed each pending creation. Code generation reads the variables each
 * class and lambda captures as final, so a capture added after is an error
 * of the compiler, not a class file that reads a field it lacks.
 */
let bindingOpen = true;
/**
 * End the binding of the unit: what each class and lambda captures is final
 * from here on, for code generation to read. Every qualified creation is
 * bound by then; typing reports the code that does not compile on the way
 * to one, so one not bound is an error of the compiler.
 */
export function closeBinding(): void {
  if (pendingCreations.size > 0) throw new Error("internal error: a qualified class instance creation was not typed before code generation");
  bindingOpen = false;
}

/** Anonymous classes of qualified class instance creations, whose constructor takes the qualifier for its superclass's (JLS 15.9.5.1). */
export const qualifiedBodies = new WeakSet<ClassDecl>();

/** The member class `outer.new C()` creates, C a member class of `owner`, the class of the type of `outer` (JLS 15.9.1). */
export function createdMemberClass(e: Expr & { kind: "newExpr" }, owner: string): string {
  return qualifiedCreations.get(e)!.memberClass(owner);
}

/** Bind the body of the anonymous class `outer.new C() {...}` creates, now that `created`, the type it extends, is known. */
export function bindCreatedBody(e: Expr & { kind: "newExpr" }, created: ClassType): void {
  qualifiedCreations.get(e)!.bindBody(created);
}

/** Bind the initializer of `field` now, if binding has not reached it, so that its value can be evaluated. */
export function prepareInitializer(field: FieldDecl): void {
  prepare?.(field);
}

interface Scope {
  parent?: Scope;
  /** Local variables and local classes declared in a block. */
  vars?: Map<string, LocalSym>;
  types?: Map<string, string>;
  /** The body of a class. */
  cls?: ClassDecl;
  /** The type parameters of a generic class or method. */
  typeParams?: TypeParam[];
  /** The header of a class, where its type parameters are in scope and its members are not (JLS 6.3, 8.1.2). */
  header?: ClassDecl;
  /** A static method, field or initializer, whose code is in a static context (JLS 8.1.3). */
  isStatic?: boolean;
  /** The static method, field or initializer the scope is the body of (Place.staticDecl). */
  staticDecl?: object;
}

/** Of a scope, whether it is a static context and the nearest static declaration around it, with the Places of code in it. */
interface ScopeContext {
  isStatic: boolean;
  staticDecl?: object;
  places: { none?: Place; body?: Place; lambda?: Place };
}

const OBJECT = "java/lang/Object";

/**
 * The classes of a compilation unit, as the binder registers them: `decls`
 * each before the classes it contains, and `classes` by binary name. Both
 * are the binder's own, which grow as it binds the bodies of qualified
 * creations; every later phase reads them, and keeps no copy.
 */
export interface BoundUnit {
  decls: readonly ClassDecl[];
  classes: ReadonlyMap<string, ClassDecl>;
}

/** Bind every name in the compilation unit `tops`. */
export function bindUnit(tops: ClassDecl[]): BoundUnit {
  mustBeEffectivelyFinal.length = 0;
  pendingCreations.clear();
  bindingOpen = true;
  const classes = new Map<string, ClassDecl>();
  const order: ClassDecl[] = [];
  const lookup = (c: string) => classes.get(c);
  const generics: GenericEnv = {
    resolve: name => name,
    genericClass: cls => {
      const decl = classes.get(cls);
      return decl ? genericClassOfDecl(decl, lookup) : loadedGenericClass(cls);
    },
  };
  // A type's outer type is a parameterization of the class that declares its class (asOuter), which the supertypes
  // of the classes give; those written in the classes' headers wait until every header is resolved.
  let headersResolved = false;
  const outerPending: ClassType[] = [];
  const unitTypes = new Map(tops.map(c => [c.simpleName, c.name]));

  /**
   * Whether `internal` is a top-level class, which a package has as a member
   * and a package name qualifies (JLS 7.1, 7.6). A member, local or anonymous
   * class is not one, though its binary name is a package's name and more
   * (JLS 13.1): only the name it is declared by names it (JLS 6.5.5). A
   * class known only by name is taken as declared at top level.
   */
  const isTopLevel = (internal: string): boolean => {
    const decl = classes.get(internal);
    if (decl) return !decl.outer;
    const info = getKnownClassInfo(internal);
    return info ? !info.declaredIn && !info.isLocal : hasKnownMethodOwnerPrefix(internal);
  };
  const isInterface = (cls: string) => {
    const decl = classes.get(cls);
    return decl ? decl.kind === "interface" || decl.kind === "annotation" : !!getKnownClassInfo(cls)?.isInterface;
  };
  /**
   * The headers of classes of the unit not resolved yet, each resolved by
   * the first of resolving them in order and a name that needs the class's
   * supertypes (`declWithHeader`), so that no class is seen with its
   * supertypes unknown, whatever the order the source declares classes in.
   */
  const unresolvedHeaders = new Map<ClassDecl, () => void>();
  /** The classes whose headers are being resolved: one that needs itself depends on itself (JLS 8.1.4, 9.1.3). */
  const resolvingHeaders = new Set<ClassDecl>();
  const ensureHeader = (decl: ClassDecl): void => {
    if (resolvingHeaders.has(decl)) {
      throw new Error(`cyclic inheritance involving ${decl.isLocal ? decl.simpleName : decl.name.replace(/[/$]/g, ".")}`);
    }
    const resolve = unresolvedHeaders.get(decl);
    if (!resolve) return;
    unresolvedHeaders.delete(decl);
    resolvingHeaders.add(decl);
    try {
      resolve();
    } finally {
      resolvingHeaders.delete(decl);
    }
  };
  /** Class `c` of the unit, with its header resolved. */
  const declWithHeader = (c: string): ClassDecl | undefined => {
    const decl = classes.get(c);
    if (decl) ensureHeader(decl);
    return decl;
  };
  const supertypes = (cls: string): string[] => {
    const decl = declWithHeader(cls);
    if (decl) return [decl.superClass, ...(decl.interfaces ?? [])].filter(s => s !== cls);
    const info = getKnownClassInfo(cls);
    return info ? [...(info.superClass ? [info.superClass] : []), ...info.interfaces] : [];
  };
  /** Whether `cls` or a supertype satisfies `test`, searching each class once. */
  const inHierarchy = (cls: string, test: (c: string) => boolean): string | undefined => {
    const seen = new Set<string>();
    const queue = [cls];
    while (queue.length > 0) {
      const c = queue.shift()!;
      if (seen.has(c)) continue;
      seen.add(c);
      if (test(c)) return c;
      queue.push(...supertypes(c));
    }
    return undefined;
  };
  /** The direct superclass of class `c`. */
  const superclassOf = (c: string): string | undefined => declWithHeader(c)?.superClass ?? getKnownClassInfo(c)?.superClass;
  const ofInterface = (c: string) => {
    const decl = classes.get(c);
    return decl ? decl.kind === "interface" || decl.kind === "annotation" : !!getKnownClassInfo(c)?.isInterface;
  };
  /**
   * The members named `name` of each of `owners`, of one kind, each once
   * (`key` tells them apart): of a class, its own (membersNamed); of a type
   * variable, those of its bounds, the members of its notional class (JLS
   * 4.4, 4.9). The order of the bounds is no priority: more than one is an
   * ambiguous name, which `one` reports where the name is used.
   */
  const membersOf = <M>(owners: string[], members: (owner: string) => M[], key: (m: M) => string): M[] => {
    const found = new Map<string, M>();
    for (const o of owners) for (const m of members(o)) if (!found.has(key(m))) found.set(key(m), m);
    return [...found.values()];
  };
  /** The one member of `found` a name names, none, or an error where it is ambiguous (JLS 8.3, 8.5). */
  const one = <M>(found: M[], name: string): M | undefined => {
    if (found.length > 1) throw new Error(`reference to ${name} is ambiguous`);
    return found[0];
  };
  /** A field, with what an import or an access asks of it. */
  type FieldMember = FieldRef & { access: number; isStatic: boolean };
  /** The fields named `name` that are members of `cls`, declared or inherited (JLS 8.3, membersNamed). */
  const fieldsNamed = (cls: string, name: string): FieldMember[] => {
    const declared = (c: string): FieldMember | undefined => {
      const decl = classes.get(c);
      const f = decl ? decl.fields.find(f => f.name === name) : getKnownClassInfo(c)?.fields.get(name);
      return f && { owner: c, name, access: accessOf(f, ofInterface(c)), isStatic: !!f.isStatic, ...(decl ? { decl: f as FieldDecl } : {}) };
    };
    return membersNamed(cls, declared, supertypes, superclassOf);
  };
  /** The field `name` that is a member of `cls` (fieldsNamed); an error where it is ambiguous. */
  const findField = (cls: string, name: string): FieldRef | undefined => {
    const f = one(fieldsNamed(cls, name), name);
    return f && { owner: f.owner, name, ...(f.decl ? { decl: f.decl } : {}) };
  };
  /** The member types named `name` of `cls`, declared or inherited (JLS 8.5, membersNamed). */
  const memberTypesNamed = (cls: string, name: string): string[] => {
    const declared = (c: string) => {
      const member = declaredMemberType(c, name);
      return member === undefined ? undefined : { owner: c, access: classAccess(member), member };
    };
    return membersNamed(cls, declared, supertypes, superclassOf).map(m => m.member);
  };
  /** The member type `name` of `cls` (memberTypesNamed); an error where it is ambiguous. */
  const memberType = (cls: string, name: string): string | undefined => one(memberTypesNamed(cls, name), name);

  /*
   * What a static import imports (JLS 7.5.3, 7.5.4): the static members of
   * the name of the class it names, of each kind, that are importable,
   * accessible where the import is (importable), by the class that declares
   * each. A single-static-import must import one of some kind, and each kind
   * is looked up where a name of that kind is used, so a field and a member
   * type of one name are no ambiguity of each other.
   */
  const unitClass = (): string => tops[0]!.name;
  const staticFieldsOf = (cls: string, name: string): FieldMember[] =>
    fieldsNamed(cls, name).filter(f => f.isStatic && importable(f.owner, f.access, unitClass()));
  const staticMemberTypesOf = (cls: string, name: string): string[] =>
    memberTypesNamed(cls, name).filter(c => !isInner(c) && importable(c, classAccess(c), unitClass()));
  /** The static methods named `name` of class `cls`: declared, or inherited from a superclass; an interface's are not inherited (JLS 8.4.8). */
  const staticMethodsOf = (cls: string, name: string): { owner: string; access: number }[] => {
    const out: { owner: string; access: number }[] = [];
    for (let c: string | undefined = cls; c; c = ofInterface(c) ? undefined : superclassOf(c)) {
      const decl = classes.get(c);
      const methods = decl ? decl.methods.filter(m => m.name === name && m.isStatic) : knownMethodsOf(c, name).filter(m => m.isStatic);
      for (const m of methods) {
        const access = accessOf(m, ofInterface(c));
        if (isInherited(c, access, cls, superclassOf) && importable(c, access, unitClass())) out.push({ owner: c, access });
      }
    }
    return out;
  };
  /** The classes whose static methods named `name` the static imports import, of each kind (importedMethodsOf). */
  const importedMethodClasses = new Map<string, { single: string[]; onDemand: string[] }>();
  const importedMethods = (name: string): { single: string[]; onDemand: string[] } => {
    let found = importedMethodClasses.get(name);
    if (!found) {
      const imports = tops[0]?.staticImports ?? [];
      const of = (single: boolean) => [...new Set(imports.filter(i => single ? i.name === name : i.name === undefined).map(i => i.owner))]
        .filter(owner => staticMethodsOf(owner, name).length > 0);
      importedMethodClasses.set(name, found = { single: of(true), onDemand: of(false) });
    }
    return found;
  };
  /** The static field `name` a static import brings in, a single-static-import before an on-demand one (JLS 6.4.1, 7.5.3, 7.5.4). */
  const importedField = (name: string): FieldRef | undefined => {
    const imports = tops[0]?.staticImports ?? [];
    for (const single of [true, false]) {
      // The class an import names is the one code refers to the field through (JLS 13.1).
      const found = staticallyImported(imports, name, single, owner => staticFieldsOf(owner, name).map(f => ({ ...f, via: owner })), f => f.owner);
      const f = one(found, name);
      if (f) return { owner: f.owner, name, via: f.via, ...(f.decl ? { decl: f.decl } : {}) };
    }
    return undefined;
  };
  /** The static member types named `name` the static imports of the unit import, of one kind (`staticallyImported`). */
  const staticTypes = (single: boolean, name: string): string[] =>
    staticallyImported(tops[0]?.staticImports ?? [], name, single, owner => staticMemberTypesOf(owner, name), c => c);
  /** The member type `name` that class `cls` declares (JLS 8.5): the one a canonical name names (JLS 6.7). */
  const declaredMemberType = (cls: string, name: string): string | undefined => {
    const decl = classes.get(cls);
    if (decl) return decl.nestedClasses.find(n => !n.isLocal && n.simpleName === name)?.name;
    return getKnownClassInfo(cls)?.memberTypes?.get(name);
  };
  /** The class whose body declares class `c`: a member class's (JLS 8.5), or of the unit a local or anonymous class's. */
  const outerOf = (c: string): string | undefined => classes.get(c)?.outer ?? getKnownClassInfo(c)?.declaredIn;
  /** The access class `c` is declared with (JLS 6.6.1), from 0 to 3; a member of an interface is public. */
  const classAccess = (c: string): number => {
    const decl = classes.get(c);
    const outer = outerOf(c);
    const inInterface = !!outer && ofInterface(outer);
    if (!decl) return accessOf(getKnownClassInfo(c) ?? { isPublic: true }, inInterface);
    return accessOf({ isPrivate: decl.access === "private", isProtected: decl.access === "protected", isPublic: decl.access === "public" }, inInterface);
  };
  /** The simple name class `c` is declared by (JLS 6.2): a member class's is the one its declaring class knows it by. */
  const simpleNameOf = (c: string): string => {
    const decl = classes.get(c);
    if (decl) return decl.simpleName;
    const outer = outerOf(c);
    const members = outer ? getKnownClassInfo(outer)?.memberTypes : undefined;
    const named = members && [...members].find(([, m]) => m === c)?.[0];
    return named ?? c.slice(c.lastIndexOf("/") + 1);
  };
  const outermost = (c: string): string => {
    for (let o = outerOf(c); o; o = outerOf(c)) c = o;
    return c;
  };
  /**
   * Why class `cls` is not accessible in the body of class `from` by its own
   * access, as javac says it, or none where it is (JLS 6.6.1). A member class
   * is accessible if, besides, the type it is named as a member of is, which
   * need not be the class that declares it: a public member class of a class
   * with package access is accessible as a member of a public subclass of
   * that class. So a qualified name is checked a step at a time, each member
   * as the member of the type before it (`memberAccess`), and a canonical name
   * with each class that encloses it (`canonicalAccessError`).
   */
  const typeAccessError = (from: string, cls: string): string | undefined => {
    const outer = outerOf(cls);
    const name = simpleNameOf(cls);
    const where = outer ? simpleNameOf(outer) : packageOf(cls).slice(0, -1).replace(/\//g, ".");
    switch (classAccess(cls)) {
      case 3:
        return undefined;
      case 0:
        return outermost(from) === outermost(cls) ? undefined : `${name} has private access in ${where}`;
      case 1:
        return packageOf(from) === packageOf(cls) ? undefined : `${name} is not public in ${where}; cannot be accessed from outside package`;
      default:
        if (packageOf(from) === packageOf(cls)) return undefined;
        for (let s: string | undefined = from; s; s = outerOf(s)) if (inHierarchy(s, c => c === outer)) return undefined;
        return `${name} has protected access in ${where}`;
    }
  };
  /** Why class `cls`, named by its canonical name, is not accessible in the body of class `from`: it or a class enclosing it is not. */
  const canonicalAccessError = (from: string, cls: string): string | undefined => {
    const outer = outerOf(cls);
    return (outer && canonicalAccessError(from, outer)) || typeAccessError(from, cls);
  };
  /** The class whose body `scope` is in. */
  const classIn = (scope: Scope | undefined): string => {
    for (let s = scope; s; s = s.parent) if (s.cls) return s.cls.name;
    return tops[0]?.name ?? "";
  };
  /** `cls`, unless `error` says why it is not accessible in `scope` (JLS 6.6). */
  const accessible = (scope: Scope | undefined, cls: string, error: (from: string, cls: string) => string | undefined): string => {
    const why = error(classIn(scope), cls);
    if (why) throw new Error(why);
    return cls;
  };
  /** The member type `name` of `cls`, which is accessible in `scope`, if it has one; an error where that is not (JLS 6.6.1). */
  const memberAccess = (scope: Scope | undefined, cls: string, name: string): string | undefined => {
    const member = memberType(cls, name);
    return member && accessible(scope, member, typeAccessError);
  };
  /** The member type `name` of type variable `p`, one of its bounds' (membersOf), accessible in `scope`. */
  const boundMemberType = (scope: Scope | undefined, p: TypeParam, name: string): string | undefined => {
    const member = one(membersOf(boundClasses(p), c => memberTypesNamed(c, name), c => c), name);
    return member && accessible(scope, member, typeAccessError);
  };

  /**
   * What a simple type name names in `scope` (JLS 6.5.5.1): a class, or a
   * type parameter whose type variable it is. The innermost declaration of
   * the name in scope shadows the others (JLS 6.4.1), whether it declares a
   * class or a type parameter: a local class, a member type, a type
   * parameter of a method or class. In the body of a class, a member type
   * the class declares comes before the class's type parameters, and one it
   * inherits after them, as javac takes it. A type variable is not named in
   * a static context within the declaration of its parameter (JLS 6.5.5.1),
   * nor a class where it is not accessible; a member type of a class the
   * name is in the body of is checked as a member of that class, an
   * imported class where its import is declared (JLS 7.5).
   */
  const lookupType = (scope: Scope | undefined, name: string): string | TypeParam | undefined => {
    let fromStatic = false;
    for (let s = scope; s; s = s.parent) {
      const found = s.types?.get(name)
        || s.cls && declaredMemberType(s.cls.name, name) && memberAccess(scope, s.cls.name, name)
        || s.typeParams?.find(p => p.name === name)
        || s.cls && memberAccess(scope, s.cls.name, name);
      if (typeof found === "object") {
        if (fromStatic) throw new Error(`non-static type variable ${name} cannot be referenced from a static context`);
        return found;
      }
      if (found) return found;
      fromStatic ||= !!s.isStatic || !!s.cls?.isStatic || !!s.header?.isStatic;
    }
    return outsideClasses(scope, name);
  };
  /**
   * The classes whose members are those of type variable `p` (JLS 4.4, 4.9):
   * of its bounds, or of the type variable that is its bound, or Object.
   * The first is its erasure (JLS 4.6).
   */
  const boundClasses = (p: TypeParam): string[] => {
    const first = p.bounds[0];
    if (typeof first !== "object" || !("className" in first)) return [OBJECT];
    if (first.typeVar) return boundClasses(first.typeVar);
    return p.bounds.flatMap(b => typeof b === "object" && "className" in b ? [b.className] : []);
  };
  /**
   * The class a simple type name names outside the classes it is written in
   * (JLS 6.4.1, 7.5): a top-level class of the unit; then one a
   * single-type-import imports, or a static member type a
   * single-static-import does; then one of the unit's package; then one an
   * import on demand imports, of a package or a type, which must be the only
   * one. An import is accessible where it is declared, which is checked there.
   */
  const outsideClasses = (scope: Scope | undefined, name: string): string | undefined => {
    const unit = unitTypes.get(name);
    if (unit) return unit;
    const decl = tops[0];
    if (!decl) return undefined;
    // Each kind of declaration gives every class of the name it has, which must be one (JLS 6.4.1, 7.5).
    const single = new Set([...decl.importMap.has(name) ? [decl.importMap.get(name)!] : [], ...staticTypes(true, name)]);
    if (single.size > 1) throw new Error(`reference to ${name} is ambiguous`);
    if (single.size === 1) return single.values().next().value;
    const unknown = unknownImports.get(name);
    if (unknown) throw new Error(`Cannot find symbol: class ${unknown}`);
    // The classes of the unit's package are in scope, ahead of the classes imported on demand (JLS 6.4.1, 7.4.1).
    const pkg = decl.packageName;
    if (pkg && isTopLevel(`${pkg}/${name}`)) return `${pkg}/${name}`;
    const matches = new Set<string>(staticTypes(false, name));
    for (const from of decl.onDemandImports) {
      // `import p.*` imports p's classes, `import T.*` the member types T declares, as javac takes it.
      // Of the classes it names, only accessible ones are imported (JLS 7.5.2).
      const candidate = "cls" in from ? declaredMemberType(from.cls, name) : isTopLevel(`${from.package}/${name}`) ? `${from.package}/${name}` : undefined;
      if (candidate && importable(candidate, classAccess(candidate), decl.name)) matches.add(candidate);
    }
    if (matches.size > 1) throw new Error(`Ambiguous class name '${name}': found in ${[...matches].join(" and ")}`);
    return matches.values().next().value;
  };

  /**
   * The class a qualified name `a.b.C` names (JLS 6.5.5.2): a type and its
   * member types, or a package and a class in it; an error where one of them
   * is not accessible in `scope`, each member type as a member of the type
   * before it.
   */
  const resolveQualified = (scope: Scope | undefined, name: string): string | undefined => {
    const segments = name.split(".");
    const first = lookupType(scope, segments[0]);
    let cls: string | undefined;
    let i = 1;
    if (typeof first === "object") {
      // A member type of a type variable is one of its bounds' (JLS 4.9), as javac takes it.
      cls = boundMemberType(scope, first, segments[1]);
      if (cls === undefined) return undefined;
      i = 2;
    } else cls = first;
    if (cls === undefined) {
      for (; i <= segments.length && cls === undefined; i++) {
        const candidate = segments.slice(0, i).join("/");
        if (i > 1 && isTopLevel(candidate)) cls = accessible(scope, candidate, typeAccessError);
      }
      i--;
      if (cls === undefined) return undefined;
    }
    for (; i < segments.length; i++) {
      const member = memberAccess(scope, cls, segments[i]);
      if (!member) return undefined;
      cls = member;
    }
    return cls;
  };

  /** What a type name written in `scope` names (JLS 6.5.5); never by a binary name, which no source writes (see ClassType). */
  const resolveTypeName = (scope: Scope | undefined, name: string): string | TypeParam => {
    const resolved = name.includes(".") ? resolveQualified(scope, name) : lookupType(scope, name);
    if (resolved === undefined) throw new Error(`Cannot find symbol: class ${name}`);
    return resolved;
  };
  /** The class a type name written in `scope` names, where a class is required (JLS 15.9, 8.1.3). */
  const resolveClassName = (scope: Scope | undefined, name: string): string => {
    const resolved = resolveTypeName(scope, name);
    if (typeof resolved === "object") throw new Error(`unexpected type: required class, found type parameter ${name}`);
    return resolved;
  };

  /**
   * The type parameters whose bounds are resolved, which a type variable then
   * has as its own (JLS 4.4). A type variable's erasure is its first bound's,
   * so a parameter bounded by another of its section is resolved after it,
   * and a type variable must not depend on itself.
   */
  const resolvedParams = new WeakSet<TypeParam>();
  const resolveParams = (scope: Scope, params: TypeParam[] | undefined): void => {
    const visiting = new Set<TypeParam>();
    const resolve = (p: TypeParam): void => {
      if (resolvedParams.has(p)) return;
      if (visiting.has(p)) throw new Error(`cyclic inheritance involving ${p.name}`);
      visiting.add(p);
      // `scope` declares `params`, so a bound named as one of them is its type variable.
      for (const b of p.bounds) {
        const named = typeof b === "object" && "written" in b && !b.typeArgs ? params!.find(q => q.name === b.written) : undefined;
        if (named) resolve(named);
      }
      p.bounds = p.bounds.map(b => resolveType(scope, b));
      if (p.bounds.length > 1 && p.bounds.some(b => typeof b === "object" && "className" in b && b.typeVar)) {
        throw new Error("a type variable may not be followed by other bounds");
      }
      resolvedParams.add(p);
    };
    for (const p of params ?? []) resolve(p);
  };
  function resolveType<T extends Type>(scope: Scope | undefined, t: T): T;
  function resolveType(scope: Scope | undefined, t: Type): Type {
    const r = resolveWrittenType(scope, t);
    if (typeof r === "object" && "className" in r) written(scope, r);
    return r;
  }
  /** Note a parameterized or intersection type written in a class, checked with the class's declaration (JLS 4.5, 4.9). */
  const written = (scope: Scope | undefined, t: ClassType): void => {
    let s = scope;
    while (s && !s.cls) s = s.parent;
    if ((t.typeArgs?.length || t.bounds) && !t.typeVar && s?.cls) writtenTypesOf.set(s.cls, [...writtenTypesOf.get(s.cls) ?? [], t]);
  };
  function resolveWrittenType(scope: Scope | undefined, t: Type): Type {
    if (typeof t !== "object") return t;
    if ("array" in t) return { array: resolveType(scope, t.array) };
    if (t.typeVar) return typeVariable(t.typeVar);
    // A type the binder gave or the compiler made names its class already.
    if (t.written === undefined) return t;
    if (t.bounds) {
      const bounds = t.bounds.map(b => resolveClassType(scope, b));
      return { className: bounds[0].className, bounds };
    }
    const named = resolveTypeName(scope, t.written);
    if (typeof named === "object") {
      if (t.typeArgs) throw new Error(`type ${t.written} does not take parameters`);
      return typeVariable(named);
    }
    const className = named;
    if (className === "java/lang/String" && !t.typeArgs) return "String";
    const outer = outerTypeOf(scope, t.written, className, t.outer);
    const typeArgs = t.typeArgs?.map(a => resolveTypeArg(scope, a));
    if (outer) return typeArgs ? { className, typeArgs, outer } : { className, outer };
    return typeArgs ? { className, typeArgs } : { className };
  }
  /** The type of class `decl` in its own body: its type parameters as its type arguments, and its outer type likewise (JLS 8.1.2). */
  const selfType = (decl: ClassDecl): ClassType => {
    const outer = genericOuterOf(decl, lookup);
    const typeArgs = decl.typeParams?.length ? decl.typeParams.map(typeVariable) : undefined;
    if (!outer) return typeArgs ? { className: decl.name, typeArgs } : { className: decl.name };
    return typeArgs ? { className: decl.name, typeArgs, outer: selfType(classes.get(outer)!) } : { className: decl.name, outer: selfType(classes.get(outer)!) };
  };
  /**
   * The type inner member class `cls`, named `name` in `scope`, is a member
   * of (`ClassType.outer`), seen as a parameterization of the class `cls` is
   * declared in (asOuter): where `written`, the type `O<A>` of `O<A>.I`; for
   * another qualified name the type its qualifier names, raw where that is
   * generic (JLS 4.8); for a simple name the innermost class it is in the
   * body of that has `cls` as a member, as its own body has that class (JLS
   * 6.5.5.1, 8.1.3), which is an error from a static context, where no
   * object of that class encloses the code (javac's `StaticError`). None for
   * a class whose type has no outer type.
   */
  const outerTypeOf = (scope: Scope | undefined, name: string, cls: string, written?: ClassType): ClassType | undefined => {
    const declaredIn = generics.genericClass(cls)?.outer;
    if (!declaredIn) return undefined;
    if (written) return asOuter(resolveClassType(scope, written), declaredIn);
    const dot = name.lastIndexOf(".");
    if (dot >= 0) return asOuter({ className: resolveClassName(scope, name.slice(0, dot)) }, declaredIn);
    let fromStatic = false;
    for (let s = scope; s; s = s.parent) {
      if (s.cls && memberType(s.cls.name, name) === cls) {
        const self = selfType(s.cls);
        if (fromStatic && (self.typeArgs || self.outer)) {
          throw new Error(`non-static class ${cls.replace(/^.*\//, "").replace(/\$/g, ".")} cannot be referenced from a static context`);
        }
        return asOuter(self, declaredIn);
      }
      fromStatic ||= !!s.isStatic || !!s.cls && !s.cls.hasEnclosingInstance;
    }
    return { className: declaredIn };
  };
  /**
   * `outer`, the type an inner class declared in class `declaredIn` is
   * named as a member of, as the parameterization of `declaredIn` that it
   * has as a supertype, raw where it is raw (javac's `asOuterSuper`), so
   * that one type has one outer type, which identity and subtyping compare.
   */
  const asOuter = (outer: ClassType, declaredIn: string): ClassType => {
    if (outer.className === declaredIn) return outer;
    if (!headersResolved) {
      // Seen through a class whose supertypes are not resolved yet: made the declaring class's when they are.
      const pending: ClassType = { className: declaredIn, outer };
      outerPending.push(pending);
      return pending;
    }
    return asSuper(generics, outer, declaredIn) ?? { className: declaredIn };
  };
  const resolveTypeArg = (scope: Scope | undefined, a: TypeArg): TypeArg =>
    typeof a === "object" && "wildcard" in a ? wildcardOf(a.wildcard, a.bound && resolveType(scope, a.bound)) : resolveType(scope, a);
  const resolveClassType = (scope: Scope | undefined, t: ClassType): ClassType => {
    const r: Type = resolveType(scope, t as Type);
    return r === "String" ? { className: "java/lang/String" } : r as ClassType;
  };

  // Declarations (JLS 8.1–8.10, 9.1): a class's supertypes are resolved in the scope around it,
  // and its members' types in its own body, where its member types and inherited ones are in scope.

  /** The scope of the body of class `decl`, which is in scope `outer`. */
  const classScope = (decl: ClassDecl, outer: Scope | undefined): Scope => ({ parent: outer, cls: decl, typeParams: decl.typeParams });
  /**
   * Add class `decl`, in scope `outer`, and the member classes in it to the
   * classes of the unit, each with its header to resolve; `extended` is
   * the type an anonymous class extends. Returns the classes added.
   */
  const registerMembers = (decl: ClassDecl, outer: Scope | undefined, extended?: ClassType): ClassDecl[] => {
    register(decl);
    unresolvedHeaders.set(decl, () => header(decl, outer, extended));
    const own = classScope(decl, outer);
    return [decl, ...decl.nestedClasses.flatMap(n => n.isLocal ? [] : registerMembers(n, own))];
  };
  /**
   * Add `decl` to the classes of the unit, whose binary names are distinct
   * (JLS 13.1). The parser rejects the declarations whose names the language
   * forbids and names each local and anonymous class apart, so that two
   * classes of one binary name are a member of a local class named as
   * another class of the unit, which javac rejects too.
   */
  const register = (decl: ClassDecl): void => {
    if (classes.has(decl.name)) throw new Error(`duplicate class: ${decl.name.replace(/\//g, ".")}`);
    classes.set(decl.name, decl);
    order.push(decl);
  };
  /** Resolve the header of class `decl` in scope `outer`; `extended`, where it is given, is its direct superclass type, resolved. */
  const header = (decl: ClassDecl, outer: Scope | undefined, extended?: ClassType): void => {
    // A class's type parameters are in scope in its header, and its members are not (JLS 6.3).
    const head: Scope = { parent: outer, typeParams: decl.typeParams, header: decl };
    // First the classes the class extends and implements, which it depends on (JLS 8.1.4, 9.1.3): while they are resolved,
    // a name that needs the class's own supertypes is a cycle.
    const written = decl.superType;
    // Without an extends clause, the direct superclass is the one of the kind of class (JLS 8.1.4, 8.9, 8.10).
    decl.superClass = extended?.className ?? (written ? resolveClassName(head, written.written!)
      : decl.kind === "enum" ? "java/lang/Enum" : decl.kind === "record" ? "java/lang/Record" : OBJECT);
    // An annotation interface extends java.lang.annotation.Annotation (JLS 9.6).
    decl.interfaces = [...decl.kind === "annotation" ? ["java/lang/annotation/Annotation"] : [], ...(decl.interfaceTypes ?? []).map(t => resolveClassName(head, t.written!))];
    // An anonymous class `new I() {...}` of an interface I extends Object and implements I (JLS 15.9.5).
    const ofInterface = decl.simpleName === "" && decl.kind === "class" && isInterface(decl.superClass);
    if (ofInterface) {
      decl.interfaces = [decl.superClass];
      decl.superClass = OBJECT;
    }
    // A class depends as well on the classes the canonical names of its supertypes are qualified by.
    for (const s of [decl.superClass, ...decl.interfaces]) {
      for (let d = classes.get(s); d; d = d.isLocal || !d.outer ? undefined : classes.get(d.outer)) ensureHeader(d);
    }
    resolvingHeaders.delete(decl);
    // Then the rest of the header, which may name the members the class inherits: the bounds of its type parameters and
    // the type arguments of its supertypes.
    resolveParams(head, decl.typeParams);
    let superType = extended ? (extended.typeArgs?.length || extended.outer ? extended : undefined) : written && resolveClassType(head, written);
    // The direct superclass of an enum E is Enum<E> (JLS 8.9).
    if (decl.kind === "enum") superType = { className: decl.superClass, typeArgs: [{ className: decl.name }] };
    if (decl.interfaceTypes) decl.interfaceTypes = decl.interfaceTypes.map(t => resolveClassType(head, t));
    if (ofInterface) {
      if (superType) decl.interfaceTypes = [superType];
      superType = undefined;
    }
    if (superType) decl.superType = superType;
    else delete decl.superType;
    // The classes a sealed class permits extend it, so they wait until its header is resolved (JLS 8.1.6).
    const permitted = decl.permittedTypes;
    if (permitted) permitsPending.push(() => decl.permittedSubclasses = permitted.map(p => resolveClassType(classScope(decl, outer), p).className));
  };
  const permitsPending: (() => void)[] = [];

  /** The field initializers not bound yet, each bound by the first of binding its class's body and evaluating a constant that needs it. */
  const unboundInitializers = new Map<FieldDecl, () => void>();
  const bindInitializer = (f: FieldDecl): void => {
    const bind = unboundInitializers.get(f);
    unboundInitializers.delete(f);
    bind?.();
  };
  prepare = bindInitializer;

  const enterMembers = (decl: ClassDecl, outer: Scope | undefined, outerFrame: Frame | undefined): void => {
    const own = classScope(decl, outer);
    const statics: Scope = { parent: own, isStatic: true };
    for (const f of decl.fields) f.type = resolveType(f.isStatic ? statics : own, f.type);
    for (const c of decl.recordComponents ?? []) c.type = resolveType(own, c.type);
    for (const m of decl.methods) {
      const sig: Scope = { parent: own, typeParams: m.typeParams, isStatic: m.isStatic };
      resolveParams(sig, m.typeParams);
      m.returnType = resolveType(sig, m.returnType);
      for (const p of m.params) p.type = resolveType(sig, p.type);
      m.throwsTypes = m.throwsTypes?.map(t => resolveType(sig, t));
    }
    // A record's implicit members depend on the types of those it declares (JLS 8.10.3, 8.10.4).
    if (decl.kind === "record") lowerRecord(decl);
    for (const f of decl.fields) {
      const init = f.initializer;
      const scope: Scope = f.isStatic ? { parent: own, isStatic: true, staticDecl: f } : own;
      if (init) unboundInitializers.set(f, () => expr(init, scope, { cls: decl, parent: outerFrame }));
    }
    for (const nested of decl.nestedClasses) if (!nested.isLocal) enterMembers(nested, own, memberFrame(decl, outerFrame));
  };
  /**
   * The frame a member class of `decl` is declared in: none for a class
   * outside any body, and for one inside a body, as a member of a local or
   * anonymous class is, `decl`'s, whose objects create the member's and pass
   * it the variables it captures from that body (JLS 8.1.3, 15.9.2). So a
   * variable a member class uses from the body is captured by each class
   * between, as it is by a class declared in a body.
   */
  const memberFrame = (decl: ClassDecl, outerFrame: Frame | undefined): Frame | undefined =>
    outerFrame && { cls: decl, parent: outerFrame };

  // Bodies (JLS 6.3): locals are in scope from their declaration to the end of their block.

  const bodies = (decl: ClassDecl, outer: Scope | undefined, outerFrame: Frame | undefined): void => {
    const own = classScope(decl, outer);
    const frame = (): Frame => ({ cls: decl, parent: outerFrame });
    const staticDecl = outer && contextOf(outer).staticDecl;
    if (staticDecl) staticDeclOfClass.set(decl, staticDecl);
    // Its constructors construct its superclass part.
    if (outerFrame) creates(frame(), decl.superClass);
    for (const init of decl.initializers) {
      if ("body" in init) block(init.body, init.isStatic ? { parent: own, isStatic: true, staticDecl: init } : own, frame());
      else bindInitializer(init);
    }
    for (const m of decl.methods) method(m, own, frame());
    for (const nested of decl.nestedClasses) if (!nested.isLocal) bodies(nested, own, memberFrame(decl, outerFrame));
  };

  /** A local variable is not redeclared where another one of its name is in scope, up to the class around it (JLS 6.4). */
  const checkFresh = (scope: Scope, name: string): void => {
    for (let s: Scope | undefined = scope; s && !s.cls; s = s.parent) {
      if (s.vars?.has(name)) throw new Error(`Variable '${name}' is already defined in the scope`);
    }
  };

  const declare = (scope: Scope, name: string, sym: LocalSym): LocalSym => {
    checkFresh(scope, name);
    (scope.vars ??= new Map()).set(name, sym);
    return sym;
  };

  /** Declare the variable `node` declares; `type` is resolved already. */
  const newSym = (scope: Scope, frame: Frame, node: object, name: string, type: Type | undefined, isFinal: boolean, init?: Expr): LocalSym => {
    const sym: LocalSym = { name, ...(type !== undefined ? { type } : {}), isFinal, ...(init ? { init } : {}), frame };
    symOf.set(node, sym);
    return declare(scope, name, sym);
  };

  const method = (m: MethodDecl, classScope: Scope, frame: Frame): void => {
    const scope: Scope = { parent: classScope, typeParams: m.typeParams, isStatic: m.isStatic, ...m.isStatic ? { staticDecl: m } : {} };
    frame.early = m.name === "<init>" && m.body.some(s => s.kind === "exprStmt" && s.expr.kind === "ctorCall");
    for (const p of m.params) param(p, scope, frame);
    block(m.body, scope, frame);
  };

  const param = (p: ParamDecl, scope: Scope, frame: Frame): void => {
    newSym(scope, frame, p, p.name, p.type, !!p.isFinal);
  };

  /**
   * The frames a use of `sym` in `frame` reaches across: from `frame` out to
   * the first that is the frame `sym` is declared in or one around it. That
   * frame need not be around `frame`: a binding a guard introduces is
   * declared in the guard's frame, and in scope after the guard too (JLS
   * 6.3.1), where the frames between are only those out to the case's.
   */
  const across = (sym: LocalSym, frame: Frame): Frame[] => {
    const frames: Frame[] = [];
    for (let f: Frame | undefined = frame; f; f = f.parent) {
      if (f === sym.frame) return frames;
      frames.push(f);
    }
    const around = new Set<Frame>();
    for (let f: Frame | undefined = sym.frame; f; f = f.parent) around.add(f);
    const end = frames.findIndex(f => around.has(f));
    return end < 0 ? frames : frames.slice(0, end);
  };

  /**
   * Record that `sym` is used where `frame` is, capturing it into each lambda
   * and class between. A class that captures it takes it from the code that
   * creates its objects, and from the constructors of its subclasses, which
   * so use it as well (`creates`).
   */
  const use = (sym: LocalSym, frame: Frame): void => {
    for (const f of across(sym, frame)) {
      if (f.guard) {
        mustBeEffectivelyFinal.push({ sym, reason: "a guard" });
        continue;
      }
      const captor = f.lambda ?? (f.parent?.cls !== f.cls ? f.cls : undefined);
      if (!captor) continue;
      const list = capturesOf.get(captor) ?? [];
      capturesOf.set(captor, list);
      mustBeEffectivelyFinal.push({ sym, reason: f.lambda ? "a lambda expression" : "an inner class" });
      if (list.includes(sym)) continue;
      if (!bindingOpen) throw new Error(`internal error: ${sym.name} captured after code generation began`);
      list.push(sym);
      if (captor !== f.lambda) for (const creator of creatorsOf.get(captor as ClassDecl) ?? []) use(sym, creator);
    }
  };
  /** The classes declared in a body, which may capture the variables of the code around them (JLS 8.1.3). */
  const inBody = new WeakSet<ClassDecl>();
  /** Of each class declared in a body, the frames whose code creates its objects or constructs a subclass of it. */
  const creatorsOf = new WeakMap<ClassDecl, Set<Frame>>();
  /**
   * Record that the code where `frame` is passes class `cls` the variables
   * it captures (JLS 15.9.2, 8.8.7.1): a creation of its objects, or the
   * constructor of a subclass, whose frame is the subclass's. Each variable
   * the class captures, now or once it uses it, is used there, so captured
   * by the classes and lambdas between, as javac's Lower.freevars takes
   * the free variables of the classes a class creates.
   */
  const creates = (frame: Frame, cls: string): void => {
    const decl = classes.get(cls);
    if (!decl || !inBody.has(decl)) return;
    const creators = creatorsOf.get(decl) ?? new Set();
    if (creators.has(frame)) return;
    creatorsOf.set(decl, creators.add(frame));
    for (const sym of [...capturesOf.get(decl) ?? []]) use(sym, frame);
  };

  /** Bind a simple name in an expression (JLS 6.5.6.1): a local in scope, else a field of a class around it, else a type. */
  const name = (e: Expr & { kind: "ident" }, scope: Scope, frame: Frame): void => {
    // A local of a method is not used from a static member or a static class declared within it (JLS 6.5.6.1, 8.1.3).
    let fromStatic = false;
    for (let s: Scope | undefined = scope; s; s = s.parent) {
      const sym = s.vars?.get(e.name);
      if (sym) {
        if (fromStatic) throw new Error(`Non-static variable '${e.name}' cannot be referenced from a static context`);
        symOf.set(e, sym);
        use(sym, frame);
        return;
      }
      const field = s.cls && findField(s.cls.name, e.name);
      if (field) {
        fieldOf.set(e, { ...field, via: s.cls!.name, place: placeAt(scope, frame) });
        return;
      }
      fromStatic ||= !!s.isStatic || !!s.cls?.isStatic;
    }
    const imported = importedField(e.name);
    if (imported) {
      fieldOf.set(e, imported);
      return;
    }
    const type = lookupType(scope, e.name);
    if (typeof type === "object") {
      typeVarNameOf.set(e, typeVariable(type));
      typeNameOf.set(e, boundClasses(type)[0]);
    } else if (type) typeNameOf.set(e, type);
    // Else it names a package, if anything (JLS 6.5.2).
    else packageNameOf.set(e, e.name);
  };
  /**
   * The names classified as package names (JLS 6.5.2): a name is one only
   * where nothing else of its name is in scope, a variable, a field, or a
   * type, as each classification is recorded where it is made.
   */
  const packageNameOf = new WeakMap<Expr, string>();

  /** A field access whose qualifier names a type or package may name a type itself (JLS 6.5.2). */
  const qualifiedName = (e: Expr & { kind: "fieldAccess" }, scope: Scope, frame: Frame): void => {
    expr(e.object, scope, frame);
    if (e.object.kind === "this" && !e.object.qualifier) {
      const field = findField(frame.cls.name, e.field);
      if (field) fieldOf.set(e, field);
      return;
    }
    const owner = typeNameOf.get(e.object);
    if (owner) {
      const tv = typeVarNameOf.get(e.object)?.typeVar;
      const field = tv ? one(membersOf(boundClasses(tv), c => fieldsNamed(c, e.field), f => f.owner), e.field) : findField(owner, e.field);
      if (field) {
        fieldOf.set(e, { owner: field.owner, name: e.field, ...(field.decl ? { decl: field.decl } : {}) });
        return;
      }
      const member = tv ? boundMemberType(scope, tv, e.field) : memberAccess(scope, owner, e.field);
      if (member) typeNameOf.set(e, member);
      return;
    }
    // Of a package name, a class of the package or a package in it: `java.util` and `java.util.List` (JLS 6.5.5.2, 6.5.3.2).
    const pkg = packageNameOf.get(e.object);
    if (pkg === undefined) return;
    const path = `${pkg}/${e.field}`;
    if (isTopLevel(path)) typeNameOf.set(e, accessible(scope, path, typeAccessError));
    else packageNameOf.set(e, path);
  };

  type Bindings = { whenTrue: LocalSym[]; whenFalse: LocalSym[] };
  const NONE: Bindings = { whenTrue: [], whenFalse: [] };

  const withVars = (scope: Scope, vars: LocalSym[]): Scope => {
    if (vars.length === 0) return scope;
    const s: Scope = { parent: scope };
    for (const v of vars) declare(s, v.name, v);
    return s;
  };

  /** Declare the variables of `p`, resolving its types; they are in scope where the pattern matches. */
  const pattern = (p: Pattern, scope: Scope, frame: Frame, out: LocalSym[]): void => {
    if (p.kind === "record") {
      p.type = resolveClassType(scope, p.type);
      for (const c of p.components) pattern(c, scope, frame, out);
      return;
    }
    if (p.type) p.type = resolveType(scope, p.type);
    if (p.name === undefined) return;
    const sym: LocalSym = { name: p.name, ...(p.type ? { type: p.type } : {}), isFinal: !!p.isFinal, frame };
    symOf.set(p, sym);
    for (const v of out) if (v.name === p.name) throw new Error(`Variable '${p.name}' is already defined in the scope`);
    out.push(sym);
  };

  const exprs = (es: (Expr | undefined)[], scope: Scope, frame: Frame) => { for (const e of es) if (e) expr(e, scope, frame); };

  /** Bind `e`, returning the pattern variables it introduces when true and when false (JLS 6.3.1). */
  /**
   * What `scope` tells of a Place: a static context ends at the class
   * around it; the static declaration is the nearest one across classes.
   * Each scope works it out once from its parent's.
   */
  const contexts = new WeakMap<Scope, ScopeContext>();
  const contextOf = (scope: Scope): ScopeContext => {
    const pending: Scope[] = [];
    let s: Scope | undefined = scope;
    let parent: ScopeContext | undefined;
    for (; s && !(parent = contexts.get(s)); s = s.parent) pending.push(s);
    for (let i = pending.length - 1; i >= 0; i--) {
      const p = pending[i];
      const staticDecl = p.staticDecl ?? parent?.staticDecl;
      parent = { isStatic: !p.cls && (!!p.isStatic || !!parent?.isStatic), ...staticDecl ? { staticDecl } : {}, places: {} };
      contexts.set(p, parent);
    }
    return parent!;
  };

  /** Where code in `scope` and `frame` is (Place): an early construction context ends at the class around it, as a static context does. */
  const placeAt = (scope: Scope, frame: Frame): Place => {
    let early: Place["early"];
    let inLambda = false;
    for (let f: Frame | undefined = frame; f && f.cls === frame.cls && !early; f = f.parent) {
      if (f.early) early = inLambda ? "lambda" : "body";
      inLambda ||= !!f.lambda;
    }
    const context = contextOf(scope);
    return context.places[early ?? "none"] ??= {
      isStatic: context.isStatic, ...early ? { early } : {}, ...context.staticDecl ? { staticDecl: context.staticDecl } : {},
    };
  };

  const expr = (e: Expr, scope: Scope, frame: Frame): Bindings => {
    if (PLACED.has(e.kind)) placeOf.set(e, placeAt(scope, frame));
    switch (e.kind) {
      case "ident": name(e, scope, frame); return NONE;
      case "fieldAccess": qualifiedName(e, scope, frame); return NONE;
      case "this": case "super":
        if (e.qualifier && typeof lookupType(scope, e.qualifier) === "object") throw new Error("cannot select from a type variable");
        if (e.qualifier) e.qualifier = resolveClassName(scope, e.qualifier);
        return NONE;
      case "typeRef": {
        e.type = resolveType(scope, e.type);
        // A class type names its class, as a qualifier of its static members.
        if (typeof e.type === "object" && "className" in e.type && !e.type.typeVar) typeNameOf.set(e, e.type.className);
        return NONE;
      }
      case "classLit":
        e.type = resolveType(scope, e.type);
        // A class literal names a class, interface, array or primitive type, nor an array of a type variable (JLS 15.8.2).
        for (let t: Type = e.type; typeof t === "object"; t = t.array) {
          if ("className" in t) {
            if (t.typeVar) throw new Error("cannot select from a type variable");
            break;
          }
        }
        return NONE;
      case "instanceof": {
        expr(e.expr, scope, frame);
        const vars: LocalSym[] = [];
        pattern(e.pattern, scope, frame, vars);
        for (const v of vars) checkFresh(scope, v.name);
        return { whenTrue: vars, whenFalse: [] };
      }
      case "unary": {
        const r = expr(e.operand, scope, frame);
        return e.op === "!" ? { whenTrue: r.whenFalse, whenFalse: r.whenTrue } : NONE;
      }
      case "binary": {
        if (e.op !== "&&" && e.op !== "||") break;
        const and = e.op === "&&";
        const l = expr(e.left, scope, frame);
        const r = expr(e.right, withVars(scope, and ? l.whenTrue : l.whenFalse), frame);
        const both = (a: LocalSym[], b: LocalSym[]) => {
          for (const v of b) if (a.some(x => x.name === v.name)) throw new Error(`Variable '${v.name}' is already defined in the scope`);
          return [...a, ...b];
        };
        return and ? { whenTrue: both(l.whenTrue, r.whenTrue), whenFalse: [] } : { whenTrue: [], whenFalse: both(l.whenFalse, r.whenFalse) };
      }
      case "ternary": {
        const c = expr(e.cond, scope, frame);
        expr(e.thenExpr, withVars(scope, c.whenTrue), frame);
        expr(e.elseExpr, withVars(scope, c.whenFalse), frame);
        return NONE;
      }
      case "assign": {
        if (!e.op) simplyAssigned.add(e.target);
        exprs([e.target, e.value], scope, frame);
        // A guard may assign only the variables declared in it (JLS 14.11.1).
        const sym = symOf.get(e.target);
        if (sym && across(sym, frame).some(f => f.guard)) throw new Error(`Cannot assign to ${sym.name}, as it was not declared inside the guard`);
        return NONE;
      }
      case "call":
        if (e.typeArgs) e.typeArgs = e.typeArgs.map(a => resolveTypeArg(scope, a));
        if (!e.object) importedMethodsOf.set(e, importedMethods(e.method));
        exprs([e.object, ...e.args], scope, frame);
        return NONE;
      case "ctorCall": exprs([e.outer, ...e.args], scope, frame); return NONE;
      case "newExpr": {
        exprs([e.outer], scope, frame);
        // A creation the compiler makes, as of an enum constant, names its class already.
        const w = e.written;
        if (e.outer) qualified(e, scope, frame);
        else if (w) {
          e.className = resolveClassName(scope, w.written!);
          creates(frame, e.className);
          const outer = outerTypeOf(scope, w.written!, e.className, w.outer);
          if (outer) createdOuterOf.set(e, outer);
        }
        if (w?.typeArgs) e.typeArgs = w.typeArgs.map(a => resolveTypeArg(scope, a));
        if (!e.outer) delete e.written;
        const outer = createdOuterOf.get(e);
        const created: ClassType = { className: e.className, ...e.typeArgs ? { typeArgs: e.typeArgs } : {}, ...outer ? { outer } : {} };
        written(scope, created);
        exprs(e.args, scope, frame);
        // An anonymous class's direct supertype is the type the expression creates (JLS 15.9.5).
        if (e.body && !e.outer) localClass(e.body, scope, frame, created);
        return NONE;
      }
      case "cast": e.type = resolveType(scope, e.type); expr(e.expr, scope, frame); return NONE;
      case "arrayAccess": exprs([e.array, e.index], scope, frame); return NONE;
      case "newArray":
      case "arrayInit": {
        e.type = resolveType(scope, e.type);
        // The component type is reifiable once its names are resolved (JLS 15.10.1): `? extends Object` is `?`.
        if (!isReifiable((e.type as ArrayType).array)) throw new Error("Generic array creation");
        exprs(e.kind === "newArray" ? e.dims : e.elements, scope, frame);
        return NONE;
      }
      case "switchExpr": expr(e.selector, scope, frame); cases(e.cases, scope, frame); return NONE;
      case "lambda": {
        const inner: Frame = { cls: frame.cls, lambda: e, parent: frame };
        const s: Scope = { parent: scope };
        for (const p of e.params) lambdaParam(p, s, inner);
        if (e.bodyExpr) expr(e.bodyExpr, s, inner);
        else block(e.bodyStmts ?? [], s, inner);
        return NONE;
      }
      case "methodRef": {
        if (e.typeArgs) e.typeArgs = e.typeArgs.map(a => resolveTypeArg(scope, a));
        expr(e.target, scope, frame);
        // `C::new` creates objects of class C, or an array of a reifiable type (JLS 15.13.1).
        if (e.isConstructor && typeVarNameOf.has(e.target)) throw new Error(`unexpected type: required class, found type parameter ${(e.target as Expr & { kind: "ident" }).name}`);
        if (e.isConstructor && e.target.kind === "typeRef" && typeof e.target.type === "object" && "array" in e.target.type && !isReifiable(e.target.type)) throw new Error("Generic array creation");
        // `C::new` creates objects of C (JLS 15.13.3).
        const created = e.isConstructor && (typeNameOf.get(e.target) ?? (e.target.kind === "typeRef" && typeof e.target.type === "object" && "className" in e.target.type ? e.target.type.className : undefined));
        if (created) creates({ cls: frame.cls, lambda: e, parent: frame }, created);
        return NONE;
      }
      default: return NONE;
    }
    exprs([e.left, e.right], scope, frame);
    return NONE;
  };

  const lambdaParam = (p: LambdaParam, scope: Scope, frame: Frame): void => {
    if (p.type) p.type = resolveType(scope, p.type);
    newSym(scope, frame, p, p.name, p.type, !!p.isFinal);
  };

  const cases = (cs: SwitchCase[], scope: Scope, frame: Frame): void => {
    // The statement groups of a switch block share its scope (JLS 6.3).
    const groups: Scope = { parent: scope };
    for (const c of cs) {
      const vars: LocalSym[] = [];
      for (const l of c.labels) {
        if (l.kind === "pattern") pattern(l.pattern, scope, frame, vars);
        else if (l.kind === "constant") expr(l.expr, scope, frame);
      }
      if (vars.length > 0 && c.labels.length > 1) throw new Error("Pattern variables cannot be declared by a case label with several patterns");
      let inCase = withVars(c.isGroup ? groups : scope, vars);
      if (c.guard) inCase = withVars(inCase, expr(c.guard, inCase, { cls: frame.cls, guard: true, parent: frame }).whenTrue);
      if (c.expr) expr(c.expr, inCase, frame);
      if (c.stmts) {
        if (c.isGroup && vars.length === 0) stmts(c.stmts, groups, frame);
        else block(c.stmts, inCase, frame);
      }
    }
  };

  /** Bind local or anonymous class `decl`; `extended`, for an anonymous class, is the type it extends, resolved (JLS 15.9.5). */
  const localClass = (decl: ClassDecl, scope: Scope, frame: Frame, extended?: ClassType): void => {
    inPrologue(decl, frame);
    for (const d of registerMembers(decl, scope, extended)) {
      inBody.add(d);
      ensureHeader(d);
    }
    enterMembers(decl, scope, frame);
    bodies(decl, scope, frame);
  };

  /**
   * A class declared in a constructor's prologue is in the early construction
   * context of the class being constructed (JLS 8.8.7): it is still a direct
   * inner class of that class, whose object it may not use (JLS 8.8.7.1).
   */
  const inPrologue = (decl: ClassDecl, frame: Frame): void => {
    for (let f: Frame | undefined = frame; f && f.cls === frame.cls; f = f.parent) {
      if (f.early) decl.inEarlyConstruction = true;
    }
  };

  /**
   * `o.new C(...)`, whose class C is a member class of the type of `o` (JLS
   * 15.9.1), and the body of an anonymous class that extends it, whose names
   * mean what the members of C make them mean (JLS 6.4.1, 15.9.5): both wait
   * until `o` is typed (QualifiedCreation). The body is bound then in the
   * scope it is in, as it is here, and is a class of the unit from here on.
   */
  const qualified = (e: Expr & { kind: "newExpr" }, scope: Scope, frame: Frame): void => {
    const body = e.body;
    const at = snapshot(scope);
    let registered: ClassDecl[] = [];
    if (body) {
      inPrologue(body, frame);
      qualifiedBodies.add(body);
      registered = registerMembers(body, at);
      for (const d of registered) inBody.add(d);
      // Its header waits for the type it extends, which the type of `o` gives.
      unresolvedHeaders.delete(body);
    }
    pendingCreations.set(e, frame.cls);
    let bound = false;
    qualifiedCreations.set(e, {
      memberClass: owner => {
        const name = e.written!.written!;
        const cls = memberAccess(at, owner, name);
        if (!cls) throw new Error(`Cannot find symbol: class ${name}`);
        if (!isInner(cls)) throw new Error(`Qualified new of static class ${cls.split("/").join(".")}`);
        creates(frame, cls);
        if (!body) pendingCreations.delete(e);
        return cls;
      },
      bindBody: created => {
        const anon = body!;
        pendingCreations.delete(e);
        if (!bindingOpen && !bound) throw new Error(`internal error: the anonymous class ${anon.name} was bound after code generation began`);
        if (bound) {
          // Typed again, as an inference types a lambda body again for each type it tries, the body extends the class it was bound with.
          if (created.className !== anon.superClass) throw new Error(`the anonymous class ${anon.name} is typed as a subclass of both ${anon.superClass} and ${created.className}`);
          return;
        }
        bound = true;
        unresolvedHeaders.set(anon, () => header(anon, at, created));
        for (const d of registered) ensureHeader(d);
        enterMembers(anon, at, frame);
        bodies(anon, at, frame);
      },
    });
  };

  /** Whether class `cls` is an inner member class, which has an enclosing instance (JLS 8.1.3, 8.5). */
  const isInner = (cls: string): boolean => {
    const decl = classes.get(cls);
    return decl ? !!decl.outer && !decl.isLocal && !decl.isStatic : !!getKnownClassInfo(cls)?.outer;
  };

  /** `scope` as it is now: the declarations later in its blocks are not in it (JLS 6.3). */
  const snapshot = (scope: Scope | undefined): Scope | undefined => scope && {
    ...scope,
    parent: snapshot(scope.parent),
    ...scope.vars ? { vars: new Map(scope.vars) } : {},
    ...scope.types ? { types: new Map(scope.types) } : {},
  };

  const block = (ss: Stmt[], scope: Scope, frame: Frame): void => stmts(ss, { parent: scope }, frame);

  /** Bind statements in `scope`, which the declarations among them add to. */
  const stmts = (ss: Stmt[], scope: Scope, frame: Frame): void => {
    for (const s of ss) scope = stmt(s, scope, frame);
  };

  /** Bind `s`, returning the scope after it, which may hold pattern variables its condition introduces (JLS 6.3.2). */
  const stmt = (s: Stmt, scope: Scope, frame: Frame): Scope => {
    switch (s.kind) {
      case "varDecl":
        if (s.type) s.type = resolveType(scope, s.type);
        // A local is in scope in its own initializer, where it is not yet assigned (JLS 6.3, 16).
        if (s.init) newSym(scope, frame, s, s.name, s.type, !!s.isFinal, s.init);
        else newSym(scope, frame, s, s.name, s.type, !!s.isFinal).blank = true;
        if (s.init) expr(s.init, scope, frame);
        if (resourceReferences.has(s)) {
          // A resource that is a variable must be final or effectively final (JLS 14.20.3).
          const used = s.init && symOf.get(s.init);
          if (used) mustBeEffectivelyFinal.push({ sym: used, reason: "a try-with-resources statement" });
        }
        return scope;
      case "localClass": {
        // A local class is not named as another local class in scope, but in a class declared within its scope (JLS 14.3).
        for (let o: Scope | undefined = scope; o && !o.cls; o = o.parent) {
          if (o.types?.has(s.decl.simpleName)) throw new Error(`${s.decl.kind === "annotation" ? "@interface" : s.decl.kind} ${s.decl.simpleName} is already defined in the scope`);
        }
        (scope.types ??= new Map()).set(s.decl.simpleName, s.decl.name);
        localClass(s.decl, scope, frame);
        return scope;
      }
      case "exprStmt":
        expr(s.expr, scope, frame);
        if (s.expr.kind === "ctorCall") frame.early = false;
        return scope;
      case "throw": expr(s.expr, scope, frame); return scope;
      case "return": if (s.value) expr(s.value, scope, frame); return scope;
      case "yield": expr(s.value, scope, frame); return scope;
      case "if": {
        const c = expr(s.cond, scope, frame);
        block(s.then, withVars(scope, c.whenTrue), frame);
        block(s.else_ ?? [], withVars(scope, c.whenFalse), frame);
        if (c.whenTrue.length === 0 && c.whenFalse.length === 0) return scope;
        const thenCompletes = completion(s.then).normal;
        const elseCompletes = completion(s.else_ ?? []).normal;
        if (!thenCompletes && elseCompletes) return withVars(scope, c.whenFalse);
        if (thenCompletes && !elseCompletes) return withVars(scope, c.whenTrue);
        return scope;
      }
      case "while": {
        const c = expr(s.cond, scope, frame);
        block(s.body, withVars(scope, c.whenTrue), frame);
        return afterLoop(scope, c.whenFalse, s.body);
      }
      case "doWhile": {
        block(s.body, scope, frame);
        const c = expr(s.cond, scope, frame);
        return afterLoop(scope, c.whenFalse, s.body);
      }
      case "for": {
        const inFor: Scope = { parent: scope };
        stmts(s.init, inFor, frame);
        const c = s.cond ? expr(s.cond, inFor, frame) : NONE;
        const inBody = withVars(inFor, c.whenTrue);
        block(s.body, inBody, frame);
        exprs(s.update, inBody, frame);
        return afterLoop(scope, c.whenFalse, s.body);
      }
      case "forEach": {
        expr(s.iterable, scope, frame);
        const inLoop: Scope = { parent: scope };
        if (s.varType) s.varType = resolveType(scope, s.varType);
        const sym = newSym(inLoop, frame, s, s.varName, s.varType, !!s.isFinal);
        if (!s.varType) sym.iterable = s.iterable;

        block(s.body, inLoop, frame);
        return scope;
      }
      case "assert": exprs([s.cond, s.message], scope, frame); return scope;
      case "synchronized": expr(s.monitor, scope, frame); block(s.body, scope, frame); return scope;
      case "switch": expr(s.selector, scope, frame); cases(s.cases, scope, frame); return scope;
      case "tryCatch": {
        const inTry: Scope = { parent: scope };
        for (const r of s.resources) {
          if (r.kind === "varDecl") stmt(r, inTry, frame);
          else expr(r, inTry, frame);
        }
        block(s.tryBody, inTry, frame);
        for (const c of s.catches) catchClause(c, scope, frame);
        if (s.finallyBody) block(s.finallyBody, scope, frame);
        return scope;
      }
      case "labeled": {
        const after = stmt(s.stmt, scope, frame);
        return after !== scope && completion([s.stmt]).breaks.includes(s.label) ? scope : after;
      }
      case "block": block(s.stmts, scope, frame); return scope;
      default: return scope;
    }
  };

  /**
   * The scope after a loop: with the variables its condition introduces when
   * false, unless its body has a reachable break whose target is the loop, an
   * unlabeled one; a labeled break's target is its labeled statement (JLS
   * 6.3.2.3–5, 14.15).
   */
  const afterLoop = (scope: Scope, whenFalse: LocalSym[], body: Stmt[]): Scope =>
    whenFalse.length === 0 || completion(body).breaks.includes(undefined) ? scope : withVars(scope, whenFalse);

  const catchClause = (c: CatchClause, scope: Scope, frame: Frame): void => {
    c.types = c.types.map(t => resolveClassType(scope, t));
    // An exception parameter's type is a class type, which a type variable is not (JLS 14.20).
    for (const t of c.types) if (t.typeVar) throw new Error(`unexpected type: required class, found type parameter ${t.typeVar.name}`);
    const inCatch: Scope = { parent: scope };
    // A multi-catch parameter is final (JLS 14.20).
    newSym(inCatch, frame, c, c.varName, c.types.length === 1 ? c.types[0] : { className: "java/lang/Throwable" }, c.types.length > 1 || !!c.isFinal);
    block(c.body, inCatch, frame);
  };

  /**
   * The top-level class a canonical name begins with, a package's name and
   * the class's (JLS 6.7), and the names after it, or none where no prefix
   * names one. A class of the unnamed package is not imported (JLS 7.5).
   */
  const canonicalPrefix = (name: string): [string | undefined, string[]] => {
    const segments = name.split(".");
    for (let i = 2; i <= segments.length; i++) {
      const top = segments.slice(0, i).join("/");
      if (isTopLevel(top)) return [top, segments.slice(i)];
    }
    return [undefined, []];
  };
  /** The class canonical name `name` names: a top-level class, then the member class each name after it declares (JLS 6.7). */
  const canonicalClass = (name: string): string | undefined => {
    let [cls, members] = canonicalPrefix(name);
    for (const m of members) cls = cls && declaredMemberType(cls, m);
    return cls;
  };
  /**
   * Resolve the import declarations of the unit (JLS 7.5) by the canonical
   * names they write: into the binary names of the types they import, and
   * the packages and types whose members they import on demand. A name of a
   * class that is not its canonical name names nothing, a local class's
   * binary name among them (JLS 6.7): a name is checked against every class
   * there is, each class of the unit by the binary name the parser gave it,
   * whether or not a scope has it yet. A name that names no class this
   * compiler knows, nor begins with one, may name one of a package it has
   * no classes of: it imports nothing, and a single-type-import of it is an
   * error where its simple name is used (`unknownImports`). Returns the
   * names that begin with a class but name none of its declared members,
   * which the error tells apart once the classes' supertypes are known.
   */
  const resolveImports = (): string[] => {
    const unit = tops[0];
    if (!unit) return [];
    const notCanonical: string[] = [];
    const allClasses = new Set<string>();
    const add = (d: ClassDecl): void => { allClasses.add(d.name); d.nestedClasses.forEach(add); };
    tops.forEach(add);
    const classNamed = (name: string): string | undefined => {
      const cls = canonicalClass(name);
      if (cls) return cls;
      if (canonicalPrefix(name)[0]) notCanonical.push(name);
      const path = name.replace(/\./g, "/");
      if (allClasses.has(path) || hasKnownMethodOwnerPrefix(path) || getKnownClassInfo(path)) throw new Error(`Cannot find symbol: class ${name}`);
      return undefined;
    };
    unit.onDemandImports.push({ package: "java/lang" });
    const singles = new Map<string, string>();
    for (const i of unit.imports) {
      if (i.isStatic) {
        const ownerName = i.onDemand ? i.name : i.name.slice(0, i.name.lastIndexOf("."));
        const owner = classNamed(ownerName);
        if (owner) unit.staticImports.push({ owner, ...i.onDemand ? {} : { name: i.name.slice(ownerName.length + 1) } });
      } else if (i.onDemand) {
        const cls = classNamed(i.name);
        if (cls) unit.onDemandImports.push({ cls });
        else if (!canonicalPrefix(i.name)[0]) unit.onDemandImports.push({ package: i.name.replace(/\./g, "/") });
      } else {
        // One simple name names one type in the unit: a top-level class of it, or what one single-type-import names (JLS 7.5.1).
        const simple = i.name.slice(i.name.lastIndexOf(".") + 1);
        const before = singles.get(simple);
        if (before !== undefined && before !== i.name) throw new Error(`a type with the same simple name ${simple} is already defined by the single-type-import of ${before}`);
        singles.set(simple, i.name);
        const cls = classNamed(i.name);
        const declared = unitTypes.get(simple);
        if (declared && declared !== cls) throw new Error(`${simple} is already defined in this compilation unit`);
        if (cls) unit.importMap.set(simple, cls);
        else if (!canonicalPrefix(i.name)[0]) unknownImports.set(simple, i.name);
      }
    }
    return notCanonical;
  };
  /** Simple name → name written, of the single-type-imports of names this compiler knows no class by. */
  const unknownImports = new Map<string, string>();
  /**
   * Whether the single-static-import of member `name` of class `cls`
   * imports anything (JLS 7.5.3): what it imports of each kind, as a name of
   * that kind finds it. An inaccessible member is not imported, and javac
   * reports it as one it does not find.
   */
  const importsSomething = (cls: string, name: string): boolean =>
    staticFieldsOf(cls, name).length > 0 || staticMemberTypesOf(cls, name).length > 0 || staticMethodsOf(cls, name).length > 0;
  for (const top of tops) registerMembers(top, undefined);
  const notCanonical = resolveImports();
  for (const decl of [...order]) ensureHeader(decl);
  for (const resolve of permitsPending) resolve();
  // A sealed class without `permits` permits its direct subclasses in the compilation unit (JLS 8.1.6, 9.1.4).
  for (const decl of order) {
    if (!decl.isSealed || decl.permittedSubclasses) continue;
    decl.permittedSubclasses = order.filter(d => d.superClass === decl.name || d.interfaces?.includes(decl.name)).map(d => d.name);
    if (decl.permittedSubclasses.length === 0) throw new Error(`Sealed class ${decl.simpleName} must have subclasses`);
  }
  headersResolved = true;
  for (const pending of outerPending) {
    const seen = asSuper(generics, pending.outer!, pending.className) ?? { className: pending.className };
    delete pending.outer;
    Object.assign(pending, seen);
  }
  for (const top of tops) enterMembers(top, undefined, undefined);
  // A name that is not canonical names an inherited member type, which an import may not name so, or none.
  for (const name of notCanonical) {
    const [top, members] = canonicalPrefix(name);
    let inherited: string | undefined = top;
    for (const m of members) inherited = inherited && memberType(inherited, m);
    if (inherited) throw new Error(`import requires canonical name for ${inherited.replace(/[/$]/g, ".")}`);
    throw new Error(`Cannot find symbol: class ${name}`);
  }
  // A single-static-import imports an importable static member, and a type it imports is not another type of the unit or of a single-type-import (JLS 7.5.3); two of them that import types of one name are an ambiguity where the name is used, as javac takes them.
  for (const i of tops[0]?.staticImports ?? []) {
    if (i.name === undefined) continue;
    if (!importsSomething(i.owner, i.name)) throw new Error(`Cannot find symbol: static ${i.name}`);
    for (const type of staticMemberTypesOf(i.owner, i.name)) {
      if (unitTypes.has(i.name) && unitTypes.get(i.name) !== type) throw new Error(`${i.name} is already defined in this compilation unit`);
      const other = tops[0]!.importMap.get(i.name);
      if (other && other !== type) throw new Error(`a type with the same simple name ${i.name} is already defined by the static single-type-import of ${type.replace(/[/$]/g, ".")}`);
    }
  }
  // An imported type must be accessible, with each class enclosing it (JLS 7.5).
  const unit = tops[0];
  const importedTypes = unit ? [...unit.importMap.values(), ...unit.staticImports.map(i => i.owner), ...unit.onDemandImports.flatMap(i => "cls" in i ? [i.cls] : [])] : [];
  for (const cls of importedTypes) {
    const error = canonicalAccessError(unit!.name, cls);
    if (error) throw new Error(error);
  }
  try {
    for (const top of tops) bodies(top, undefined, undefined);
  } finally {
    prepare = undefined;
  }
  return { decls: order, classes };
}
