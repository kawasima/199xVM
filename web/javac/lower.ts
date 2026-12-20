// lower.ts — Members the language gives a class without their being written (JLS 8.8.9, 8.9.2–3, 8.10.3–4, 14.10).
//
// Each is added as the declaration a programmer would write, so that the
// passes after this one see no difference between them and written ones,
// except that it names each class by its binary name, as a resolved type
// (see ClassType): written as source, a name would mean what a declaration
// of the source in scope makes it mean.

import type { ClassDecl, ClassType, Expr, FieldDecl, MethodDecl, Stmt, Type, VarDecl } from "./ast.js";
import { containsNode, forEachNode, replaceNode, type Node } from "./tree.js";
import { erasure, identicalTypes } from "./generics.js";

const ident = (name: string): Expr => ({ kind: "ident", name });
const field = (name: string): Expr => ({ kind: "fieldAccess", object: { kind: "this" }, field: name });
/** Class `className`, named by its binary name, as the qualifier of a static member. */
const typeRef = (className: string): Expr => ({ kind: "typeRef", type: { className } });
const call = (object: Expr | undefined, method: string, args: Expr[]): Expr => ({ kind: "call", ...(object ? { object } : {}), method, args });
const not = (operand: Expr): Expr => ({ kind: "unary", op: "!", operand });
/**
 * Static field `name` of class `decl`, named by the class's binary name, which
 * no variable of the source can hide as it could a simple name (JLS 6.4.1).
 */
const staticField = (decl: ClassDecl, name: string): Expr => ({ kind: "fieldAccess", object: typeRef(decl.name), field: name });

/**
 * The name of a member the compiler adds to a class: the first of `nth(start)`,
 * `nth(start + 1)`, ... that `taken` does not reject. The source may name its
 * own members so (JLS 3.8), and a class may not have two fields or two
 * methods with one name and descriptor (JVMS 4.5, 4.6).
 */
export function syntheticName(nth: (n: number) => string, start: number, taken: (name: string) => boolean): string {
  for (let n = start; ; n++) if (!taken(nth(n))) return nth(n);
}

/** A name for a field the compiler adds to class `decl`: `base`, with `$` appended while the class declares a field so named. */
const syntheticFieldName = (decl: ClassDecl, base: string): string =>
  syntheticName(n => base + "$".repeat(n), 0, x => decl.fields.some(f => f.name === x));
const and = (left: Expr, right: Expr): Expr => ({ kind: "binary", op: "&&", left, right });
const assignField = (name: string, value: Expr): Stmt => ({ kind: "exprStmt", expr: { kind: "assign", target: field(name), value } });

/** The creations of enum constants, the only instances an enum class has (JLS 8.9). */
export const enumConstantCreations = new WeakSet<Expr>();

/** The declarations of resources, whose type must be AutoCloseable (JLS 14.20.3). */
export const resourceDecls = new WeakSet<VarDecl>();

/** Those of them that stand for a resource written as a variable, which must be final or effectively final (JLS 14.20.3). */
export const resourceReferences = new WeakSet<VarDecl>();

/** The binary names of the classes `decls` declare, nested ones included, each before the ones it contains. */
function allClasses(decls: ClassDecl[]): ClassDecl[] {
  return decls.flatMap(d => [d, ...allClasses(d.nestedClasses)]);
}

/** Add the implicitly declared members to every class of a compilation unit. */
export function lowerUnit(tops: ClassDecl[]): void {
  for (const decl of allClasses(tops)) {
    if (decl.kind === "enum") lowerEnum(decl);
    // A record's canonical constructor is its default one, added once the types of its members are known.
    if (decl.kind !== "interface" && decl.kind !== "annotation" && decl.kind !== "record" && decl.simpleName !== ""
      && !decl.methods.some(m => m.name === "<init>")) {
      // The default constructor has the access of its class (JLS 8.8.9); an enum's is private (JLS 8.9.2).
      decl.methods.unshift({ name: "<init>", returnType: "void", params: [], body: [], isStatic: false, ...accessOf(decl) });
    }
    if (decl.kind === "enum") lowerEnumConstructors(decl);
  }
  for (const top of tops) lowerStatements(top);
}

/** The access of a class as modifiers of its members: what a default or canonical constructor has (JLS 8.8.9, 8.10.4). */
function accessOf(decl: ClassDecl): Pick<MethodDecl, "isPublic" | "isProtected" | "isPrivate"> {
  return decl.access === "public" ? { isPublic: true } : decl.access === "protected" ? { isProtected: true }
    : decl.access === "private" ? { isPrivate: true } : {};
}

/**
 * A record's fields, canonical constructor, accessors, and equals, hashCode
 * and toString (JLS 8.10.3), each unless the record declares it. Whether it
 * does depends on the types of what it declares, so this runs once they are
 * resolved, and what it adds has resolved types.
 */
export function lowerRecord(decl: ClassDecl): void {
  const components = decl.recordComponents ?? [];
  // A constructor is canonical when compact, or when its parameters erase to the components' types (JLS 8.10.4).
  const isCanonical = (m: MethodDecl) => m.name === "<init>" && (!!m.isCompactConstructor
    || m.params.length === components.length && m.params.every((p, i) => identicalTypes(erasure(p.type), erasure(components[i].type))));
  checkRecordMembers(decl, isCanonical);
  /** The canonical constructor's parameters, which the record header declares (JLS 8.10.4). */
  const header = (): Pick<MethodDecl, "params" | "isVarargs"> => ({
    params: components.map(c => ({ name: c.name, type: c.type })), ...(decl.isVarargs ? { isVarargs: true } : {}),
  });
  const assignAll = (): Stmt[] => components.map(c => assignField(c.name, ident(c.name)));
  decl.fields.unshift(...components.map((c): FieldDecl => ({ name: c.name, type: c.type, isStatic: false, isPrivate: true, isFinal: true })));
  /** Whether the record declares an instance method with this signature, which it would otherwise inherit (JLS 8.4.2). */
  const declares = (name: string, params: Type[]) => decl.methods.some(m => m.name === name && !m.isStatic
    && m.params.length === params.length && m.params.every((p, i) => identicalTypes(p.type, params[i])));
  for (const m of decl.methods) {
    if (!m.isCompactConstructor) continue;
    // A compact constructor's parameters are mandated (JLS 8.10.4.2).
    Object.assign(m, header());
    m.params = m.params.map(p => ({ ...p, origin: "mandated" }));
    m.body.push(...assignAll());
  }
  const canonical = decl.methods.find(isCanonical);
  if (canonical) canonical.isCanonical = true;
  else decl.methods.unshift({ name: "<init>", returnType: "void", ...header(), body: assignAll(), isStatic: false, isCanonical: true, ...accessOf(decl) });
  for (const c of components) {
    if (decl.methods.some(m => m.name === c.name && m.params.length === 0)) continue;
    decl.methods.push({ name: c.name, returnType: c.type, params: [], body: [{ kind: "return", value: field(c.name) }], isStatic: false, isPublic: true });
  }
  const OBJECT: Type = { className: "java/lang/Object" };
  if (!declares("toString", [])) {
    // `R[x=1, y=2]`, as java.lang.runtime.ObjectMethods writes it.
    let value: Expr = { kind: "stringLit", value: `${decl.simpleName}[` };
    components.forEach((c, i) => {
      value = { kind: "binary", op: "+", left: value, right: { kind: "stringLit", value: `${i > 0 ? ", " : ""}${c.name}=` } };
      value = { kind: "binary", op: "+", left: value, right: field(c.name) };
    });
    value = { kind: "binary", op: "+", left: value, right: { kind: "stringLit", value: "]" } };
    decl.methods.push({ name: "toString", returnType: "String", params: [], body: [{ kind: "return", value }], isStatic: false, isPublic: true });
  }
  if (!declares("hashCode", [])) {
    // 31 * h + the hash code of each component, in order, as ObjectMethods computes it.
    let value: Expr = { kind: "intLit", value: 0 };
    for (const c of components) {
      const hash = call(typeRef(wrapperOf(c.type) ?? "java/util/Objects"), "hashCode", [field(c.name)]);
      value = { kind: "binary", op: "+", left: { kind: "binary", op: "*", left: { kind: "intLit", value: 31 }, right: value }, right: hash };
    }
    decl.methods.push({ name: "hashCode", returnType: "int", params: [], body: [{ kind: "return", value }], isStatic: false, isPublic: true });
  }
  if (!declares("equals", [OBJECT])) {
    // Components compare by ==, by Float.compare or Double.compare, or by Objects.equals.
    const other = (name: string): Expr => ({ kind: "fieldAccess", object: ident("$that"), field: name });
    let value: Expr = { kind: "instanceof", expr: ident("$o"), pattern: { kind: "type", type: { className: decl.name }, name: "$that" } };
    for (const c of components) {
      const wrapper = wrapperOf(c.type);
      const same: Expr = c.type === "float" || c.type === "double"
        ? { kind: "binary", op: "==", left: call(typeRef(wrapper!), "compare", [field(c.name), other(c.name)]), right: { kind: "intLit", value: 0 } }
        : wrapper
          ? { kind: "binary", op: "==", left: field(c.name), right: other(c.name) }
          : call(typeRef("java/util/Objects"), "equals", [field(c.name), other(c.name)]);
      value = and(value, same);
    }
    decl.methods.push({
      name: "equals", returnType: "boolean", params: [{ name: "$o", type: OBJECT }],
      body: [{ kind: "return", value: { kind: "binary", op: "||", left: { kind: "binary", op: "==", left: { kind: "this" }, right: ident("$o") }, right: value } }],
      isStatic: false, isPublic: true,
    });
  }
}

/**
 * The members a record declares in place of the ones it would have: an
 * accessor is a public instance method of the component's type that throws
 * nothing (JLS 8.10.3), and the canonical or compact constructor has the
 * components as its parameters, throws nothing, invokes no other
 * constructor, and is as accessible as the record; a compact one does not
 * return or assign the fields, which it assigns itself. Any other
 * constructor invokes another one (JLS 8.10.4).
 */
function checkRecordMembers(decl: ClassDecl, isCanonical: (m: MethodDecl) => boolean): void {
  const components = decl.recordComponents ?? [];
  const fail = (what: string, why: string): never => { throw new Error(`Invalid ${what} in record ${decl.simpleName}: ${why}`); };
  for (const c of components) {
    const accessor = decl.methods.find(m => m.name === c.name && m.params.length === 0);
    if (!accessor) continue;
    const what = `accessor method ${c.name}()`;
    if (accessor.isStatic) fail(what, "it must not be static");
    if (!accessor.isPublic) fail(what, "it must be public");
    if (!identicalTypes(accessor.returnType, c.type)) fail(what, "its return type must be the type of the component");
    if (accessor.throwsTypes?.length) fail(what, "it must not throw");
    if (accessor.typeParams) fail(what, "it must not be generic");
  }
  const rank = (a: { isPublic?: boolean; isProtected?: boolean; isPrivate?: boolean }) => a.isPublic ? 3 : a.isProtected ? 2 : a.isPrivate ? 0 : 1;
  for (const m of decl.methods) {
    if (m.name !== "<init>") continue;
    if (!isCanonical(m)) {
      if (!m.body.some(s => s.kind === "exprStmt" && s.expr.kind === "ctorCall" && !s.expr.isSuper)) {
        throw new Error(`constructor is not canonical, so it must invoke another constructor of class ${decl.simpleName}`);
      }
      continue;
    }
    const compact = !!m.isCompactConstructor;
    const what = compact ? "compact constructor" : "canonical constructor";
    if (!compact) {
      m.params.forEach((p, i) => {
        if (p.name !== components[i].name) fail(what, "its parameter names must be those of the components");
        if (!identicalTypes(p.type, components[i].type)) fail(what, "its parameter types must be those of the components");
      });
      if (!!m.isVarargs !== !!decl.isVarargs) fail(what, "it must be of variable arity exactly when the last component is");
    }
    if (m.throwsTypes?.length) fail(what, "it must not throw");
    if (m.typeParams) fail(what, "it must not be generic");
    if (rank(m) < rank(accessOf(decl))) fail(what, "it must be at least as accessible as the record");
    if (containsNode(m.body, n => n.kind === "ctorCall")) fail(what, "it must not invoke another constructor");
    if (!compact) continue;
    forEachNode({ kind: "block", stmts: m.body }, n => {
      if (n.kind === "return") fail(what, "it must not return");
      if (n.kind === "assign" && n.target.kind === "fieldAccess" && n.target.object.kind === "this"
        && components.some(c => c.name === (n.target as Expr & { kind: "fieldAccess" }).field)) {
        fail(what, "it must not assign the fields");
      }
      return n.kind !== "lambda" && n.kind !== "localClass" && !(n.kind === "newExpr" && n.body);
    });
  }
}

function wrapperOf(t: Type): string | undefined {
  const wrappers: Record<string, string> = {
    int: "Integer", long: "Long", short: "Short", byte: "Byte", char: "Character", float: "Float", double: "Double", boolean: "Boolean",
  };
  return typeof t === "string" && wrappers[t] ? `java/lang/${wrappers[t]}` : undefined;
}

/**
 * An enum's constants, each a field of the enum's type that an object of
 * the enum, or of the anonymous class its body declares, is created for
 * (JLS 8.9.1); and its `$VALUES`, `values()` and `valueOf(String)` (JLS 8.9.3).
 */
function lowerEnum(decl: ClassDecl): void {
  const self: Type = { className: decl.name };
  const array: Type = { array: self };
  const constants = decl.fields.filter(f => f.isEnumConstant);
  for (const c of constants) {
    c.type = self;
    (c.initializer as Expr & { kind: "newExpr" }).className = decl.name;
  }
  const values: FieldDecl = {
    name: syntheticFieldName(decl, "$VALUES"), type: array, isStatic: true, isPrivate: true, isFinal: true, isSynthetic: true,
    initializer: { kind: "arrayInit", type: { array: self }, elements: constants.map(c => ident(c.name)) },
  };
  decl.fields.push(values);
  decl.initializers.splice(decl.initializers.indexOf(constants[constants.length - 1]) + 1, 0, values);
  decl.methods.push(
    {
      name: "values", returnType: array, params: [], isStatic: true, isPublic: true,
      body: [{ kind: "return", value: { kind: "cast", type: array, expr: call(staticField(decl, values.name), "clone", []) } }],
    },
    {
      name: "valueOf", returnType: self, params: [{ name: "name", type: "String", origin: "mandated" }], isStatic: true, isPublic: true,
      body: [{
        kind: "return",
        value: { kind: "cast", type: self, expr: call(typeRef("java/lang/Enum"), "valueOf", [{ kind: "classLit", type: self }, ident("name")]) },
      }],
    },
  );
}

/**
 * An enum constant passes its name and ordinal to java.lang.Enum's
 * constructor through every constructor of the enum, ahead of its own arguments.
 */
function lowerEnumConstructors(decl: ClassDecl): void {
  // Names with `#`, which no source can use.
  const name = "#name";
  const ordinal = "#ordinal";
  for (const m of decl.methods) {
    if (m.name !== "<init>") continue;
    m.isPrivate = true;
    m.params.unshift({ name, type: "String", origin: "synthetic" }, { name: ordinal, type: "int", origin: "synthetic" });
    const first = m.body.find(s => s.kind === "exprStmt" && s.expr.kind === "ctorCall");
    const ctorCall = first?.kind === "exprStmt" && first.expr.kind === "ctorCall" ? first.expr : undefined;
    if (ctorCall?.isSuper) throw new Error("An enum constructor cannot invoke a superclass constructor");
    if (ctorCall) ctorCall.args.unshift(ident(name), ident(ordinal));
    else m.body.unshift({ kind: "exprStmt", expr: { kind: "ctorCall", isSuper: true, args: [ident(name), ident(ordinal)] } });
  }
  decl.fields.filter(f => f.isEnumConstant).forEach((f, i) => {
    const init = f.initializer as Expr & { kind: "newExpr" };
    enumConstantCreations.add(init);
    init.args.unshift({ kind: "stringLit", value: f.name }, { kind: "intLit", value: i });
  });
}

/**
 * The statements a class's code means by `assert` (JLS 14.10) and by
 * try-with-resources (JLS 14.20.3), written as the statements they stand for.
 * An assertion is checked unless the top-level class's assertion status
 * disables it, which `$assertionsDisabled` records once.
 */
function lowerStatements(top: ClassDecl): void {
  for (const decl of allClasses([top])) {
    let asserts = false;
    const disabledName = syntheticFieldName(decl, "$assertionsDisabled");
    const rewrite = (n: Node) => forEachNode(n, s => {
      if (s.kind === "tryCatch" && s.resources.length > 0) {
        for (const r of s.resources) {
          if (r.kind !== "varDecl" && r.kind !== "ident" && r.kind !== "fieldAccess") {
            throw new Error("A try-with-resources resource must be a variable declaration or a variable");
          }
        }
        replaceNode(s, tryWithResources(s));
      } else if (s.kind === "assert") {
        asserts = true;
        const error: Expr = { kind: "newExpr", className: "java/lang/AssertionError", args: s.message ? [s.message] : [] };
        // The assertion stays a condition of its own, which a boolean is the target of, as javac types it.
        const check: Stmt = { kind: "if", cond: s.cond, then: [], else_: [{ kind: "throw", expr: error }] };
        replaceNode(s, { kind: "if", cond: not(staticField(decl, disabledName)), then: [check] });
      }
    });
    for (const m of decl.methods) m.body.forEach(rewrite);
    for (const init of decl.initializers) {
      if ("body" in init) init.body.forEach(rewrite);
      else if (init.initializer) rewrite(init.initializer);
    }
    if (!asserts) continue;
    const disabled: FieldDecl = {
      name: disabledName, type: "boolean", isStatic: true, isFinal: true, isSynthetic: true,
      ...(decl.kind === "interface" ? { isPublic: true } : {}),
      initializer: not(call({ kind: "classLit", type: { className: top.name } }, "desiredAssertionStatus", [])),
    };
    decl.fields.push(disabled);
    decl.initializers.unshift(disabled);
  }
}

const THROWABLE: ClassType = { className: "java/lang/Throwable" };
const notNull = (e: Expr): Expr => ({ kind: "binary", op: "!=", left: e, right: { kind: "nullLit" } });
const exprStmt = (expr: Expr): Stmt => ({ kind: "exprStmt", expr });
let resourceCount = 0;

/**
 * A try-with-resources statement: its resources, each closed after the
 * statements that follow it, in a try statement with its catch clauses and
 * finally block (JLS 14.20.3.2). Names with `#` are ones no source can use.
 */
function tryWithResources(s: Stmt & { kind: "tryCatch" }): Stmt {
  const body = s.resources.reduceRight<Stmt[]>((inner, resource) => [closing(resource, inner)], s.tryBody);
  return s.catches.length > 0 || s.finallyBody
    ? { kind: "tryCatch", resources: [], tryBody: body, catches: s.catches, ...(s.finallyBody ? { finallyBody: s.finallyBody } : {}) }
    : body[0];
}

/**
 * A resource, implicitly final, and `body`, after which the resource is
 * closed unless it is null; an exception closing it is suppressed by the one
 * `body` threw (JLS 14.20.3.1).
 */
function closing(resource: VarDecl | Expr, body: Stmt[]): Stmt {
  const n = resourceCount++;
  const decl: VarDecl = resource.kind === "varDecl" ? { ...resource, isFinal: true } : { kind: "varDecl", name: `#resource${n}`, init: resource, isFinal: true };
  resourceDecls.add(decl);
  if (resource.kind !== "varDecl") resourceReferences.add(decl);
  const primary = `#primary${n}`;
  const thrown = `#t${n}`;
  const suppressed = `#s${n}`;
  const close = exprStmt(call(ident(decl.name), "close", []));
  return { kind: "block", stmts: [
    decl,
    { kind: "varDecl", name: primary, type: THROWABLE, init: { kind: "nullLit" } },
    {
      kind: "tryCatch", resources: [], tryBody: body,
      catches: [{ types: [THROWABLE], varName: thrown, body: [
        exprStmt({ kind: "assign", target: ident(primary), value: ident(thrown) }),
        { kind: "throw", expr: ident(thrown) },
      ] }],
      finallyBody: [{ kind: "if", cond: notNull(ident(decl.name)), then: [{
        kind: "if", cond: notNull(ident(primary)),
        then: [{ kind: "tryCatch", resources: [], tryBody: [close], catches: [{ types: [THROWABLE], varName: suppressed, body: [
          exprStmt(call(ident(primary), "addSuppressed", [ident(suppressed)])),
        ] }] }],
        else_: [close],
      }] }],
    },
  ] };
}
