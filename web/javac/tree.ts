// tree.ts — Walking the statements and expressions of a body.

import type { Expr, Stmt, SwitchCase } from "./ast.js";

export type Node = Expr | Stmt;

/** The statements and expressions directly inside `node`, in source order; a class body inside it is not entered. */
export function childrenOf(node: Node): Node[] {
  const opt = (...nodes: (Node | undefined)[]) => nodes.filter((n): n is Node => n !== undefined);
  const caseChildren = (cases: SwitchCase[]) => cases.flatMap(c => [
    ...c.labels.flatMap(l => l.kind === "constant" ? [l.expr] : []), ...opt(c.guard, c.expr), ...(c.stmts ?? []),
  ]);
  switch (node.kind) {
    case "binary": return [node.left, node.right];
    case "unary": return [node.operand];
    case "assign": return [node.target, node.value];
    case "call": return [...opt(node.object), ...node.args];
    case "ctorCall": return [...opt(node.outer), ...node.args];
    case "newExpr": return [...opt(node.outer), ...node.args];
    case "fieldAccess": return [node.object];
    case "cast": case "instanceof": return [node.expr];
    case "arrayAccess": return [node.array, node.index];
    case "arrayInit": return node.elements;
    case "newArray": return node.dims;
    case "ternary": return [node.cond, node.thenExpr, node.elseExpr];
    case "switchExpr": case "switch": return [node.selector, ...caseChildren(node.cases)];
    case "lambda": return [...opt(node.bodyExpr), ...(node.bodyStmts ?? [])];
    case "methodRef": return [node.target];
    case "varDecl": return opt(node.init);
    case "exprStmt": case "throw": return [node.expr];
    case "return": return opt(node.value);
    case "yield": return [node.value];
    case "if": return [node.cond, ...node.then, ...(node.else_ ?? [])];
    case "while": case "doWhile": return [node.cond, ...node.body];
    case "for": return [...node.init, ...opt(node.cond), ...node.update, ...node.body];
    case "forEach": return [node.iterable, ...node.body];
    case "assert": return opt(node.cond, node.message);
    case "synchronized": return [node.monitor, ...node.body];
    case "tryCatch": return [...node.resources, ...node.tryBody, ...node.catches.flatMap(c => c.body), ...(node.finallyBody ?? [])];
    case "labeled": return [node.stmt];
    case "block": return node.stmts;
    default: return [];
  }
}

/** Call `visit` on `node` and the nodes inside it; `visit` returning false skips what is inside a node. */
export function forEachNode(node: Node, visit: (n: Node) => boolean | void): void {
  if (visit(node) === false) return;
  for (const child of childrenOf(node)) forEachNode(child, visit);
}

export function containsNode(nodes: Node[], test: (n: Node) => boolean): boolean {
  return nodes.some(n => test(n) || containsNode(childrenOf(n), test));
}

/** Put `replacement` where `node` is, keeping the object so that the references to it see the change. */
export function replaceNode<T extends Node>(node: Node, replacement: T): void {
  for (const key of Object.keys(node)) delete (node as unknown as Record<string, unknown>)[key];
  Object.assign(node, replacement);
}
