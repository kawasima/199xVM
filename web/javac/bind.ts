// bind.ts — Names (JLS 6): the declaration each simple name denotes, and the type each type name names.
//
// One walk over a compilation unit, with the scopes of JLS 6.3, binds each
// local variable name to its declaration, records what lambdas and local
// classes capture, and resolves every type written in the source to its
// binary name (JLS 13.1). Later passes look these up instead of names.

import type {
  ArrayType, CatchClause, ClassDecl, ClassType, Expr, FieldDecl, LambdaParam, MethodDecl, ParamDecl, Pattern, Stmt, SwitchCase, Type, TypeArg, TypeParam,
} from "./ast.js";
import { completion } from "./flow.js";
import { lowerRecord, resourceReferences } from "./lower.js";
import { asSuper, isReifiable, typeVariable, wildcardOf, type GenericClass, type GenericEnv } from "./generics.js";
import { getKnownClassInfo, hasKnownMethodOwnerPrefix, loadedGenericClass } from "./method-registry.js";
import { accessOf, membersNamed, packageOf } from "./access.js";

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
  lambda?: Expr & { kind: "lambda" };
  /** A case label's guard, which may use only effectively final variables from around it (JLS 14.11.1). */
  guard?: boolean;
  /** A constructor body while its prologue is bound: its object is not yet initialized (JLS 8.8.7.1). */
  early?: boolean;
  parent?: Frame;
}

/** The variable each simple name denotes, and the declaration of each variable. */
export const symOf = new WeakMap<object, LocalSym>();
/** The binary name of the class a name in an expression names, such as `Math` in `Math.abs(x)` (JLS 6.5.2). */
export const typeNameOf = new WeakMap<Expr, string>();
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
}

/** The field each name denotes that is a simple name, `this.name` or `Type.name` (JLS 6.5.6). */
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
 * The bodies of anonymous classes of qualified class instance creations not
 * bound yet, each with the class whose code creates it: typing that code
 * binds them (see bindCreatedBody).
 */
export const unboundBodies = new Map<ClassDecl, ClassDecl>();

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
  /** A static method, field or initializer, whose code is in a static context (JLS 8.1.3). */
  isStatic?: boolean;
}

const OBJECT = "java/lang/Object";

/** Bind every name in the compilation unit `tops`; returns its classes, each before the classes it contains. */
export function bindUnit(tops: ClassDecl[]): ClassDecl[] {
  mustBeEffectivelyFinal.length = 0;
  unboundBodies.clear();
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

  const isClass = (internal: string) => classes.has(internal) || hasKnownMethodOwnerPrefix(internal) || !!getKnownClassInfo(internal);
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
  const supertypes = (cls: string): string[] => {
    const decl = classes.get(cls);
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
  const superclassOf = (c: string): string | undefined => classes.get(c)?.superClass ?? getKnownClassInfo(c)?.superClass;
  const ofInterface = (c: string) => {
    const decl = classes.get(c);
    return decl ? decl.kind === "interface" || decl.kind === "annotation" : !!getKnownClassInfo(c)?.isInterface;
  };
  /** The field `name` that is a member of `cls`, declared or inherited (JLS 8.3, membersNamed); the compiler reports an ambiguous one. */
  const findField = (cls: string, name: string): FieldRef | undefined => {
    const declared = (c: string) => {
      const decl = classes.get(c);
      const f = decl ? decl.fields.find(f => f.name === name) : getKnownClassInfo(c)?.fields[name];
      return f && { owner: c, name, access: accessOf(f, ofInterface(c)), ...(decl ? { decl: f as FieldDecl } : {}) };
    };
    const found = membersNamed(cls, declared, supertypes, superclassOf)[0];
    return found && { owner: found.owner, name, ...(found.decl ? { decl: found.decl } : {}) };
  };
  /** The static field `name` a static import brings in, a single-static-import before an on-demand one (JLS 7.5.3, 7.5.4). */
  const importedField = (name: string): FieldRef | undefined => {
    const imports = tops[0]?.staticImports ?? [];
    for (const group of [imports.filter(i => i.name === name), imports.filter(i => i.name === undefined)]) {
      for (const i of group) {
        const f = findField(i.owner, name);
        if (f && (f.decl ? f.decl.isStatic : getKnownClassInfo(f.owner)?.fields[name]?.isStatic)) return f;
      }
    }
    return undefined;
  };
  /** The member type `name` of `cls`, declared or inherited (JLS 8.5, membersNamed); an error where it is ambiguous. */
  const memberType = (cls: string, name: string): string | undefined => {
    const declared = (c: string) => {
      const member = declaredMemberType(c, name);
      return member === undefined ? undefined : { owner: c, access: classAccess(member), member };
    };
    const found = membersNamed(cls, declared, supertypes, superclassOf);
    if (found.length > 1) throw new Error(`reference to ${name} is ambiguous`);
    return found[0]?.member;
  };
  /** The member type `name` that class `cls` declares (JLS 8.5): the one a canonical name names (JLS 6.7). */
  const declaredMemberType = (cls: string, name: string): string | undefined => {
    const decl = classes.get(cls);
    if (decl) return decl.nestedClasses.find(n => !n.isLocal && n.simpleName === name)?.name;
    return getKnownClassInfo(cls)?.memberTypes?.[name];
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
    const named = members && Object.keys(members).find(n => members[n] === c);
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

  /**
   * The class a simple type name names in `scope` (JLS 6.5.5.1); an error
   * where it is not accessible there. A member type of a class the name is in
   * the body of is checked as a member of that class, an imported class
   * where its import is declared (JLS 7.5).
   */
  const resolveSimple = (scope: Scope | undefined, name: string): string | undefined => {
    for (let s = scope; s; s = s.parent) {
      const local = s.types?.get(name) ?? (s.cls && memberAccess(scope, s.cls.name, name));
      if (local) return local;
    }
    const unit = unitTypes.get(name);
    if (unit) return unit;
    // An import is accessible where it is declared, which is checked there.
    const imported = tops[0]?.importMap.get(name);
    if (imported) return imported;
    // The classes of the unit's package are in scope, ahead of the classes imported on demand (JLS 6.4.1, 7.4.1).
    const pkg = tops[0]?.packageName;
    if (pkg && isTopLevel(`${pkg}/${name}`)) return `${pkg}/${name}`;
    const imports = tops[0]?.packageImports ?? ["java/lang"];
    const matches = new Set<string>();
    for (const pkg of imports) {
      // `import p.*` imports p's classes, `import T.*` the member types T declares, as javac takes it.
      // Of the classes it names, only accessible ones are imported (JLS 7.5.2).
      const candidate = isClass(pkg) ? declaredMemberType(pkg, name) : isTopLevel(`${pkg}/${name}`) ? `${pkg}/${name}` : undefined;
      if (candidate && !canonicalAccessError(classIn(scope), candidate)) matches.add(candidate);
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
    let cls = resolveSimple(scope, segments[0]);
    let i = 1;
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

  /** The class a type name written in `scope` names (JLS 6.5.5); never a binary name, which no source writes (see ClassType). */
  const resolveClassName = (scope: Scope | undefined, name: string): string => {
    const resolved = name.includes(".") ? resolveQualified(scope, name) : resolveSimple(scope, name);
    if (resolved === undefined) throw new Error(`Cannot find symbol: class ${name}`);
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
      for (const b of p.bounds) {
        const v = typeof b === "object" && "className" in b ? b.typeVar : undefined;
        if (v && p.bounds.length > 1) throw new Error("a type variable may not be followed by other bounds");
        if (v && params!.includes(v)) resolve(v);
      }
      p.bounds = p.bounds.map(b => resolveType(scope, b));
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
    const className = resolveClassName(scope, t.written);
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

  /** Add top-level or member class `decl` and the member classes in it to the classes of the unit. */
  const registerMembers = (decl: ClassDecl): void => {
    register(decl);
    for (const nested of decl.nestedClasses) if (!nested.isLocal) registerMembers(nested);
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
    const own: Scope = { parent: outer, cls: decl, typeParams: decl.typeParams };
    // A class's own type parameters are in scope in its header.
    resolveParams(own, decl.typeParams);
    if (extended) {
      decl.superClass = extended.className;
      if (extended.typeArgs?.length || extended.outer) decl.superType = extended;
    }
    if (decl.superType && !extended) decl.superType = resolveClassType(outer, decl.superType);
    // Without an extends clause, the direct superclass is the one of the kind of class (JLS 8.1.4, 8.9, 8.10).
    if (!extended) decl.superClass = decl.superType?.className ?? (decl.kind === "enum" ? "java/lang/Enum" : decl.kind === "record" ? "java/lang/Record" : OBJECT);
    // The direct superclass of an enum E is Enum<E> (JLS 8.9).
    if (decl.kind === "enum") decl.superType = { className: decl.superClass, typeArgs: [{ className: decl.name }] };
    if (decl.interfaceTypes) decl.interfaceTypes = decl.interfaceTypes.map(t => resolveClassType(outer, t));
    // An annotation interface extends java.lang.annotation.Annotation (JLS 9.6).
    decl.interfaces = [...decl.kind === "annotation" ? ["java/lang/annotation/Annotation"] : [], ...(decl.interfaceTypes ?? []).map(t => t.className)];
    // An anonymous class `new I() {...}` of an interface I extends Object and implements I (JLS 15.9.5).
    if (decl.simpleName === "" && decl.kind === "class" && isInterface(decl.superClass)) {
      decl.interfaces = [decl.superClass];
      if (decl.superType) decl.interfaceTypes = [decl.superType];
      delete decl.superType;
      decl.superClass = OBJECT;
    }
    if (decl.permittedTypes) decl.permittedSubclasses = decl.permittedTypes.map(p => resolveClassType(own, p).className);
    for (const nested of decl.nestedClasses) if (!nested.isLocal) header(nested, own);
  };

  /** The field initializers not bound yet, each bound by the first of binding its class's body and evaluating a constant that needs it. */
  const unboundInitializers = new Map<FieldDecl, () => void>();
  const bindInitializer = (f: FieldDecl): void => {
    const bind = unboundInitializers.get(f);
    unboundInitializers.delete(f);
    bind?.();
  };
  prepare = bindInitializer;

  const enterMembers = (decl: ClassDecl, outer: Scope | undefined, outerFrame: Frame | undefined): void => {
    const own: Scope = { parent: outer, cls: decl, typeParams: decl.typeParams };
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
      if (init) unboundInitializers.set(f, () => expr(init, f.isStatic ? statics : own, { cls: decl, parent: outerFrame }));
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
    const own: Scope = { parent: outer, cls: decl, typeParams: decl.typeParams };
    const frame = (): Frame => ({ cls: decl, parent: outerFrame });
    const statics: Scope = { parent: own, isStatic: true };
    for (const init of decl.initializers) {
      if ("body" in init) block(init.body, init.isStatic ? statics : own, frame());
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
    const scope: Scope = { parent: classScope, typeParams: m.typeParams, isStatic: m.isStatic };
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

  /** Record that `sym` is used where `frame` is, capturing it into each lambda and class between. */
  const use = (sym: LocalSym, frame: Frame): void => {
    for (const f of across(sym, frame)) {
      if (f.guard) {
        mustBeEffectivelyFinal.push({ sym, reason: "a guard" });
        continue;
      }
      const captor = f.lambda ?? (f.parent?.cls !== f.cls ? f.cls : undefined);
      if (!captor) continue;
      const list = capturesOf.get(captor) ?? [];
      if (!list.includes(sym)) list.push(sym);
      capturesOf.set(captor, list);
      mustBeEffectivelyFinal.push({ sym, reason: f.lambda ? "a lambda expression" : "an inner class" });
    }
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
        fieldOf.set(e, field);
        return;
      }
      fromStatic ||= !!s.isStatic || !!s.cls?.isStatic;
    }
    const imported = importedField(e.name);
    if (imported) {
      fieldOf.set(e, imported);
      return;
    }
    const type = resolveSimple(scope, e.name);
    if (type) typeNameOf.set(e, type);
  };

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
      const field = findField(owner, e.field);
      if (field) {
        fieldOf.set(e, field);
        return;
      }
      const member = memberAccess(scope, owner, e.field);
      if (member) typeNameOf.set(e, member);
      return;
    }
    // A package name: `java.util` in `java.util.List`.
    const path = packagePath(e);
    if (path && isTopLevel(path)) typeNameOf.set(e, accessible(scope, path, typeAccessError));
  };

  const packagePath = (e: Expr): string | undefined => {
    if (e.kind === "ident") return symOf.has(e) ? undefined : e.name;
    if (e.kind !== "fieldAccess") return undefined;
    const left = packagePath(e.object);
    return left === undefined || typeNameOf.has(e.object) ? undefined : `${left}/${e.field}`;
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
  const expr = (e: Expr, scope: Scope, frame: Frame): Bindings => {
    switch (e.kind) {
      case "ident": name(e, scope, frame); return NONE;
      case "fieldAccess": qualifiedName(e, scope, frame); return NONE;
      case "this": case "super":
        if (e.qualifier) e.qualifier = resolveClassName(scope, e.qualifier);
        return NONE;
      case "typeRef": {
        e.type = resolveType(scope, e.type);
        // A class type names its class, as a qualifier of its static members.
        if (typeof e.type === "object" && "className" in e.type && !e.type.typeVar) typeNameOf.set(e, e.type.className);
        return NONE;
      }
      case "classLit": e.type = resolveType(scope, e.type); return NONE;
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
        exprs([e.target, e.value], scope, frame);
        // A guard may assign only the variables declared in it (JLS 14.11.1).
        const sym = symOf.get(e.target);
        if (sym && across(sym, frame).some(f => f.guard)) throw new Error(`Cannot assign to ${sym.name}, as it was not declared inside the guard`);
        return NONE;
      }
      case "call":
        if (e.typeArgs) e.typeArgs = e.typeArgs.map(a => resolveTypeArg(scope, a));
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
      case "methodRef":
        if (e.typeArgs) e.typeArgs = e.typeArgs.map(a => resolveTypeArg(scope, a));
        expr(e.target, scope, frame);
        return NONE;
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
    registerMembers(decl);
    header(decl, scope, extended);
    enterMembers(decl, scope, frame);
    bodies(decl, scope, frame);
  };

  /** A class declared in a constructor's prologue has no enclosing instance of the class being constructed (JLS 8.1.3, 15.9.2). */
  const inPrologue = (decl: ClassDecl, frame: Frame): void => {
    for (let f: Frame | undefined = frame; f && f.cls === frame.cls; f = f.parent) {
      if (!f.early) continue;
      decl.hasEnclosingInstance = false;
      decl.inEarlyConstruction = true;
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
    if (body) {
      inPrologue(body, frame);
      qualifiedBodies.add(body);
      registerMembers(body);
      unboundBodies.set(body, frame.cls);
    }
    qualifiedCreations.set(e, {
      memberClass: owner => {
        const name = e.written!.written!;
        const cls = memberAccess(at, owner, name);
        if (!cls) throw new Error(`Cannot find symbol: class ${name}`);
        if (!isInner(cls)) throw new Error(`Qualified new of static class ${cls.split("/").join(".")}`);
        return cls;
      },
      bindBody: created => {
        const anon = body!;
        if (!unboundBodies.delete(anon)) {
          // Typed again, as an inference types a lambda body again for each type it tries, the body extends the class it was bound with.
          if (created.className !== anon.superClass) throw new Error(`the anonymous class ${anon.name} is typed as a subclass of both ${anon.superClass} and ${created.className}`);
          return;
        }
        header(anon, at, created);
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
   * names they write, into the binary names of the types they import, and of
   * the packages and types whose members they import on demand. A name
   * this compiler knows no class or package by is left as it is to where it
   * is used. Returns the names that begin with a class but are not
   * canonical, checked once the classes' supertypes are known.
   */
  const resolveImports = (): string[] => {
    const unit = tops[0];
    if (!unit) return [];
    const notCanonical: string[] = [];
    const binary = (name: string): string => {
      const cls = canonicalClass(name);
      if (cls) return cls;
      if (canonicalPrefix(name)[0]) notCanonical.push(name);
      const path = name.replace(/\./g, "/");
      // A known class that the name does not name canonically, as a member class by its binary name.
      if (isClass(path)) throw new Error(`Cannot find symbol: class ${name}`);
      return path;
    };
    unit.packageImports.push("java/lang");
    for (const i of unit.imports) {
      if (i.isStatic) {
        const owner = i.onDemand ? i.name : i.name.slice(0, i.name.lastIndexOf("."));
        unit.staticImports.push({ owner: binary(owner), ...i.onDemand ? {} : { name: i.name.slice(owner.length + 1) } });
      } else if (i.onDemand) {
        unit.packageImports.push(binary(i.name));
      } else {
        unit.importMap.set(i.name.slice(i.name.lastIndexOf(".") + 1), binary(i.name));
      }
    }
    return notCanonical;
  };
  for (const top of tops) registerMembers(top);
  const notCanonical = resolveImports();
  for (const top of tops) header(top, undefined);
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
  // A name that is not canonical may still name an inherited member type, which an import may not name so.
  for (const name of notCanonical) {
    const [top, members] = canonicalPrefix(name);
    let inherited: string | undefined = top;
    for (const m of members) inherited = inherited && memberType(inherited, m);
    if (inherited) throw new Error(`import requires canonical name for ${inherited.replace(/[/$]/g, ".")}`);
  }
  // An imported type must be accessible, with each class enclosing it (JLS 7.5).
  const unit = tops[0];
  const importedTypes = unit ? [...unit.importMap.values(), ...unit.staticImports.map(i => i.owner), ...unit.packageImports] : [];
  for (const cls of importedTypes) {
    const error = isClass(cls) && canonicalAccessError(unit!.name, cls);
    if (error) throw new Error(error);
  }
  try {
    for (const top of tops) bodies(top, undefined, undefined);
  } finally {
    prepare = undefined;
  }
  return order;
}
