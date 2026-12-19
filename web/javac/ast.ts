/** `"null"` is the type of the null literal (JLS 4.1); no declaration has it. */
export type Type = "int" | "long" | "short" | "byte" | "char" | "float" | "double" | "boolean" | "void" | "String" | "null" | ClassType | ArrayType;

export interface ArrayType {
  array: Type;
}

export type NonEmptyArray<T> = [T, ...T[]];

/**
 * A class or interface type. `className` is always the erasure (JLS 4.6), so
 * descriptors can be built from it without looking at the generic parts.
 */
export interface ClassType {
  /** Internal class name, or a simple name that is resolved later. */
  className: string;
  /** Type arguments of a parameterized type (JLS 4.5); empty for a diamond `<>`. */
  typeArgs?: TypeArg[];
  /** Name of a type variable (JLS 4.4); `className` is then the erasure of its bound. */
  typeVar?: string;
}

/** A type argument: a reference type or a wildcard (JLS 4.5.1). */
export type TypeArg = Type | Wildcard;

export interface Wildcard {
  wildcard: "extends" | "super" | "any";
  bound?: Type;
}

/** A declared type parameter `name extends bounds[0] & ...` (JLS 4.4). */
export interface TypeParam {
  name: string;
  bounds: Type[];
}

export interface ClassDecl {
  name: string;
  kind?: "class" | "interface" | "enum" | "annotation";
  superClass: string;
  interfaces?: string[];
  isRecord?: boolean;
  recordComponents?: ParamDecl[];
  isFinal?: boolean;
  isAbstract?: boolean;
  isSealed?: boolean;
  isNonSealed?: boolean;
  permittedSubclasses?: string[]; // internal JVM names from permits clause
  typeParams?: TypeParam[];
  /** The superclass as written, with its type arguments. */
  superType?: ClassType;
  /** The superinterfaces as written, with their type arguments. */
  interfaceTypes?: ClassType[];
  fields: FieldDecl[];
  methods: MethodDecl[];
  nestedClasses: ClassDecl[];
  importMap: Map<string, string>; // simpleName -> internal JVM name
  packageImports: string[]; // package names for import-on-demand (e.g. "java/util")
  staticWildcardImports: string[]; // owner class internal names for import static T.*
  isImplicit?: boolean; // true for implicitly declared classes (compact source files)
}

export interface FieldDecl {
  name: string;
  type: Type;
  isStatic: boolean;
  isPrivate?: boolean;
  isProtected?: boolean;
  isFinal?: boolean;
  isVolatile?: boolean;
  isTransient?: boolean;
  isEnumConstant?: boolean;
  initializer?: Expr;
}

export interface MethodDecl {
  name: string;
  returnType: Type;
  params: ParamDecl[];
  body: Stmt[];
  isStatic: boolean;
  isPrivate?: boolean;
  isProtected?: boolean;
  isFinal?: boolean;
  isAbstract?: boolean;
  isSynchronized?: boolean;
  throwsTypes?: string[];
  isCompactConstructor?: boolean;
  typeParams?: TypeParam[];
}

export interface ParamDecl {
  name: string;
  type: Type;
}

export type SwitchLabel =
  | { kind: "default" }
  | { kind: "null" }
  /** A constant expression, or the name of an enum constant (JLS 14.11.1). */
  | { kind: "constant"; expr: Expr }
  | { kind: "typePattern"; typeName: string; bindVar: string }
  | { kind: "recordPattern"; typeName: string; bindVars: string[] };

export interface SwitchCase {
  labels: SwitchLabel[];
  guard?: Expr;
  expr?: Expr;
  stmts?: Stmt[];
  /** A switch labeled statement group (`case L:`), which falls through into the next one (JLS 14.11.1). */
  isGroup?: boolean;
}

export type Stmt =
  /** `isVar`: declared with `var`, so the type is the initializer's (JLS 14.4.1). */
  | { kind: "varDecl"; name: string; type: Type; init?: Expr; isVar?: boolean; isFinal?: boolean }
  | { kind: "assign"; target: Expr; value: Expr }
  | { kind: "compoundAssign"; target: Expr; op: string; value: Expr }
  | { kind: "exprStmt"; expr: Expr }
  | { kind: "return"; value?: Expr }
  | { kind: "yield"; value: Expr }
  | { kind: "if"; cond: Expr; then: Stmt[]; else_?: Stmt[] }
  | { kind: "while"; cond: Expr; body: Stmt[] }
  | { kind: "for"; init?: Stmt; cond?: Expr; update?: Stmt; body: Stmt[] }
  | { kind: "switch"; selector: Expr; cases: SwitchCase[] }
  | { kind: "doWhile"; cond: Expr; body: Stmt[] }
  | { kind: "forEach"; varName: string; varType: Type; iterable: Expr; body: Stmt[]; isVar?: boolean }
  | { kind: "assert"; cond: Expr; message?: Expr }
  | { kind: "synchronized"; monitor: Expr; body: Stmt[] }
  | { kind: "throw"; expr: Expr }
  | { kind: "tryCatch"; tryBody: Stmt[]; catches: { exType: string; varName: string; body: Stmt[] }[]; finallyBody?: Stmt[] }
  | { kind: "break"; label?: string }
  | { kind: "continue"; label?: string }
  | { kind: "labeled"; label: string; stmt: Stmt }
  | { kind: "block"; stmts: Stmt[] };

export type Expr =
  | { kind: "intLit"; value: number }
  | { kind: "longLit"; value: bigint }
  | { kind: "floatLit"; value: number }
  | { kind: "doubleLit"; value: number }
  | { kind: "charLit"; value: number }
  | { kind: "stringLit"; value: string }
  | { kind: "boolLit"; value: boolean }
  | { kind: "nullLit" }
  | { kind: "ident"; name: string }
  | { kind: "this" }
  | { kind: "binary"; op: string; left: Expr; right: Expr }
  | { kind: "unary"; op: string; operand: Expr }
  | { kind: "call"; object?: Expr; method: string; args: Expr[] }
  | { kind: "staticCall"; className: string; method: string; args: Expr[] }
  | { kind: "fieldAccess"; object: Expr; field: string }
  | { kind: "newExpr"; className: string; args: Expr[]; typeArgs?: TypeArg[] }
  | { kind: "cast"; type: Type; expr: Expr }
  | { kind: "postIncrement"; operand: Expr; op: "++" | "--" }
  | { kind: "preIncrement"; operand: Expr; op: "++" | "--" }
  | { kind: "instanceof"; expr: Expr; checkType: string; bindVar?: string; recordBindVars?: string[] }
  | { kind: "arrayAccess"; array: Expr; index: Expr }
  | { kind: "newArray"; type: ArrayType; dims: NonEmptyArray<Expr> }
  | { kind: "arrayInit"; type: ArrayType; elements: Expr[] }
  | { kind: "superCall"; args: Expr[] }
  | { kind: "ternary"; cond: Expr; thenExpr: Expr; elseExpr: Expr }
  | { kind: "switchExpr"; selector: Expr; cases: SwitchCase[] }
  | { kind: "lambda"; params: string[]; bodyExpr?: Expr; bodyStmts?: Stmt[] }
  | { kind: "methodRef"; target: Expr; method: string; isConstructor: boolean }
  | { kind: "classLit"; className: string };
