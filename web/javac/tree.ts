// tree.ts — Walking the statements and expressions of a body.

import type { Expr, Stmt, SwitchCase } from "./ast.js";

export type Node = Expr | Stmt;

const STMT_KINDS = new Set<string>(["varDecl", "localClass", "exprStmt", "return", "yield", "if", "while", "for", "switch",
  "doWhile", "forEach", "assert", "synchronized", "throw", "tryCatch", "break", "continue", "labeled", "block"]);

export function isStmt(n: Node): n is Stmt {
  return STMT_KINDS.has(n.kind);
}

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

/**
 * Whether `stmts` can complete normally (JLS 14.22), as far as the scopes of
 * pattern variables need it before constants are known (JLS 6.3.2): only a
 * literal `true` counts as a constant condition.
 */
export function canCompleteNormally(stmts: Stmt[]): boolean {
  return stmts.every(completesNormally);
}

function completesNormally(s: Stmt): boolean {
  const alwaysTrue = (cond?: Expr) => !cond || (cond.kind === "boolLit" && cond.value);
  switch (s.kind) {
    case "return": case "throw": case "yield": case "break": case "continue": return false;
    case "block": return canCompleteNormally(s.stmts);
    case "labeled": return completesNormally(s.stmt) || breaksTo(s.stmt, s.label);
    case "if": return !s.else_ || canCompleteNormally(s.then) || canCompleteNormally(s.else_);
    case "while": case "for": return !alwaysTrue(s.cond) || breaksTo(s);
    case "doWhile": return (canCompleteNormally(s.body) && !alwaysTrue(s.cond)) || breaksTo(s);
    case "synchronized": return canCompleteNormally(s.body);
    case "tryCatch":
      return (canCompleteNormally(s.tryBody) || s.catches.some(c => canCompleteNormally(c.body)))
        && (!s.finallyBody || canCompleteNormally(s.finallyBody));
    case "switch": {
      const exhaustive = s.cases.some(c => c.labels.some(l => l.kind === "default" || l.kind === "pattern"));
      const last = s.cases[s.cases.length - 1];
      return !exhaustive || !last || breaksTo(s)
        || s.cases.some(c => !c.isGroup && (c.expr !== undefined || canCompleteNormally(c.stmts ?? [])))
        || (last.isGroup === true && canCompleteNormally(last.stmts ?? []));
    }
    default: return true;
  }
}

const BREAKABLE = new Set<string>(["while", "doWhile", "for", "forEach", "switch"]);

/**
 * Whether `target` has a break whose target is it: `break label` for the
 * statement `label` labels, or, for a loop or switch, an unlabeled break not
 * inside a nested one (JLS 14.15).
 */
export function breaksTo(target: Stmt, label?: string): boolean {
  return hasBreak(target, (b, nested) => b.label === undefined ? BREAKABLE.has(target.kind) && !nested : b.label === label);
}

/** Whether `s` has a break whose target contains `s`, which leaves it (JLS 6.3.2). */
export function breaksOutOf(s: Stmt): boolean {
  return hasBreak(s, (b, nested, labels) => b.label === undefined ? !nested : !labels.has(b.label));
}

/** Whether a break in `root` satisfies `test`, given whether a loop or switch inside `root` encloses it and the labels inside `root` around it. */
function hasBreak(root: Stmt, test: (b: Stmt & { kind: "break" }, nested: boolean, labels: Set<string>) => boolean): boolean {
  const search = (n: Node, nested: boolean, labels: Set<string>): boolean => {
    if (n.kind === "break") return test(n, nested, labels);
    if (n.kind === "lambda" || n.kind === "switchExpr") return false;
    const inner = nested || (n !== root && BREAKABLE.has(n.kind));
    const within = n.kind === "labeled" ? new Set(labels).add(n.label) : labels;
    return childrenOf(n).some(c => search(c, inner, within));
  };
  return search(root, false, new Set());
}
