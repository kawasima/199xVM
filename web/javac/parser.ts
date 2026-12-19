import { TokenKind, type Token } from "./lexer.js";
import type { ClassDecl, ClassType, Expr, FieldDecl, MethodDecl, Stmt, Type, TypeArg, TypeParam } from "./ast.js";
import { hasKnownMethodOwnerPrefix } from "./method-registry.js";
import { binaryTypeName, importedTypeName } from "./type-names.js";

export function parseAll(tokens: Token[], implicitClassName?: string): ClassDecl[] {
  let pos = 0;

  function peek(): Token { return tokens[pos] ?? tokens[tokens.length - 1]; }
  function advance(): Token { return tokens[pos++]; }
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
  function parseIntLiteral(raw: string): number {
    let s = raw.replace(/_/g, "");
    if (s.endsWith("L") || s.endsWith("l")) s = s.slice(0, -1);
    if (/^0[xX][0-9a-fA-F]+$/.test(s)) return Number.parseInt(s.slice(2), 16);
    if (/^0[bB][01]+$/.test(s)) return Number.parseInt(s.slice(2), 2);
    if (/^0[0-7]+$/.test(s) && s.length > 1) return Number.parseInt(s.slice(1), 8);
    if (/^[0-9]+$/.test(s)) return Number.parseInt(s, 10);
    throw new Error(`Invalid integer literal: ${raw}`);
  }
  function isNameSegmentToken(kind: TokenKind): boolean {
    return kind === TokenKind.Ident || kind === TokenKind.KwString;
  }
  function parseNameSegment(): string {
    if (!isNameSegmentToken(peek().kind)) {
      const t = peek();
      throw new Error(`Expected Ident but got ${t.kind} ("${t.value}") at line ${t.line}:${t.col}`);
    }
    return advance().value;
  }
  function isIdentLikeToken(kind: TokenKind): boolean {
    // Contextual keywords usable as member names in qualified form.
    return kind === TokenKind.Ident || kind === TokenKind.KwYield;
  }
  function parseIdentLike(): string {
    const t = peek();
    if (!isIdentLikeToken(t.kind)) {
      throw new Error(`Expected Ident but got ${t.kind} ("${t.value}") at line ${t.line}:${t.col}`);
    }
    return advance().value;
  }
  function parseQualifiedName(): string {
    let name = parseNameSegment();
    while (at(TokenKind.Dot) && isNameSegmentToken(tokens[pos + 1]?.kind ?? TokenKind.EOF)) {
      advance(); // dot
      name += "." + parseNameSegment();
    }
    return name;
  }
  function consumeGenericAngleToken(depth: number): number | undefined {
    let delta: number | undefined;
    if (at(TokenKind.Lt)) delta = 1;
    else if (at(TokenKind.Gt)) delta = -1;
    else if (at(TokenKind.ShiftRight)) delta = -2;
    else if (at(TokenKind.ShiftUnsigned)) delta = -3;
    else return undefined;
    const t = advance();
    const nextDepth = depth + delta;
    if (nextDepth < 0) {
      throw new Error(`Unmatched '>' in generic type at line ${t.line}:${t.col}`);
    }
    return nextDepth;
  }

  /**
   * A type name as far as the imports and the known classes resolve it. A
   * name that needs the types of this compilation unit stays as written,
   * qualified or not, and the compiler resolves it.
   */
  function resolveDeclaredClassName(name: string): string {
    if (name.includes("/")) return name;
    if (name.includes(".")) return binaryTypeName(name, resolveImportedSimpleName, hasKnownMethodOwnerPrefix) ?? name;
    return resolveImportedSimpleName(name) ?? name;
  }
  function resolveImportedSimpleName(name: string): string | undefined {
    const explicit = importMap.get(name);
    if (explicit) return explicit;
    const javaLangCandidate = `java/lang/${name}`;
    if (packageImports.includes("java/lang") && hasKnownMethodOwnerPrefix(javaLangCandidate)) {
      return javaLangCandidate;
    }
    return undefined;
  }

  // Type variables in scope (JLS 6.3): innermost scope last, name → erasure.
  const typeVarScopes: Map<string, string>[] = [];
  function lookupTypeVar(name: string): string | undefined {
    for (let i = typeVarScopes.length - 1; i >= 0; i--) {
      const erasure = typeVarScopes[i].get(name);
      if (erasure !== undefined) return erasure;
    }
    return undefined;
  }
  /** Run `parse` and drop any type-variable scope it opened. */
  function withTypeVarScope<T>(parse: () => T): T {
    const depth = typeVarScopes.length;
    try {
      return parse();
    } finally {
      typeVarScopes.length = depth;
    }
  }
  /**
   * Parse `<T extends B1 & B2, U>` if present and bring its names into scope.
   * The scope stays open until the enclosing `withTypeVarScope` ends.
   */
  function parseTypeParams(): TypeParam[] | undefined {
    if (!at(TokenKind.Lt)) return undefined;
    advance();
    const scope = new Map<string, string>();
    typeVarScopes.push(scope);
    const params: TypeParam[] = [];
    do {
      while (at(TokenKind.At)) skipAnnotation();
      const name = expect(TokenKind.Ident).value;
      scope.set(name, "java/lang/Object");
      const bounds: Type[] = [];
      if (match(TokenKind.KwExtends)) {
        do { bounds.push(parseClassType()); } while (match(TokenKind.BitAnd));
      }
      const bound = bounds[0];
      if (bound && typeof bound === "object" && "className" in bound) scope.set(name, bound.className);
      params.push({ name, bounds });
    } while (match(TokenKind.Comma));
    expectCloseAngle();
    return params;
  }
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
    tokens.splice(pos, 1,
      { ...t, kind: TokenKind.Gt, value: ">" },
      { ...t, kind: rest, value: t.value.slice(1), col: t.col + 1 });
    advance();
  }
  function skipAnnotation(): void {
    expect(TokenKind.At);
    parseQualifiedName();
    if (at(TokenKind.LParen)) {
      let depth = 0;
      do {
        if (at(TokenKind.LParen)) depth++;
        else if (at(TokenKind.RParen)) depth--;
        advance();
      } while (depth > 0 && !at(TokenKind.EOF));
    }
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
      return parseTypeArgList();
    } finally {
      typeArgDepth--;
    }
  }
  function parseTypeArgList(): TypeArg[] {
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
  }
  /**
   * A class type or type variable named `name`, followed by optional type
   * arguments. Unresolved simple names stay as they are, so types declared
   * later in the compilation unit still resolve.
   */
  function classTypeNamed(name: string): ClassType {
    const typeArgs = parseTypeArgs();
    const varErasure = name.includes(".") || typeArgs ? undefined : lookupTypeVar(name);
    if (varErasure !== undefined) return { className: varErasure, typeVar: name };
    const className = resolveDeclaredClassName(name);
    return typeArgs ? { className, typeArgs } : { className };
  }
  function parseClassType(): ClassType {
    return classTypeNamed(parseQualifiedName());
  }

  // Collect import/package statements
  // Build a map: simple name -> internal JVM name (e.g. "Ok" -> "net/unit8/raoh/Ok")
  const importMap = new Map<string, string>();
  const packageImports: string[] = ["java/lang"];
  const staticWildcardImports: string[] = [];
  while (at(TokenKind.KwImport) || at(TokenKind.KwPackage)) {
    const isImport = at(TokenKind.KwImport);
    advance(); // consume 'import' or 'package'
    if (isImport) {
      const isStaticImport = match(TokenKind.KwStatic);
      const base = parseQualifiedName();
      if (match(TokenKind.Dot)) {
        if (match(TokenKind.Star)) {
          if (isStaticImport) {
            staticWildcardImports.push(importedTypeName(base, hasKnownMethodOwnerPrefix));
          } else {
            const internalBase = importedTypeName(base, hasKnownMethodOwnerPrefix);
            packageImports.push(internalBase);
            // Backward compatibility: if wildcard target looks like a type, allow unqualified static calls.
            if (/^[A-Z]/.test(base.split(".").pop() ?? "")) {
              staticWildcardImports.push(internalBase);
            }
          }
        } else {
          const member = expect(TokenKind.Ident).value;
          if (!isStaticImport) {
            const fqn = `${base}.${member}`;
            importMap.set(member, importedTypeName(fqn, hasKnownMethodOwnerPrefix));
          }
          // single static import is parsed but not resolved yet
        }
      } else if (!isStaticImport) {
        const simpleName = base.split(".").pop()!;
        importMap.set(simpleName, importedTypeName(base, hasKnownMethodOwnerPrefix));
      } else {
        const lastDot = base.lastIndexOf(".");
        if (lastDot < 0) throw new Error(`Invalid static import near "${base}"`);
        // single static import is parsed but not resolved yet
      }
    } else {
      // package — skip
      while (!at(TokenKind.Semi) && !at(TokenKind.EOF)) advance();
    }
    expect(TokenKind.Semi);
  }

  // Detect compact source file (JEP 463/512):
  // - If the file starts with class/interface/enum/record (with optional modifiers) AND contains
  //   no void main(), it is a normal explicit class file.
  // - If the file starts with record/enum but also has void main(), it is a compact source file
  //   (record/enum are allowed alongside void main() in compact source — JEP 463).
  // - If the file starts with something other than class/interface/enum/record, it is compact.
  function isCompactSource(): boolean {
    let i = pos;
    // Skip modifiers that can precede a class/interface/record/enum declaration
    while (i < tokens.length && (
      tokens[i].kind === TokenKind.KwPublic ||
      tokens[i].kind === TokenKind.KwAbstract ||
      tokens[i].kind === TokenKind.KwFinal ||
      tokens[i].kind === TokenKind.KwSealed ||
      tokens[i].kind === TokenKind.KwNonSealed
    )) i++;
    const k = tokens[i]?.kind;
    // Definitely an explicit class file
    if (k === TokenKind.KwClass || k === TokenKind.KwInterface ||
        (k === TokenKind.At && tokens[i + 1]?.kind === TokenKind.KwInterface)) {
      return false;
    }
    // Starts with record/enum: compact only if there is also a void main()
    if (k === TokenKind.KwRecord || k === TokenKind.KwEnum) {
      for (let j = i + 1; j < tokens.length - 1; j++) {
        if (tokens[j].kind === TokenKind.KwVoid &&
            tokens[j + 1]?.kind === TokenKind.Ident && tokens[j + 1]?.value === "main") {
          return true;
        }
      }
      return false; // record/enum alone, no void main() → explicit class
    }
    // Starts with something else (method/field/void main) → compact source
    return true;
  }

  if (!at(TokenKind.EOF) && isCompactSource()) {
    // Compact source file — parse members directly and wrap in an implicit class
    return parseCompactSource(implicitClassName ?? "Main");
  }

  // Parse one or more class/record declarations
  const results: ClassDecl[] = [];
  while (!at(TokenKind.EOF)) {
    results.push(parseOneClass());
  }
  return results;

  /// Parse a compact source file (JEP 463/512): top-level members without a class declaration.
  /// Wraps all parsed members in a synthetic final class with the given name.
  function parseCompactSource(className: string): ClassDecl[] {
    const fields: FieldDecl[] = [];
    const methods: MethodDecl[] = [];
    const nestedClasses: ClassDecl[] = [];
    const siblings: ClassDecl[] = []; // top-level record/enum companions
    while (!at(TokenKind.EOF)) {
      // record/enum at top level in compact source — parse as sibling (independent) classes
      if (at(TokenKind.KwRecord) || at(TokenKind.KwEnum)) {
        const sibling = parseOneClass();
        // Register the simple name so the implicit class body can resolve it
        importMap.set(sibling.name, sibling.name);
        siblings.push(sibling);
        continue;
      }
      parseMember(fields, methods, nestedClasses, className, "class");
    }
    // In implicit classes, all methods are implicitly static (JEP 463)
    for (const m of methods) {
      m.isStatic = true;
    }
    // Fields are also implicitly static
    for (const f of fields) {
      f.isStatic = true;
    }
    const implicit: ClassDecl = {
      name: className,
      kind: "class",
      superClass: "java/lang/Object",
      interfaces: [],
      fields,
      methods,
      nestedClasses,
      importMap,
      packageImports,
      staticWildcardImports,
      isImplicit: true,
    };
    return [...siblings, implicit];
  }

  function parseOneClass(): ClassDecl {
    return withTypeVarScope(parseOneClassInScope);
  }

  function parseOneClassInScope(): ClassDecl {
    // Collect modifiers before class/record
    let isFinal = false;
    let isAbstract = false;
    let isSealed = false;
    let isNonSealed = false;
    while (true) {
      if (at(TokenKind.KwPublic)) { advance(); continue; }
      if (at(TokenKind.KwAbstract)) { advance(); isAbstract = true; continue; }
      if (at(TokenKind.KwFinal)) { advance(); isFinal = true; continue; }
      if (at(TokenKind.KwSealed)) { advance(); isSealed = true; continue; }
      if (at(TokenKind.KwNonSealed)) { advance(); isNonSealed = true; continue; }
      break;
    }

    // Validate modifier combinations
    if (isAbstract && isFinal) throw new Error("'abstract' and 'final' cannot be combined");
    if (isSealed && isFinal) throw new Error("'sealed' and 'final' cannot be combined");
    if (isSealed && isNonSealed) throw new Error("'sealed' and 'non-sealed' cannot be combined");

    if (at(TokenKind.At) && tokens[pos + 1]?.kind === TokenKind.KwInterface) {
      return parseAnnotationDecl();
    }

    if (at(TokenKind.KwInterface)) {
      if (isFinal) throw new Error("'final' is not allowed on interface declarations");
      return parseInterfaceDecl(isAbstract, isSealed, isNonSealed);
    }

    if (at(TokenKind.KwEnum)) {
      return parseEnumDecl();
    }

    // record Foo(TypeA a, TypeB b) { ... }
    if (at(TokenKind.KwRecord)) {
      if (isAbstract) throw new Error("'abstract' is not allowed on record declarations");
      if (isSealed) throw new Error("'sealed' is not allowed on record declarations");
      if (isNonSealed) throw new Error("'non-sealed' is not allowed on record declarations");
      advance(); // consume 'record'
      const recordName = expect(TokenKind.Ident).value;
      const recordTypeParams = parseTypeParams();
      // Parse record components: (TypeA a, TypeB b, ...)
      expect(TokenKind.LParen);
      const components: ParamDecl[] = [];
      if (!at(TokenKind.RParen)) {
        do {
          const cType = parseType();
          const cName = expect(TokenKind.Ident).value;
          components.push({ name: cName, type: cType });
        } while (match(TokenKind.Comma));
      }
      expect(TokenKind.RParen);
      // Skip implements clause if present
      const recordInterfaceTypes = match(TokenKind.KwImplements) ? parseClassTypeList() : [];
      const interfaces = recordInterfaceTypes.map(t => t.className);
      expect(TokenKind.LBrace);
      const recordFields: FieldDecl[] = [];
      const recordMethods: MethodDecl[] = [];
      const recordNestedClasses: ClassDecl[] = [];
      // Parse any explicitly declared methods inside the record body
      while (!at(TokenKind.RBrace) && !at(TokenKind.EOF)) {
        parseMember(recordFields, recordMethods, recordNestedClasses, recordName, "record");
      }
      expect(TokenKind.RBrace);

      // Fill in params for compact canonical constructors
      const compactInits = recordMethods.filter(m => m.isCompactConstructor);
      if (compactInits.length > 1) {
        throw new Error("A record can have at most one compact canonical constructor");
      }
      for (const m of compactInits) {
        m.params = [...components];
      }
      // Reject duplicate: both a compact canonical constructor and an explicit canonical constructor
      // with the same canonical signature (same parameter types as the record components).
      if (compactInits.length > 0) {
        const typeKey = (t: Type): string => typeof t === "string" ? t : "className" in t ? t.className : `[${typeKey(t.array)}`;
        const canonicalSig = components.map(c => typeKey(c.type)).join(",");
        const hasExplicitCanonical = recordMethods.some(
          m => !m.isCompactConstructor
            && m.name === "<init>"
            && m.params.length === components.length
            && m.params.map(p => typeKey(p.type)).join(",") === canonicalSig,
        );
        if (hasExplicitCanonical) {
          throw new Error("A record cannot have both a compact canonical constructor and an explicit canonical constructor");
        }
      }

      // Generate fields from components
      for (const c of components) {
        recordFields.push({ name: c.name, type: c.type, isStatic: false, isPrivate: true, isFinal: true });
      }

      // Generate canonical constructor if not already declared
      const hasInit = recordMethods.some(m => m.name === "<init>");
      if (!hasInit) {
        const initBody: Stmt[] = components.map(c => ({
          kind: "assign" as const,
          target: { kind: "fieldAccess" as const, object: { kind: "this" as const }, field: c.name },
          value: { kind: "ident" as const, name: c.name },
        }));
        recordMethods.push({
          name: "<init>",
          returnType: "void",
          params: components,
          body: initBody,
          isStatic: false,
        });
      }

      // Generate accessor methods for each component if not already declared
      for (const c of components) {
        const alreadyDeclared = recordMethods.some(m => m.name === c.name && m.params.length === 0);
        if (!alreadyDeclared) {
          recordMethods.push({
            name: c.name,
            returnType: c.type,
            params: [],
            body: [{ kind: "return" as const, value: { kind: "fieldAccess" as const, object: { kind: "this" as const }, field: c.name } }],
            isStatic: false,
          });
        }
      }
      // Basic Object method synthesis for records when not declared explicitly.
      // Full JLS semantics require component-wise implementations.
      if (!recordMethods.some(m => m.name === "equals" && m.params.length === 1)) {
        recordMethods.push({
          name: "equals",
          returnType: "boolean",
          params: [{ name: "other", type: { className: "java/lang/Object" } }],
          body: [{
            kind: "return",
            value: {
              kind: "binary",
              op: "==",
              left: { kind: "this" },
              right: { kind: "ident", name: "other" },
            },
          }],
          isStatic: false,
        });
      }
      if (!recordMethods.some(m => m.name === "hashCode" && m.params.length === 0)) {
        recordMethods.push({
          name: "hashCode",
          returnType: "int",
          params: [],
          body: [{ kind: "return", value: { kind: "intLit", value: 0 } }],
          isStatic: false,
        });
      }
      if (!recordMethods.some(m => m.name === "toString" && m.params.length === 0)) {
        // Build "RecordName[f1=<v1>, f2=<v2>]" via string concatenation AST.
        let toStringExpr: Expr = { kind: "stringLit", value: `${recordName}[` };
        for (let ci = 0; ci < components.length; ci++) {
          const c = components[ci];
          const prefix = ci === 0 ? `${c.name}=` : `, ${c.name}=`;
          toStringExpr = {
            kind: "binary", op: "+",
            left: toStringExpr,
            right: { kind: "stringLit", value: prefix },
          };
          toStringExpr = {
            kind: "binary", op: "+",
            left: toStringExpr,
            right: { kind: "fieldAccess", object: { kind: "this" }, field: c.name },
          };
        }
        toStringExpr = {
          kind: "binary", op: "+",
          left: toStringExpr,
          right: { kind: "stringLit", value: "]" },
        };
        recordMethods.push({
          name: "toString",
          returnType: "String",
          params: [],
          body: [{ kind: "return", value: toStringExpr }],
          isStatic: false,
        });
      }

      return {
        name: recordName,
        kind: "class",
        superClass: "java/lang/Record",
        interfaces,
        ...genericHeader(recordTypeParams, undefined, recordInterfaceTypes),
        isRecord: true,
        recordComponents: components,
        fields: recordFields,
        methods: recordMethods,
        nestedClasses: recordNestedClasses,
        importMap,
        packageImports,
        staticWildcardImports,
      };
    }

    expect(TokenKind.KwClass);
    const className = expect(TokenKind.Ident).value;
    const typeParams = parseTypeParams();

    const superType = match(TokenKind.KwExtends) ? parseClassType() : undefined;
    const superClass = superType?.className ?? "java/lang/Object";
    const interfaceTypes = match(TokenKind.KwImplements) ? parseClassTypeList() : [];
    const interfaces = interfaceTypes.map(t => t.className);
    let permittedSubclasses: string[] | undefined;
    if (match(TokenKind.KwPermits)) {
      if (!isSealed) throw new Error("'permits' clause requires 'sealed' modifier");
      permittedSubclasses = parseTypeNameList();
    }
    if (isSealed && !permittedSubclasses) {
      throw new Error("sealed class must have a 'permits' clause");
    }

    expect(TokenKind.LBrace);

    const fields: FieldDecl[] = [];
    const methods: MethodDecl[] = [];
    const nestedClasses: ClassDecl[] = [];

    while (!at(TokenKind.RBrace) && !at(TokenKind.EOF)) {
      parseMember(fields, methods, nestedClasses, className, "class");
    }
    expect(TokenKind.RBrace);

    return {
      name: className,
      kind: "class",
      superClass,
      interfaces,
      ...genericHeader(typeParams, superType, interfaceTypes),
      isRecord: false,
      recordComponents: [],
      isFinal: isFinal || undefined,
      isAbstract: isAbstract || undefined,
      isSealed: isSealed || undefined,
      isNonSealed: isNonSealed || undefined,
      permittedSubclasses,
      fields,
      methods,
      nestedClasses,
      importMap,
      packageImports,
      staticWildcardImports,
    };
  }

  function parseInterfaceDecl(
    isAbstract = false,
    isSealed = false,
    isNonSealed = false,
  ): ClassDecl {
    expect(TokenKind.KwInterface);
    const name = expect(TokenKind.Ident).value;
    const typeParams = parseTypeParams();
    const interfaceTypes = match(TokenKind.KwExtends) ? parseClassTypeList() : [];
    const interfaces = interfaceTypes.map(t => t.className);
    let permittedSubclasses: string[] | undefined;
    if (match(TokenKind.KwPermits)) {
      if (!isSealed) throw new Error("'permits' clause requires 'sealed' modifier");
      permittedSubclasses = parseTypeNameList();
    }
    if (isSealed && !permittedSubclasses) {
      throw new Error("sealed interface must have a 'permits' clause");
    }
    expect(TokenKind.LBrace);
    const fields: FieldDecl[] = [];
    const methods: MethodDecl[] = [];
    const nestedClasses: ClassDecl[] = [];
    while (!at(TokenKind.RBrace) && !at(TokenKind.EOF)) {
      parseMember(fields, methods, nestedClasses, name, "interface");
    }
    expect(TokenKind.RBrace);
    return {
      name,
      kind: "interface",
      superClass: "java/lang/Object",
      interfaces,
      ...genericHeader(typeParams, undefined, interfaceTypes),
      isSealed: isSealed || undefined,
      isNonSealed: isNonSealed || undefined,
      permittedSubclasses,
      fields,
      methods,
      nestedClasses,
      importMap,
      packageImports,
      staticWildcardImports,
    };
  }

  function parseAnnotationDecl(): ClassDecl {
    expect(TokenKind.At);
    expect(TokenKind.KwInterface);
    const name = expect(TokenKind.Ident).value;
    expect(TokenKind.LBrace);
    const fields: FieldDecl[] = [];
    const methods: MethodDecl[] = [];
    const nestedClasses: ClassDecl[] = [];
    while (!at(TokenKind.RBrace) && !at(TokenKind.EOF)) {
      parseMember(fields, methods, nestedClasses, name, "annotation");
    }
    expect(TokenKind.RBrace);
    return {
      name,
      kind: "annotation",
      superClass: "java/lang/Object",
      interfaces: ["java/lang/annotation/Annotation"],
      fields,
      methods,
      nestedClasses,
      importMap,
      packageImports,
      staticWildcardImports,
    };
  }

  function parseEnumDecl(): ClassDecl {
    expect(TokenKind.KwEnum);
    const name = expect(TokenKind.Ident).value;
    const interfaceTypes = match(TokenKind.KwImplements) ? parseClassTypeList() : [];
    const interfaces = interfaceTypes.map(t => t.className);
    expect(TokenKind.LBrace);
    const fields: FieldDecl[] = [];
    const methods: MethodDecl[] = [];
    const nestedClasses: ClassDecl[] = [];

    while (!at(TokenKind.RBrace) && !at(TokenKind.Semi) && !at(TokenKind.EOF)) {
      const constName = expect(TokenKind.Ident).value;
      const args: Expr[] = [];
      if (match(TokenKind.LParen)) {
        if (!at(TokenKind.RParen)) {
          do { args.push(parseExpr()); } while (match(TokenKind.Comma));
        }
        expect(TokenKind.RParen);
      }
      if (match(TokenKind.LBrace)) {
        let depth = 1;
        while (depth > 0 && !at(TokenKind.EOF)) {
          if (match(TokenKind.LBrace)) depth++;
          else if (match(TokenKind.RBrace)) depth--;
          else advance();
        }
      }
      fields.push({
        name: constName,
        type: { className: name },
        isStatic: true,
        isFinal: true,
        isEnumConstant: true,
        initializer: { kind: "newExpr", className: name, args },
      });
      if (!match(TokenKind.Comma)) break;
      if (at(TokenKind.Semi) || at(TokenKind.RBrace) || at(TokenKind.EOF)) break;
    }

    if (match(TokenKind.Semi)) {
      while (!at(TokenKind.RBrace) && !at(TokenKind.EOF)) {
        parseMember(fields, methods, nestedClasses, name, "enum");
      }
    }

    expect(TokenKind.RBrace);
    return {
      name,
      kind: "enum",
      superClass: "java/lang/Enum",
      interfaces,
      isRecord: false,
      recordComponents: [],
      fields,
      methods,
      nestedClasses,
      importMap,
      packageImports,
      staticWildcardImports,
    };
  }

  function parseResolvedTypeName(): string {
    return parseClassType().className;
  }

  function parseTypeNameList(): string[] {
    return parseClassTypeList().map(t => t.className);
  }

  function parseClassTypeList(): ClassType[] {
    const out = [parseClassType()];
    while (match(TokenKind.Comma)) out.push(parseClassType());
    return out;
  }

  /** Generic parts of a class header that `ClassDecl` keeps beside the erased names. */
  function genericHeader(
    typeParams: TypeParam[] | undefined,
    superType: ClassType | undefined,
    interfaceTypes: ClassType[],
  ): Partial<ClassDecl> {
    const generic = (t: ClassType) => !!t.typeArgs;
    return {
      ...(typeParams ? { typeParams } : {}),
      ...(superType && generic(superType) ? { superType } : {}),
      ...(interfaceTypes.some(generic) ? { interfaceTypes } : {}),
    };
  }

  function parseMember(
    fields: FieldDecl[],
    methods: MethodDecl[],
    nestedClasses: ClassDecl[],
    ownerName: string,
    ownerKind: "class" | "record" | "interface" | "annotation" | "enum",
  ): void {
    withTypeVarScope(() => parseMemberInScope(fields, methods, nestedClasses, ownerName, ownerKind));
  }

  function parseMemberInScope(
    fields: FieldDecl[],
    methods: MethodDecl[],
    nestedClasses: ClassDecl[],
    ownerName: string,
    ownerKind: "class" | "record" | "interface" | "annotation" | "enum",
  ): void {
    let isStatic = false;
    const inInterfaceLikeOwner = ownerKind === "interface" || ownerKind === "annotation";
    let isAbstract = inInterfaceLikeOwner; // implicit for methods in interfaces
    let explicitAbstract = false; // tracks whether 'abstract' keyword was actually written
    let isPublic = false;
    let isPrivate = false;
    let isProtected = false;
    let isFinal = false;
    let isVolatile = false;
    let isTransient = false;
    let isSynchronized = false;
    let isSealed = false;
    let isNonSealed = false;

    // Consume modifiers
    while (true) {
      if (at(TokenKind.KwPublic)) { advance(); isPublic = true; continue; }
      if (at(TokenKind.KwProtected)) { advance(); isProtected = true; continue; }
      if (at(TokenKind.KwPrivate)) { advance(); isPrivate = true; continue; }
      if (at(TokenKind.KwStatic)) { advance(); isStatic = true; continue; }
      if (at(TokenKind.KwAbstract)) { advance(); isAbstract = true; explicitAbstract = true; continue; }
      if (at(TokenKind.KwFinal)) { advance(); isFinal = true; continue; }
      if (at(TokenKind.KwVolatile)) { advance(); isVolatile = true; continue; }
      if (at(TokenKind.KwTransient)) { advance(); isTransient = true; continue; }
      if (at(TokenKind.KwDefault)) { advance(); continue; }
      if (at(TokenKind.KwSealed)) { advance(); isSealed = true; continue; }
      if (at(TokenKind.KwNonSealed)) { advance(); isNonSealed = true; continue; }
      if (at(TokenKind.KwSynchronized)) {
        if (ownerKind === "interface" || ownerKind === "annotation") {
          throw new Error("'synchronized' is not allowed on interface or annotation members");
        }
        advance(); isSynchronized = true; continue;
      }
      break;
    }

    // Validate modifier combinations
    if (explicitAbstract && isFinal) throw new Error("'abstract' and 'final' cannot be combined");
    if (isSealed && isFinal) throw new Error("'sealed' and 'final' cannot be combined");
    if (isSealed && isNonSealed) throw new Error("'sealed' and 'non-sealed' cannot be combined");
    const accessCount = (isPublic ? 1 : 0) + (isProtected ? 1 : 0) + (isPrivate ? 1 : 0);
    if (accessCount > 1) throw new Error("only one of 'public', 'protected', or 'private' is allowed");

    // sealed/non-sealed only valid on type declarations
    const isTypeDecl = at(TokenKind.KwClass) || at(TokenKind.KwInterface);
    if ((isSealed || isNonSealed) && !isTypeDecl) {
      throw new Error("'sealed' and 'non-sealed' can only be applied to class or interface declarations");
    }
    // volatile/transient only valid on fields, not on type declarations
    if ((isVolatile || isTransient) && isTypeDecl) {
      throw new Error("'volatile' and 'transient' are not allowed on class or interface declarations");
    }
    // interface/annotation members: reject protected and final (except on nested types which have their own rules)
    if (inInterfaceLikeOwner && !isTypeDecl) {
      if (isProtected) throw new Error("'protected' is not allowed on interface members");
      if (isFinal) throw new Error("'final' is not allowed on interface members");
    }

    // Nested type declaration: class/interface Inner { ... }
    // Nested interfaces are implicitly static in Java.
    if (at(TokenKind.KwClass) || at(TokenKind.KwInterface)) {
      const isNestedInterface = at(TokenKind.KwInterface);
      if (!isNestedInterface && !isStatic) {
        // Keep existing scope narrow for now: only static nested classes are supported.
        // (Nested interfaces are always static and allowed.)
        // Fall through to normal member parsing.
      } else {
        advance(); // consume 'class' or 'interface'
        const nestedName = expect(TokenKind.Ident).value;
        const nestedKind: "class" | "interface" = isNestedInterface ? "interface" : "class";
        const mangledName = ownerName + "$" + nestedName;
        // A static member type does not see the enclosing class's type variables (JLS 8.1.3).
        typeVarScopes.push(new Map());
        const nestedTypeParams = parseTypeParams();
        let nestedSuperType: ClassType | undefined;
        const nestedInterfaceTypes: ClassType[] = [];
        if (match(TokenKind.KwExtends)) {
          if (nestedKind === "class") nestedSuperType = parseClassType();
          else nestedInterfaceTypes.push(...parseClassTypeList());
        }
        if (nestedKind === "class" && match(TokenKind.KwImplements)) {
          nestedInterfaceTypes.push(...parseClassTypeList());
        }
        const nestedSuper = nestedSuperType?.className ?? "java/lang/Object";
        const nestedInterfaces = nestedInterfaceTypes.map(t => t.className);
        let nestedPermitted: string[] | undefined;
        if (match(TokenKind.KwPermits)) {
          if (!isSealed) throw new Error("'permits' clause requires 'sealed' modifier");
          nestedPermitted = parseTypeNameList();
        }
        if (isSealed && !nestedPermitted) {
          throw new Error("sealed type must have a 'permits' clause");
        }
        expect(TokenKind.LBrace);
        const nf: FieldDecl[] = [];
        const nm: MethodDecl[] = [];
        const nnc: ClassDecl[] = [];
        while (!at(TokenKind.RBrace) && !at(TokenKind.EOF)) {
          parseMember(nf, nm, nnc, mangledName, nestedKind);
        }
        expect(TokenKind.RBrace);
        // Register simple name so outer class can refer to "Inner" as "Outer$Inner"
        importMap.set(nestedName, mangledName);
        nestedClasses.push({
          name: mangledName,
          kind: nestedKind,
          superClass: nestedSuper,
          interfaces: nestedInterfaces,
          ...genericHeader(nestedTypeParams, nestedSuperType, nestedInterfaceTypes),
          isRecord: false,
          recordComponents: [],
          isFinal: isFinal || undefined,
          isAbstract: explicitAbstract || undefined,
          isSealed: isSealed || undefined,
          isNonSealed: isNonSealed || undefined,
          permittedSubclasses: nestedPermitted,
          fields: nf,
          methods: nm,
          nestedClasses: nnc,
          importMap,
          packageImports,
          staticWildcardImports,
        });
        return;
      }
    }

    // Constructor: modifiers followed by ClassName(...)
    // Detected by lookahead: current token is Ident and next is '('
    // For nested classes, match either the mangled name (Outer$Inner) or the simple name (Inner).
    const simpleOwnerName = ownerName.includes("$") ? ownerName.slice(ownerName.lastIndexOf("$") + 1) : ownerName;
    const typeParams = parseTypeParams();
    const generic = typeParams ? { typeParams } : {};
    // Compact canonical constructor: ClassName [throws E] { ... } (record only, no parameter list)
    // Lookahead: Ident followed by '{' or 'throws'
    if (ownerKind === "record"
        && at(TokenKind.Ident)
        && (tokens[pos + 1]?.kind === TokenKind.LBrace || tokens[pos + 1]?.kind === TokenKind.KwThrows)
        && (peek().value === ownerName || peek().value === simpleOwnerName)) {
      if (isSynchronized) throw new Error("'synchronized' is not allowed on constructors");
      if (isFinal) throw new Error("'final' is not allowed on constructors");
      if (explicitAbstract) throw new Error("'abstract' is not allowed on constructors");
      advance(); // consume constructor name
      const throwsTypes = parseOptionalThrowsClause();
      expect(TokenKind.LBrace);
      const body = parseBlock();
      expect(TokenKind.RBrace);
      // Full recursive check: compact canonical constructors must not contain return or super() calls
      const hasForbiddenStmt = (stmts: Stmt[]): boolean => stmts.some(s => {
        if (s.kind === "return") return true;
        if (s.kind === "exprStmt" && s.expr.kind === "superCall") return true;
        if (s.kind === "block") return hasForbiddenStmt(s.stmts);
        if (s.kind === "if") return hasForbiddenStmt(s.then) || hasForbiddenStmt(s.else_ ?? []);
        if (s.kind === "while" || s.kind === "doWhile" || s.kind === "synchronized") return hasForbiddenStmt(s.body);
        if (s.kind === "for") return hasForbiddenStmt(s.body);
        if (s.kind === "forEach") return hasForbiddenStmt(s.body);
        if (s.kind === "labeled") return hasForbiddenStmt([s.stmt]);
        if (s.kind === "tryCatch") return hasForbiddenStmt(s.tryBody) || s.catches.some(c => hasForbiddenStmt(c.body)) || hasForbiddenStmt(s.finallyBody ?? []);
        if (s.kind === "switch") return s.cases.some(c => hasForbiddenStmt(c.stmts ?? []));
        return false;
      });
      if (hasForbiddenStmt(body)) throw new Error("compact canonical constructor must not contain a return statement or explicit constructor invocation");
      methods.push({ name: "<init>", returnType: "void", params: [], body, isStatic: false, isCompactConstructor: true, isPrivate: isPrivate || undefined, isProtected: isProtected || undefined, throwsTypes: throwsTypes.length > 0 ? throwsTypes : undefined });
      return;
    }
    if ((ownerKind === "class" || ownerKind === "record" || ownerKind === "enum")
        && at(TokenKind.Ident)
        && tokens[pos + 1]?.kind === TokenKind.LParen
        && (peek().value === ownerName || peek().value === simpleOwnerName)) {
      if (isSynchronized) throw new Error("'synchronized' is not allowed on constructors");
      if (isFinal) throw new Error("'final' is not allowed on constructors");
      if (explicitAbstract) throw new Error("'abstract' is not allowed on constructors");
      advance(); // constructor name
      expect(TokenKind.LParen);
      const params: ParamDecl[] = [];
      if (!at(TokenKind.RParen)) {
        do {
          const pType = parseType();
          const pName = expect(TokenKind.Ident).value;
          params.push({ name: pName, type: pType });
        } while (match(TokenKind.Comma));
      }
      expect(TokenKind.RParen);
      const throwsTypes = parseOptionalThrowsClause();
      if (match(TokenKind.Semi)) throw new Error("constructor declaration cannot end with ';'");
      expect(TokenKind.LBrace);
      const body = parseBlock();
      expect(TokenKind.RBrace);
      methods.push({ name: "<init>", ...generic, returnType: "void", params, body, isStatic: false, isPrivate: isPrivate || undefined, isProtected: isProtected || undefined, throwsTypes });
      return;
    }

    const retType = parseType();
    const name = expect(TokenKind.Ident).value;

    if (at(TokenKind.LParen)) {
      // Method — validate field-only modifiers are not present
      if (isVolatile) throw new Error("'volatile' is not allowed on methods");
      if (isTransient) throw new Error("'transient' is not allowed on methods");
      expect(TokenKind.LParen);
      const params: ParamDecl[] = [];
      if (!at(TokenKind.RParen)) {
        do {
          const pType = parseType();
          const pName = expect(TokenKind.Ident).value;
          params.push({ name: pName, type: pType });
        } while (match(TokenKind.Comma));
      }
      expect(TokenKind.RParen);
      const throwsTypes = parseOptionalThrowsClause();
      if (ownerKind === "annotation" && at(TokenKind.KwDefault)) {
        advance(); // default
        parseExpr(); // ignore default value for now
        expect(TokenKind.Semi);
        methods.push({ name, ...generic, returnType: retType, params, body: [], isStatic, isPrivate: isPrivate || undefined, isProtected: isProtected || undefined, isFinal: isFinal || undefined, isAbstract: true, isSynchronized, throwsTypes });
        return;
      }
      if (match(TokenKind.Semi)) {
        if (!inInterfaceLikeOwner && !isAbstract) {
          throw new Error("Method declarations in classes, enums, and records must have a body unless declared abstract.");
        }
        // private interface methods must have a body (final already rejected above for interface members)
        if (inInterfaceLikeOwner && isPrivate) {
          throw new Error("private interface methods must have a body");
        }
        methods.push({ name, ...generic, returnType: retType, params, body: [], isStatic, isPrivate: isPrivate || undefined, isProtected: isProtected || undefined, isFinal: isFinal || undefined, isAbstract: inInterfaceLikeOwner || isAbstract, isSynchronized, throwsTypes });
      } else {
        expect(TokenKind.LBrace);
        const body = parseBlock();
        expect(TokenKind.RBrace);
        methods.push({ name, ...generic, returnType: retType, params, body, isStatic, isPrivate: isPrivate || undefined, isProtected: isProtected || undefined, isFinal: isFinal || undefined, isAbstract: false, isSynchronized, throwsTypes });
      }
    } else {
      // Field
      let init: Expr | undefined;
      if (match(TokenKind.Assign)) {
        init = parseVariableInitializer(retType);
      }
      expect(TokenKind.Semi);
      const inRecord = ownerKind === "record";
      fields.push({
        name,
        type: retType,
        isStatic: inInterfaceLikeOwner || isStatic,
        initializer: init,
        isPrivate: inInterfaceLikeOwner ? false : inRecord && !isStatic ? true : isPrivate,
        isProtected: isProtected || undefined,
        isFinal: inRecord && !isStatic ? true : inInterfaceLikeOwner ? true : isFinal || undefined,
        isVolatile: isVolatile || undefined,
        isTransient: isTransient || undefined,
      });
    }
  }

  // Parse method/constructor throws clause and return resolved type names.
  function parseOptionalThrowsClause(): string[] {
    if (!match(TokenKind.KwThrows)) return [];
    const out = [parseResolvedTypeName()];
    while (match(TokenKind.Comma)) {
      out.push(parseResolvedTypeName());
    }
    return out;
  }

  function parseType(): Type {
    let base = parseNonArrayType();
    // Array suffixes: Type[] or Type[][]
    while (at(TokenKind.LBracket) && tokens[pos + 1]?.kind === TokenKind.RBracket) {
      advance(); advance();
      base = { array: base };
    }
    return base;
  }

  function parseNonArrayType(): Type {
    let base: Type;
    if (match(TokenKind.KwInt)) base = "int";
    else if (match(TokenKind.KwLong)) base = "long";
    else if (match(TokenKind.KwShort)) base = "short";
    else if (match(TokenKind.KwByte)) base = "byte";
    else if (match(TokenKind.KwChar)) base = "char";
    else if (match(TokenKind.KwFloat)) base = "float";
    else if (match(TokenKind.KwDouble)) base = "double";
    else if (match(TokenKind.KwBoolean)) base = "boolean";
    else if (match(TokenKind.KwVoid)) base = "void";
    else if (match(TokenKind.KwString)) base = "String";
    else if (match(TokenKind.KwVar)) throw new Error(`'var' is only allowed for local variables with initializer`);
    else {
      base = parseClassType();
    }
    if (typeArgDepth === 0 && isCloseAngle()) {
      const t = peek();
      throw new Error(`Unmatched '>' in generic type at line ${t.line}:${t.col}`);
    }
    return base;
  }

  function parseVariableInitializer(type: Type | undefined): Expr {
    if (!at(TokenKind.LBrace)) return parseExpr();
    if (type === undefined) {
      const t = peek();
      throw new Error(`Array initializer needs an explicit target type at line ${t.line}:${t.col}`);
    }
    return parseArrayInitializer(type);
  }

  function parseArrayInitializer(arrayType: Type): Expr {
    const open = expect(TokenKind.LBrace);
    if (typeof arrayType !== "object" || !("array" in arrayType)) {
      throw new Error(`Array initializer for non-array type at line ${open.line}:${open.col}`);
    }
    const elements: Expr[] = [];
    while (!at(TokenKind.RBrace)) {
      elements.push(at(TokenKind.LBrace) ? parseArrayInitializer(arrayType.array) : parseExpr());
      if (!match(TokenKind.Comma)) break;
    }
    expect(TokenKind.RBrace);
    return { kind: "arrayInit", type: arrayType, elements };
  }

  function parseArrayCreation(elemType: Type): Expr {
    const dims: Expr[] = [];
    while (at(TokenKind.LBracket) && tokens[pos + 1]?.kind !== TokenKind.RBracket) {
      advance();
      dims.push(parseExpr());
      expect(TokenKind.RBracket);
    }
    let type: Type = elemType;
    for (let i = 0; i < dims.length; i++) type = { array: type };
    while (at(TokenKind.LBracket) && tokens[pos + 1]?.kind === TokenKind.RBracket) {
      advance(); advance();
      type = { array: type };
    }
    if (dims.length > 0) return { kind: "newArray", type, dims };
    return parseArrayInitializer(type);
  }

  function parseBlock(): Stmt[] {
    const stmts: Stmt[] = [];
    while (!at(TokenKind.RBrace) && !at(TokenKind.EOF)) {
      const s = parseStmt();
      // Flatten multi-decl blocks into the enclosing block
      if (s.kind === "block" && s.stmts.every(ss => ss.kind === "varDecl")) {
        stmts.push(...s.stmts);
      } else {
        stmts.push(s);
      }
    }
    return stmts;
  }

  function parseSwitchLabel(): SwitchLabel {
    function parsePatternBindVar(): string {
      if (match(TokenKind.KwVar)) return expect(TokenKind.Ident).value;
      if ((at(TokenKind.KwInt) || at(TokenKind.KwLong) || at(TokenKind.KwBoolean) || at(TokenKind.KwString) || at(TokenKind.Ident))
          && tokens[pos + 1]?.kind === TokenKind.Ident) {
        advance(); // explicit component type
      }
      return expect(TokenKind.Ident).value;
    }
    function parseRecordPatternBindVars(): string[] {
      const bindVars: string[] = [];
      expect(TokenKind.LParen);
      if (!at(TokenKind.RParen)) {
        do { bindVars.push(parsePatternBindVar()); } while (match(TokenKind.Comma));
      }
      expect(TokenKind.RParen);
      return bindVars;
    }
    if (match(TokenKind.LParen)) {
      const nested = parseSwitchLabel();
      if (nested.kind !== "typePattern") {
        if (nested.kind !== "recordPattern") {
          throw new Error("parenthesized switch label currently supports only type/record patterns");
        }
      }
      expect(TokenKind.RParen);
      return nested;
    }
    if (at(TokenKind.NullLiteral)) {
      advance();
      return { kind: "null" };
    }
    if (at(TokenKind.BoolLiteral)) {
      return { kind: "bool", value: advance().value === "true" };
    }
    if (at(TokenKind.IntLiteral)) {
      return { kind: "int", value: parseIntLiteral(advance().value) };
    }
    if (at(TokenKind.StringLiteral)) {
      return { kind: "string", value: advance().value };
    }
    if (at(TokenKind.Ident)) {
      const typeName = parseQualifiedName();
      if (at(TokenKind.LParen)) {
        return { kind: "recordPattern", typeName, bindVars: parseRecordPatternBindVars() };
      }
      const bindVar = expect(TokenKind.Ident).value;
      return { kind: "typePattern", typeName, bindVar };
    }
    if (at(TokenKind.KwString)) {
      advance();
      const bindVar = expect(TokenKind.Ident).value;
      return { kind: "typePattern", typeName: "java/lang/String", bindVar };
    }
    throw new Error(`Unsupported switch label at line ${peek().line}:${peek().col}`);
  }

  function parseSwitchCases(isExpr: boolean): SwitchCase[] {
    const cases: SwitchCase[] = [];
    expect(TokenKind.LBrace);
    while (!at(TokenKind.RBrace) && !at(TokenKind.EOF)) {
      const labels: SwitchLabel[] = [];
      if (match(TokenKind.KwDefault)) {
        labels.push({ kind: "default" });
      } else {
        expect(TokenKind.KwCase);
        labels.push(parseSwitchLabel());
        while (match(TokenKind.Comma)) labels.push(parseSwitchLabel());
      }
      let guard: Expr | undefined;
      if (match(TokenKind.KwWhen)) {
        guard = parseExpr();
      }
      // Colon syntax: "case X:" — collect statements until next case/default/}
      if (at(TokenKind.Colon)) {
        advance(); // consume ':'
        const stmts: Stmt[] = [];
        while (!at(TokenKind.RBrace) && !at(TokenKind.KwCase) && !at(TokenKind.KwDefault) && !at(TokenKind.EOF)) {
          stmts.push(parseStmt());
        }
        cases.push({ labels, guard, stmts });
        continue;
      }
      // Arrow syntax: "case X ->"
      expect(TokenKind.Arrow);
      if (isExpr) {
        if (at(TokenKind.LBrace)) {
          expect(TokenKind.LBrace);
          const stmts: Stmt[] = [];
          while (!at(TokenKind.RBrace) && !at(TokenKind.EOF)) stmts.push(parseStmt());
          expect(TokenKind.RBrace);
          cases.push({ labels, guard, stmts });
        } else {
          const expr = parseExpr();
          expect(TokenKind.Semi);
          cases.push({ labels, guard, expr });
        }
      } else {
        if (at(TokenKind.LBrace)) {
          expect(TokenKind.LBrace);
          const stmts: Stmt[] = [];
          while (!at(TokenKind.RBrace) && !at(TokenKind.EOF)) stmts.push(parseStmt());
          expect(TokenKind.RBrace);
          cases.push({ labels, guard, stmts });
        } else {
          const stmt = parseStmt();
          cases.push({ labels, guard, stmts: [stmt] });
        }
      }
    }
    expect(TokenKind.RBrace);
    validateSwitchCases(cases, isExpr);
    return cases;
  }

  function validateSwitchCases(cases: SwitchCase[], isExpr: boolean): void {
    let defaultCount = 0;
    let nullCount = 0;
    let seenDefaultNoGuard = false;
    const seenConstLabels = new Set<string>();
    const seenUnguardedTypePatterns = new Set<string>();
    for (const c of cases) {
      let caseHasDefaultNoGuard = false;
      for (const l of c.labels) {
        if (l.kind === "default") {
          defaultCount++;
          if (defaultCount > 1) throw new Error("switch cannot have more than one default label");
        }
        if (l.kind === "null") {
          nullCount++;
          if (nullCount > 1) throw new Error("switch cannot have more than one null label");
        }
        if (l.kind === "default" && !c.guard) caseHasDefaultNoGuard = true;
        if (l.kind === "int") {
          const key = `int:${l.value}`;
          if (seenConstLabels.has(key)) throw new Error(`duplicate switch label: ${l.value}`);
          seenConstLabels.add(key);
        }
        if (l.kind === "bool") {
          const key = `bool:${l.value ? 1 : 0}`;
          if (seenConstLabels.has(key)) throw new Error(`duplicate switch label: ${l.value}`);
          seenConstLabels.add(key);
        }
        if (l.kind === "string") {
          const key = `str:${l.value}`;
          if (seenConstLabels.has(key)) throw new Error(`duplicate switch label: "${l.value}"`);
          seenConstLabels.add(key);
        }
        if (l.kind === "null") {
          const key = "null";
          if (seenConstLabels.has(key)) throw new Error("duplicate switch label: null");
          seenConstLabels.add(key);
        }
        if ((l.kind === "typePattern" || l.kind === "recordPattern") && seenUnguardedTypePatterns.has(l.typeName) && !c.guard) {
          throw new Error(`dominated switch label pattern: ${l.typeName}`);
        }
      }
      if (c.guard) {
        if (c.labels.length !== 1 || (c.labels[0].kind !== "typePattern" && c.labels[0].kind !== "recordPattern")) {
          throw new Error("switch guard 'when' is only supported with a single type pattern label");
        }
      }
      const unguardedPattern = c.labels.find(l => l.kind === "typePattern" || l.kind === "recordPattern");
      if (unguardedPattern && !c.guard) {
        seenUnguardedTypePatterns.add(unguardedPattern.typeName);
      }
      if (isExpr && !c.expr && !(c.stmts && c.stmts.some(s => s.kind === "yield"))) {
        throw new Error("switch expression case must provide value expression or yield");
      }
      if (seenDefaultNoGuard && !caseHasDefaultNoGuard) {
        throw new Error("switch has unreachable case after unguarded default");
      }
      if (caseHasDefaultNoGuard) seenDefaultNoGuard = true;
    }
  }

  function parseAssignOrCompoundTail(target: Expr): Stmt | null {
    if (match(TokenKind.Assign)) {
      const value = parseExpr();
      return { kind: "assign", target, value };
    }
    function makeCompound(op: string): Stmt {
      const value = parseExpr();
      return { kind: "compoundAssign", target, op, value };
    }
    if (match(TokenKind.PlusAssign)) return makeCompound("+");
    if (match(TokenKind.MinusAssign)) return makeCompound("-");
    if (match(TokenKind.StarAssign)) return makeCompound("*");
    if (match(TokenKind.SlashAssign)) return makeCompound("/");
    if (match(TokenKind.PercentAssign)) return makeCompound("%");
    if (match(TokenKind.AndAssign)) return makeCompound("&");
    if (match(TokenKind.OrAssign)) return makeCompound("|");
    if (match(TokenKind.XorAssign)) return makeCompound("^");
    if (match(TokenKind.ShiftLeftAssign)) return makeCompound("<<");
    if (match(TokenKind.ShiftRightAssign)) return makeCompound(">>");
    if (match(TokenKind.ShiftUnsignedAssign)) return makeCompound(">>>");
    // Backward-compat fallback for older token streams where >>= is split as '>' '>='.
    if (at(TokenKind.Gt) && tokens[pos + 1]?.kind === TokenKind.Ge) {
      advance();
      advance();
      return makeCompound(">>");
    }
    // Backward-compat fallback for older token streams where >>>= is split.
    if (at(TokenKind.Gt) && tokens[pos + 1]?.kind === TokenKind.Gt && tokens[pos + 2]?.kind === TokenKind.Ge) {
      advance();
      advance();
      advance();
      return makeCompound(">>>");
    }
    return null;
  }

  function parseStmt(): Stmt {
    // Block
    if (at(TokenKind.LBrace)) {
      expect(TokenKind.LBrace);
      const stmts = parseBlock();
      expect(TokenKind.RBrace);
      return { kind: "block", stmts };
    }

    // Return
    if (at(TokenKind.KwReturn)) {
      advance();
      if (at(TokenKind.Semi)) { advance(); return { kind: "return" }; }
      const value = parseExpr();
      expect(TokenKind.Semi);
      return { kind: "return", value };
    }

    if (at(TokenKind.KwYield)) {
      advance();
      const value = parseExpr();
      expect(TokenKind.Semi);
      return { kind: "yield", value };
    }

    // If
    if (at(TokenKind.KwIf)) {
      advance();
      expect(TokenKind.LParen);
      const cond = parseExpr();
      expect(TokenKind.RParen);
      let then: Stmt[];
      if (at(TokenKind.LBrace)) {
        expect(TokenKind.LBrace);
        then = parseBlock();
        expect(TokenKind.RBrace);
      } else {
        then = [parseStmt()];
      }
      let else_: Stmt[] | undefined;
      if (match(TokenKind.KwElse)) {
        if (at(TokenKind.LBrace)) {
          expect(TokenKind.LBrace);
          else_ = parseBlock();
          expect(TokenKind.RBrace);
        } else {
          else_ = [parseStmt()];
        }
      }
      return { kind: "if", cond, then, else_ };
    }

    // While
    if (at(TokenKind.KwWhile)) {
      advance();
      expect(TokenKind.LParen);
      const cond = parseExpr();
      expect(TokenKind.RParen);
      let body: Stmt[];
      if (at(TokenKind.LBrace)) {
        expect(TokenKind.LBrace);
        body = parseBlock();
        expect(TokenKind.RBrace);
      } else {
        body = [parseStmt()];
      }
      return { kind: "while", cond, body };
    }

    // Do-While
    if (at(TokenKind.KwDo)) {
      advance();
      let body: Stmt[];
      if (at(TokenKind.LBrace)) {
        expect(TokenKind.LBrace);
        body = parseBlock();
        expect(TokenKind.RBrace);
      } else {
        body = [parseStmt()];
      }
      expect(TokenKind.KwWhile);
      expect(TokenKind.LParen);
      const cond = parseExpr();
      expect(TokenKind.RParen);
      expect(TokenKind.Semi);
      return { kind: "doWhile", cond, body };
    }

    // For (enhanced and classic)
    if (at(TokenKind.KwFor)) {
      advance();
      expect(TokenKind.LParen);
      // Try to detect enhanced for: "Type name : expr"
      if (isEnhancedFor()) {
        const isVar = match(TokenKind.KwVar);
        const varType: Type = isVar ? { className: "java/lang/Object" } : parseType();
        const varName = expect(TokenKind.Ident).value;
        expect(TokenKind.Colon);
        const iterable = parseExpr();
        expect(TokenKind.RParen);
        let body: Stmt[];
        if (at(TokenKind.LBrace)) {
          expect(TokenKind.LBrace);
          body = parseBlock();
          expect(TokenKind.RBrace);
        } else {
          body = [parseStmt()];
        }
        return isVar
          ? { kind: "forEach", varName, varType, iterable, body, isVar }
          : { kind: "forEach", varName, varType, iterable, body };
      }
      let init: Stmt | undefined;
      if (!at(TokenKind.Semi)) init = parseStmtNoSemi();
      expect(TokenKind.Semi);
      let cond: Expr | undefined;
      if (!at(TokenKind.Semi)) cond = parseExpr();
      expect(TokenKind.Semi);
      let update: Stmt | undefined;
      if (!at(TokenKind.RParen)) update = parseStmtNoSemi();
      expect(TokenKind.RParen);
      let body: Stmt[];
      if (at(TokenKind.LBrace)) {
        expect(TokenKind.LBrace);
        body = parseBlock();
        expect(TokenKind.RBrace);
      } else {
        body = [parseStmt()];
      }
      return { kind: "for", init, cond, update, body };
    }

    // Throw
    if (at(TokenKind.KwThrow)) {
      advance();
      const expr = parseExpr();
      expect(TokenKind.Semi);
      return { kind: "throw", expr };
    }

    // Assert
    if (at(TokenKind.KwAssert)) {
      advance();
      const cond = parseExpr();
      let message: Expr | undefined;
      if (match(TokenKind.Colon)) {
        message = parseExpr();
      }
      expect(TokenKind.Semi);
      return { kind: "assert", cond, message };
    }

    // Synchronized
    if (at(TokenKind.KwSynchronized)) {
      advance();
      expect(TokenKind.LParen);
      const monitor = parseExpr();
      expect(TokenKind.RParen);
      expect(TokenKind.LBrace);
      const body = parseBlock();
      expect(TokenKind.RBrace);
      return { kind: "synchronized", monitor, body };
    }

    // Try/Catch/Finally
    if (at(TokenKind.KwTry)) {
      advance();
      const resources: { name: string; type: Type; init: Expr }[] = [];
      if (match(TokenKind.LParen)) {
        if (at(TokenKind.RParen)) {
          throw new Error("try-with-resources requires at least one resource");
        }
        while (!at(TokenKind.RParen) && !at(TokenKind.EOF)) {
          while (at(TokenKind.KwFinal)) advance();
          let resType: Type;
          let resName: string;
          let resInit: Expr;
          if (match(TokenKind.KwVar)) {
            resName = expect(TokenKind.Ident).value;
            expect(TokenKind.Assign);
            resInit = parseExpr();
            resType = inferLocalVarType(resInit);
          } else {
            resType = parseType();
            resName = expect(TokenKind.Ident).value;
            expect(TokenKind.Assign);
            resInit = parseExpr();
          }
          resources.push({ name: resName, type: resType, init: resInit });
          if (match(TokenKind.Semi)) {
            if (at(TokenKind.RParen)) break;
          } else {
            break;
          }
        }
        expect(TokenKind.RParen);
      }
      expect(TokenKind.LBrace);
      const tryBody = parseBlock();
      expect(TokenKind.RBrace);
      const catches: { exType: string; varName: string; body: Stmt[] }[] = [];
      while (at(TokenKind.KwCatch)) {
        advance();
        expect(TokenKind.LParen);
        const exType = expect(TokenKind.Ident).value;
        const varName = expect(TokenKind.Ident).value;
        expect(TokenKind.RParen);
        expect(TokenKind.LBrace);
        const body = parseBlock();
        expect(TokenKind.RBrace);
        catches.push({ exType, varName, body });
      }
      let finallyBody: Stmt[] | undefined;
      if (at(TokenKind.KwFinally)) {
        advance();
        expect(TokenKind.LBrace);
        finallyBody = parseBlock();
        expect(TokenKind.RBrace);
      }
      if (resources.length === 0) return { kind: "tryCatch", tryBody, catches, finallyBody };
      // Desugar try-with-resources into nested try/catch wrappers.
      // Each resource is declared as null first, then assigned inside try so that
      // both normal and exceptional paths close already-acquired resources.
      let loweredTryBody = tryBody;
      for (let i = resources.length - 1; i >= 0; i--) {
        const r = resources[i];
        const exName = `\u0001twr_ex_${i}`;
        const closeExName = `\u0001twr_close_ex_${i}`;
        const primaryName = `\u0001twr_primary_${i}`;
        const closeWithPrimary: Stmt = {
          kind: "if",
          cond: { kind: "binary", op: "!=", left: { kind: "ident", name: r.name }, right: { kind: "nullLit" } },
          then: [
            {
              kind: "if",
              cond: { kind: "binary", op: "!=", left: { kind: "ident", name: primaryName }, right: { kind: "nullLit" } },
              then: [{
                kind: "tryCatch",
                tryBody: [{
                  kind: "exprStmt",
                  expr: { kind: "call", object: { kind: "ident", name: r.name }, method: "close", args: [] },
                }],
                catches: [{
                  exType: "Throwable",
                  varName: closeExName,
                  body: [{
                    kind: "exprStmt",
                    expr: {
                      kind: "call",
                      object: { kind: "ident", name: primaryName },
                      method: "addSuppressed",
                      args: [{ kind: "ident", name: closeExName }],
                    },
                  }],
                }],
              }],
              else_: [{
                kind: "exprStmt",
                expr: { kind: "call", object: { kind: "ident", name: r.name }, method: "close", args: [] },
              }],
            },
          ],
        };
        loweredTryBody = [{
          kind: "block",
          stmts: [
            { kind: "varDecl", name: r.name, type: r.type, init: { kind: "nullLit" } },
            { kind: "varDecl", name: primaryName, type: { className: "java/lang/Throwable" }, init: { kind: "nullLit" } },
            {
              kind: "tryCatch",
              tryBody: [
                { kind: "assign", target: { kind: "ident", name: r.name }, value: r.init },
                ...loweredTryBody,
              ],
              catches: [{
                exType: "Throwable",
                varName: exName,
                body: [
                  { kind: "assign", target: { kind: "ident", name: primaryName }, value: { kind: "ident", name: exName } },
                  { kind: "throw", expr: { kind: "ident", name: exName } },
                ],
              }],
              finallyBody: [closeWithPrimary],
            },
          ],
        }];
      }
      return { kind: "tryCatch", tryBody: loweredTryBody, catches, finallyBody };
    }

    // Break
    if (at(TokenKind.KwBreak)) {
      advance();
      let label: string | undefined;
      if (at(TokenKind.Ident)) label = advance().value;
      expect(TokenKind.Semi);
      return { kind: "break", label };
    }

    // Continue
    if (at(TokenKind.KwContinue)) {
      advance();
      let label: string | undefined;
      if (at(TokenKind.Ident)) label = advance().value;
      expect(TokenKind.Semi);
      return { kind: "continue", label };
    }

    if (at(TokenKind.KwSwitch)) {
      advance();
      expect(TokenKind.LParen);
      const selector = parseExpr();
      expect(TokenKind.RParen);
      const cases = parseSwitchCases(false);
      return { kind: "switch", selector, cases };
    }

    // Variable declaration or expression statement
    // Check if it looks like a type followed by an identifier (var decl)
    if (at(TokenKind.KwVar)) {
      advance();
      const name = expect(TokenKind.Ident).value;
      expect(TokenKind.Assign);
      const init = parseVariableInitializer(undefined);
      // Multi-decl: var a = 1, b = 2;
      if (at(TokenKind.Comma)) {
        const stmts: Stmt[] = [{ kind: "varDecl", name, type: inferLocalVarType(init), init, isVar: true }];
        while (match(TokenKind.Comma)) {
          const n2 = expect(TokenKind.Ident).value;
          expect(TokenKind.Assign);
          const i2 = parseVariableInitializer(undefined);
          stmts.push({ kind: "varDecl", name: n2, type: inferLocalVarType(i2), init: i2, isVar: true });
        }
        expect(TokenKind.Semi);
        return { kind: "block", stmts };
      }
      expect(TokenKind.Semi);
      return { kind: "varDecl", name, type: inferLocalVarType(init), init, isVar: true };
    }
    if (isTypeStart() && isVarDecl()) {
      const type = parseType();
      const name = expect(TokenKind.Ident).value;
      let init: Expr | undefined;
      if (match(TokenKind.Assign)) init = parseVariableInitializer(type);
      // Multi-decl: int a = 1, b = 2;
      if (at(TokenKind.Comma)) {
        const stmts: Stmt[] = [{ kind: "varDecl", name, type, init }];
        while (match(TokenKind.Comma)) {
          const n2 = expect(TokenKind.Ident).value;
          let i2: Expr | undefined;
          if (match(TokenKind.Assign)) i2 = parseVariableInitializer(type);
          stmts.push({ kind: "varDecl", name: n2, type, init: i2 });
        }
        expect(TokenKind.Semi);
        return { kind: "block", stmts };
      }
      expect(TokenKind.Semi);
      return { kind: "varDecl", name, type, init };
    }

    // Label statement: "ident : stmt" (but not ident :: which is method ref)
    if (at(TokenKind.Ident) && tokens[pos + 1]?.kind === TokenKind.Colon
        && tokens[pos + 2]?.kind !== TokenKind.Colon) {
      const label = advance().value;
      advance(); // consume ':'
      const stmt = parseStmt();
      return { kind: "labeled", label, stmt };
    }

    // Expression statement (may be assignment)
    const expr = parseExpr();
    const assignStmt = parseAssignOrCompoundTail(expr);
    if (assignStmt) {
      expect(TokenKind.Semi);
      return assignStmt;
    }
    expect(TokenKind.Semi);
    return { kind: "exprStmt", expr };
  }

  function parseStmtNoSemi(): Stmt {
    // For init/update — similar to parseStmt but no semicolon
    if (at(TokenKind.KwVar)) {
      advance();
      const name = expect(TokenKind.Ident).value;
      expect(TokenKind.Assign);
      const init = parseVariableInitializer(undefined);
      return { kind: "varDecl", name, type: inferLocalVarType(init), init, isVar: true };
    }
    if (isTypeStart() && isVarDecl()) {
      const type = parseType();
      const name = expect(TokenKind.Ident).value;
      let init: Expr | undefined;
      if (match(TokenKind.Assign)) init = parseVariableInitializer(type);
      return { kind: "varDecl", name, type, init };
    }
    const expr = parseExpr();
    const assignStmt = parseAssignOrCompoundTail(expr);
    if (assignStmt) return assignStmt;
    if (match(TokenKind.PlusPlus)) {
      return { kind: "assign", target: expr, value: { kind: "binary", op: "+", left: expr, right: { kind: "intLit", value: 1 } } };
    }
    if (match(TokenKind.MinusMinus)) {
      return { kind: "assign", target: expr, value: { kind: "binary", op: "-", left: expr, right: { kind: "intLit", value: 1 } } };
    }
    return { kind: "exprStmt", expr };
  }

  function isArrayCreation(): boolean {
    const saved = pos;
    try {
      if (at(TokenKind.KwInt) || at(TokenKind.KwLong) || at(TokenKind.KwShort) || at(TokenKind.KwByte)
          || at(TokenKind.KwChar) || at(TokenKind.KwFloat) || at(TokenKind.KwDouble)
          || at(TokenKind.KwBoolean) || at(TokenKind.KwVoid) || at(TokenKind.KwString)) {
        return true;
      }
      if (!at(TokenKind.Ident)) return false;
      advance();
      while (at(TokenKind.Dot) && tokens[pos + 1]?.kind === TokenKind.Ident) { advance(); advance(); }
      if (at(TokenKind.Lt)) {
        let depth = 1; advance();
        while (depth > 0 && !at(TokenKind.EOF)) {
          const nextDepth = consumeGenericAngleToken(depth);
          if (nextDepth !== undefined) depth = nextDepth;
          else advance();
        }
      }
      return at(TokenKind.LBracket);
    } finally {
      pos = saved;
    }
  }

  function isTypeStart(): boolean {
    const k = peek().kind;
    return k === TokenKind.KwInt || k === TokenKind.KwLong || k === TokenKind.KwShort || k === TokenKind.KwByte
      || k === TokenKind.KwChar || k === TokenKind.KwFloat || k === TokenKind.KwDouble
      || k === TokenKind.KwBoolean || k === TokenKind.KwVoid
      || k === TokenKind.KwString || k === TokenKind.Ident;
  }

  function isVarDecl(): boolean {
    // Lookahead: type name (= | ;)
    const saved = pos;
    try {
      // Skip type (including generic params)
      if (at(TokenKind.KwInt) || at(TokenKind.KwLong) || at(TokenKind.KwShort) || at(TokenKind.KwByte)
          || at(TokenKind.KwChar) || at(TokenKind.KwFloat) || at(TokenKind.KwDouble)
          || at(TokenKind.KwBoolean) || at(TokenKind.KwVoid) || at(TokenKind.KwString)) {
        advance();

      } else if (at(TokenKind.Ident) || at(TokenKind.KwString)) {
        // Qualified type name: a.b.C
        advance();
        while (at(TokenKind.Dot)) {
          advance();
          if (!(at(TokenKind.Ident) || at(TokenKind.KwString))) return false;
          advance();
        }
        // Skip generics
        if (at(TokenKind.Lt)) {
          let depth = 1; advance();
          while (depth > 0 && !at(TokenKind.EOF)) {
            const nextDepth = consumeGenericAngleToken(depth);
            if (nextDepth !== undefined) depth = nextDepth;
            else advance();
          }
        }
      } else {
        return false;
      }
      // If the "type" name was followed by '(' it's a method call, not a type
      if (at(TokenKind.LParen)) return false;
      // Skip array brackets
      while (at(TokenKind.LBracket) && tokens[pos + 1]?.kind === TokenKind.RBracket) {
        advance(); advance();
      }
      // Must be followed by an identifier (the variable name)
      if (!at(TokenKind.Ident)) return false;
      advance(); // skip variable name
      // After variable name must be '=', ';', or end of statement — not '('
      if (at(TokenKind.LParen)) return false;
      return true;
    } finally {
      pos = saved;
    }
  }

  // Lookahead: "Type name :" inside for-loop parens → enhanced for
  function isEnhancedFor(): boolean {
    const saved = pos;
    try {
      // Skip type (including generic params, array brackets, qualified names)
      if (at(TokenKind.KwVar)) {
        advance();
      } else if (at(TokenKind.KwInt) || at(TokenKind.KwLong) || at(TokenKind.KwShort) || at(TokenKind.KwByte)
          || at(TokenKind.KwChar) || at(TokenKind.KwFloat) || at(TokenKind.KwDouble)
          || at(TokenKind.KwBoolean) || at(TokenKind.KwString)) {
        advance();
        if (at(TokenKind.LBracket) && tokens[pos + 1]?.kind === TokenKind.RBracket) { advance(); advance(); }
      } else if (at(TokenKind.Ident)) {
        advance();
        while (at(TokenKind.Dot)) { advance(); if (!at(TokenKind.Ident)) return false; advance(); }
        if (at(TokenKind.Lt)) {
          let depth = 1; advance();
          while (depth > 0 && !at(TokenKind.EOF)) {
            const nextDepth = consumeGenericAngleToken(depth);
            if (nextDepth !== undefined) depth = nextDepth;
            else advance();
          }
        }
        if (at(TokenKind.LBracket) && tokens[pos + 1]?.kind === TokenKind.RBracket) { advance(); advance(); }
      } else {
        return false;
      }
      // Must be: Ident ':'
      if (!at(TokenKind.Ident)) return false;
      advance();
      return at(TokenKind.Colon);
    } finally {
      pos = saved;
    }
  }

  // Expression parsing with precedence climbing
  function parseExpr(): Expr {
    if (isLambdaStart()) {
      return parseLambdaExpr();
    }
    const expr = parseOr();
    if (at(TokenKind.Question)) {
      advance(); // consume '?'
      const thenExpr = parseExpr();
      expect(TokenKind.Colon);
      const elseExpr = parseExpr();
      return { kind: "ternary", cond: expr, thenExpr, elseExpr };
    }
    return expr;
  }

  function isLambdaStart(): boolean {
    if (at(TokenKind.Ident) && tokens[pos + 1]?.kind === TokenKind.Arrow) return true;
    if (!at(TokenKind.LParen)) return false;
    let i = pos + 1;
    let expectIdent = true;
    while (i < tokens.length && tokens[i].kind !== TokenKind.RParen) {
      const k = tokens[i].kind;
      if (expectIdent) {
        if (k !== TokenKind.Ident) return false;
        expectIdent = false;
      } else {
        if (k !== TokenKind.Comma) return false;
        expectIdent = true;
      }
      i++;
    }
    if (i >= tokens.length || tokens[i].kind !== TokenKind.RParen) return false;
    return tokens[i + 1]?.kind === TokenKind.Arrow;
  }

  function parseLambdaExpr(): Expr {
    const params: string[] = [];
    if (at(TokenKind.Ident) && tokens[pos + 1]?.kind === TokenKind.Arrow) {
      params.push(advance().value);
      expect(TokenKind.Arrow);
    } else {
      expect(TokenKind.LParen);
      if (!at(TokenKind.RParen)) {
        do { params.push(expect(TokenKind.Ident).value); } while (match(TokenKind.Comma));
      }
      expect(TokenKind.RParen);
      expect(TokenKind.Arrow);
    }
    if (at(TokenKind.LBrace)) {
      expect(TokenKind.LBrace);
      const bodyStmts = parseBlock();
      expect(TokenKind.RBrace);
      return { kind: "lambda", params, bodyStmts };
    }
    const bodyExpr = parseExpr();
    return { kind: "lambda", params, bodyExpr };
  }

  function inferLocalVarType(init: Expr): Type {
    switch (init.kind) {
      case "intLit": return "int";
      case "longLit": return "long";
      case "floatLit": return "float";
      case "doubleLit": return "double";
      case "charLit": return "char";
      case "boolLit": return "boolean";
      case "stringLit": return "String";
      case "newArray": return init.type;
      case "arrayInit": return init.type;
      case "newExpr": return { className: init.className };
      case "cast": return init.type;
      default: return { className: "java/lang/Object" };
    }
  }

  function parseOr(): Expr {
    let left = parseAnd();
    while (at(TokenKind.Or)) {
      advance();
      const right = parseAnd();
      left = { kind: "binary", op: "||", left, right };
    }
    return left;
  }

  function parseAnd(): Expr {
    let left = parseBitwiseOr();
    while (at(TokenKind.And)) {
      advance();
      const right = parseBitwiseOr();
      left = { kind: "binary", op: "&&", left, right };
    }
    return left;
  }

  function parseBitwiseOr(): Expr {
    let left = parseBitwiseXor();
    while (at(TokenKind.BitOr)) {
      advance();
      const right = parseBitwiseXor();
      left = { kind: "binary", op: "|", left, right };
    }
    return left;
  }

  function parseBitwiseXor(): Expr {
    let left = parseBitwiseAnd();
    while (at(TokenKind.BitXor)) {
      advance();
      const right = parseBitwiseAnd();
      left = { kind: "binary", op: "^", left, right };
    }
    return left;
  }

  function parseBitwiseAnd(): Expr {
    let left = parseEquality();
    while (at(TokenKind.BitAnd)) {
      advance();
      const right = parseEquality();
      left = { kind: "binary", op: "&", left, right };
    }
    return left;
  }

  function parseEquality(): Expr {
    let left = parseComparison();
    while (at(TokenKind.Eq) || at(TokenKind.Ne) || at(TokenKind.KwInstanceof)) {
      if (at(TokenKind.KwInstanceof)) {
        advance();
        function parsePatternBindVar(): string {
          if (match(TokenKind.KwVar)) return expect(TokenKind.Ident).value;
          if ((at(TokenKind.KwInt) || at(TokenKind.KwLong) || at(TokenKind.KwBoolean) || at(TokenKind.KwString) || at(TokenKind.Ident))
              && tokens[pos + 1]?.kind === TokenKind.Ident) {
            advance(); // explicit component type
          }
          return expect(TokenKind.Ident).value;
        }
        function parseInstanceofPattern(): { typeName: string; bindVar?: string; recordBindVars?: string[] } {
          if (match(TokenKind.LParen)) {
            const inner = parseInstanceofPattern();
            expect(TokenKind.RParen);
            return inner;
          }
          let typeName: string;
          if (at(TokenKind.KwString)) {
            advance();
            typeName = "java/lang/String";
          } else {
            typeName = parseQualifiedName();
          }
          // Skip generic params like <?>
          if (at(TokenKind.Lt)) {
            let depth = 1; advance();
            while (depth > 0 && !at(TokenKind.EOF)) {
              const nextDepth = consumeGenericAngleToken(depth);
              if (nextDepth !== undefined) depth = nextDepth;
              else advance();
            }
          }
          if (at(TokenKind.LParen)) {
            const bindVars: string[] = [];
            advance();
            if (!at(TokenKind.RParen)) {
              do { bindVars.push(parsePatternBindVar()); } while (match(TokenKind.Comma));
            }
            expect(TokenKind.RParen);
            return { typeName, recordBindVars: bindVars };
          }
          let bindVar: string | undefined;
          if (at(TokenKind.Ident)) bindVar = advance().value;
          return { typeName, bindVar };
        }
        const p = parseInstanceofPattern();
        left = { kind: "instanceof", expr: left, checkType: p.typeName, bindVar: p.bindVar, recordBindVars: p.recordBindVars };
      } else {
        const op = advance().value;
        const right = parseComparison();
        left = { kind: "binary", op, left, right };
      }
    }
    return left;
  }

  function parseComparison(): Expr {
    let left = parseShift();
    while (at(TokenKind.Lt) || at(TokenKind.Gt) || at(TokenKind.Le) || at(TokenKind.Ge)) {
      const op = advance().value;
      const right = parseShift();
      left = { kind: "binary", op, left, right };
    }
    return left;
  }

  function parseShift(): Expr {
    let left = parseAdditive();
    while (true) {
      if (match(TokenKind.ShiftLeft)) {
        const right = parseAdditive();
        left = { kind: "binary", op: "<<", left, right };
        continue;
      }
      if (match(TokenKind.ShiftRight)) {
        const right = parseAdditive();
        left = { kind: "binary", op: ">>", left, right };
        continue;
      }
      if (match(TokenKind.ShiftUnsigned)) {
        const right = parseAdditive();
        left = { kind: "binary", op: ">>>", left, right };
        continue;
      }
      // Backward compatibility for older tokenization.
      if (at(TokenKind.Gt) && tokens[pos + 1]?.kind === TokenKind.Gt) {
        if (tokens[pos + 2]?.kind === TokenKind.Ge) break;
        if (tokens[pos + 2]?.kind === TokenKind.Gt) {
          advance(); advance(); advance();
          const right = parseAdditive();
          left = { kind: "binary", op: ">>>", left, right };
          continue;
        }
        advance(); advance();
        const right = parseAdditive();
        left = { kind: "binary", op: ">>", left, right };
        continue;
      }
      break;
    }
    return left;
  }

  function parseAdditive(): Expr {
    let left = parseMultiplicative();
    while (at(TokenKind.Plus) || at(TokenKind.Minus)) {
      const op = advance().value;
      const right = parseMultiplicative();
      left = { kind: "binary", op, left, right };
    }
    return left;
  }

  function parseMultiplicative(): Expr {
    let left = parseUnary();
    while (at(TokenKind.Star) || at(TokenKind.Slash) || at(TokenKind.Percent)) {
      const op = advance().value;
      const right = parseUnary();
      left = { kind: "binary", op, left, right };
    }
    return left;
  }

  function parseUnary(): Expr {
    if (at(TokenKind.Minus)) {
      advance();
      const operand = parseUnary();
      return { kind: "unary", op: "-", operand };
    }
    if (at(TokenKind.Not)) {
      advance();
      const operand = parseUnary();
      return { kind: "unary", op: "!", operand };
    }
    if (at(TokenKind.BitNot)) {
      advance();
      const operand = parseUnary();
      return { kind: "unary", op: "~", operand };
    }
    if (at(TokenKind.PlusPlus)) {
      advance();
      const operand = parseUnary();
      return { kind: "preIncrement", operand, op: "++" };
    }
    if (at(TokenKind.MinusMinus)) {
      advance();
      const operand = parseUnary();
      return { kind: "preIncrement", operand, op: "--" };
    }
    return parsePostfix();
  }

  function parsePostfix(): Expr {
    function exprToQualifiedName(e: Expr): string | null {
      if (e.kind === "ident") return e.name;
      if (e.kind === "fieldAccess") {
        const left = exprToQualifiedName(e.object);
        if (!left) return null;
        return `${left}.${e.field}`;
      }
      return null;
    }

    let expr = parsePrimary();

    while (true) {
      if (at(TokenKind.Dot)) {
        advance();
        if (at(TokenKind.KwClass)) {
          advance();
          const qn = exprToQualifiedName(expr);
          if (!qn) throw new Error("Class literal target must be a type name");
          expr = { kind: "classLit", className: qn };
          continue;
        }
        const name = parseIdentLike();
        if (at(TokenKind.LParen)) {
          // Method call
          expect(TokenKind.LParen);
          const args: Expr[] = [];
          if (!at(TokenKind.RParen)) {
            do { args.push(parseExpr()); } while (match(TokenKind.Comma));
          }
          expect(TokenKind.RParen);
          expr = { kind: "call", object: expr, method: name, args };
        } else {
          // Field access
          expr = { kind: "fieldAccess", object: expr, field: name };
        }
      } else if (at(TokenKind.LBracket)) {
        advance();
        const index = parseExpr();
        expect(TokenKind.RBracket);
        expr = { kind: "arrayAccess", array: expr, index };
      } else if (at(TokenKind.PlusPlus)) {
        advance();
        expr = { kind: "postIncrement", operand: expr, op: "++" };
      } else if (at(TokenKind.MinusMinus)) {
        advance();
        expr = { kind: "postIncrement", operand: expr, op: "--" };
      } else if (at(TokenKind.ColonColon)) {
        advance();
        if (match(TokenKind.KwNew)) {
          expr = { kind: "methodRef", target: expr, method: "<init>", isConstructor: true };
        } else {
          const method = parseIdentLike();
          expr = { kind: "methodRef", target: expr, method, isConstructor: false };
        }
        break;
      } else {
        break;
      }
    }
    return expr;
  }

  function parsePrimary(): Expr {
    // Int literal
    if (at(TokenKind.IntLiteral)) {
      return { kind: "intLit", value: parseIntLiteral(advance().value) };
    }
    // Long literal
    if (at(TokenKind.LongLiteral)) {
      return { kind: "longLit", value: parseIntLiteral(advance().value) };
    }
    // Float literal
    if (at(TokenKind.FloatLiteral)) {
      let raw = advance().value.replace(/_/g, "");
      if (raw.endsWith("f") || raw.endsWith("F")) raw = raw.slice(0, -1);
      return { kind: "floatLit", value: parseFloat(raw) };
    }
    // Double literal
    if (at(TokenKind.DoubleLiteral)) {
      let raw = advance().value.replace(/_/g, "");
      if (raw.endsWith("d") || raw.endsWith("D")) raw = raw.slice(0, -1);
      return { kind: "doubleLit", value: parseFloat(raw) };
    }
    // Char literal
    if (at(TokenKind.CharLiteral)) {
      return { kind: "charLit", value: parseInt(advance().value, 10) };
    }
    // String literal
    if (at(TokenKind.StringLiteral)) {
      return { kind: "stringLit", value: advance().value };
    }
    // Bool literal
    if (at(TokenKind.BoolLiteral)) {
      return { kind: "boolLit", value: advance().value === "true" };
    }
    // null
    if (at(TokenKind.NullLiteral)) {
      advance();
      return { kind: "nullLit" };
    }
    // this
    if (at(TokenKind.KwThis)) {
      advance();
      return { kind: "this" };
    }
    // String class literal-like reference in expressions (e.g., String::length)
    if (at(TokenKind.KwString)) {
      advance();
      return { kind: "ident", name: "String" };
    }
    // switch expression
    if (at(TokenKind.KwSwitch)) {
      advance();
      expect(TokenKind.LParen);
      const selector = parseExpr();
      expect(TokenKind.RParen);
      const cases = parseSwitchCases(true);
      return { kind: "switchExpr", selector, cases };
    }
    // super(args) — explicit superclass constructor call
    if (at(TokenKind.KwSuper)) {
      advance();
      expect(TokenKind.LParen);
      const args: Expr[] = [];
      if (!at(TokenKind.RParen)) {
        do { args.push(parseExpr()); } while (match(TokenKind.Comma));
      }
      expect(TokenKind.RParen);
      return { kind: "superCall", args };
    }
    // new
    if (at(TokenKind.KwNew)) {
      advance();
      if (isArrayCreation()) {
        const newTok = peek();
        const elemType = parseNonArrayType();
        if (elemType === "void" || (typeof elemType === "object" && "className" in elemType && (elemType.typeArgs || elemType.typeVar))) {
          throw new Error(`Cannot create a generic or void array at line ${newTok.line}:${newTok.col}`);
        }
        return parseArrayCreation(elemType);
      }
      const cls = expect(TokenKind.Ident).value;
      const typeArgs = parseTypeArgs();
      expect(TokenKind.LParen);
      const args: Expr[] = [];
      if (!at(TokenKind.RParen)) {
        do { args.push(parseExpr()); } while (match(TokenKind.Comma));
      }
      expect(TokenKind.RParen);
      return typeArgs ? { kind: "newExpr", className: cls, args, typeArgs } : { kind: "newExpr", className: cls, args };
    }
    // Parenthesized expression or cast: (Type) expr
    if (at(TokenKind.LParen)) {
      // Lookahead: is it (TypeName) followed by an expression? -> cast
      // Heuristic: (Ident) ident | (Ident) this | (Ident) new
      const savedPos = pos;
      advance(); // consume '('
      if (at(TokenKind.Ident) || at(TokenKind.KwString) || at(TokenKind.KwInt) || at(TokenKind.KwLong)
          || at(TokenKind.KwShort) || at(TokenKind.KwByte) || at(TokenKind.KwChar)
          || at(TokenKind.KwFloat) || at(TokenKind.KwDouble) || at(TokenKind.KwBoolean)) {
        // Try to read type name (with optional generics)
        let typeName = advance().value;
        // Skip generic params
        if (at(TokenKind.Lt)) {
          let depth = 1; advance();
          while (depth > 0 && !at(TokenKind.EOF)) {
            const nextDepth = consumeGenericAngleToken(depth);
            if (nextDepth !== undefined) depth = nextDepth;
            else advance();
          }
        }
        if (at(TokenKind.RParen)) {
          advance(); // consume ')'
          // Check if this looks like a cast (next token starts an expression but not an operator)
          if (at(TokenKind.Ident) || at(TokenKind.KwThis) || at(TokenKind.KwNew) ||
              at(TokenKind.LParen) || at(TokenKind.IntLiteral) || at(TokenKind.StringLiteral) ||
              at(TokenKind.LongLiteral) || at(TokenKind.FloatLiteral) || at(TokenKind.DoubleLiteral) ||
              at(TokenKind.CharLiteral) || at(TokenKind.BoolLiteral) || at(TokenKind.NullLiteral)) {
            const castExpr = parseUnary();
            const castType: Type = typeName === "String" ? "String"
              : typeName === "int" ? "int"
              : typeName === "long" ? "long"
              : typeName === "short" ? "short"
              : typeName === "byte" ? "byte"
              : typeName === "char" ? "char"
              : typeName === "float" ? "float"
              : typeName === "double" ? "double"
              : typeName === "boolean" ? "boolean"
              : { className: typeName };
            return { kind: "cast", type: castType, expr: castExpr };
          }
        }
        // Not a cast — restore and fall through to parenthesized expr
        pos = savedPos;
        advance();
      }
      const expr = parseExpr();
      expect(TokenKind.RParen);
      return expr;
    }
    // Identifier (variable, class reference, or unqualified method call)
    if (at(TokenKind.Ident)) {
      const name = advance().value;
      // Unqualified method call: name(args...)
      if (at(TokenKind.LParen)) {
        expect(TokenKind.LParen);
        const args: Expr[] = [];
        if (!at(TokenKind.RParen)) {
          do { args.push(parseExpr()); } while (match(TokenKind.Comma));
        }
        expect(TokenKind.RParen);
        return { kind: "call", method: name, args };
      }
      return { kind: "ident", name };
    }

    throw new Error(`Unexpected token: ${peek().kind} ("${peek().value}") at line ${peek().line}:${peek().col}`);
  }
}
