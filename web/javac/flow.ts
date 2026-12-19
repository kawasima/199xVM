// flow.ts — Reachability (JLS 14.22), definite assignment (JLS 16), and the
// final and effectively final local variables it decides (JLS 4.12.4).
//
// One walk follows control through a body: each jump carries the state where
// it is to its target, through the finally blocks it leaves, and a loop is
// walked again while the state at its back edge adds to the state it started
// from. Binding asks it whether statements complete normally, code
// generation whether a body does, and the flow pass checks every body of a
// compilation unit with it before code is generated.

import type { ClassDecl, Expr, FieldDecl, MethodDecl, Pattern, Stmt, SwitchCase } from "./ast.js";
import { capturesOf, fieldOf, mustBeEffectivelyFinal, symOf, type LocalSym } from "./bind.js";
import { booleanConstant } from "./constants.js";
import { childrenOf, forEachNode, type Node } from "./tree.js";

/** A local variable, or a blank final field in the initializers and constructors of its class. */
type Var = LocalSym | FieldDecl;

/**
 * Where control is: whether it can get there, the variables definitely
 * assigned, and those that may have been assigned, which are not definitely
 * unassigned. After a jump, and where a constant condition cannot be, every
 * variable is both (JLS 16).
 */
interface State {
  alive: boolean;
  da: Set<Var> | "all";
  maybe: Set<Var>;
}

const DEAD: State = { alive: false, da: "all", maybe: new Set() };

/** Where a condition cannot be: as reachable as where it is evaluated, with every variable assigned and unassigned. */
const vacuous = (s: State): State => ({ alive: s.alive, da: "all", maybe: new Set() });

function join(a: State, b: State): State {
  const alive = a.alive || b.alive;
  const maybe = new Set([...a.maybe, ...b.maybe]);
  if (a.da === "all" || b.da === "all") return { alive, da: a.da === "all" ? b.da : a.da, maybe };
  const bda = b.da;
  return { alive, da: new Set([...a.da].filter(v => bda.has(v))), maybe };
}

function joinAll(states: State[]): State {
  return states.reduce(join, DEAD);
}

/** `s` with `vs` maybe assigned, as anywhere in code that may have run before (JLS 16.2.15). */
function mayAssign(s: State, vs: Iterable<Var>): State {
  return { ...s, maybe: new Set([...s.maybe, ...vs]) };
}

/** The variables that `nodes` assign, a lambda's or class's body excluded. */
function assignedIn(nodes: Node[]): Set<Var> {
  const out = new Set<Var>();
  for (const n of nodes) forEachNode(n, e => {
    if (e.kind === "assign") {
      const v = symOf.get(e.target) ?? fieldOf.get(e.target)?.decl;
      if (v) out.add(v);
    }
    return e.kind !== "lambda";
  });
  return out;
}

/** The statement a break, continue or yield goes to. */
interface Target {
  stmt: Stmt | Expr;
  label?: string;
  kind: "loop" | "switch" | "labeled" | "yield";
}

/** A jump on its way to its target; a return or a jump whose target is outside what is walked has none. */
interface Exit {
  kind: "break" | "continue" | "yield" | "return";
  target?: Target;
  label?: string;
  state: State;
}

/** The local variables that are not effectively final (JLS 4.12.4). */
const notEffectivelyFinal = new WeakSet<LocalSym>();

/** Whether a switch block covers every value of its selector: a switch expression, or a block with a default, pattern or null label (JLS 14.11.1.1, 14.11.2). */
function coversAll(cases: SwitchCase[], isExpr: boolean): boolean {
  return isExpr || cases.some(c => c.labels.some(l => l.kind === "default" || l.kind === "pattern" || l.kind === "null"));
}

/**
 * What a walk is given. A loop is walked more than once, so what a walk
 * records beyond its states, the errors and the variables that are not
 * effectively final, depends only on states that grow from one walk of the
 * loop to the next: the last walk records all that the others do.
 */
interface Walk {
  /** Whether to report errors and record what is not effectively final; without, the walk only answers questions. */
  check: boolean;
  /** The variables whose assignment the walk decides: the blank final fields, and the locals declared so far. */
  tracked: Set<Var>;
  /** Those declared outside the lambda body being walked, which it may not assign. */
  outer: Set<Var>;
  /** In a constructor body: the state after its explicit constructor invocation, `this(...)` or `super(...)` (JLS 16.9). */
  constructed?: (s: State, isSuper: boolean) => State;
}

/** Whether `v` is declared without a value, so that an assignment, not its declaration, gives it one (JLS 4.12.4, 16). */
function isBlank(v: Var): boolean {
  return "frame" in v ? !!v.blank : true;
}

class Flow {
  readonly targets: Target[] = [];
  exits: Exit[] = [];
  /** In a constructor's prologue, before its explicit constructor invocation (JLS 8.8.7.1). */
  prologue = false;

  constructor(readonly w: Walk) {}

  fail(message: string): void {
    if (this.w.check) throw new Error(message);
  }

  isDA(s: State, v: Var): boolean {
    return s.da === "all" || s.da.has(v);
  }

  /** Declare `v` as unassigned; a loop's next iteration declares it afresh. */
  declare(s: State, v: Var | undefined): State {
    if (!v) return s;
    this.w.tracked.add(v);
    if (s.da === "all") return s;
    const da = new Set(s.da);
    da.delete(v);
    const maybe = new Set(s.maybe);
    maybe.delete(v);
    return { alive: s.alive, da, maybe };
  }

  /** Declare `v` with a value: a parameter, an exception, pattern or loop variable. */
  declareAssigned(s: State, v: Var | undefined): State {
    return v ? this.assigned(this.declare(s, v), v) : s;
  }

  assigned(s: State, v: Var): State {
    if (s.da === "all") return s;
    return { alive: s.alive, da: new Set(s.da).add(v), maybe: new Set(s.maybe).add(v) };
  }

  /** The variable `e` accesses for definite assignment: a local by its name, or a tracked field by its name or `this.name` (JLS 16). */
  variable(e: Expr): Var | undefined {
    const sym = symOf.get(e);
    if (sym) return sym;
    if (e.kind === "fieldAccess" && (e.object.kind !== "this" || e.object.qualifier)) return undefined;
    const field = fieldOf.get(e)?.decl;
    return field && this.w.tracked.has(field) ? field : undefined;
  }

  read(s: State, v: Var): void {
    if (this.w.tracked.has(v) && !this.isDA(s, v)) this.fail(`Variable ${v.name} might not have been initialized`);
  }

  /**
   * An assignment to `v`, which `compound` also reads. A final variable is
   * assigned only where it is definitely unassigned, and one that is not
   * final stays effectively final only if it is blank and so assigned (JLS 16, 4.12.4).
   */
  assign(s: State, v: Var, compound: boolean): State {
    if (!this.w.tracked.has(v)) return s;
    const isFinal = "frame" in v ? v.isFinal : true;
    const blank = isBlank(v) && !this.w.outer.has(v);
    const du = !s.maybe.has(v) && !this.w.outer.has(v);
    if (isFinal && !du) this.fail(blank ? `Variable ${v.name} might already have been assigned` : `Cannot assign a value to final variable ${v.name}`);
    if ("frame" in v && this.w.check && (compound || !blank || !du)) notEffectivelyFinal.add(v);
    return this.assigned(s, v);
  }

  /** A class body inside the body: what it uses must be assigned before it, and what it assigns is not effectively final. */
  captured(s: State, captures: LocalSym[], decl: ClassDecl): void {
    for (const sym of captures) this.read(s, sym);
    if (!this.w.check) return;
    for (const n of classBody(decl)) forEachNode(n, e => {
      if (e.kind === "assign") {
        const sym = symOf.get(e.target);
        if (sym && this.w.tracked.has(sym)) notEffectivelyFinal.add(sym);
      }
    });
  }

  /** A lambda body, walked on its own from where the lambda is: it may use what is assigned there, and assigns nothing around it (JLS 16.1.10). */
  lambda(s: State, e: Expr & { kind: "lambda" }): void {
    if (!this.w.check) return;
    const inner = new Flow({ check: true, tracked: new Set(this.w.tracked), outer: new Set([...this.w.outer, ...this.w.tracked]) });
    let entry: State = { alive: true, da: s.da === "all" ? "all" : new Set(s.da), maybe: new Set(s.maybe) };
    for (const p of e.params) entry = inner.declareAssigned(entry, symOf.get(p));
    if (e.bodyExpr) inner.expr(e.bodyExpr, entry);
    else inner.stmts(e.bodyStmts ?? [], entry);
  }

  patternVars(s: State, p: Pattern): State {
    return p.kind === "type" ? this.declareAssigned(s, symOf.get(p)) : p.components.reduce((st, c) => this.patternVars(st, c), s);
  }

  /** A boolean expression: the states where it is true and where it is false (JLS 16.1.1–16.1.8). */
  cond(e: Expr, s: State): { t: State; f: State } {
    const constant = booleanConstant(e);
    if (constant !== undefined) {
      const after = this.exprs(childrenOf(e) as Expr[], s);
      return constant ? { t: after, f: vacuous(after) } : { t: vacuous(after), f: after };
    }
    if (e.kind === "unary" && e.op === "!") {
      const { t, f } = this.cond(e.operand, s);
      return { t: f, f: t };
    }
    if (e.kind === "binary" && (e.op === "&&" || e.op === "||")) {
      const l = this.cond(e.left, s);
      if (e.op === "&&") {
        const r = this.cond(e.right, l.t);
        return { t: r.t, f: join(l.f, r.f) };
      }
      const r = this.cond(e.right, l.f);
      return { t: join(l.t, r.t), f: r.f };
    }
    if (e.kind === "ternary") {
      const c = this.cond(e.cond, s);
      const a = this.cond(e.thenExpr, c.t);
      const b = this.cond(e.elseExpr, c.f);
      return { t: join(a.t, b.t), f: join(a.f, b.f) };
    }
    if (e.kind === "instanceof") {
      const after = this.expr(e.expr, s);
      return { t: this.patternVars(after, e.pattern), f: after };
    }
    const after = this.expr(e, s);
    return { t: after, f: after };
  }

  expr(e: Expr, s: State): State {
    switch (e.kind) {
      case "ident": case "fieldAccess": {
        const v = this.variable(e);
        if (v) {
          this.read(s, v);
          return s;
        }
        return this.exprs(childrenOf(e) as Expr[], s);
      }
      case "assign": {
        const v = this.variable(e.target);
        const compound = e.op !== undefined;
        if (!v) s = this.exprs(childrenOf(e.target) as Expr[], s);
        else if (compound) this.read(s, v);
        s = this.expr(e.value, s);
        return v ? this.assign(s, v, compound) : s;
      }
      case "ternary": {
        const c = this.cond(e.cond, s);
        return join(this.expr(e.thenExpr, c.t), this.expr(e.elseExpr, c.f));
      }
      case "binary": case "unary": case "instanceof": {
        if (e.kind === "binary" && e.op !== "&&" && e.op !== "||") return this.exprs([e.left, e.right], s);
        if (e.kind === "unary" && e.op !== "!") return this.expr(e.operand, s);
        const { t, f } = this.cond(e, s);
        return join(t, f);
      }
      case "lambda":
        this.lambda(s, e);
        return s;
      case "newExpr":
        s = this.exprs(childrenOf(e) as Expr[], s);
        if (e.body) this.captured(s, capturesOf.get(e.body) ?? [], e.body);
        return s;
      case "ctorCall": {
        s = this.exprs(childrenOf(e) as Expr[], s);
        this.prologue = false;
        return this.w.constructed ? this.w.constructed(s, e.isSuper) : s;
      }
      case "switchExpr": {
        // A switch expression completes normally where it is reachable; it has the values its arms yield.
        const after = this.switchBlock(e, this.expr(e.selector, s), e.cases, true);
        return { ...after, alive: s.alive };
      }
      default:
        return this.exprs(childrenOf(e) as Expr[], s);
    }
  }

  exprs(es: Expr[], s: State): State {
    return es.reduce((st, e) => this.expr(e, st), s);
  }

  /** The exits to `target` of `kind`, taken from those on their way. */
  take(target: Target, kind: Exit["kind"]): State[] {
    const taken = this.exits.filter(x => x.target === target && x.kind === kind);
    this.exits = this.exits.filter(x => !taken.includes(x));
    return taken.map(x => x.state);
  }

  jump(kind: Exit["kind"], s: State, label?: string): State {
    if (!s.alive) return DEAD;
    const target = kind === "return" ? undefined : this.findTarget(kind, label);
    this.exits.push({ kind, ...(target ? { target } : {}), ...(label !== undefined ? { label } : {}), state: s });
    return DEAD;
  }

  findTarget(kind: Exit["kind"], label: string | undefined): Target | undefined {
    for (let i = this.targets.length - 1; i >= 0; i--) {
      const t = this.targets[i];
      if (kind === "yield") {
        if (t.kind === "yield") return t;
      } else if (t.kind === "yield") {
        return undefined;
      } else if (label !== undefined ? t.label === label : kind === "continue" ? t.kind === "loop" : t.kind !== "labeled") {
        return t;
      }
    }
    return undefined;
  }

  /** A switch block (JLS 14.11.1, 14.22, 16.2.9, 16.1.7): each case starts after the selector, or falls through into it. */
  switchBlock(stmt: Stmt | Expr, s: State, cases: SwitchCase[], isExpr: boolean, label?: string): State {
    const target: Target = { stmt, kind: isExpr ? "yield" : "switch", ...(label !== undefined ? { label } : {}) };
    this.targets.push(target);
    let fall: State = DEAD;
    const ends: State[] = [];
    for (const c of cases) {
      let entry = s;
      for (const l of c.labels) {
        if (l.kind === "constant") entry = this.expr(l.expr, entry);
        else if (l.kind === "pattern") entry = this.patternVars(entry, l.pattern);
      }
      if (c.guard) entry = this.cond(c.guard, entry).t;
      entry = join(entry, fall);
      fall = DEAD;
      if (c.expr) {
        const end = this.expr(c.expr, entry);
        if (isExpr) this.jump("yield", end);
        else ends.push(end);
      } else {
        const end = this.stmts(c.stmts ?? [], entry);
        if (c.isGroup) fall = end;
        else if (isExpr && end.alive) this.fail("switch rule completes without providing a value");
        else ends.push(end);
      }
    }
    // A switch expression's block gives a value on every way out of it (JLS 15.28.1).
    if (isExpr && fall.alive) this.fail("switch expression completes without providing a value");
    this.targets.pop();
    const exits = [...ends, fall, ...this.take(target, isExpr ? "yield" : "break")];
    if (!coversAll(cases, isExpr)) exits.push(s);
    return joinAll(exits);
  }

  /**
   * A loop whose condition and body run from `s` again and again: walked
   * again from the state at its back edge until that adds nothing it may
   * have assigned (JLS 16.2.10–12). `run` gives the state where the loop
   * ends without a break, and where it goes round again.
   */
  loop(stmt: Stmt, s: State, label: string | undefined, run: (head: State, target: Target) => { end: State; back: State }): State {
    const mark = this.exits.length;
    // Only the variables declared before the loop carry over to its next iteration.
    const before = new Set(this.w.tracked);
    let head = s;
    for (;;) {
      this.exits.length = mark;
      const target: Target = { stmt, kind: "loop", ...(label !== undefined ? { label } : {}) };
      this.targets.push(target);
      const { end, back } = run(head, target);
      this.targets.pop();
      const grown = [...back.maybe].filter(v => before.has(v) && !head.maybe.has(v));
      if (grown.length === 0) return joinAll([end, ...this.take(target, "break")]);
      head = mayAssign(head, grown);
    }
  }

  stmt(st: Stmt, s: State, label?: string): State {
    switch (st.kind) {
      case "varDecl": {
        // A local is in scope, unassigned, in its own initializer (JLS 6.3, 16).
        const sym = symOf.get(st)!;
        s = this.declare(s, sym);
        if (!st.init) return s;
        // Its initializer is its first assignment, which its own initializer may have made (JLS 16).
        s = this.expr(st.init, s);
        if (sym.isFinal && s.maybe.has(sym)) this.fail(`Variable ${sym.name} might already have been assigned`);
        return this.assigned(s, sym);
      }
      case "localClass":
        this.captured(s, capturesOf.get(st.decl) ?? [], st.decl);
        return s;
      case "exprStmt":
        return this.expr(st.expr, s);
      case "return":
        if (this.prologue) this.fail("A return statement is not allowed before an explicit constructor invocation");
        return this.jump("return", st.value ? this.expr(st.value, s) : s);
      case "throw":
        this.expr(st.expr, s);
        return DEAD;
      case "yield":
        return this.jump("yield", this.expr(st.value, s));
      case "break": case "continue":
        return this.jump(st.kind, s, st.label);
      case "if": {
        // Both branches are reachable whatever the condition (JLS 14.22).
        const c = this.cond(st.cond, s);
        return join(this.stmts(st.then, c.t), st.else_ ? this.stmts(st.else_, c.f) : c.f);
      }
      case "while": {
        const constant = booleanConstant(st.cond);
        return this.loop(st, s, label, (head, target) => {
          const c = this.cond(st.cond, head);
          const end = this.contained(st.body, { ...c.t, alive: head.alive && constant !== false });
          return { end: { ...c.f, alive: head.alive && constant !== true }, back: join(end, joinAll(this.take(target, "continue"))) };
        });
      }
      case "doWhile": {
        const constant = booleanConstant(st.cond);
        return this.loop(st, s, label, (head, target) => {
          const end = join(this.stmts(st.body, head), joinAll(this.take(target, "continue")));
          const c = this.cond(st.cond, end);
          return { end: { ...c.f, alive: end.alive && constant !== true }, back: c.t };
        });
      }
      case "for": {
        const constant = st.cond ? booleanConstant(st.cond) : true;
        return this.loop(st, this.stmts(st.init, s), label, (head, target) => {
          const c = st.cond ? this.cond(st.cond, head) : { t: head, f: vacuous(head) };
          const end = this.contained(st.body, { ...c.t, alive: head.alive && constant !== false });
          // The update runs after the body and after each continue (JLS 14.14.1.3).
          const update = this.exprs(st.update, join(end, joinAll(this.take(target, "continue"))));
          return { end: { ...c.f, alive: head.alive && constant !== true }, back: update };
        });
      }
      case "forEach": {
        const after = this.expr(st.iterable, s);
        return this.loop(st, after, label, (head, target) => {
          const end = this.stmts(st.body, this.declareAssigned(head, symOf.get(st)));
          return { end: head, back: join(end, joinAll(this.take(target, "continue"))) };
        });
      }
      case "switch":
        return this.switchBlock(st, this.expr(st.selector, s), st.cases, false, label);
      case "labeled": {
        if (["while", "doWhile", "for", "forEach", "switch"].includes(st.stmt.kind)) return this.stmt(st.stmt, s, st.label);
        const target: Target = { stmt: st, label: st.label, kind: "labeled" };
        this.targets.push(target);
        const end = this.stmt(st.stmt, s);
        this.targets.pop();
        return joinAll([end, ...this.take(target, "break")]);
      }
      case "block":
        return this.stmts(st.stmts, s);
      case "synchronized":
        return this.stmts(st.body, this.expr(st.monitor, s));
      case "tryCatch":
        return this.tryStatement(st, s);
      default:
        return this.exprs(childrenOf(st) as Expr[], s);
    }
  }

  /**
   * A try statement (JLS 14.20, 16.2.15): a catch block may start anywhere in
   * the try block, and the finally block anywhere in either; each jump out
   * of them runs the finally block, and goes on only if it completes normally.
   */
  tryStatement(st: Stmt & { kind: "tryCatch" }, s: State): State {
    const outer = this.exits;
    this.exits = [];
    const tryEnd = this.stmts(st.tryBody, s);
    const catchEntry = mayAssign(s, assignedIn(st.tryBody));
    const catchEnds = st.catches.map(c => this.stmts(c.body, this.declareAssigned(catchEntry, symOf.get(c))));
    const exits = this.exits;
    this.exits = outer;
    const normal = joinAll([tryEnd, ...catchEnds]);
    if (!st.finallyBody) {
      this.exits.push(...exits);
      return normal;
    }
    const fin = this.stmts(st.finallyBody, mayAssign(s, assignedIn([...st.tryBody, ...st.catches.flatMap(c => c.body)])));
    if (!fin.alive) return DEAD;
    // Assigned after the finally block when assigned before it, or in it.
    const through = (x: State): State => ({
      alive: x.alive,
      da: x.da === "all" || fin.da === "all" ? "all" : new Set([...x.da, ...fin.da]),
      maybe: new Set([...x.maybe, ...fin.maybe]),
    });
    for (const x of exits) this.exits.push({ ...x, state: through(x.state) });
    return through(normal);
  }

  /** The statement a loop contains, which is one even when written as an empty block or `;` (JLS 14.22). */
  contained(body: Stmt[], s: State): State {
    if (!s.alive) this.fail("Unreachable statement");
    return this.stmts(body, s);
  }

  stmts(ss: Stmt[], s: State): State {
    for (const st of ss) {
      // A statement is reachable only where control can get (JLS 14.22).
      if (!s.alive) this.fail("Unreachable statement");
      s = this.stmt(st, s);
    }
    return s;
  }
}

const ALIVE: State = { alive: true, da: new Set(), maybe: new Set() };

function classBody(decl: ClassDecl): Node[] {
  return [
    ...decl.methods.flatMap(m => m.body),
    ...decl.initializers.flatMap((i): Node[] => "body" in i ? i.body : i.initializer ? [i.initializer] : []),
    ...decl.nestedClasses.flatMap(classBody),
  ];
}

/**
 * How `stmts` complete, walked on their own: whether normally, and the
 * labels of the reachable breaks that leave them, undefined for an
 * unlabeled one (JLS 14.22, 6.3.2).
 */
export function completion(stmts: Stmt[]): { normal: boolean; breaks: (string | undefined)[] } {
  const flow = new Flow({ check: false, tracked: new Set(), outer: new Set() });
  const end = flow.stmts(stmts, ALIVE);
  return { normal: end.alive, breaks: flow.exits.filter(x => x.kind === "break" && !x.target).map(x => x.label) };
}

export function canCompleteNormally(stmts: Stmt[]): boolean {
  return completion(stmts).normal;
}

/** Whether a local variable is final or effectively final (JLS 4.12.4), once the flow pass has checked its body. */
export function isEffectivelyFinal(sym: LocalSym): boolean {
  return sym.isFinal || !notEffectivelyFinal.has(sym);
}

/** Check reachability and definite assignment in every body of `decls`, then the variables that must be effectively final. */
export function checkFlow(decls: ClassDecl[]): void {
  for (const decl of decls) checkClass(decl);
  for (const { sym, reason } of mustBeEffectivelyFinal) {
    if (notEffectivelyFinal.has(sym)) throw new Error(`Local variable ${sym.name} referenced from ${reason} must be final or effectively final`);
  }
}

/**
 * The bodies of a class. Its blank final fields are variables of its
 * initializers and constructors: a static one is assigned by the end of the
 * static initializers, and an instance one by the end of each constructor
 * that does not call another (JLS 8.3.1.2, 16.8, 16.9).
 */
function checkClass(decl: ClassDecl): void {
  const blank = (isStatic: boolean) => decl.fields.filter(f => f.isFinal && !f.initializer && !f.isStatic === !isStatic);
  const initializers = (isStatic: boolean) => decl.initializers.filter(i => !i.isStatic === !isStatic);
  const requireAssigned = (s: State, fields: FieldDecl[]) => {
    for (const f of fields) if (s.da !== "all" && !s.da.has(f)) throw new Error(`Variable ${f.name} might not have been initialized`);
  };
  // An initializer may not return, and must be able to complete normally (JLS 8.6, 8.7).
  const runInitializers = (flow: Flow, s: State, isStatic: boolean): State => {
    for (const init of initializers(isStatic)) {
      if ("body" in init) {
        s = flow.stmts(init.body, s);
        if (flow.exits.some(x => x.kind === "return")) flow.fail("A return statement is not allowed in an initializer");
        if (!s.alive) flow.fail("An initializer must be able to complete normally");
      } else if (init.initializer) {
        s = flow.expr(init.initializer, s);
      }
    }
    return s;
  };
  const instance = blank(false);
  // After `super(...)` the instance initializers run; after `this(...)` the other constructor has assigned every blank final field.
  const constructed = (flow: Flow) => (s: State, isSuper: boolean): State => {
    if (isSuper) return runInitializers(flow, s, false);
    for (const f of instance) if (s.maybe.has(f)) flow.fail(`Variable ${f.name} might already have been assigned`);
    return { ...s, da: s.da === "all" ? "all" : new Set([...s.da, ...instance]), maybe: new Set([...s.maybe, ...instance]) };
  };
  const walk = (fields: FieldDecl[]): Flow => {
    const flow = new Flow({ check: true, tracked: new Set(fields), outer: new Set() });
    flow.w.constructed = constructed(flow);
    return flow;
  };

  const statics = blank(true);
  requireAssigned(runInitializers(walk(statics), ALIVE, true), statics);

  const constructors = decl.methods.filter(m => m.name === "<init>");
  if (constructors.length === 0) requireAssigned(runInitializers(walk(instance), ALIVE, false), instance);
  for (const m of decl.methods) {
    if (m.isAbstract && m.name !== "<init>") continue;
    if (m.name !== "<init>") {
      checkBody(walk([]), m, ALIVE);
      continue;
    }
    const flow = walk(instance);
    const explicit = m.body.some(st => st.kind === "exprStmt" && st.expr.kind === "ctorCall");
    // Without an explicit constructor invocation, the body starts with `super()`.
    flow.prologue = explicit;
    requireAssigned(checkBody(flow, m, ALIVE, explicit ? undefined : s => flow.w.constructed!(s, true)), instance);
  }
}

/** A method or constructor body from `entry`: the state where it ends, normally or by a return. */
function checkBody(flow: Flow, m: MethodDecl, entry: State, start?: (s: State) => State): State {
  let s = entry;
  for (const p of m.params) s = flow.declareAssigned(s, symOf.get(p));
  if (start) s = start(s);
  const end = flow.stmts(m.body, s);
  return joinAll([end, ...flow.exits.map(x => x.state)]);
}
