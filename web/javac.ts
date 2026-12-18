// Re-export class-reader utilities for use from index.html
export { parseClassMeta, parseBundleMeta, buildMethodRegistry, buildClassInterfaces, buildClassInfo, readJar, classFilesToBundle } from "./class-reader.js";

export { lex, TokenKind } from "./javac/lexer.js";
export type { Token } from "./javac/lexer.js";

export type {
  ClassDecl,
  Expr,
  FieldDecl,
  MethodDecl,
  ParamDecl,
  Stmt,
  SwitchCase,
  SwitchLabel,
  Type,
} from "./javac/ast.js";

export { parseAll } from "./javac/parser.js";
export { compile, generateClassFile, setMethodRegistry } from "./javac/compiler.js";
export { resetMethodRegistry, setKnownClassOwners, setClassInterfaces, setClassInfo, getKnownClassNames, getKnownClassesByPackage, getMethodsForClass, hasKnownMethodOwnerPrefix } from "./javac/method-registry.js";
export { disassemble } from "./javac/disasm.js";
