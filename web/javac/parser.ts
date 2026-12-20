import { TokenKind, type Token } from "./lexer.js";
import type {
  ArrayType, CatchClause, ClassDecl, ClassType, Expr, FieldDecl, ImportDecl, InitializerBlock, LambdaParam, MethodDecl,
  NonEmptyArray, ParamDecl, Pattern, StaticImport, Stmt, SwitchCase, SwitchLabel, Type, TypeArg, TypeParam, VarDecl,
} from "./ast.js";
import { roundToBinary } from "./constants.js";
import { typeVariable } from "./generics.js";
import { checkModifiers, type Modifier, type ModifierSite } from "./modifiers.js";

type DeclKind = ClassDecl["kind"];

const MODIFIER_TOKENS: Partial<Record<TokenKind, Modifier>> = {
  [TokenKind.KwPublic]: "public", [TokenKind.KwProtected]: "protected", [TokenKind.KwPrivate]: "private",
  [TokenKind.KwStatic]: "static", [TokenKind.KwFinal]: "final", [TokenKind.KwAbstract]: "abstract",
  [TokenKind.KwDefault]: "default", [TokenKind.KwNonSealed]: "non-sealed", [TokenKind.KwSynchronized]: "synchronized",
  [TokenKind.KwVolatile]: "volatile", [TokenKind.KwTransient]: "transient", [TokenKind.KwNative]: "native",
  [TokenKind.KwStrictfp]: "strictfp",
};

const PRIMITIVE_TOKENS: Partial<Record<TokenKind, Type>> = {
  [TokenKind.KwInt]: "int", [TokenKind.KwLong]: "long", [TokenKind.KwShort]: "short", [TokenKind.KwByte]: "byte",
  [TokenKind.KwChar]: "char", [TokenKind.KwFloat]: "float", [TokenKind.KwDouble]: "double",
  [TokenKind.KwBoolean]: "boolean", [TokenKind.KwVoid]: "void",
};

const ASSIGN_OPS: Partial<Record<TokenKind, string | undefined>> = {
  [TokenKind.Assign]: undefined, [TokenKind.PlusAssign]: "+", [TokenKind.MinusAssign]: "-",
  [TokenKind.StarAssign]: "*", [TokenKind.SlashAssign]: "/", [TokenKind.PercentAssign]: "%",
  [TokenKind.AndAssign]: "&", [TokenKind.OrAssign]: "|", [TokenKind.XorAssign]: "^",
  [TokenKind.ShiftLeftAssign]: "<<", [TokenKind.ShiftRightAssign]: ">>", [TokenKind.ShiftUnsignedAssign]: ">>>",
};

/** The class whose body is being parsed, and whether the code there has no `this` (JLS 8.1.3). */
interface Enclosing {
  decl: ClassDecl;
  staticContext: boolean;
  /** The simple names of the member types its body declares so far (JLS 8.5, 9.5). */
  memberTypes: Set<string>;
}

/** Where a type is declared: in a compilation unit, as a member of a class or interface, or in a block (JLS 7.6, 8.5, 9.5, 14.3). */
type DeclarationContext =
  | { kind: "topLevel" }
  | { kind: "member"; owner: Enclosing }
  | { kind: "local"; owner: Enclosing };

/** What a type declaration's context and modifiers make it (JLS 6.6.1, 8.1.3). */
type TypeDeclarationProperties = Pick<ClassDecl, "access" | "isStatic" | "hasEnclosingInstance">;

/** The word for a kind of type declaration in a message. */
const KIND_WORD: Record<DeclKind, string> = { class: "class", interface: "interface", enum: "enum", record: "record", annotation: "@interface" };

/** Binary operators by precedence, loosest first (JLS 15.17–15.24). */
const BINARY_LEVELS: TokenKind[][] = [
  [TokenKind.Or], [TokenKind.And], [TokenKind.BitOr], [TokenKind.BitXor], [TokenKind.BitAnd],
  [TokenKind.Eq, TokenKind.Ne],
  [TokenKind.Lt, TokenKind.Gt, TokenKind.Le, TokenKind.Ge, TokenKind.KwInstanceof],
  [TokenKind.ShiftLeft, TokenKind.ShiftRight, TokenKind.ShiftUnsigned],
  [TokenKind.Plus, TokenKind.Minus],
  [TokenKind.Star, TokenKind.Slash, TokenKind.Percent],
];

/** The methods of Object without parameters, which a record component may not be named as (JLS 8.10.1). */
const RESTRICTED_COMPONENT_NAMES = new Set(["clone", "finalize", "getClass", "hashCode", "notify", "notifyAll", "toString", "wait"]);

export function parseAll(tokens: Token[], implicitClassName?: string): ClassDecl[] {
  let pos = 0;

  function peek(offset = 0): Token { return tokens[pos + offset] ?? tokens[tokens.length - 1]; }
  function advance(): Token { return tokens[pos++]; }
  function fail(message: string, t: Token = peek()): never {
    throw new Error(`${message} at line ${t.line}:${t.col}`);
  }
  function expect(kind: TokenKind): Token {
    const t = peek();
    if (t.kind !== kind) throw new Error(`Expected ${kind} but got ${t.kind} ("${t.value}") at line ${t.line}:${t.col}`);
    return advance();
  }
  function match(kind: TokenKind): boolean {
    if (peek().kind === kind) { advance(); return true; }
    return false;
  }
  function at(kind: TokenKind): boolean { return peek().kind === kind; }
  /** A contextual keyword (JLS 3.9) is an identifier the grammar reads as a keyword where it may stand. */
  function atWord(word: string, offset = 0): boolean {
    const t = peek(offset);
    return t.kind === TokenKind.Ident && t.value === word;
  }
  function matchWord(word: string): boolean {
    if (!atWord(word)) return false;
    advance();
    return true;
  }
  function ident(): string {
    return expect(TokenKind.Ident).value;
  }

  /**
   * An int or long literal (JLS 3.10.1). A decimal literal may be 2^31 (2^63
   * for long) only as the operand of unary minus, `negated`; a hexadecimal,
   * octal or binary literal is the two's complement of its bits.
   */
  function integerLiteral(token: Token, negated = false): Expr {
    const digits = token.value.replace(/_/g, "").replace(/[lL]$/, "");
    const isLong = token.kind === TokenKind.LongLiteral;
    const bits = isLong ? 64 : 32;
    const decimal = !/^0./.test(digits);
    const magnitude = BigInt(/^0[0-7]+$/.test(digits) ? "0o" + digits.slice(1) : digits);
    const limit = decimal ? 1n << BigInt(bits - 1) : 1n << BigInt(bits);
    if (magnitude > limit || (magnitude === limit && (!decimal || !negated))) {
      throw new Error(`Integer number too large: ${token.value} at line ${token.line}:${token.col}`);
    }
    const value = BigInt.asIntN(bits, negated ? -BigInt.asIntN(bits, magnitude) : magnitude);
    return isLong ? { kind: "longLit", value } : { kind: "intLit", value: Number(value) };
  }
  /**
   * A float or double literal (JLS 3.10.2), decimal or hexadecimal: its exact
   * value rounded once to the nearest value of its type, ties to even, with
   * subnormals (IEEE 754). A nonzero literal that rounds to zero or infinity is an error.
   */
  function floatingLiteral(token: Token): Expr {
    const raw = token.value.replace(/_/g, "").replace(/[fFdD]$/, "");
    const hex = raw.match(/^0[xX]([0-9a-fA-F]*)\.?([0-9a-fA-F]*)[pP]([+-]?\d+)$/);
    const dec = raw.match(/^(\d*)\.?(\d*)(?:[eE]([+-]?\d+))?$/)!;
    const [whole, fraction, exp] = hex ? hex.slice(1) : dec.slice(1);
    const significand = BigInt((hex ? "0x" : "") + (whole + fraction || "0"));
    const isFloat = token.kind === TokenKind.FloatLiteral;
    const value = hex
      ? roundToBinary(significand, Number(exp) - 4 * fraction.length, 2n, isFloat)
      : roundToBinary(significand, Number(exp ?? 0) - fraction.length, 10n, isFloat);
    if (value === Infinity) throw new Error(`Floating-point number too large: ${token.value} at line ${token.line}:${token.col}`);
    if (value === 0 && significand !== 0n) throw new Error(`Floating-point number too small: ${token.value} at line ${token.line}:${token.col}`);
    return { kind: isFloat ? "floatLit" : "doubleLit", value };
  }

  function parseQualifiedName(): string {
    let name = ident();
    while (at(TokenKind.Dot) && peek(1).kind === TokenKind.Ident) {
      advance();
      name += "." + ident();
    }
    return name;
  }

  /**
   * The declarations around the code being parsed that bear on its type
   * variables, innermost last: classes and interfaces, and the methods,
   * constructors, fields and initializers of them it is in, each with the type
   * parameters it declares. An inner class is one that is neither explicitly
   * nor implicitly static (JLS 8.1.3); a static member is a static method,
   * field or initializer, whose code is in a static context.
   */
  type Declaration = { kind: "class"; inner: boolean } | { kind: "member"; isStatic: boolean };
  type Frame = Declaration & { params: Map<string, TypeParam> };
  const frames: Frame[] = [];
  /** False while a type parameter section is read only for its names. */
  let resolvingTypeVars = true;
  /** The type variable a simple type name denotes: the innermost type parameter of that name in scope (JLS 6.3, 6.4.1). */
  function lookupTypeVar(name: string): TypeParam | undefined {
    if (!resolvingTypeVars) return undefined;
    for (let k = frames.length - 1; k >= 0; k--) {
      const p = frames[k].params.get(name);
      if (!p) continue;
      checkTypeVarReference(name, k);
      return p;
    }
    return undefined;
  }
  /**
   * A type variable is named where its declaration may be referred to (JLS
   * 6.5.5.1): between the reference and the declaration there is neither a
   * static member, which would put it in a static context, nor a class that
   * is not inner, through which no enclosing instance leads to the declaration.
   */
  function checkTypeVarReference(name: string, declaredIn: number): void {
    for (let i = frames.length - 1; i > declaredIn; i--) {
      const f = frames[i];
      if (f.kind === "member" ? f.isStatic : !f.inner) return semanticError(`non-static type variable ${name} cannot be referenced from a static context`);
    }
  }
  /** Run `parse` within a declaration of the kind `frame` gives, whose type parameters `parseTypeParams` adds to it. */
  function withinDeclaration<T>(declaration: Declaration, parse: () => T): T {
    const depth = frames.length;
    frames.push({ ...declaration, params: new Map() });
    try {
      return parse();
    } finally {
      frames.length = depth;
    }
  }
  /**
   * Parse `<T extends B1 & B2, U>` if present as the type parameters of the
   * innermost declaration, whose scope is the whole section (JLS 6.3): the
   * names are read first, without resolving any, then the bounds.
   */
  function parseTypeParams(): TypeParam[] | undefined {
    if (!at(TokenKind.Lt)) return undefined;
    const section = (param: (name: string) => TypeParam) => {
      advance();
      const params: TypeParam[] = [];
      do {
        while (at(TokenKind.At)) skipAnnotation();
        const p = param(ident());
        if (match(TokenKind.KwExtends)) {
          do { p.bounds.push(parseClassType()); } while (match(TokenKind.BitAnd));
        }
        params.push(p);
      } while (match(TokenKind.Comma));
      expectCloseAngle();
      return params;
    };
    const scope = frames[frames.length - 1].params;
    resolvingTypeVars = false;
    try {
      attempt(() => {
        // Each name is in scope once it is read, so that a bound that does not parse fails where it is in the second pass.
        section(name => {
          scope.set(name, { name, bounds: [] });
          return { name, bounds: [] };
        });
        throw new Error();
      });
    } finally {
      resolvingTypeVars = true;
    }
    const declared = new Set<string>();
    return section(name => {
      if (declared.has(name)) semanticError(`type variable ${name} is already defined`);
      declared.add(name);
      return scope.get(name)!;
    });
  }
  /** The `>>` and `>>>` tokens split to close type arguments, so that `attempt` can join them again. */
  const splitTokens: { pos: number; token: Token }[] = [];
  /** Consume one `>`, splitting a `>>` or `>>>` token that closes nested type arguments. */
  function expectCloseAngle(): void {
    const t = peek();
    const rest = t.kind === TokenKind.ShiftRight ? TokenKind.Gt
      : t.kind === TokenKind.ShiftUnsigned ? TokenKind.ShiftRight
      : undefined;
    if (rest === undefined) {
      expect(TokenKind.Gt);
      return;
    }
    splitTokens.push({ pos, token: t });
    tokens.splice(pos, 1,
      { ...t, kind: TokenKind.Gt, value: ">" },
      { ...t, kind: rest, value: t.value.slice(1), col: t.col + 1 });
    advance();
  }
  /**
   * Run `parse` speculatively: when it fails, the tokens it consumed and split
   * are restored and the result is undefined. A rule of the language that the
   * text breaks is not a failure to parse it: `semanticError` holds it until
   * the parse it was found in is taken, so that it never turns the parse to
   * another reading of the text.
   */
  function attempt<T>(parse: () => T): T | undefined {
    const saved = { pos, splits: splitTokens.length, typeArgDepth, errors: heldErrors.length };
    let result: T;
    speculating++;
    try {
      result = parse();
    } catch {
      while (splitTokens.length > saved.splits) {
        const split = splitTokens.pop()!;
        tokens.splice(split.pos, 2, split.token);
      }
      pos = saved.pos;
      typeArgDepth = saved.typeArgDepth;
      heldErrors.length = saved.errors;
      return undefined;
    } finally {
      speculating--;
    }
    if (speculating === 0 && heldErrors.length > 0) throw new Error(heldErrors.splice(0)[0]);
    return result;
  }
  let speculating = 0;
  const heldErrors: string[] = [];
  /** A rule of the language broken by text that parses: raised now, or, in a speculative parse, once that parse is taken. */
  function semanticError(message: string): void {
    if (speculating > 0) heldErrors.push(message);
    else throw new Error(message);
  }

  function skipAnnotation(): void {
    expect(TokenKind.At);
    parseQualifiedName();
    if (at(TokenKind.LParen)) skipBalanced(TokenKind.LParen, TokenKind.RParen);
  }
  function skipBalanced(open: TokenKind, close: TokenKind): void {
    let depth = 0;
    do {
      if (at(open)) depth++;
      else if (at(close)) depth--;
      advance();
    } while (depth > 0 && !at(TokenKind.EOF));
  }
  /** How many type argument lists enclose the type being parsed. */
  let typeArgDepth = 0;
  function isCloseAngle(): boolean {
    return at(TokenKind.Gt) || at(TokenKind.ShiftRight) || at(TokenKind.ShiftUnsigned);
  }
  /** Parse `<A, ? extends B, ?>` (or a diamond `<>`) if present. */
  function parseTypeArgs(): TypeArg[] | undefined {
    if (!at(TokenKind.Lt)) return undefined;
    advance();
    typeArgDepth++;
    try {
      const args: TypeArg[] = [];
      if (isCloseAngle()) {
        expectCloseAngle();
        return args;
      }
      do {
        while (at(TokenKind.At)) skipAnnotation();
        if (match(TokenKind.Question)) {
          if (match(TokenKind.KwExtends)) args.push({ wildcard: "extends", bound: parseType() });
          else if (match(TokenKind.KwSuper)) args.push({ wildcard: "super", bound: parseType() });
          else args.push({ wildcard: "any" });
        } else {
          args.push(parseType());
        }
      } while (match(TokenKind.Comma));
      expectCloseAngle();
      return args;
    } finally {
      typeArgDepth--;
    }
  }
  /**
   * A class type or type variable named as written (simple or qualified, with
   * type arguments on any segment). Class names are resolved by the compiler,
   * in the scope they are written in (JLS 6.5.5).
   */
  function parseClassType(): ClassType {
    let name = ident();
    let typeArgs = parseTypeArgs();
    // `O<A>.I` is the member class I of O<A> (JLS 4.5), and `O<A>.M.I` the member class I of O<A>.M: from a segment
    // with type arguments on, each segment is the type the rest is a member of.
    let outer: ClassType | undefined;
    while (at(TokenKind.Dot) && peek(1).kind === TokenKind.Ident) {
      advance();
      if (typeArgs || outer) outer = written(name, typeArgs, outer);
      name += "." + ident();
      typeArgs = parseTypeArgs();
    }
    const param = name.includes(".") || typeArgs ? undefined : lookupTypeVar(name);
    if (param) return typeVariable(param);
    return written(name, typeArgs, outer);
  }
  /** A class type as written, which the binder resolves (see ClassType). */
  function written(name: string, typeArgs?: TypeArg[], outer?: ClassType): ClassType {
    const t: ClassType = { className: "", written: name };
    if (typeArgs) t.typeArgs = typeArgs;
    if (outer) t.outer = outer;
    return t;
  }
  function intersection(types: Type[]): ClassType {
    const bounds = types.map(t => {
      if (typeof t !== "object" || !("className" in t)) fail("An intersection type is of class and interface types");
      return t as ClassType;
    });
    return { className: "", written: bounds.map(b => b.written ?? b.typeVar?.name).join(" & "), bounds };
  }
  function parseNonArrayType(): Type {
    while (at(TokenKind.At)) skipAnnotation();
    const primitive = PRIMITIVE_TOKENS[peek().kind];
    if (primitive) {
      advance();
      return primitive;
    }
    if (atWord("var") && typeArgDepth === 0) fail("'var' is only allowed for local variables with initializer");
    const base = parseClassType();
    if (typeArgDepth === 0 && isCloseAngle()) fail("Unmatched '>' in generic type");
    return base;
  }
  function parseType(): Type {
    return parseDims(parseNonArrayType());
  }
  function parseDims(type: Type): Type {
    while (at(TokenKind.LBracket) && peek(1).kind === TokenKind.RBracket) {
      type = arrayOf(type, advance());
      advance();
    }
    return type;
  }
  /** The array type with `component`: not void, and at most 255 dimensions (JVMS 4.3.2). */
  function arrayOf(component: Type, tok: Token): ArrayType {
    if (component === "void") fail("An array of void", tok);
    let dims = 1;
    for (let t: Type = component; typeof t === "object" && "array" in t; t = t.array) dims++;
    if (dims > 255) fail("An array type has more than 255 dimensions", tok);
    return { array: component };
  }
  /** A type followed by a name, as a declaration starts with; none when the tokens are not one. */
  function typeBeforeName(): Type | undefined {
    return attempt(() => {
      const type = parseType();
      if (!at(TokenKind.Ident)) throw new Error("not a declaration");
      return type;
    });
  }

  // Imports (JLS 7.5), as written: the binder resolves them into importMap, packageImports and staticImports.
  const imports: ImportDecl[] = [];
  // The package declaration puts the classes of the compilation unit in that package (JLS 7.4.1).
  let packageName = "";
  if (match(TokenKind.KwPackage)) {
    packageName = parseQualifiedName().replace(/\./g, "/");
    expect(TokenKind.Semi);
  }
  while (at(TokenKind.KwImport)) {
    advance();
    const isStatic = match(TokenKind.KwStatic);
    const name = parseQualifiedName();
    const onDemand = match(TokenKind.Dot) && !!expect(TokenKind.Star);
    // `import static T.m;` imports T's static members named m (JLS 7.5.3).
    if (isStatic && !onDemand && !name.includes(".")) fail(`Invalid static import near "${name}"`);
    imports.push({ name, isStatic, onDemand });
    expect(TokenKind.Semi);
  }

  const unit = { packageName, imports, importMap: new Map<string, string>(), packageImports: [] as string[], staticImports: [] as StaticImport[] };
  const enclosing: Enclosing[] = [];
  const current = (): Enclosing => enclosing[enclosing.length - 1];

  /** A class of the unit; `nameClasses` gives it its binary name once the unit is read. */
  function newClassDecl(simpleName: string, kind: DeclKind, extra: Partial<ClassDecl> = {}): ClassDecl {
    return {
      name: "", simpleName, kind,
      superClass: "", interfaces: [],
      fields: [], methods: [], initializers: [], nestedClasses: [],
      ...unit,
      ...extra,
    };
  }

  // A compact source file (JEP 512) declares the members of an implicit class.
  if (!at(TokenKind.EOF) && isCompactSource()) {
    // A compact compilation unit is in the unnamed package (JLS 7.3).
    if (packageName) fail("A compact source file cannot have a package declaration");
    const decl = newClassDecl(implicitClassName ?? "Main", "class", { isFinal: true, isImplicit: true });
    parseClassBodyMembers(decl, TokenKind.EOF);
    return nameClasses([decl]);
  }
  const results: ClassDecl[] = [];
  /** The simple names of the top-level types of the unit so far (JLS 7.6). */
  const topLevelTypes = new Set<string>();
  while (!at(TokenKind.EOF)) {
    if (match(TokenKind.Semi)) continue;
    const mods = parseModifiers();
    if (!startsTypeDecl()) fail(`Expected a class, interface, enum or record declaration but got ${peek().kind} ("${peek().value}")`);
    results.push(parseTypeDecl(mods, { kind: "topLevel" }));
  }
  return nameClasses(results);

  /** Whether the file declares a method or field at top level, which makes it a compact source file (JEP 512). */
  function isCompactSource(): boolean {
    const start = pos;
    try {
      while (!at(TokenKind.EOF)) {
        if (match(TokenKind.Semi)) continue;
        parseModifiers();
        if (!startsTypeDecl()) return true;
        while (!at(TokenKind.LBrace)) advance();
        skipBalanced(TokenKind.LBrace, TokenKind.RBrace);
      }
      return false;
    } catch {
      return true;
    } finally {
      pos = start;
    }
  }

  function startsTypeDecl(): boolean {
    return at(TokenKind.KwClass) || at(TokenKind.KwInterface) || at(TokenKind.KwEnum)
      || (at(TokenKind.At) && peek(1).kind === TokenKind.KwInterface)
      || (atWord("record") && peek(1).kind === TokenKind.Ident && (peek(2).kind === TokenKind.LParen || peek(2).kind === TokenKind.Lt));
  }

  /**
   * The modifiers of a local variable or a parameter: `final` alone (JLS
   * 8.4.1, 14.4), which the variable they precede has. What follows them may
   * turn out to declare no variable, as an expression, a record pattern or
   * a receiver parameter does; `declaresNothing` rejects them there.
   */
  function parseVariableModifiers(): { isFinal: boolean; written: boolean } {
    const mods = parseModifiers();
    checkModifiers(mods, "variable");
    return { isFinal: mods.has("final"), written: mods.size > 0 };
  }
  /** Fail where modifiers precede what declares no variable (JLS 8.4, 14.14.1, 14.30.1). */
  function declaresNothing(mods: { written: boolean }, at?: Token): void {
    if (mods.written) fail("modifier final not allowed here", at);
  }

  function parseModifiers(): Set<Modifier> {
    const mods = new Set<Modifier>();
    for (;;) {
      if (at(TokenKind.At) && peek(1).kind !== TokenKind.KwInterface) {
        skipAnnotation();
        continue;
      }
      // `sealed` is a modifier where a class or interface declaration, or another modifier, follows it.
      const next = peek(1);
      const sealed = atWord("sealed") && (next.kind === TokenKind.KwClass || next.kind === TokenKind.KwInterface
        || next.kind === TokenKind.KwEnum || next.kind === TokenKind.At || MODIFIER_TOKENS[next.kind] !== undefined
        || (next.kind === TokenKind.Ident && (next.value === "sealed" || next.value === "record")));
      const mod = sealed ? "sealed" : MODIFIER_TOKENS[peek().kind];
      if (!mod) return mods;
      // `default:` and `default ->` are switch labels, `synchronized (` a statement (JLS 14.11, 14.19).
      if (mod === "default" && (next.kind === TokenKind.Colon || next.kind === TokenKind.Arrow)) return mods;
      if (mod === "synchronized" && next.kind === TokenKind.LParen) return mods;
      if (mods.has(mod)) fail(`repeated modifier '${mod}'`);
      mods.add(mod);
      advance();
    }
  }

  function accessOf(mods: Set<Modifier>): ClassDecl["access"] {
    return mods.has("public") ? "public" : mods.has("protected") ? "protected" : mods.has("private") ? "private" : undefined;
  }

  /**
   * What a type declaration is, from where it is declared and the modifiers
   * it has, before its body is read: the access it has, explicit or implicit,
   * whether it is static, and whether it has an enclosing instance. The
   * modifiers its kind and context do not allow are rejected (JLS 7.6,
   * 8.1.1, 8.1.3, 8.5.1, 8.9, 8.10, 9.1.1, 9.5, 9.6, 14.3). Whether an enum is
   * final or sealed waits for its constants (JLS 8.9).
   */
  function resolveTypeDeclaration(kind: DeclKind, context: DeclarationContext, mods: Set<Modifier>): TypeDeclarationProperties {
    // An annotation interface has a canonical name: it is not in the body of a local or anonymous class (JLS 9.6).
    if (kind === "annotation" && (context.kind === "local" || enclosing.some(e => e.decl.isLocal))) {
      throw new Error("annotation interface declaration not allowed here");
    }
    const site: ModifierSite = kind;
    if (context.kind === "topLevel") {
      checkModifiers(mods, site, ["protected", "private", "static"]);
      return { access: accessOf(mods), isStatic: false, hasEnclosingInstance: false };
    }
    if (context.kind === "local") {
      checkModifiers(mods, site, ["public", "protected", "private", "static", "sealed", "non-sealed"]);
      // A local class is inner; a local interface, enum or record is static (JLS 8.1.3, 14.3).
      const isStatic = kind !== "class";
      return { access: undefined, isStatic, hasEnclosingInstance: !isStatic && !context.owner.staticContext };
    }
    // A member of an interface is public and static (JLS 9.5).
    if (context.owner.decl.kind === "interface" || context.owner.decl.kind === "annotation") {
      checkModifiers(mods, site, ["protected", "private"]);
      return { access: "public", isStatic: true, hasEnclosingInstance: false };
    }
    // A member interface, enum or record of a class is static, and a member class is if declared static (JLS 8.1.3, 8.5.1).
    checkModifiers(mods, site);
    const isStatic = kind !== "class" || mods.has("static");
    return { access: accessOf(mods), isStatic, hasEnclosingInstance: !isStatic };
  }

  /**
   * The rules on the name of a type declaration in `context` (JLS 7.6, 8.1,
   * 8.5, 9.1, 9.5): it is not the name of a type that encloses it, nor of
   * another top-level type of the unit or member type of its class. Local
   * types of one name in one scope are the binder's (JLS 14.3).
   */
  function checkTypeName(kind: DeclKind, simpleName: string, context: DeclarationContext): void {
    const enclosingType = enclosing.find(e => e.decl.simpleName === simpleName);
    if (enclosingType) throw new Error(`${KIND_WORD[kind]} ${simpleName} has the name of the ${KIND_WORD[enclosingType.decl.kind]} it is declared in`);
    if (context.kind === "topLevel") {
      if (topLevelTypes.has(simpleName)) throw new Error(`duplicate class: ${packageName ? `${packageName.replace(/\//g, ".")}.` : ""}${simpleName}`);
      topLevelTypes.add(simpleName);
    } else if (context.kind === "member") {
      const owner = context.owner;
      if (owner.memberTypes.has(simpleName)) {
        throw new Error(`${KIND_WORD[kind]} ${simpleName} is already defined in ${KIND_WORD[owner.decl.kind]} ${owner.decl.simpleName}`);
      }
      owner.memberTypes.add(simpleName);
    }
  }

  /**
   * A class, interface, enum, record or annotation interface declaration
   * (JLS 8.1, 8.9, 8.10, 9.1, 9.6) in `context`.
   */
  function parseTypeDecl(mods: Set<Modifier>, context: DeclarationContext): ClassDecl {
    const kind: DeclKind = match(TokenKind.KwClass) ? "class" : match(TokenKind.KwInterface) ? "interface"
      : match(TokenKind.KwEnum) ? "enum" : matchWord("record") ? "record"
      : (expect(TokenKind.At), expect(TokenKind.KwInterface), "annotation");
    const properties = resolveTypeDeclaration(kind, context, mods);
    const outer = context.kind === "topLevel" ? undefined : context.owner;
    // An inner class is a nested class that is not static (JLS 8.1.3): the type variables around it are in scope in it.
    return withinDeclaration({ kind: "class", inner: !!outer && !properties.isStatic }, () => {
      const simpleName = ident();
      checkTypeName(kind, simpleName, context);
      const decl = newClassDecl(simpleName, kind, {
        access: properties.access,
        isStatic: properties.isStatic || undefined,
        hasEnclosingInstance: properties.hasEnclosingInstance || undefined,
        isLocal: context.kind === "local" || undefined,
        isFinal: mods.has("final") || undefined,
        isAbstract: mods.has("abstract") || undefined,
        isSealed: mods.has("sealed") || undefined,
        isNonSealed: mods.has("non-sealed") || undefined,
      });
      const typeParams = parseTypeParams();
      // An enum or annotation interface is not generic (JLS 8.9, 9.6).
      if (typeParams && kind === "enum") fail("enums cannot be generic");
      if (typeParams && kind === "annotation") fail(`annotation interface ${simpleName} cannot be generic`);
      if (typeParams) decl.typeParams = typeParams;
      if (kind === "record") {
        const { params, isVarargs } = parseFormalParams(decl);
        // A component has no modifiers, and is not named as a method of Object without parameters (JLS 8.10.1).
        for (const c of params) {
          if (c.isFinal) fail(`Record component ${c.name} cannot have modifiers`);
          if (RESTRICTED_COMPONENT_NAMES.has(c.name)) fail(`Illegal record component name ${c.name}`);
        }
        decl.recordComponents = params;
        if (isVarargs) decl.isVarargs = true;
      }
      if (kind !== "class" && kind !== "interface" && at(TokenKind.KwExtends)) fail(`No extends clause allowed for ${kind} declarations`);
      if (match(TokenKind.KwExtends)) {
        if (kind === "class") {
          decl.superType = parseClassType();
        } else {
          decl.interfaceTypes = parseClassTypeList();
        }
      }
      if (kind !== "interface" && kind !== "annotation" && match(TokenKind.KwImplements)) decl.interfaceTypes = parseClassTypeList();
      if (matchWord("permits")) {
        if (!decl.isSealed) throw new Error("'permits' clause requires 'sealed' modifier");
        decl.permittedTypes = parseClassTypeList();
      }
      outer?.decl.nestedClasses.push(decl);
      expect(TokenKind.LBrace);
      parseClassBodyMembers(decl, TokenKind.RBrace);
      expect(TokenKind.RBrace);
      return decl;
    });
  }

  function parseClassTypeList(): ClassType[] {
    const out = [parseClassType()];
    while (match(TokenKind.Comma)) out.push(parseClassType());
    return out;
  }

  /**
   * The body of an anonymous class `new C(...) { ... }` (JLS 15.9.5), which
   * is inner and never static, or of an enum constant (JLS 8.9.1). Its
   * superclass is the class the binder finds the creation to create.
   */
  function parseAnonymousBody(): ClassDecl {
    const outer = current();
    const decl = newClassDecl("", "class", {
      hasEnclosingInstance: !outer.staticContext || undefined, isLocal: true,
    });
    outer.decl.nestedClasses.push(decl);
    expect(TokenKind.LBrace);
    withinDeclaration({ kind: "class", inner: true }, () => parseClassBodyMembers(decl, TokenKind.RBrace));
    expect(TokenKind.RBrace);
    return decl;
  }

  /** Members up to `end` (JLS 8.1.6, 8.9.2, 9.1.4). */
  function parseClassBodyMembers(decl: ClassDecl, end: TokenKind): void {
    enclosing.push({ decl, staticContext: false, memberTypes: new Set() });
    try {
      if (decl.kind === "enum") parseEnumConstants(decl);
      while (!at(end) && !at(TokenKind.EOF)) {
        if (match(TokenKind.Semi)) continue;
        parseMember(decl);
      }
    } finally {
      enclosing.pop();
    }
  }

  function parseEnumConstants(decl: ClassDecl): void {
    while (at(TokenKind.Ident) || at(TokenKind.At)) {
      while (at(TokenKind.At)) skipAnnotation();
      const name = ident();
      current().staticContext = true;
      const [args, body] = withinDeclaration({ kind: "member", isStatic: true }, () => [
        at(TokenKind.LParen) ? parseArgs() : [],
        at(TokenKind.LBrace) ? parseAnonymousBody() : undefined,
      ] as const);
      current().staticContext = false;
      // Of the enum's type, creating an object of it (JLS 8.9.1), which lowerEnum gives once the enum has its binary name.
      const field: FieldDecl = {
        name, type: { className: "" }, isStatic: true, isPublic: true, isFinal: true, isEnumConstant: true,
        initializer: { kind: "newExpr", className: "", args, ...(body ? { body } : {}) },
      };
      decl.fields.push(field);
      decl.initializers.push(field);
      if (!match(TokenKind.Comma)) break;
    }
    if (!at(TokenKind.RBrace)) expect(TokenKind.Semi);
  }

  function parseMember(decl: ClassDecl): void {
    const inInterface = decl.kind === "interface" || decl.kind === "annotation";
    if (at(TokenKind.LBrace) || (at(TokenKind.KwStatic) && peek(1).kind === TokenKind.LBrace)) {
      const isStatic = match(TokenKind.KwStatic);
      if (inInterface) fail("An interface cannot have initializers");
      if (decl.kind === "record" && !isStatic) fail("A record cannot declare instance initializers");
      current().staticContext = isStatic;
      const block: InitializerBlock = { isStatic, body: withinDeclaration({ kind: "member", isStatic }, parseBlock) };
      current().staticContext = false;
      decl.initializers.push(block);
      return;
    }
    const mods = parseModifiers();
    if (startsTypeDecl()) {
      parseTypeDecl(mods, { kind: "member", owner: current() });
      return;
    }
    // A field of an interface is static (JLS 9.3); whether a member is a field is known by its first `(`, `=`, `,` or `;`.
    const isStatic = mods.has("static") || inInterface && !at(TokenKind.Lt) && !declaresMethod();
    withinDeclaration({ kind: "member", isStatic }, () => parseMethodOrField(decl, mods, inInterface, isStatic));
  }

  /** Whether the member declaration ahead is a method or constructor: a name followed by `(` before any `=`, `,` or `;`. */
  function declaresMethod(): boolean {
    let method = false;
    const resolving = resolvingTypeVars;
    resolvingTypeVars = false;
    try {
      attempt(() => {
        if (!(at(TokenKind.Ident) && peek(1).kind === TokenKind.LParen)) {
          if (!match(TokenKind.KwVoid)) parseType();
          ident();
        }
        method = at(TokenKind.LParen);
        throw new Error();
      });
    } finally {
      resolvingTypeVars = resolving;
    }
    return method;
  }

  function parseMethodOrField(decl: ClassDecl, mods: Set<Modifier>, inInterface: boolean, effectivelyStatic: boolean): void {
    const isStatic = mods.has("static");
    if (decl.kind === "record" && mods.has("native")) fail("A record cannot declare native methods");
    current().staticContext = effectivelyStatic;
    const typeParams = parseTypeParams();
    // A member of an interface that is not private is public (JLS 9.3, 9.4).
    const common = {
      isStatic,
      isPublic: mods.has("public") || (inInterface && !mods.has("private")) || undefined,
      isPrivate: mods.has("private") || undefined,
      isProtected: mods.has("protected") || undefined,
      ...(typeParams ? { typeParams } : {}),
    };
    const isConstructorName = at(TokenKind.Ident) && peek().value === decl.simpleName;
    if (isConstructorName && (peek(1).kind === TokenKind.LParen
      || (decl.kind === "record" && (peek(1).kind === TokenKind.LBrace || peek(1).kind === TokenKind.KwThrows)))) {
      if (inInterface) fail("An interface has no constructors");
      checkModifiers(mods, decl.kind === "enum" ? "enumConstructor" : "constructor");
      advance();
      const isCompactConstructor = !at(TokenKind.LParen);
      const { params, isVarargs } = isCompactConstructor ? { params: [], isVarargs: false } : parseFormalParams(decl);
      const throwsTypes = parseThrows();
      if (at(TokenKind.Semi)) throw new Error("constructor declaration cannot end with ';'");
      const body = parseBlock();
      decl.methods.push({
        name: "<init>", returnType: "void", params, body, ...common, isStatic: false,
        ...(isVarargs ? { isVarargs } : {}), ...(isCompactConstructor ? { isCompactConstructor } : {}), throwsTypes,
      });
      return;
    }
    const type = parseType();
    const nameTok = expect(TokenKind.Ident);
    if (at(TokenKind.LParen)) {
      checkModifiers(mods, decl.kind === "annotation" ? "element" : inInterface ? "interfaceMethod" : "method");
      const { params, isVarargs } = parseFormalParams(decl);
      const returnType = parseDims(type);
      const throwsTypes = parseThrows();
      const method: MethodDecl = {
        name: nameTok.value, returnType, params, body: [], ...common,
        isFinal: mods.has("final") || undefined,
        isSynchronized: mods.has("synchronized") || undefined,
        ...(isVarargs ? { isVarargs } : {}), throwsTypes,
      };
      if (decl.kind === "annotation" && match(TokenKind.KwDefault)) {
        parseElementValue();
        expect(TokenKind.Semi);
        method.implementation = "abstract";
      } else if (match(TokenKind.Semi)) {
        // Only an abstract or native method has no body; in an interface, one neither default, static nor private (JLS 8.4.7, 9.4).
        if (inInterface ? mods.has("default") || isStatic || mods.has("private") : !mods.has("abstract") && !mods.has("native")) {
          throw new Error("missing method body, or declare abstract");
        }
        method.implementation = mods.has("native") ? "native" : "abstract";
      } else {
        if (mods.has("abstract")) fail("An abstract method cannot have a body");
        if (mods.has("native")) fail("native methods cannot have a body");
        if (inInterface && !isStatic && !mods.has("default") && !mods.has("private")) fail("An interface abstract method cannot have a body");
        method.body = parseBlock();
      }
      decl.methods.push(method);
      return;
    }
    // Fields: one or more declarators (JLS 8.3); in an interface they are public, static and final (JLS 9.3).
    checkModifiers(mods, inInterface ? "constant" : "field");
    if (decl.kind === "record" && !isStatic) fail("A record cannot declare instance fields");
    for (let declarator = nameTok; ; declarator = expect(TokenKind.Ident)) {
      const fieldType = parseDims(type);
      const field: FieldDecl = {
        name: declarator.value,
        type: fieldType,
        isStatic: effectivelyStatic,
        isPublic: mods.has("public") || inInterface || undefined,
        isPrivate: !inInterface && mods.has("private") || undefined,
        isProtected: mods.has("protected") || undefined,
        isFinal: mods.has("final") || inInterface || undefined,
        isVolatile: mods.has("volatile") || undefined,
        isTransient: mods.has("transient") || undefined,
      };
      if (match(TokenKind.Assign)) {
        current().staticContext = field.isStatic;
        field.initializer = parseVariableInitializer(fieldType);
        decl.initializers.push(field);
      }
      decl.fields.push(field);
      if (!match(TokenKind.Comma)) break;
    }
    expect(TokenKind.Semi);
  }

  function parseElementValue(): void {
    if (at(TokenKind.LBrace)) skipBalanced(TokenKind.LBrace, TokenKind.RBrace);
    else if (at(TokenKind.At)) skipAnnotation();
    else parseConditional();
  }

  function parseThrows(): ClassType[] {
    if (!match(TokenKind.KwThrows)) return [];
    return parseClassTypeList();
  }

  /** `(T a, final U b, V... rest)` (JLS 8.4.1); a receiver parameter `T this` is skipped. */
  function parseFormalParams(decl: ClassDecl): { params: ParamDecl[]; isVarargs: boolean } {
    expect(TokenKind.LParen);
    const params: ParamDecl[] = [];
    let isVarargs = false;
    if (!at(TokenKind.RParen)) {
      do {
        if (isVarargs) fail("A variable arity parameter must be the last parameter");
        const modsAt = peek();
        const mods = parseVariableModifiers();
        let type = parseType();
        if (match(TokenKind.Ellipsis)) {
          type = arrayOf(type, peek());
          isVarargs = true;
        }
        if (at(TokenKind.KwThis)) {
          // A receiver parameter is no variable (JLS 8.4).
          declaresNothing(mods, modsAt);
          advance();
          continue;
        }
        const name = ident();
        params.push({ name, type: parseDims(type), ...(mods.isFinal ? { isFinal: true } : {}) });
      } while (match(TokenKind.Comma));
    }
    expect(TokenKind.RParen);
    return { params, isVarargs };
  }

  function parseVariableInitializer(type: Type | undefined): Expr {
    if (!at(TokenKind.LBrace)) return parseExpr();
    if (type === undefined) fail("Array initializer needs an explicit target type");
    return parseArrayInitializer(type);
  }

  /** `{ a, b, }` (JLS 10.6); `{,}` is an empty one. */
  function parseArrayInitializer(arrayType: Type): Expr {
    const open = expect(TokenKind.LBrace);
    if (typeof arrayType !== "object" || !("array" in arrayType)) fail("Array initializer for non-array type", open);
    const elements: Expr[] = [];
    while (!at(TokenKind.RBrace) && !(elements.length === 0 && match(TokenKind.Comma))) {
      elements.push(at(TokenKind.LBrace) ? parseArrayInitializer(arrayType.array) : parseExpr());
      if (!match(TokenKind.Comma)) break;
    }
    expect(TokenKind.RBrace);
    return { kind: "arrayInit", type: arrayType, elements };
  }

  /** After `new T`: `[e]...[]...` or `[]...{ ... }` (JLS 15.10.1). */
  function parseArrayCreation(elemType: Type, newTok: Token): Expr {
    let type: Type = elemType;
    const dims: Expr[] = [];
    while (at(TokenKind.LBracket) && peek(1).kind !== TokenKind.RBracket) {
      type = arrayOf(type, advance());
      dims.push(parseExpr());
      expect(TokenKind.RBracket);
    }
    type = parseDims(type);
    if (at(TokenKind.LBracket)) fail("A dimension expression after []");
    if (typeof type !== "object" || !("array" in type)) fail("Expected [", newTok);
    if (dims.length === 0) return parseArrayInitializer(type);
    if (at(TokenKind.LBrace)) fail("An array creation with dimension expressions has no initializer");
    return { kind: "newArray", type, dims: dims as NonEmptyArray<Expr> };
  }

  // Statements (JLS 14).

  function parseBlock(): Stmt[] {
    expect(TokenKind.LBrace);
    const stmts: Stmt[] = [];
    while (!at(TokenKind.RBrace) && !at(TokenKind.EOF)) stmts.push(...parseBlockStatement());
    expect(TokenKind.RBrace);
    return stmts;
  }

  /** A statement as a branch or body: a block keeps its own scope. */
  function parseBody(): Stmt[] {
    return at(TokenKind.LBrace) ? parseBlock() : [parseStatement()];
  }

  /** A local class or variable declaration, or a statement (JLS 14.2); several declarators make several declarations. */
  function parseBlockStatement(): Stmt[] {
    const start = pos;
    const mods = parseModifiers();
    if (startsTypeDecl()) return [{ kind: "localClass", decl: parseTypeDecl(mods, { kind: "local", owner: current() }) }];
    const decls = parseLocalVarDecl(mods.has("final"));
    if (decls) {
      checkModifiers(mods, "variable");
      expect(TokenKind.Semi);
      return decls;
    }
    if (mods.size > 0) fail("Expected a declaration after modifiers");
    pos = start;
    return [parseStatement()];
  }

  /**
   * A local variable declaration (JLS 14.4): `var` or a type, then declarators.
   * Undefined, with nothing consumed, when the tokens do not start one.
   */
  function parseLocalVarDecl(isFinal: boolean): VarDecl[] | undefined {
    // `yield` names no type (JLS 3.9), so `yield x;` is a yield statement.
    if (atWord("yield")) return undefined;
    const isVar = atWord("var") && peek(1).kind === TokenKind.Ident;
    const type = isVar ? (advance(), undefined) : typeBeforeName();
    if (!isVar && !type) return undefined;
    const decls: VarDecl[] = [];
    do {
      const nameTok = expect(TokenKind.Ident);
      const declType = type && parseDims(type);
      const init = match(TokenKind.Assign) ? parseVariableInitializer(declType) : undefined;
      if (isVar && !init) fail("'var' needs an initializer", nameTok);
      decls.push({ kind: "varDecl", name: nameTok.value, ...(declType ? { type: declType } : {}), ...(init ? { init } : {}), ...(isFinal ? { isFinal } : {}) });
    } while (match(TokenKind.Comma));
    if (isVar && decls.length > 1) throw new Error("'var' is not allowed in a compound declaration");
    return decls;
  }

  function parseStatement(): Stmt {
    const t = peek();
    switch (t.kind) {
      case TokenKind.LBrace: return { kind: "block", stmts: parseBlock() };
      case TokenKind.Semi: advance(); return { kind: "block", stmts: [] };
      case TokenKind.KwReturn: {
        advance();
        const value = at(TokenKind.Semi) ? undefined : parseExpr();
        expect(TokenKind.Semi);
        return value ? { kind: "return", value } : { kind: "return" };
      }
      case TokenKind.KwIf: {
        advance();
        const cond = parseParenExpr();
        const then = parseBody();
        return match(TokenKind.KwElse) ? { kind: "if", cond, then, else_: parseBody() } : { kind: "if", cond, then };
      }
      case TokenKind.KwWhile: {
        advance();
        const cond = parseParenExpr();
        return { kind: "while", cond, body: parseBody() };
      }
      case TokenKind.KwDo: {
        advance();
        const body = parseBody();
        expect(TokenKind.KwWhile);
        const cond = parseParenExpr();
        expect(TokenKind.Semi);
        return { kind: "doWhile", cond, body };
      }
      case TokenKind.KwFor: return parseFor();
      case TokenKind.KwThrow: {
        advance();
        const expr = parseExpr();
        expect(TokenKind.Semi);
        return { kind: "throw", expr };
      }
      case TokenKind.KwAssert: {
        advance();
        const cond = parseExpr();
        const message = match(TokenKind.Colon) ? parseExpr() : undefined;
        expect(TokenKind.Semi);
        return message ? { kind: "assert", cond, message } : { kind: "assert", cond };
      }
      case TokenKind.KwSynchronized: {
        advance();
        const monitor = parseParenExpr();
        return { kind: "synchronized", monitor, body: parseBlock() };
      }
      case TokenKind.KwTry: return parseTry();
      case TokenKind.KwBreak:
      case TokenKind.KwContinue: {
        advance();
        const label = at(TokenKind.Ident) ? advance().value : undefined;
        expect(TokenKind.Semi);
        const kind = t.kind === TokenKind.KwBreak ? "break" : "continue";
        return label ? { kind, label } : { kind };
      }
      case TokenKind.KwSwitch: {
        advance();
        const selector = parseParenExpr();
        return { kind: "switch", selector, cases: parseSwitchBody(false) };
      }
      default:
        break;
    }
    // `yield` is a statement where an expression follows it (JLS 14.21).
    if (atWord("yield") && !isAssignOrPostfixAfterName(1)) {
      advance();
      const value = parseExpr();
      expect(TokenKind.Semi);
      return { kind: "yield", value };
    }
    if (at(TokenKind.Ident) && peek(1).kind === TokenKind.Colon) {
      const label = advance().value;
      advance();
      return { kind: "labeled", label, stmt: parseStatement() };
    }
    const expr = parseExpr();
    if (!isStatementExpression(expr)) fail("not a statement", t);
    expect(TokenKind.Semi);
    return { kind: "exprStmt", expr };
  }

  function isAssignOrPostfixAfterName(offset: number): boolean {
    const k = peek(offset).kind;
    return k in ASSIGN_OPS || k === TokenKind.Dot || k === TokenKind.LBracket || k === TokenKind.LParen
      || k === TokenKind.PlusPlus || k === TokenKind.MinusMinus || k === TokenKind.Semi;
  }

  /** An expression that may stand as a statement (JLS 14.8). */
  function isStatementExpression(e: Expr): boolean {
    return e.kind === "assign" || e.kind === "call" || e.kind === "newExpr" || e.kind === "ctorCall";
  }

  function parseParenExpr(): Expr {
    expect(TokenKind.LParen);
    const expr = parseExpr();
    expect(TokenKind.RParen);
    return expr;
  }

  function parseFor(): Stmt {
    expect(TokenKind.KwFor);
    expect(TokenKind.LParen);
    const start = pos;
    const mods = parseVariableModifiers();
    const isVar = atWord("var") && peek(1).kind === TokenKind.Ident;
    const varType = isVar ? (advance(), undefined) : typeBeforeName();
    if ((isVar || varType) && peek(1).kind === TokenKind.Colon) {
      const varName = ident();
      expect(TokenKind.Colon);
      const iterable = parseExpr();
      expect(TokenKind.RParen);
      return {
        kind: "forEach", varName, ...(varType ? { varType } : {}), ...(mods.isFinal ? { isFinal: true } : {}),
        iterable, body: parseBody(),
      };
    }
    pos = start;
    let init: Stmt[] = [];
    if (!at(TokenKind.Semi)) {
      const modsAt = peek();
      const initMods = parseVariableModifiers();
      const decls = parseLocalVarDecl(initMods.isFinal);
      if (!decls) declaresNothing(initMods, modsAt);
      init = decls ?? parseExprList().map(expr => ({ kind: "exprStmt", expr }));
    }
    expect(TokenKind.Semi);
    const cond = at(TokenKind.Semi) ? undefined : parseExpr();
    expect(TokenKind.Semi);
    const update = at(TokenKind.RParen) ? [] : parseExprList();
    expect(TokenKind.RParen);
    return { kind: "for", init, ...(cond ? { cond } : {}), update, body: parseBody() };
  }

  function parseExprList(): Expr[] {
    const exprs: Expr[] = [];
    do {
      const t = peek();
      const expr = parseExpr();
      if (!isStatementExpression(expr)) fail("not a statement", t);
      exprs.push(expr);
    } while (match(TokenKind.Comma));
    return exprs;
  }

  function parseTry(): Stmt {
    const tryTok = expect(TokenKind.KwTry);
    const resources: (VarDecl | Expr)[] = [];
    if (match(TokenKind.LParen)) {
      do {
        if (at(TokenKind.RParen)) break;
        const mods = parseVariableModifiers();
        const decl = parseLocalVarDecl(true);
        if (decl) {
          if (decl.length !== 1 || !decl[0].init) fail("A resource declares one variable with an initializer");
          resources.push(decl[0]);
        } else {
          if (mods.written) fail("Expected a resource declaration");
          resources.push(parsePostfix(parsePrimary()));
        }
      } while (match(TokenKind.Semi));
      expect(TokenKind.RParen);
      if (resources.length === 0) throw new Error("try-with-resources requires at least one resource");
    }
    const tryBody = parseBlock();
    const catches: CatchClause[] = [];
    while (match(TokenKind.KwCatch)) {
      expect(TokenKind.LParen);
      const { isFinal } = parseVariableModifiers();
      const types = [parseClassType()];
      while (match(TokenKind.BitOr)) types.push(parseClassType());
      const varName = ident();
      expect(TokenKind.RParen);
      catches.push({ types, varName, ...(isFinal ? { isFinal } : {}), body: parseBlock() });
    }
    const finallyBody = match(TokenKind.KwFinally) ? parseBlock() : undefined;
    if (resources.length === 0 && catches.length === 0 && !finallyBody) {
      fail("'try' without 'catch', 'finally' or resource declarations", tryTok);
    }
    return { kind: "tryCatch", resources, tryBody, catches, ...(finallyBody ? { finallyBody } : {}) };
  }

  /** The cases of a switch statement or expression (JLS 14.11.1, 15.28.1). */
  function parseSwitchBody(isExpr: boolean): SwitchCase[] {
    expect(TokenKind.LBrace);
    const cases: SwitchCase[] = [];
    while (!at(TokenKind.RBrace) && !at(TokenKind.EOF)) {
      const labels: SwitchLabel[] = [];
      if (match(TokenKind.KwDefault)) {
        labels.push({ kind: "default" });
      } else {
        expect(TokenKind.KwCase);
        do { labels.push(parseSwitchLabel()); } while (match(TokenKind.Comma));
      }
      // A guard is a conditional expression, so `when t -> e` does not read as a lambda.
      const guard = matchWord("when") ? parseConditional() : undefined;
      const c: SwitchCase = { labels, ...(guard ? { guard } : {}) };
      if (match(TokenKind.Colon)) {
        c.stmts = [];
        c.isGroup = true;
        while (!at(TokenKind.RBrace) && !at(TokenKind.KwCase) && !at(TokenKind.KwDefault) && !at(TokenKind.EOF)) {
          c.stmts.push(...parseBlockStatement());
        }
      } else {
        expect(TokenKind.Arrow);
        if (at(TokenKind.LBrace)) c.stmts = parseBlock();
        else if (at(TokenKind.KwThrow) || !isExpr) c.stmts = [parseStatement()];
        else {
          c.expr = parseExpr();
          expect(TokenKind.Semi);
        }
      }
      cases.push(c);
    }
    expect(TokenKind.RBrace);
    return cases;
  }

  function parseSwitchLabel(): SwitchLabel {
    if (match(TokenKind.NullLiteral)) return { kind: "null" };
    if (match(TokenKind.KwDefault)) return { kind: "default" };
    const pattern = attempt(() => {
      const p = parsePattern();
      if (!at(TokenKind.Comma) && !at(TokenKind.Colon) && !at(TokenKind.Arrow) && !atWord("when")) throw new Error("not a pattern");
      return p;
    });
    return pattern ? { kind: "pattern", pattern } : { kind: "constant", expr: parseConditional() };
  }

  /** A type pattern `[final] T x` or `var x`, or a record pattern `R(p, ...)` (JLS 14.30.1). */
  function parsePattern(): Pattern {
    if (at(TokenKind.LParen)) fail("Illegal start of type: (");
    const modsAt = peek();
    const mods = parseVariableModifiers();
    const isFinal = mods.isFinal ? { isFinal: true } : {};
    if (atWord("var") && peek(1).kind === TokenKind.Ident) {
      advance();
      return { kind: "type", name: ident(), ...isFinal };
    }
    const type = parseType();
    if (at(TokenKind.LParen)) {
      // A record pattern declares no variable of its own (JLS 14.30.1).
      declaresNothing(mods, modsAt);
      if (typeof type !== "object" || !("className" in type)) fail("A record pattern needs a record type");
      advance();
      const components: Pattern[] = [];
      if (!at(TokenKind.RParen)) {
        do { components.push(parsePattern()); } while (match(TokenKind.Comma));
      }
      expect(TokenKind.RParen);
      return { kind: "record", type, components };
    }
    return { kind: "type", type, name: ident(), ...isFinal };
  }

  // Expressions (JLS 15).

  function parseExpr(): Expr {
    if (isLambdaStart()) return parseLambda();
    const target = parseConditional();
    const kind = peek().kind;
    if (!(kind in ASSIGN_OPS)) return target;
    advance();
    const op = ASSIGN_OPS[kind];
    const value = parseExpr();
    return op ? { kind: "assign", target, op, value } : { kind: "assign", target, value };
  }

  function parseConditional(): Expr {
    const cond = parseBinary(0);
    if (!match(TokenKind.Question)) return cond;
    const thenExpr = parseExpr();
    expect(TokenKind.Colon);
    const elseExpr = isLambdaStart() ? parseLambda() : parseConditional();
    return { kind: "ternary", cond, thenExpr, elseExpr };
  }

  /** `->` after an identifier, or after a parenthesized list (JLS 15.27). */
  function isLambdaStart(): boolean {
    if (at(TokenKind.Ident) && peek(1).kind === TokenKind.Arrow) return true;
    if (!at(TokenKind.LParen)) return false;
    let depth = 0;
    for (let i = pos; i < tokens.length; i++) {
      const k = tokens[i].kind;
      if (k === TokenKind.LParen) depth++;
      else if (k === TokenKind.RParen && --depth === 0) return tokens[i + 1]?.kind === TokenKind.Arrow;
      else if (k === TokenKind.EOF || k === TokenKind.Semi || k === TokenKind.LBrace) return false;
    }
    return false;
  }

  function parseLambda(): Expr {
    const params: LambdaParam[] = [];
    if (at(TokenKind.Ident)) {
      params.push({ name: advance().value });
    } else {
      expect(TokenKind.LParen);
      // The parameters are all inferred, all declared var, or all with types (JLS 15.27.1).
      const forms = new Set<"inferred" | "var" | "typed">();
      if (!at(TokenKind.RParen)) {
        do {
          const start = peek();
          if (at(TokenKind.Ident) && (peek(1).kind === TokenKind.Comma || peek(1).kind === TokenKind.RParen)) {
            params.push({ name: advance().value });
            forms.add("inferred");
          } else {
            const isFinal = parseVariableModifiers().isFinal ? { isFinal: true } : {};
            if (atWord("var") && peek(1).kind === TokenKind.Ident) {
              advance();
              params.push({ name: ident(), ...isFinal });
              forms.add("var");
            } else {
              let type = parseType();
              if (match(TokenKind.Ellipsis)) type = arrayOf(type, peek());
              const name = ident();
              params.push({ name, type: parseDims(type), ...isFinal });
              forms.add("typed");
            }
          }
          if (forms.size > 1) fail("invalid lambda parameter declaration", start);
        } while (match(TokenKind.Comma));
      }
      expect(TokenKind.RParen);
    }
    expect(TokenKind.Arrow);
    return at(TokenKind.LBrace)
      ? { kind: "lambda", params, bodyStmts: parseBlock() }
      : { kind: "lambda", params, bodyExpr: parseExpr() };
  }

  function parseBinary(level: number): Expr {
    if (level === BINARY_LEVELS.length) return parseUnary();
    let left = parseBinary(level + 1);
    for (;;) {
      const kind = peek().kind;
      if (!BINARY_LEVELS[level].includes(kind)) return left;
      advance();
      if (kind === TokenKind.KwInstanceof) {
        left = { kind: "instanceof", expr: left, pattern: parseInstanceofTarget() };
        continue;
      }
      left = { kind: "binary", op: kind === TokenKind.Or ? "||" : kind === TokenKind.And ? "&&" : kind, left, right: parseBinary(level + 1) };
    }
  }

  /** After `instanceof`: a pattern, or a type to test against (JLS 15.20.2). */
  function parseInstanceofTarget(): Pattern {
    if (at(TokenKind.LParen)) fail("Illegal start of type: (");
    return attempt(() => {
      const p = parsePattern();
      if (p.kind === "type" && !p.name) throw new Error("not a pattern");
      return p;
    }) ?? { kind: "type", type: parseType() };
  }

  function parseUnary(): Expr {
    const t = peek();
    if (at(TokenKind.Minus) || at(TokenKind.Plus)) {
      advance();
      const literal = peek();
      if (t.kind === TokenKind.Minus && (literal.kind === TokenKind.IntLiteral || literal.kind === TokenKind.LongLiteral)) {
        advance();
        return parsePostfix(integerLiteral(literal, true));
      }
      return { kind: "unary", op: t.value, operand: parseUnary() };
    }
    if (match(TokenKind.Not)) return { kind: "unary", op: "!", operand: parseUnary() };
    if (match(TokenKind.BitNot)) return { kind: "unary", op: "~", operand: parseUnary() };
    if (match(TokenKind.PlusPlus) || match(TokenKind.MinusMinus)) {
      return { kind: "assign", target: parseUnary(), op: t.kind === TokenKind.PlusPlus ? "+" : "-", value: { kind: "intLit", value: 1 } };
    }
    if (at(TokenKind.LParen)) {
      const cast = attempt(() => {
        advance();
        const first = parseType();
        // A reference type with additional bounds casts to their intersection (JLS 15.16).
        const bounds = [first];
        while (match(TokenKind.BitAnd)) bounds.push(parseClassType());
        const type: Type = bounds.length > 1 ? intersection(bounds) : first;
        expect(TokenKind.RParen);
        // A primitive type casts any unary expression, a reference type one that does not start with + or - (JLS 15.16).
        const primitive = typeof type === "string";
        if (!startsUnaryNotPlusMinus() && !(primitive && startsPlusMinus())) throw new Error("not a cast");
        return type;
      });
      if (cast) return { kind: "cast", type: cast, expr: isLambdaStart() ? parseLambda() : parseUnary() };
    }
    return parsePostfix(parsePrimary());
  }

  function startsPlusMinus(): boolean {
    return at(TokenKind.Plus) || at(TokenKind.Minus) || at(TokenKind.PlusPlus) || at(TokenKind.MinusMinus);
  }

  /** Whether the next token can start a UnaryExpressionNotPlusMinus (JLS 15.15). */
  function startsUnaryNotPlusMinus(): boolean {
    const k = peek().kind;
    return k === TokenKind.Ident || k === TokenKind.KwThis || k === TokenKind.KwSuper || k === TokenKind.KwNew
      || k === TokenKind.KwSwitch || k === TokenKind.LParen || k === TokenKind.Not || k === TokenKind.BitNot
      || k === TokenKind.IntLiteral || k === TokenKind.LongLiteral || k === TokenKind.FloatLiteral
      || k === TokenKind.DoubleLiteral || k === TokenKind.CharLiteral || k === TokenKind.StringLiteral
      || k === TokenKind.BoolLiteral || k === TokenKind.NullLiteral || PRIMITIVE_TOKENS[k] !== undefined;
  }

  function parseArgs(): Expr[] {
    expect(TokenKind.LParen);
    const args: Expr[] = [];
    if (!at(TokenKind.RParen)) {
      do { args.push(parseExpr()); } while (match(TokenKind.Comma));
    }
    expect(TokenKind.RParen);
    return args;
  }

  /** The qualified name an expression spells, as a type or qualifier names one. */
  function nameOf(e: Expr): string | undefined {
    if (e.kind === "ident") return e.name;
    if (e.kind === "fieldAccess") {
      const left = nameOf(e.object);
      return left === undefined ? undefined : `${left}.${e.field}`;
    }
    return undefined;
  }

  function requireName(e: Expr, what: string): string {
    const name = nameOf(e);
    if (name === undefined) fail(`${what} must be a type name`);
    return name;
  }

  function parsePostfix(expr: Expr): Expr {
    for (;;) {
      if (match(TokenKind.Dot)) {
        if (match(TokenKind.KwNew)) {
          expr = parseClassInstanceCreation(expr);
        } else if (match(TokenKind.KwThis)) {
          expr = { kind: "this", qualifier: requireName(expr, "The qualifier of this") };
        } else if (match(TokenKind.KwSuper)) {
          const qualifier = requireName(expr, "The qualifier of super");
          if (at(TokenKind.LParen)) fail("A qualified superclass constructor call needs an expression");
          expr = { kind: "super", qualifier };
        } else if (match(TokenKind.KwClass)) {
          expr = { kind: "classLit", type: written(requireName(expr, "A class literal")) };
        } else {
          const typeArgs = parseTypeArgs();
          const name = ident();
          if (at(TokenKind.LParen)) {
            expr = { kind: "call", object: expr, method: name, args: parseArgs(), ...(typeArgs ? { typeArgs } : {}) };
          } else {
            if (typeArgs) fail("Expected (");
            expr = { kind: "fieldAccess", object: expr, field: name };
          }
        }
      } else if (match(TokenKind.LBracket)) {
        const index = parseExpr();
        expect(TokenKind.RBracket);
        expr = { kind: "arrayAccess", array: expr, index };
      } else if (at(TokenKind.PlusPlus) || at(TokenKind.MinusMinus)) {
        const op = advance().kind === TokenKind.PlusPlus ? "+" : "-";
        expr = { kind: "assign", target: expr, op, value: { kind: "intLit", value: 1 }, postfix: true };
      } else if (match(TokenKind.ColonColon)) {
        return parseMethodRefTail(expr);
      } else {
        return expr;
      }
    }
  }

  function parseMethodRefTail(target: Expr): Expr {
    const typeArgs = parseTypeArgs();
    const extra = typeArgs ? { typeArgs } : {};
    if (match(TokenKind.KwNew)) return { kind: "methodRef", target, method: "<init>", isConstructor: true, ...extra };
    return { kind: "methodRef", target, method: ident(), isConstructor: false, ...extra };
  }

  /** After `new`, or `outer.new` (JLS 15.9, 15.10.1). */
  function parseClassInstanceCreation(outer?: Expr): Expr {
    const newTok = peek();
    parseTypeArgs();
    const type = parseNonArrayType();
    if (!outer && at(TokenKind.LBracket)) return parseArrayCreation(type, newTok);
    if (typeof type !== "object" || !("className" in type) || type.typeVar) {
      fail(`Cannot instantiate ${typeof type === "string" ? type : "typeVar" in type ? type.typeVar!.name : "an array"}`, newTok);
    }
    const args = parseArgs();
    const body = at(TokenKind.LBrace) ? parseAnonymousBody() : undefined;
    return { kind: "newExpr", className: "", written: type, args, ...(outer ? { outer } : {}), ...(body ? { body } : {}) };
  }

  function parsePrimary(): Expr {
    const t = peek();
    switch (t.kind) {
      case TokenKind.IntLiteral: case TokenKind.LongLiteral: return integerLiteral(advance());
      case TokenKind.FloatLiteral: case TokenKind.DoubleLiteral: return floatingLiteral(advance());
      case TokenKind.CharLiteral: return { kind: "charLit", value: parseInt(advance().value, 10) };
      case TokenKind.StringLiteral: return { kind: "stringLit", value: advance().value };
      case TokenKind.BoolLiteral: return { kind: "boolLit", value: advance().value === "true" };
      case TokenKind.NullLiteral: advance(); return { kind: "nullLit" };
      case TokenKind.KwThis:
        advance();
        return at(TokenKind.LParen) ? { kind: "ctorCall", isSuper: false, args: parseArgs() } : { kind: "this" };
      case TokenKind.KwSuper:
        advance();
        if (at(TokenKind.LParen)) return { kind: "ctorCall", isSuper: true, args: parseArgs() };
        if (!at(TokenKind.Dot) && !at(TokenKind.ColonColon)) fail("Expected . or :: after super");
        return { kind: "super" };
      case TokenKind.KwSwitch: {
        advance();
        const selector = parseParenExpr();
        return { kind: "switchExpr", selector, cases: parseSwitchBody(true) };
      }
      case TokenKind.KwNew:
        advance();
        return parseClassInstanceCreation();
      case TokenKind.LParen: {
        advance();
        const expr = parseExpr();
        expect(TokenKind.RParen);
        return expr;
      }
      default:
        break;
    }
    // `int.class`, `int[].class`, `String[]::new`, `List<String>::size`: a type before `.class` or `::`.
    if (PRIMITIVE_TOKENS[t.kind] !== undefined
      || (t.kind === TokenKind.Ident && (peek(1).kind === TokenKind.Lt || (peek(1).kind === TokenKind.LBracket && peek(2).kind === TokenKind.RBracket)))) {
      const typed = attempt(() => {
        const type = parseType();
        if (match(TokenKind.ColonColon)) return parseMethodRefTail({ kind: "typeRef", type });
        expect(TokenKind.Dot);
        expect(TokenKind.KwClass);
        return { kind: "classLit", type } as Expr;
      });
      if (typed) return typed;
      if (PRIMITIVE_TOKENS[t.kind] !== undefined) fail(`Unexpected token: ${t.kind}`);
    }
    if (t.kind === TokenKind.Ident) {
      const name = advance().value;
      if (at(TokenKind.LParen)) return { kind: "call", method: name, args: parseArgs() };
      return { kind: "ident", name };
    }
    throw new Error(`Unexpected token: ${t.kind} ("${t.value}") at line ${t.line}:${t.col}`);
  }
}

/**
 * Give each class of a compilation unit its binary name (JLS 13.1), and
 * return `tops`. First the names the declarations determine: a top-level
 * class's by its package, a member class's by the class that declares it.
 * Then each local and anonymous class, in the order they are declared, the
 * lowest number after the binary name of the class it is in that no class of
 * the unit has (javac's Check.localClassName), and its members theirs by
 * it. A name the source determines is so never taken by a local or
 * anonymous class declared before it. A name once taken stays taken, so
 * the search for the next local or anonymous class of one simple name in
 * one class starts after the number the last one took.
 */
function nameClasses(tops: ClassDecl[]): ClassDecl[] {
  const taken = new Set<string>();
  const nextNumber = new Map<string, number>();
  const name = (decl: ClassDecl, binaryName: string, outer?: ClassDecl): void => {
    decl.name = binaryName;
    if (outer) decl.outer = outer.name;
    taken.add(binaryName);
  };
  const members = (decl: ClassDecl): void => {
    for (const n of decl.nestedClasses) {
      if (n.isLocal) continue;
      name(n, `${decl.name}$${n.simpleName}`, decl);
      members(n);
    }
  };
  const locals = (decl: ClassDecl): void => {
    for (const n of decl.nestedClasses) {
      if (n.isLocal) {
        const key = `${decl.name} ${n.simpleName}`;
        let k = nextNumber.get(key) ?? 1;
        while (taken.has(`${decl.name}$${k}${n.simpleName}`)) k++;
        nextNumber.set(key, k + 1);
        name(n, `${decl.name}$${k}${n.simpleName}`, decl);
        members(n);
      }
      locals(n);
    }
  };
  for (const top of tops) {
    name(top, top.packageName ? `${top.packageName}/${top.simpleName}` : top.simpleName);
    members(top);
  }
  for (const top of tops) locals(top);
  return tops;
}
