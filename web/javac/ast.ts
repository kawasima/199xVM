/** `"null"` is the type of the null literal (JLS 4.1); no declaration has it. */
export type Type = "int" | "long" | "short" | "byte" | "char" | "float" | "double" | "boolean" | "void" | "String" | "null" | ClassType | ArrayType;

export interface ArrayType {
  array: Type;
}

export type NonEmptyArray<T> = [T, ...T[]];

/**
 * A class or interface type. `className` is always the erasure (JLS 4.6), so
 * descriptors can be built from it without looking at the generic parts.
 *
 * A type the parser reads names its class or type variable as the source
 * writes it, in `written`, and means what that name has in the scope it is
 * written in (JLS 6.5.5): the binder resolves it into a type without
 * `written`, a class or a type variable by one lookup, so that each
 * declaration of the name shadows the others as the language says (JLS 6.4.1). Any
 * other type, one the binder gives or one the compiler makes, names its
 * class by `className` alone, which no declaration of the source can hide.
 * So a name is resolved once, and a binary name is never taken for one the
 * source wrote, nor a written one for a binary name.
 */
export interface ClassType {
  /** The binary name of the class (JLS 13.1) in internal form, as `java/util/Map$Entry`; empty in a type as written. */
  className: string;
  /** The name as written, simple or qualified (`Map.Entry`), in a type the binder has not resolved. */
  written?: string;
  /** Type arguments of a parameterized type (JLS 4.5); empty for a diamond `<>`. */
  typeArgs?: TypeArg[];
  /** A type variable: the type parameter that declares it (JLS 4.4); `className` is then the erasure of its bound. */
  typeVar?: TypeParam;
  /** The types of an intersection type (JLS 4.9); `className` is then the erasure of the first (JLS 4.6). */
  bounds?: ClassType[];
  /**
   * Of an inner member class whose enclosing classes declare type
   * parameters, the type it is a member of (JLS 4.5, 8.1.3): the type it is
   * qualified by, `O<String>` in `O<String>.I`, or else a class it is named
   * in, as that class has it; the type arguments of the class declaring it
   * are this type's as a subtype of that class. Raw where it is raw.
   */
  outer?: ClassType;
}

/** A type argument: a reference type or a wildcard (JLS 4.5.1). */
export type TypeArg = Type | Wildcard;

export interface Wildcard {
  wildcard: "extends" | "super" | "any";
  bound?: Type;
  /**
   * The wildcard stands where javac's check of a parameterized type's type
   * arguments put a written wildcard in place of a type variable within `?
   * super` (`Check.checkExtends`). It contains what it is, `?` or `? super`
   * its lower bound, but javac's casts find it distinct from any type and any
   * `? extends` wildcard, since its subtyping takes a wildcard to be below no
   * type (`Types.isSubtype`, JDK-7034495).
   */
  substituted?: true;
}

/**
 * A declared type parameter `name extends bounds[0] & ...` (JLS 4.4), or a
 * type variable the compiler makes: by capture conversion, with a lower bound
 * for `? super` (JLS 5.1.10), or by resolving an inference variable (JLS
 * 18.4). An inference variable is one too, told apart by the bound set that
 * holds it (JLS 18.1.1).
 */
export interface TypeParam {
  name: string;
  bounds: Type[];
  /** The lower bound of a capture variable (JLS 4.10.2, 5.1.10). */
  lower?: Type;
  /** Made by the compiler, not declared: what upward projection removes (JLS 4.10.5). */
  synthetic?: boolean;
}

export interface ClassDecl {
  /** Binary name (JLS 13.1): `Outer$Inner`, `Outer$1Local`, `Outer$1`. */
  name: string;
  /** The name as written; empty for an anonymous class. */
  simpleName: string;
  kind: "class" | "interface" | "enum" | "record" | "annotation";
  /** Binary name of the class whose body declares this one. */
  outer?: string;
  /**
   * Static (JLS 8.1.1.4, 8.1.3): a nested class or interface declared
   * static, or static by its kind or place, as an interface, enum or record
   * is and a member of an interface is (JLS 8.5.1, 8.9, 8.10, 9.5, 14.3).
   * Neither a top-level class nor an anonymous class is static. A nested
   * class that is not static is inner.
   */
  isStatic?: boolean;
  /**
   * With an enclosing instance (JLS 8.1.3, 15.9.2): an inner class not
   * declared in a static context, a direct inner class of `outer`. This is
   * not the negation of being static: a top-level class is not static and
   * has none, and neither has a local class declared in a static method,
   * which is inner.
   */
  hasEnclosingInstance?: boolean;
  /**
   * Declared in the early construction context of `outer` (JLS 8.8.7): a
   * local or anonymous class in the prologue of a constructor of `outer`.
   * Its enclosing instance is the object being constructed, which it may
   * not use (JLS 8.8.7.1, 15.8.4); the lexically enclosing instances beyond
   * that object are usable, and its object holds the first of them in place
   * of the one it may not use, as javac's does (constructorExtras).
   */
  inEarlyConstruction?: boolean;
  /** Declared in a block, or by a class instance creation (JLS 14.3, 15.9.5). */
  isLocal?: boolean;
  access?: "public" | "protected" | "private";
  /**
   * The binary name of the direct superclass, which the binder gives: the
   * class `superType` names, or the one the kind of class has without an
   * `extends` clause (JLS 8.1.4, 8.9, 8.10, 9.1.3); empty until then.
   */
  superClass: string;
  /** The binary names of the direct superinterfaces, which the binder gives from `interfaceTypes` and the kind (JLS 8.1.5, 9.6). */
  interfaces?: string[];
  recordComponents?: ParamDecl[];
  /** A record class whose last component is of variable arity (JLS 8.10.1). */
  isVarargs?: boolean;
  isFinal?: boolean;
  isAbstract?: boolean;
  isSealed?: boolean;
  isNonSealed?: boolean;
  /** The binary names of the permitted direct subclasses (JLS 8.1.6, 9.1.4), which the binder gives. */
  permittedSubclasses?: string[];
  /** The permits clause as written. */
  permittedTypes?: ClassType[];
  typeParams?: TypeParam[];
  /** The superclass the extends clause names, with its type arguments: as written until the binder resolves it. */
  superType?: ClassType;
  /** The superinterfaces the extends or implements clause names, with their type arguments: as written until the binder resolves them. */
  interfaceTypes?: ClassType[];
  fields: FieldDecl[];
  methods: MethodDecl[];
  /** Field initializers and initializer blocks, static and instance, in source order (JLS 12.4.2, 12.5). */
  initializers: (FieldDecl | InitializerBlock)[];
  nestedClasses: ClassDecl[];
  /** The package the compilation unit declares, as "java/lang"; empty for the unnamed package (JLS 7.4). */
  packageName: string;
  /** The import declarations of the compilation unit as written (JLS 7.5), which the binder resolves into the three below. */
  imports: ImportDecl[];
  /** Simple name → binary name, of the types single-type-imported (JLS 7.5.1). */
  importMap: Map<string, string>;
  /** The packages and the types whose member types are imported on demand, java.lang's first (JLS 7.3, 7.5.2). */
  onDemandImports: ImportedFrom[];
  staticImports: StaticImport[];
  isImplicit?: boolean; // true for implicitly declared classes (compact source files)
}

/** An import declaration as written: the canonical name it imports, or with `onDemand` imports the members of (JLS 7.5). */
export interface ImportDecl {
  name: string;
  isStatic: boolean;
  onDemand: boolean;
}

/** What an import on demand imports the types of: a package, as "java/util", or a class, by binary name (JLS 7.5.2). */
export type ImportedFrom = { package: string } | { cls: string };

/** `import static owner.name;`, or without a name `import static owner.*;` (JLS 7.5.3–4); `owner` is a binary name. */
export interface StaticImport {
  owner: string;
  name?: string;
}

export interface InitializerBlock {
  isStatic: boolean;
  body: Stmt[];
}

export interface FieldDecl {
  name: string;
  type: Type;
  isStatic: boolean;
  isPublic?: boolean;
  isPrivate?: boolean;
  isProtected?: boolean;
  isFinal?: boolean;
  isVolatile?: boolean;
  isTransient?: boolean;
  isSynthetic?: boolean;
  isEnumConstant?: boolean;
  initializer?: Expr;
}

export interface MethodDecl {
  name: string;
  returnType: Type;
  params: ParamDecl[];
  body: Stmt[];
  isStatic: boolean;
  isPublic?: boolean;
  isPrivate?: boolean;
  isProtected?: boolean;
  isFinal?: boolean;
  /**
   * How the method is implemented without a body (JLS 8.4.3.1, 8.4.3.4):
   * abstract, by no class file code; native, by code the class file does not
   * hold. A method without it has `body`, which the class file has as its Code
   * attribute (JVMS 4.7.3). The body of an abstract or native method is empty.
   */
  implementation?: "abstract" | "native";
  isSynchronized?: boolean;
  isSynthetic?: boolean;
  /** A lambda body from a constructor's prologue, an early construction context (JLS 8.8.7.1). */
  isEarly?: boolean;
  /**
   * Of a lambda body that `isEarly`: its first parameter is the enclosing
   * instance of the object being constructed, through which its code
   * reaches the lexically enclosing instances, as the constructor does
   * through its own (JLS 8.8.7.1, 15.8.4).
   */
  takesEnclosingInstance?: boolean;
  /** The last parameter is a variable arity parameter (JLS 8.4.1). */
  isVarargs?: boolean;
  /** The types of the throws clause, which may be type variables (JLS 8.4.6). */
  throwsTypes?: ClassType[];
  isCompactConstructor?: boolean;
  /** The canonical constructor of a record class (JLS 8.10.4), declared or not. */
  isCanonical?: boolean;
  typeParams?: TypeParam[];
}

export interface ParamDecl {
  name: string;
  type: Type;
  isFinal?: boolean;
  /**
   * A parameter not declared in the source (JLS 13.1): a mandated one, the
   * language declares implicitly, such as the parameters of a compact
   * constructor (JLS 8.10.4.2) or the name of an enum's valueOf (JLS 8.9.3);
   * or a synthetic one, the compiler adds, such as the name and ordinal an
   * enum constructor takes.
   */
  origin?: "mandated" | "synthetic";
}

/** A pattern (JLS 14.30.1). A type pattern without a type is `var`; without a name it is the type of a plain `instanceof`. */
export type Pattern =
  | { kind: "type"; type?: Type; name?: string; isFinal?: boolean }
  | { kind: "record"; type: ClassType; components: Pattern[] };

export type SwitchLabel =
  | { kind: "default" }
  | { kind: "null" }
  /** A constant expression, or the name of an enum constant (JLS 14.11.1). */
  | { kind: "constant"; expr: Expr }
  | { kind: "pattern"; pattern: Pattern };

export interface SwitchCase {
  labels: SwitchLabel[];
  guard?: Expr;
  expr?: Expr;
  stmts?: Stmt[];
  /** A switch labeled statement group (`case L:`), which falls through into the next one (JLS 14.11.1). */
  isGroup?: boolean;
}

export interface CatchClause {
  /** The alternatives of a multi-catch (JLS 14.20), each a class type. */
  types: ClassType[];
  varName: string;
  /** Declared final; a multi-catch parameter is final besides (JLS 14.20). */
  isFinal?: boolean;
  body: Stmt[];
}

export type VarDecl = { kind: "varDecl"; name: string; type?: Type; init?: Expr; isFinal?: boolean };

export type Stmt =
  /** Without a type the variable is declared with `var`, and has the initializer's type (JLS 14.4.1). */
  | VarDecl
  | { kind: "localClass"; decl: ClassDecl }
  | { kind: "exprStmt"; expr: Expr }
  | { kind: "return"; value?: Expr }
  | { kind: "yield"; value: Expr }
  | { kind: "if"; cond: Expr; then: Stmt[]; else_?: Stmt[] }
  | { kind: "while"; cond: Expr; body: Stmt[] }
  | { kind: "for"; init: Stmt[]; cond?: Expr; update: Expr[]; body: Stmt[] }
  | { kind: "switch"; selector: Expr; cases: SwitchCase[] }
  | { kind: "doWhile"; cond: Expr; body: Stmt[] }
  | { kind: "forEach"; varName: string; varType?: Type; isFinal?: boolean; iterable: Expr; body: Stmt[] }
  | { kind: "assert"; cond: Expr; message?: Expr }
  | { kind: "synchronized"; monitor: Expr; body: Stmt[] }
  | { kind: "throw"; expr: Expr }
  /** A resource is a declaration or a variable (JLS 14.20.3). */
  | { kind: "tryCatch"; resources: (VarDecl | Expr)[]; tryBody: Stmt[]; catches: CatchClause[]; finallyBody?: Stmt[] }
  | { kind: "break"; label?: string }
  | { kind: "continue"; label?: string }
  | { kind: "labeled"; label: string; stmt: Stmt }
  | { kind: "block"; stmts: Stmt[] };

export interface LambdaParam {
  name: string;
  /** Absent for an implicitly typed parameter. */
  type?: Type;
  isFinal?: boolean;
}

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
  /**
   * `this`, or `Outer.this` (JLS 15.8.4); the qualifier names a class as
   * written until the binder gives its binary name. `implicit` for one the
   * compiler makes as the object of a field, a method or `super`, whose use
   * was checked where the member was named.
   */
  | { kind: "this"; qualifier?: string; implicit?: true }
  /** `super` or `T.super` before `.` or `::` (JLS 15.11.2, 15.12.1, 15.13); the qualifier as that of `this`. */
  | { kind: "super"; qualifier?: string }
  /** A type as the qualifier of `::` (JLS 15.13). */
  | { kind: "typeRef"; type: Type }
  | { kind: "binary"; op: string; left: Expr; right: Expr }
  | { kind: "unary"; op: string; operand: Expr }
  /**
   * `target = value`, or with `op` the compound `target op= value` (JLS 15.26).
   * `++x` is `x += 1`, and `x++` the same with `postfix`, whose value is the old one (JLS 15.14.2).
   */
  | { kind: "assign"; target: Expr; op?: string; value: Expr; postfix?: boolean }
  | { kind: "call"; object?: Expr; method: string; args: Expr[]; typeArgs?: TypeArg[] }
  /** `this(...)`, `super(...)` or `outer.super(...)` (JLS 8.8.7.1). */
  | { kind: "ctorCall"; isSuper: boolean; outer?: Expr; args: Expr[] }
  | { kind: "fieldAccess"; object: Expr; field: string }
  /**
   * `new C(...)`, `outer.new C(...)`, or with `body` an anonymous class (JLS
   * 15.9). `className` is the binary name of the class created, and
   * `typeArgs` its type arguments; a creation the parser reads has the type
   * as written in `written` instead, until the binder resolves it.
   */
  | { kind: "newExpr"; className: string; written?: ClassType; args: Expr[]; typeArgs?: TypeArg[]; outer?: Expr; body?: ClassDecl }
  | { kind: "cast"; type: Type; expr: Expr }
  | { kind: "instanceof"; expr: Expr; pattern: Pattern }
  | { kind: "arrayAccess"; array: Expr; index: Expr }
  | { kind: "newArray"; type: ArrayType; dims: NonEmptyArray<Expr> }
  | { kind: "arrayInit"; type: ArrayType; elements: Expr[] }
  | { kind: "ternary"; cond: Expr; thenExpr: Expr; elseExpr: Expr }
  | { kind: "switchExpr"; selector: Expr; cases: SwitchCase[] }
  | { kind: "lambda"; params: LambdaParam[]; bodyExpr?: Expr; bodyStmts?: Stmt[] }
  | { kind: "methodRef"; target: Expr; method: string; isConstructor: boolean; typeArgs?: TypeArg[] }
  | { kind: "classLit"; type: Type };
