// flow.ts — Definite assignment (JLS 16), and the final and effectively final
// local variables it decides (JLS 4.12.4).
//
// A body is analyzed after its code is generated, which records the boolean
// constant expressions among its conditions and the switches that cover
// every value. A lambda body and a class body are analyzed as bodies of
// their own; the body around them only checks that the variables they
// capture are definitely assigned, and notes those they assign.

import type { ClassDecl, Expr, MethodDecl, Pattern, Stmt, SwitchCase } from "./ast.js";
import { capturesOf, mustBeEffectivelyFinal, symOf, type LocalSym } from "./bind.js";
import { childrenOf, forEachNode, type Node } from "./tree.js";

/** The conditions that are constant expressions, with their values (JLS 15.29). */
export const conditionConstants = new WeakMap<Expr, boolean>();

/** The switch blocks that cover every value of their selector: with a default label, or exhaustive and enhanced (JLS 14.11.1.1). */
export const exhaustiveSwitches = new WeakSet<SwitchCase[]>();

/** The local variables that are not effectively final (JLS 4.12.4). */
const notEffectivelyFinal = new WeakSet<LocalSym>();

/**
 * Where control is: the variables definitely assigned and those that may
 * have been assigned, which are not definitely unassigned. Nothing follows
 * a jump, and there every variable is both (JLS 16).
 */
interface State {
  da: Set<LocalSym> | "all";
  maybe: Set<LocalSym>;
}

const DEAD: State = { da: "all", maybe: new Set() };

function join(a: State, b: State): State {
  const maybe = new Set([...a.maybe, ...b.maybe]);
  if (a.da === "all" || b.da === "all") return { da: a.da === "all" ? b.da : a.da, maybe };
  const bda = b.da;
  return { da: new Set([...a.da].filter(v => bda.has(v))), maybe };
}

function joinAll(states: State[]): State {
  return states.reduce(join, DEAD);
}

function assigned(s: State, v: LocalSym): State {
  if (s.da === "all") return s;
  return { da: new Set(s.da).add(v), maybe: new Set(s.maybe).add(v) };
}

/** `s` with `vs` maybe assigned, as anywhere in code that may run before (JLS 16.2.15). */
function mayAssign(s: State, vs: Iterable<LocalSym>): State {
  return { da: s.da, maybe: new Set([...s.maybe, ...vs]) };
}

/** The local variables that `nodes` assign, a lambda's or class's body excluded. */
function assignedIn(nodes: Node[]): Set<LocalSym> {
  const out = new Set<LocalSym>();
  for (const n of nodes) forEachNode(n, e => {
    if (e.kind === "assign") {
      const sym = symOf.get(e.target);
      if (sym) out.add(sym);
    }
    return e.kind !== "lambda";
  });
  return out;
}

interface Target {
  label?: string;
  kind: "loop" | "switch" | "labeled" | "yield";
  breaks: State[];
  continues: State[];
}

/** Check definite assignment in the bodies of `decl`: its methods, those its code generated, and its initializers. */
export function checkClassFlow(decl: ClassDecl, methods: MethodDecl[]): void {
  for (const m of methods) checkBody(m.params.flatMap(p => symOf.get(p) ?? []), m.body);
  for (const init of decl.initializers) {
    if ("body" in init) checkBody([], init.body);
    else if (init.initializer) checkBody([], [{ kind: "exprStmt", expr: init.initializer }]);
  }
}

/** Report each variable that a lambda, inner class or guard uses but is not final or effectively final (JLS 6.5.6.1, 14.11.1, 15.27.2). */
export function checkEffectivelyFinal(): void {
  for (const { sym, reason } of mustBeEffectivelyFinal) {
    if (notEffectivelyFinal.has(sym)) {
      throw new Error(`Local variable ${sym.name} referenced from ${reason} must be final or effectively final`);
    }
  }
}

function checkBody(params: LocalSym[], body: Stmt[]): void {
  /** The variables declared in the body, whose assignment it decides. */
  const tracked = new Set<LocalSym>(params);
  /** The ones declared with a value: a parameter, an initialized local, a pattern, exception or loop variable. */
  const initialized = new Set<LocalSym>(params);
  const targets: Target[] = [];
  /** The variables the finally blocks around the current statement assign, which a jump out of them runs. */
  const finallies: Set<LocalSym>[] = [];

  const declare = (s: State, sym: LocalSym | undefined, init: boolean): State => {
    if (!sym) return s;
    tracked.add(sym);
    if (init) initialized.add(sym);
    // A loop's next iteration declares the variable afresh.
    const maybe = new Set(s.maybe);
    maybe.delete(sym);
    if (s.da === "all") return s;
    const da = new Set(s.da);
    if (init) da.add(sym);
    else da.delete(sym);
    return { da, maybe: init ? maybe.add(sym) : maybe };
  };
  const isDA = (s: State, v: LocalSym) => s.da === "all" || s.da.has(v);

  const read = (s: State, e: Expr): void => {
    const sym = symOf.get(e);
    if (sym && tracked.has(sym) && !isDA(s, sym)) throw new Error(`Variable ${sym.name} might not have been initialized`);
  };

  /** An assignment to `sym`, which `compound` also reads (JLS 16, 4.12.4). */
  const assign = (s: State, sym: LocalSym, compound: boolean): State => {
    if (!tracked.has(sym)) return s;
    const du = !s.maybe.has(sym);
    if (sym.isFinal) {
      if (initialized.has(sym)) throw new Error(`Cannot assign a value to final variable ${sym.name}`);
      if (!du) throw new Error(`Variable ${sym.name} might already have been assigned`);
    }
    if (compound || initialized.has(sym) || !du || isDA(s, sym)) notEffectivelyFinal.add(sym);
    return assigned(s, sym);
  };

  /** A body captured by a lambda or class: what it uses must be assigned before it, and what it assigns is not effectively final. */
  const captured = (s: State, captures: LocalSym[], nodes: Node[]): void => {
    for (const sym of captures) {
      if (tracked.has(sym) && !isDA(s, sym)) throw new Error(`Variable ${sym.name} might not have been initialized`);
    }
    for (const n of nodes) forEachNode(n, e => {
      if (e.kind === "assign") {
        const sym = symOf.get(e.target);
        if (sym && tracked.has(sym)) notEffectivelyFinal.add(sym);
      }
    });
  };

  const classBody = (decl: ClassDecl): Node[] => [
    ...decl.methods.flatMap(m => m.body),
    ...decl.initializers.flatMap((i): Node[] => "body" in i ? i.body : i.initializer ? [i.initializer] : []),
    ...decl.nestedClasses.flatMap(classBody),
  ];

  const patternVars = (s: State, p: Pattern): State =>
    p.kind === "type" ? declare(s, symOf.get(p), true) : p.components.reduce(patternVars, s);

  /** A boolean expression: the states where it is true and where it is false (JLS 16.1.1–16.1.8). */
  const cond = (e: Expr, s: State): { t: State; f: State } => {
    const constant = e.kind === "boolLit" ? e.value : conditionConstants.get(e);
    if (constant !== undefined) {
      const after = exprs(childrenOf(e) as Expr[], s);
      return constant ? { t: after, f: DEAD } : { t: DEAD, f: after };
    }
    if (e.kind === "unary" && e.op === "!") {
      const { t, f } = cond(e.operand, s);
      return { t: f, f: t };
    }
    if (e.kind === "binary" && (e.op === "&&" || e.op === "||")) {
      const l = cond(e.left, s);
      if (e.op === "&&") {
        const r = cond(e.right, l.t);
        return { t: r.t, f: join(l.f, r.f) };
      }
      const r = cond(e.right, l.f);
      return { t: join(l.t, r.t), f: r.f };
    }
    if (e.kind === "ternary") {
      const c = cond(e.cond, s);
      const a = cond(e.thenExpr, c.t);
      const b = cond(e.elseExpr, c.f);
      return { t: join(a.t, b.t), f: join(a.f, b.f) };
    }
    if (e.kind === "instanceof") {
      const after = expr(e.expr, s);
      return { t: patternVars(after, e.pattern), f: after };
    }
    const after = expr(e, s);
    return { t: after, f: after };
  };

  const expr = (e: Expr, s: State): State => {
    switch (e.kind) {
      case "ident":
        read(s, e);
        return s;
      case "assign": {
        const sym = symOf.get(e.target);
        const compound = e.op !== undefined;
        if (!sym) s = exprs(childrenOf(e.target) as Expr[], s);
        else if (compound) read(s, e.target);
        s = expr(e.value, s);
        return sym ? assign(s, sym, compound) : s;
      }
      case "ternary": {
        const c = cond(e.cond, s);
        return join(expr(e.thenExpr, c.t), expr(e.elseExpr, c.f));
      }
      case "binary":
      case "unary":
      case "instanceof": {
        if (e.kind === "binary" && e.op !== "&&" && e.op !== "||") return exprs([e.left, e.right], s);
        if (e.kind === "unary" && e.op !== "!") return expr(e.operand, s);
        const { t, f } = cond(e, s);
        return join(t, f);
      }
      case "lambda":
        captured(s, capturesOf.get(e) ?? [], childrenOf(e));
        return s;
      case "newExpr":
        s = exprs(childrenOf(e) as Expr[], s);
        if (e.body) captured(s, capturesOf.get(e.body) ?? [], classBody(e.body));
        return s;
      case "switchExpr":
        return switchBlock(expr(e.selector, s), e.cases, true);
      default:
        return exprs(childrenOf(e) as Expr[], s);
    }
  };
  const exprs = (es: Expr[], s: State): State => es.reduce((st, e) => expr(e, st), s);

  /** A switch block (JLS 16.2.9, 16.1.7): each case starts after the selector, or falls through into it. */
  const switchBlock = (s: State, cases: SwitchCase[], isExpr: boolean): State => {
    const target: Target = { kind: isExpr ? "yield" : "switch", breaks: [], continues: [] };
    targets.push(target);
    let fall: State = DEAD;
    for (const c of cases) {
      let entry = s;
      for (const l of c.labels) {
        if (l.kind === "constant") entry = expr(l.expr, entry);
        else if (l.kind === "pattern") entry = patternVars(entry, l.pattern);
      }
      if (c.guard) entry = cond(c.guard, entry).t;
      entry = join(entry, fall);
      fall = DEAD;
      if (c.expr) {
        target.breaks.push(expr(c.expr, entry));
      } else {
        const end = stmts(c.stmts ?? [], entry);
        if (c.isGroup) fall = end;
        else target.breaks.push(end);
      }
    }
    targets.pop();
    const exits = [...target.breaks, fall];
    if (!exhaustiveSwitches.has(cases)) exits.push(s);
    return joinAll(exits);
  };

  /** Leave through the finally blocks between here and `depth`, which may assign their variables. */
  const leave = (s: State, depth: number): State => {
    for (let i = finallies.length - 1; i >= depth; i--) s = mayAssign(s, finallies[i]);
    return s;
  };

  const findTarget = (label: string | undefined, test: (t: Target) => boolean): Target | undefined => {
    for (let i = targets.length - 1; i >= 0; i--) {
      const t = targets[i];
      if (label === undefined ? test(t) : t.label === label) return t;
    }
    return undefined;
  };

  /** A loop whose condition and body run from `s` again and again, which may have assigned what they assign (JLS 16.2.10–12). */
  const loop = (s: State, label: string | undefined, again: Node[], run: (head: State, target: Target) => State): State => {
    const target: Target = { label, kind: "loop", breaks: [], continues: [] };
    targets.push(target);
    const exit = run(mayAssign(s, assignedIn(again)), target);
    targets.pop();
    return joinAll([exit, ...target.breaks]);
  };

  const stmt = (st: Stmt, s: State, label?: string): State => {
    switch (st.kind) {
      case "varDecl": {
        const sym = symOf.get(st)!;
        if (st.init) s = expr(st.init, s);
        return declare(s, sym, st.init !== undefined);
      }
      case "localClass":
        captured(s, capturesOf.get(st.decl) ?? [], classBody(st.decl));
        return s;
      case "exprStmt":
        return expr(st.expr, s);
      case "return":
        if (st.value) expr(st.value, s);
        return DEAD;
      case "throw":
        expr(st.expr, s);
        return DEAD;
      case "yield": {
        const after = expr(st.value, s);
        const target = findTarget(undefined, t => t.kind === "yield");
        target?.breaks.push(leave(after, 0));
        return DEAD;
      }
      case "break":
      case "continue": {
        const target = findTarget(st.label, t => st.kind === "continue" ? t.kind === "loop" : t.kind !== "yield" && t.kind !== "labeled");
        (st.kind === "break" ? target?.breaks : target?.continues)?.push(leave(s, 0));
        return DEAD;
      }
      case "if": {
        const c = cond(st.cond, s);
        return join(stmts(st.then, c.t), st.else_ ? stmts(st.else_, c.f) : c.f);
      }
      case "while":
        return loop(s, label, [st.cond, ...st.body], head => {
          const c = cond(st.cond, head);
          stmts(st.body, c.t);
          return c.f;
        });
      case "doWhile":
        return loop(s, label, [...st.body, st.cond], (head, target) => {
          const end = join(stmts(st.body, head), joinAll(target.continues));
          return cond(st.cond, end).f;
        });
      case "for": {
        const init = stmts(st.init, s);
        return loop(init, label, [...(st.cond ? [st.cond] : []), ...st.body, ...st.update], head => {
          const c = st.cond ? cond(st.cond, head) : { t: head, f: DEAD };
          stmts(st.body, c.t);
          return c.f;
        });
      }
      case "forEach": {
        const after = expr(st.iterable, s);
        return loop(after, label, st.body, head => {
          stmts(st.body, declare(head, symOf.get(st), true));
          return head;
        });
      }
      case "switch":
        return switchBlock(expr(st.selector, s), st.cases, false);
      case "labeled": {
        if (["while", "doWhile", "for", "forEach"].includes(st.stmt.kind)) return stmt(st.stmt, s, st.label);
        const target: Target = { label: st.label, kind: "labeled", breaks: [], continues: [] };
        targets.push(target);
        const end = stmt(st.stmt, s);
        targets.pop();
        return joinAll([end, ...target.breaks]);
      }
      case "block":
        return stmts(st.stmts, s);
      case "synchronized":
        return stmts(st.body, expr(st.monitor, s));
      case "tryCatch": {
        const assignedInFinally = assignedIn(st.finallyBody ?? []);
        if (st.finallyBody) finallies.push(assignedInFinally);
        const tryEnd = stmts(st.tryBody, s);
        // A catch block may start anywhere in the try block (JLS 16.2.15).
        const catchEntry = mayAssign(s, assignedIn(st.tryBody));
        const catchEnds = st.catches.map(c => stmts(c.body, declare(catchEntry, symOf.get(c), true)));
        if (st.finallyBody) finallies.pop();
        const normal = joinAll([tryEnd, ...catchEnds]);
        if (!st.finallyBody) return normal;
        const finallyEntry = mayAssign(s, assignedIn([...st.tryBody, ...st.catches.flatMap(c => c.body)]));
        const finallyEnd = stmts(st.finallyBody, finallyEntry);
        if (normal.da === "all" || finallyEnd.da === "all") return DEAD;
        // Assigned after the statement when assigned after the try and catch blocks, or after the finally block.
        return { da: new Set([...normal.da, ...finallyEnd.da]), maybe: new Set([...normal.maybe, ...finallyEnd.maybe]) };
      }
      default:
        return exprs(childrenOf(st) as Expr[], s);
    }
  };
  const stmts = (ss: Stmt[], s: State): State => ss.reduce((st, x) => stmt(x, st), s);

  stmts(body, { da: new Set(params), maybe: new Set(params) });
}
