// ============================================================================
// Type inference (JLS 18): bound sets of inference variables, the reduction
// of constraint formulas about types to bounds (JLS 18.2.2–18.2.4),
// incorporation (JLS 18.3.1) and resolution (JLS 18.4).
//
// An inference variable is a TypeParam that a bound set holds, so a type that
// mentions one is written as any other type: `List<α>` is a ClassType whose
// type argument's `typeVar` is α. Constraint formulas about expressions (JLS
// 18.2.1) are reduced by the compiler, which knows expressions, to the
// formulas about types below.
// ============================================================================

import type { ClassType, Type, TypeArg, TypeParam, Wildcard } from "./ast.js";
import { ARRAY_SUPERTYPES, arrayView, asSuper, boxed, classTypeOf, identicalTypes, isParameterized, isWildcard, sameOuter, substitute, typeVariable } from "./generics.js";
import type { Bindings } from "./generics.js";
import {
  OBJECT,
  argumentUpper,
  capture,
  glb,
  glbList,
  isPrimitive,
  isSubtype,
  isUncheckedConvertible,
  lub,
  mentions,
  sameType,
  typeKey,
} from "./types.js";
import type { ArgumentSite, TypeEnv } from "./types.js";

export interface InferenceEnv extends TypeEnv {
  /**
   * Whether `s` is compatible with `t` in a loose invocation context (JLS
   * 5.3), both proper types: "unchecked" when an unchecked conversion makes
   * it so (JLS 5.1.9).
   */
  compatible(t: Type, s: Type): boolean | "unchecked";
}

/** A bound `s = t` or `s <: t`, one side an inference variable (JLS 18.1.3). */
interface Bound {
  kind: "=" | "<:";
  s: Type;
  t: Type;
  /** A bound of a capture variable's own; see BoundSet.captureOf. */
  own?: boolean;
}

const RUNTIME_EXCEPTION: ClassType = { className: "java/lang/RuntimeException" };

/** Steps one bound set may take before it gives up, against bounds that grow without end (JLS 18.3). */
const STEP_LIMIT = 20000;

let freshVars = 0;

/**
 * A bound set (JLS 18.1.3): the inference variables of one inference, the
 * bounds on them, which incorporation keeps consistent as they are added, and
 * whether they hold at all. A set that has become false stays false.
 */
export class BoundSet {
  private readonly vars = new Set<TypeParam>();
  private bounds: Bound[] = [];
  /** The bounds that mention each type variable, so that a bound meets only those that share a variable with it. */
  private byVar = new Map<TypeParam, Bound[]>();
  private keys = new Set<string>();
  private readonly throwsVars = new Set<TypeParam>();
  /** Variables that stand for the capture of a wildcard; see captureOf. */
  private captured = new Set<TypeParam>();
  /** The type parameter each variable `introduce` made stands for (see wildcardUpper). */
  private origins = new Map<TypeParam, TypeArg>();
  /** Whether bounds being added are a capture variable's own: those capture conversion gives it, or its instantiation. */
  private own = false;
  private steps = 0;
  /** The set holds the bound false: no instantiation satisfies it. */
  failed = false;
  /**
   * How many reductions in this set held only by an unchecked conversion
   * (JLS 5.1.9): of a raw type to a parameterization of it, which javac also
   * lets subtyping between proper types take in incorporation. A set lifted
   * into another brings none: they are its own invocation's.
   */
  uncheckedConversions = 0;

  constructor(readonly env: InferenceEnv) {}

  /** A copy, to reduce or resolve in without changing this set. */
  copy(): BoundSet {
    const c = new BoundSet(this.env);
    for (const v of this.vars) c.vars.add(v);
    for (const v of this.throwsVars) c.throwsVars.add(v);
    c.bounds = [...this.bounds];
    for (const [v, bs] of this.byVar) c.byVar.set(v, [...bs]);
    c.keys = new Set(this.keys);
    c.captured = new Set(this.captured);
    c.origins = new Map(this.origins);
    c.failed = this.failed;
    c.uncheckedConversions = this.uncheckedConversions;
    c.steps = this.steps;
    return c;
  }

  /** Take on `other`'s variables and bounds, as an outer inference lifts those of an invocation nested in it (JLS 18.2.1). */
  merge(other: BoundSet): void {
    for (const v of other.vars) this.vars.add(v);
    for (const v of other.throwsVars) this.throwsVars.add(v);
    for (const v of other.captured) this.captured.add(v);
    for (const [v, p] of other.origins) this.origins.set(v, p);
    if (other.failed) this.fail();
    for (const b of other.bounds) this.addBound(b);
  }

  /**
   * Fresh inference variables for type parameters `params`, with the bounds
   * their declared bounds give them (JLS 18.1.3). `outer` instantiates the
   * other type variables the bounds mention. Returns the substitution that
   * replaces each of `params` by its variable, and `outer`'s too.
   */
  introduce(params: TypeParam[], outer: Bindings = new Map()): Bindings {
    const theta: Bindings = new Map(outer);
    const fresh = params.map(p => {
      const v: TypeParam = { name: `${p.name}#${++freshVars}`, bounds: [] };
      this.vars.add(v);
      this.origins.set(v, typeVariable(p));
      theta.set(p, typeVariable(v));
      return v;
    });
    params.forEach((p, i) => {
      const v = typeVariable(fresh[i]);
      const bounds = p.bounds.map(b => substitute(b, theta));
      for (const b of bounds) this.subtype(v, b);
      if (!bounds.some(b => this.isProper(b))) this.subtype(v, OBJECT);
    });
    return theta;
  }

  /**
   * `G<β1, ..., βn>` for parameterized type `t`, `G<A1, ..., An>`: the
   * capture of `t` with a fresh variable for each wildcard, bounded as
   * capture conversion bounds its type variable (JLS 5.1.10), by its type
   * parameter's declared bound and the wildcard's. This is how javac takes
   * the capture of a nested invocation's return type, in place of JLS
   * 18.1.3's capture bound: such a variable keeps only these bounds, and a
   * bound incorporation would add to it is dropped, but one with another
   * variable, which that variable keeps (javac's UndetVar.addBound). It is
   * instantiated once the variables its bounds mention are, as the glb of
   * its upper bounds, where javac makes a fresh captured type of its bounds;
   * the two have given the same verdicts on every program tried.
   */
  captureOf(t: ClassType): ClassType {
    const args = t.typeArgs ?? [];
    const params = this.env.genericClass(this.env.resolve(t.className))?.typeParams;
    if (!params || params.length !== args.length) return t;
    const fresh = args.map(a => isWildcard(a) ? { name: `capture#${++freshVars}`, bounds: [] as Type[] } as TypeParam : undefined);
    const theta: Bindings = new Map(params.map((p, i) => [p, fresh[i] ? typeVariable(fresh[i]!) : args[i]]));
    for (const v of fresh) if (v) { this.vars.add(v); this.captured.add(v); }
    this.own = true;
    fresh.forEach((v, i) => {
      if (!v) return;
      const w = args[i] as Wildcard;
      for (const b of params[i].bounds) this.subtype(typeVariable(v), substitute(b, theta));
      if (w.wildcard === "extends") this.subtype(typeVariable(v), w.bound!);
      else if (w.wildcard === "super") this.subtype(w.bound!, typeVariable(v));
      else if (!params[i].bounds.length) this.subtype(typeVariable(v), OBJECT);
    });
    this.own = false;
    const typeArgs = args.map((a, i) => fresh[i] ? typeVariable(fresh[i]!) : a);
    return t.outer ? { className: t.className, typeArgs, outer: t.outer } : { className: t.className, typeArgs };
  }

  /** The bound `throws α` (JLS 18.1.3): resolution prefers an unchecked exception for α. */
  addThrows(t: Type): void {
    const v = this.varOf(t);
    if (v) this.throwsVars.add(v);
  }

  /** Whether `p` is one of this set's inference variables. */
  isVar(p: TypeParam): boolean {
    return this.vars.has(p);
  }

  /** The inference variables `t` mentions. */
  varsIn(t: TypeArg): TypeParam[] {
    const out = new Set<TypeParam>();
    mentions(t, p => { if (this.vars.has(p)) out.add(p); return false; }); // false: visit every variable
    return [...out];
  }

  /** A proper type mentions no inference variable (JLS 18.1.1). */
  isProper(t: TypeArg): boolean {
    return !mentions(t, p => this.vars.has(p));
  }

  /** The inference variable `t` is, if it is one. */
  varOf(t: TypeArg): TypeParam | undefined {
    const c = typeof t === "object" && !isWildcard(t) ? classTypeOf(t) : undefined;
    return c?.typeVar && this.vars.has(c.typeVar) ? c.typeVar : undefined;
  }

  fail(): false {
    this.failed = true;
    return false;
  }

  // --------------------------------------------------------------------------
  // Reduction (JLS 18.2.2–18.2.4). Each returns false when the set has become false.
  // --------------------------------------------------------------------------

  /** ‹S → T›: `s` is compatible with `t` in a loose invocation context (JLS 18.2.2). */
  compatible(s: Type, t: Type): boolean {
    if (this.failed) return false;
    if (this.isProper(s) && this.isProper(t)) {
      const r = this.env.compatible(t, s);
      if (r === "unchecked") this.uncheckedConversions++;
      return !!r || this.fail();
    }
    if (isPrimitive(s)) return this.compatible(boxed(s), t);
    if (isPrimitive(t)) return this.equal(s, boxed(t));
    if (!this.varOf(s) && isUncheckedConvertible(this.env, t, s)) {
      this.uncheckedConversions++;
      return true;
    }
    return this.subtype(s, t);
  }

  /** ‹S <: T› (JLS 18.2.3); a raw type also to a parameterization of it, by an unchecked conversion, as javac takes it. */
  subtype(s: Type, t: Type): boolean {
    if (this.failed || !this.step()) return false;
    s = norm(s);
    t = norm(t);
    if (this.isProper(s) && this.isProper(t)) {
      if (isSubtype(this.env, t, s) || this.lenient(s, t)) return true;
      if (!isUncheckedConvertible(this.env, t, s)) return this.fail();
      this.uncheckedConversions++;
      return true;
    }
    if (s === "null") return true;
    if (t === "null") return this.fail();
    if (this.varOf(s) || this.varOf(t)) return this.addBound({ kind: "<:", s, t });
    if (typeof t !== "object") return this.fail();
    const sa = arrayView(s)?.array;
    if ("array" in t) {
      if (sa === undefined) return this.fail();
      if (isPrimitive(sa) || isPrimitive(t.array)) return sa === t.array || this.fail();
      return this.subtype(sa, t.array);
    }
    if (t.typeVar) {
      const sc = classTypeOf(s);
      if (sc?.bounds?.some(b => b.typeVar === t.typeVar)) return true;
      return t.typeVar.lower !== undefined ? this.subtype(s, t.typeVar.lower) : this.fail();
    }
    if (t.bounds) return t.bounds.every(b => this.subtype(s, b));
    if (sa !== undefined) return ARRAY_SUPERTYPES.includes(t.className) && !t.typeArgs?.length || this.fail();
    const sc = classTypeOf(s);
    if (!sc) return this.fail();
    const view = asSuper(this.env, this.isProper(sc) ? capture(this.env, sc) as ClassType : sc, t.className);
    if (!view) return this.lenient(s, t) || this.fail();
    if (!isParameterized(t)) return true;
    if (!isParameterized(view)) {
      this.uncheckedConversions++;
      return true;
    }
    // An inner class's outer type takes part as javac's `isSubtype` of class types takes it.
    if (view.outer && t.outer && !this.subtype(view.outer, t.outer)) return false;
    if (!t.typeArgs?.length) return true;
    if (view.typeArgs?.length !== t.typeArgs.length) return this.fail();
    return t.typeArgs.every((a, i) => this.contained(view.typeArgs![i], a, { type: view, index: i }));
  }

  /**
   * The upper bound of wildcard `w` at `site` (argumentUpper), as javac reads
   * it: the bound its type parameter is declared with in the type as it was
   * written, before the variables of an inference replaced the type
   * parameters of the method or class it is in, which javac's substitution
   * leaves in the wildcard. So `?` of `P<A, ?>`, for `P<X, Y extends X>`, has
   * the bound A, not A's inference variable.
   */
  private wildcardUpper(w: Wildcard, site?: ArgumentSite): Type {
    const written = site && mentions(site.type, p => this.origins.has(p)) ? { ...site, type: substitute(site.type, this.origins) as ClassType } : site;
    return argumentUpper(this.env, w, written);
  }

  /** A class this compiler does not know is taken to be a subtype, as a widening conversion lets it be. */
  private lenient(s: Type, t: Type): boolean {
    const [sc, tc] = [classTypeOf(s), classTypeOf(t)];
    return !!sc && !!tc && !sc.typeVar && !tc.typeVar && (!this.env.isKnown(sc.className) || !this.env.isKnown(tc.className));
  }

  /**
   * ‹S <= T›: type argument `s`, at `site` where it is one, is contained by
   * `t` (JLS 18.2.3). A wildcard `s` without `extends` is bounded above by
   * what wildcardUpper reads, as javac's `containsType` reads it, where JLS
   * 18.2.3 reads Object.
   */
  contained(s: TypeArg, t: TypeArg, site?: ArgumentSite): boolean {
    if (this.failed) return false;
    if (!isWildcard(t)) return isWildcard(s) ? this.fail() : this.equal(s, t);
    if (t.wildcard === "any") return true;
    if (t.wildcard === "extends") {
      const tb = t.bound ?? OBJECT;
      if (!isWildcard(s)) return this.subtype(s, tb);
      return this.subtype(this.wildcardUpper(s, site), tb);
    }
    if (!isWildcard(s)) return this.subtype(t.bound!, s);
    return s.wildcard === "super" ? this.subtype(t.bound!, s.bound!) : this.fail();
  }

  /** ‹S = T› for types and type arguments (JLS 18.2.4). */
  equal(s: TypeArg, t: TypeArg): boolean {
    if (this.failed || !this.step()) return false;
    s = norm(s);
    t = norm(t);
    if (this.isProper(s) && this.isProper(t)) return sameType(this.env, s, t) || this.fail();
    if (isWildcard(s) || isWildcard(t)) {
      if (!isWildcard(s) || !isWildcard(t)) return this.fail();
      const sb = s.wildcard === "any" ? OBJECT : s.bound!;
      const tb = t.wildcard === "any" ? OBJECT : t.bound!;
      if (s.wildcard === "super" || t.wildcard === "super") return s.wildcard === t.wildcard ? this.equal(sb, tb) : this.fail();
      return this.equal(sb, tb);
    }
    if (s === "null" || t === "null") return this.fail();
    if (this.varOf(s) && !isPrimitive(t)) return this.addBound({ kind: "=", s, t });
    if (this.varOf(t) && !isPrimitive(s)) return this.addBound({ kind: "=", s: t, t: s });
    if (typeof s !== "object" || typeof t !== "object") return this.fail();
    if ("array" in s || "array" in t) return "array" in s && "array" in t ? this.equal(s.array, t.array) : this.fail();
    if (s.bounds || t.bounds) {
      const [x, y] = [s.bounds ?? [s], t.bounds ?? [t]];
      if (x.length !== y.length) return this.fail();
      const pair = (a: ClassType) => y.filter(b => a.className === b.className && !a.typeVar && !b.typeVar);
      return x.every(a => pair(a).length === 1 ? this.equal(a, pair(a)[0]) : this.fail());
    }
    if (s.typeVar || t.typeVar || s.className !== t.className) return this.fail();
    const [sa, ta] = [s.typeArgs ?? [], t.typeArgs ?? []];
    if (sa.length !== ta.length) return this.fail();
    return sa.every((a, i) => this.equalArgument({ type: s, index: i }, { type: t, index: i })) && sameOuter(s, t, (x, y) => this.equal(x, y));
  }

  /**
   * ‹A = B› for type arguments A and B at sites `x` and `y` (JLS 18.2.4), as
   * javac's `containsTypeEquivalent` takes it: two wildcards bounded on the
   * same side are the same where their bounds are, `?` bounded above by
   * Object as javac's `isSameType` of wildcards takes it, so `? = ? extends
   * α` is ‹Object = α›; otherwise each must contain the other, reading their
   * sites' bounds (contained), so that `?` of `P<Integer, ?>` is `? extends
   * Number` for `P<X, Y extends Number>`.
   */
  private equalArgument(x: ArgumentSite, y: ArgumentSite): boolean {
    const [a, b] = [x.type.typeArgs![x.index], y.type.typeArgs![y.index]];
    if (!isWildcard(a) || !isWildcard(b)) return !isWildcard(a) && !isWildcard(b) ? this.equal(a, b) : this.fail();
    const above = (w: Wildcard) => w.wildcard !== "super";
    if (above(a) === above(b)) {
      const [ab, bb] = [a.bound ?? OBJECT, b.bound ?? OBJECT];
      // Bounds that mention variables are equated, as javac's `isSameType` of two wildcards equates them.
      if (!this.isProper(ab) || !this.isProper(bb)) return this.equal(ab, bb);
      if (sameType(this.env, ab, bb)) return true;
    }
    return this.contained(a, b, x) && this.contained(b, a, y);
  }

  private step(): boolean {
    return ++this.steps <= STEP_LIMIT || this.fail();
  }

  // --------------------------------------------------------------------------
  // Incorporation (JLS 18.3.1)
  // --------------------------------------------------------------------------

  /** Add bound `b`, and reduce what it implies with each bound already in the set. */
  private addBound(b: Bound): boolean {
    if (this.failed) return false;
    if (b.kind === "=" && identicalTypes(b.s, b.t)) return true;
    if (b.kind === "<:" && identicalTypes(b.s, b.t)) return true;
    if (this.captured.size && !this.own && this.dropped(b)) return true;
    const key = `${b.kind}${typeKey(b.s)}|${typeKey(b.t)}`;
    if (this.keys.has(key)) return true;
    this.keys.add(key);
    // Two bounds imply something together only when they share a variable.
    const others = new Set<Bound>();
    const params = typeParamsIn(b);
    for (const v of params) for (const c of this.on(v)) others.add(c);
    if (this.own) b.own = true;
    this.bounds.push(b);
    for (const v of params) {
      const list = this.byVar.get(v);
      if (list) list.push(b); else this.byVar.set(v, [b]);
    }
    for (const c of others) {
      if ((!this.captured.size || this.meet(b, c)) && (!this.implied(b, c) || !this.implied(c, b))) return false;
    }
    return !this.failed;
  }

  /** The bounds that mention `v`. */
  private on(v: TypeParam): readonly Bound[] {
    return this.byVar.get(v) ?? [];
  }

  /** Reduce the constraint formulas bounds `b` and `c` imply together (JLS 18.3.1). */
  private implied(b: Bound, c: Bound): boolean {
    // α = S with α = T, α <: T or T <: α.
    if (b.kind === "=") {
      for (const [alpha, other] of this.sides(b)) {
        for (const [beta, side, rest] of this.sidesOf(c)) {
          if (beta !== alpha) continue;
          if (c.kind === "=") { if (!this.equal(other, rest)) return false; }
          else if (side === "s") { if (!this.subtype(other, rest)) return false; }
          else if (!this.subtype(rest, other)) return false;
        }
        // α = U, U proper, with any bound S = T or S <: T: the bound with U for α.
        if (this.isProper(other) && c !== b && mentionsVar(c, alpha)) {
          const sub = (t: Type) => substitute(t, new Map([[alpha, other]]));
          if (!(c.kind === "=" ? this.equal(sub(c.s), sub(c.t)) : this.subtype(sub(c.s), sub(c.t)))) return false;
        }
      }
      return true;
    }
    if (c.kind !== "<:") return true;
    // S <: α and α <: T.
    const alpha = this.varOf(b.t);
    if (alpha && this.varOf(c.s) === alpha && !this.subtype(b.s, c.t)) return false;
    // α <: S and α <: T, with parameterizations of one generic class among their supertypes.
    const beta = this.varOf(b.s);
    if (beta && this.varOf(c.s) === beta && b !== c) return this.sameParameterizations(b.t, c.t);
    return true;
  }

  /** For two upper bounds of one variable, the type arguments their parameterizations of a generic class have alike (JLS 18.3.1). */
  private sameParameterizations(s: Type, t: Type): boolean {
    const [sc, tc] = [classTypeOf(s), classTypeOf(t)];
    if (!sc || !tc || this.varOf(s) || this.varOf(t)) return true;
    const erasedOf = (c: ClassType) => c.typeVar || c.bounds ? [] : this.env.supertypesOf(c.className);
    const tSupers = new Set(erasedOf(tc));
    for (const g of erasedOf(sc)) {
      if (!tSupers.has(g) || !this.env.genericClass(g)?.typeParams.length) continue;
      const [x, y] = [asSuper(this.env, sc, g), asSuper(this.env, tc, g)];
      if (!x?.typeArgs || !y?.typeArgs || x.typeArgs.length !== y.typeArgs.length) continue;
      for (let i = 0; i < x.typeArgs.length; i++) {
        const [a, b] = [x.typeArgs[i], y.typeArgs[i]];
        if (!isWildcard(a) && !isWildcard(b) && !this.equal(a, b)) return false;
      }
    }
    return true;
  }

  /**
   * Whether bounds `b` and `c` imply something together: they share a
   * variable that is not a capture variable, or a capture variable that one
   * of them instantiates. Its other bounds imply nothing through it, as javac
   * takes it; see captureOf.
   */
  private meet(b: Bound, c: Bound): boolean {
    const instantiates = (d: Bound, v: TypeParam) => d.kind === "=" && this.sides(d).some(([w, other]) => w === v && this.isProper(other));
    return [...typeParamsIn(b)].some(v => mentionsVar(c, v) && (!this.captured.has(v) || instantiates(b, v) || instantiates(c, v)));
  }

  /** Whether `b` is a bound a capture variable does not take: one with no other variable on the other side; see captureOf. */
  private dropped(b: Bound): boolean {
    return this.sidesOf(b).some(([v, , other]) => {
      if (!this.captured.has(v)) return false;
      const w = this.varOf(other);
      return !w || this.captured.has(w);
    });
  }

  /** The variable sides of an equality bound, each with the other side. */
  private sides(b: Bound): [TypeParam, Type][] {
    const out: [TypeParam, Type][] = [];
    const [vs, vt] = [this.varOf(b.s), this.varOf(b.t)];
    if (vs) out.push([vs, b.t]);
    if (vt) out.push([vt, b.s]);
    return out;
  }

  /** The variable sides of a bound: the variable, which side it is on, and the other side. */
  private sidesOf(c: Bound): [TypeParam, "s" | "t", Type][] {
    const out: [TypeParam, "s" | "t", Type][] = [];
    const [vs, vt] = [this.varOf(c.s), this.varOf(c.t)];
    if (vs) out.push([vs, "s", c.t]);
    if (vt) out.push([vt, "t", c.s]);
    return out;
  }

  // --------------------------------------------------------------------------
  // Resolution (JLS 18.4)
  // --------------------------------------------------------------------------

  /** The instantiation of `alpha`: a proper type it is bound equal to (JLS 18.1.3). */
  instantiation(alpha: TypeParam): Type | undefined {
    for (const b of this.on(alpha)) {
      if (b.kind !== "=") continue;
      for (const [v, other] of this.sides(b)) if (v === alpha && this.isProper(other)) return other;
    }
    return undefined;
  }

  /** The proper lower bounds of `alpha`, and its proper upper bounds. */
  properBounds(alpha: TypeParam): { lower: Type[]; upper: Type[] } {
    const lower: Type[] = [];
    const upper: Type[] = [];
    for (const b of this.on(alpha)) {
      if (b.kind !== "<:") continue;
      if (this.varOf(b.t) === alpha && this.isProper(b.s)) lower.push(b.s);
      if (this.varOf(b.s) === alpha && this.isProper(b.t)) upper.push(b.t);
    }
    return { lower, upper };
  }

  /** The types `alpha` is bound equal to or above, proper or not. */
  boundsBelow(alpha: TypeParam): Type[] {
    const out: Type[] = [];
    for (const b of this.on(alpha)) {
      if (b.kind === "=") for (const [v, other] of this.sides(b)) { if (v === alpha) out.push(other); }
      else if (this.varOf(b.t) === alpha) out.push(b.s);
    }
    return out;
  }

  /**
   * The variables `alpha` depends on the resolution of, directly (JLS 18.4):
   * those a bound on it mentions on the other side. A bound of a capture
   * variable's own is its alone, and any other bound with one is the other
   * variable's alone, as javac keeps them; see captureOf.
   */
  private dependencies(alpha: TypeParam): Set<TypeParam> {
    const out = new Set<TypeParam>();
    for (const b of this.on(alpha)) {
      for (const [v, , other] of this.sidesOf(b)) {
        if (v !== alpha) continue;
        for (const w of this.varsIn(other)) if (w !== alpha && this.holds(alpha, b, w)) out.add(w);
      }
    }
    return out;
  }

  /** Whether bound `b`, which mentions `w`, is one of `alpha`'s: a capture variable has only its own; see captureOf. */
  private holds(alpha: TypeParam, b: Bound, w: TypeParam): boolean {
    return this.captured.has(alpha) ? !!b.own : !(b.own && this.captured.has(w));
  }

  /** `want` and every variable its resolution depends on (JLS 18.4). */
  private closure(want: Iterable<TypeParam>): Set<TypeParam> {
    const out = new Set<TypeParam>();
    const todo = [...want];
    while (todo.length) {
      const v = todo.pop()!;
      if (out.has(v)) continue;
      out.add(v);
      todo.push(...this.dependencies(v));
    }
    return out;
  }

  /** Variables `a` and `b` can influence each other's resolution (JLS 18.5.2.2): one depends on the other, maybe through others. */
  connected(): (a: TypeParam, b: TypeParam) => boolean {
    const parent = new Map<TypeParam, TypeParam>();
    const find = (v: TypeParam): TypeParam => {
      const p = parent.get(v);
      if (!p || p === v) return v;
      const r = find(p);
      parent.set(v, r);
      return r;
    };
    for (const v of this.vars) for (const w of this.dependencies(v)) parent.set(find(v), find(w));
    return (a, b) => find(a) === find(b);
  }

  /** Resolve every variable of the set. */
  resolveAll(): boolean {
    return this.resolve(this.vars);
  }

  /**
   * Resolve the variables `want` (JLS 18.4): instantiate, smallest set of
   * mutually dependent variables first, each from its proper lower bounds
   * (their lub), else as RuntimeException when it is thrown and may be, else
   * from its proper upper bounds (their glb); and where that gives the set
   * false, as fresh type variables with those bounds.
   */
  resolve(want: Iterable<TypeParam>): boolean {
    if (this.failed) return false;
    const all = this.closure(want);
    for (;;) {
      const open = [...all].filter(v => !this.instantiation(v));
      if (open.length === 0) return true;
      // The smallest set of open variables whose dependencies are all instantiated or in the set.
      let next: TypeParam[] | undefined;
      for (const v of open) {
        const set = [...this.closure([v])].filter(w => !this.instantiation(w));
        if (!next || set.length < next.length) next = set;
      }
      if (!this.instantiate(next!)) return false;
    }
  }

  private instantiate(vs: TypeParam[]): boolean {
    const first = this.byCandidates(vs);
    return first ? this.adopt(first) : this.fresh(vs);
  }

  /**
   * The second attempt of resolution, where the candidates give the set
   * false (JLS 18.4), as javac makes it (Infer.instantiateAsUninferredVars):
   * a variable with an upper bound that mentions one of `vs` becomes a fresh
   * type variable Y, bounded by the glb of its upper bounds, and any other
   * the glb of its upper bounds. Its lower bounds are left to incorporation,
   * which checks them against the instantiation. JLS 18.4 makes every
   * variable a Y, with the lub of its proper lower bounds as Y's lower bound:
   * javac accepts `pick(1, onlyA())` of `<X> X pick(X a, X b)` and
   * `<Y extends A> Y onlyA()`, where X is Object and Y a Y bounded by A,
   * which JLS 18.4 rejects, A & Y_X being no well-formed bound (JLS 4.9).
   * Variables bound equal to each other are one variable, as javac merges
   * them (InferenceContext.min) and ecj does too, where JLS 18.4 would give
   * each its own Y and so make the set false.
   */
  private fresh(vs: TypeParam[]): boolean {
    const parent = new Map(vs.map(v => [v, v]));
    const find = (v: TypeParam): TypeParam => parent.get(v) === v ? v : find(parent.get(v)!);
    for (const v of vs) {
      for (const b of this.on(v)) {
        const [l, r] = [this.varOf(b.s), this.varOf(b.t)];
        if (b.kind === "=" && l && r && parent.has(l) && parent.has(r)) parent.set(find(l), find(r));
      }
    }
    const classes = [...new Set(vs.map(find))];
    const uppers = classes.map(c => vs.filter(v => find(v) === c).flatMap(v => this.on(v)
      .filter(b => b.kind === "<:" && this.varOf(b.s) === v && this.varsIn(b.t).every(w => this.holds(v, b, w)))
      .map(b => b.t)));
    const ys = classes.map((c, i) => uppers[i].some(u => mentions(u, p => parent.has(p)))
      ? { name: c.name.replace(/#\d+$/, ""), bounds: [] as Type[], synthetic: true } as TypeParam
      : undefined);
    const theta: Bindings = new Map();
    for (const v of this.vars) {
      const inst = this.instantiation(v);
      if (inst !== undefined) theta.set(v, inst);
    }
    const insts = new Map<TypeParam, Type>();
    for (let i = 0; i < classes.length; i++) {
      const y = ys[i];
      const inst = y ? typeVariable(y) : glb(this.env, uppers[i].map(u => substitute(u, theta)));
      if (!inst || !this.isProper(inst)) return this.fail();
      insts.set(classes[i], inst);
      for (const v of vs) if (find(v) === classes[i]) theta.set(v, inst);
    }
    // A Y's bounds, which may mention the other Ys, are their glb once every Y has them.
    ys.forEach((y, i) => { if (y) y.bounds = uppers[i].map(u => substitute(u, theta)); });
    const glbs = ys.map(y => y && glbList(this.env, y.bounds));
    if (glbs.some((g, i) => ys[i] && !g)) return this.fail();
    ys.forEach((y, i) => { if (y) y.bounds = glbs[i]!; });
    const second = this.copy();
    for (const v of vs) if (!second.instantiateAs(v, insts.get(find(v))!)) return this.fail();
    return second.failed ? this.fail() : this.adopt(second);
  }

  /**
   * The first attempt of resolution (JLS 18.4): each variable instantiated as
   * the candidate its proper bounds give. Variables that depend on each other
   * go a step at a time, as javac takes them: those with proper lower bounds
   * first, then the rest; the bounds each step implies are there for the next.
   * At once, a variable could get only the candidate of its own upper bounds
   * where another's instantiation would give it a lower bound. A variable of
   * a capture goes with the rest, by its upper bounds; see captureOf.
   */
  private byCandidates(vs: TypeParam[]): BoundSet | undefined {
    const first = this.copy();
    for (let rest = vs; rest.length;) {
      const lowered = rest.filter(v => !first.captured.has(v) && first.properBounds(v).lower.length);
      // The candidates of a step all come from the bounds before it.
      const step = lowered.length ? lowered : rest;
      const candidates = step.map(v => first.candidate(v));
      if (!step.every((v, i) => candidates[i] !== undefined && first.instantiateAs(v, candidates[i]!))) return undefined;
      const next = rest.filter(v => first.instantiation(v) === undefined);
      if (next.length === rest.length) return undefined;
      rest = next;
    }
    return first;
  }

  /** Add the bound α = `t`, which a capture variable takes too. */
  private instantiateAs(alpha: TypeParam, t: Type): boolean {
    this.own = this.captured.has(alpha);
    const ok = this.equal(typeVariable(alpha), t);
    this.own = false;
    return ok;
  }

  /** The candidate instantiation of `alpha` from its proper bounds (JLS 18.4); none where they meet in no type. */
  private candidate(alpha: TypeParam): Type | undefined {
    if (this.captured.has(alpha)) {
      // Its own bounds, with the instantiations of the variables they mention.
      const upper = this.on(alpha).filter(b => b.kind === "<:" && this.varOf(b.s) === alpha).map(b => this.apply(b.t)).filter(u => this.isProper(u));
      return glb(this.env, upper.length ? upper : [OBJECT]);
    }
    const { lower, upper } = this.properBounds(alpha);
    if (lower.length) return lub(this.env, lower);
    if (this.throwsVars.has(alpha) && upper.every(u => isSubtype(this.env, u, RUNTIME_EXCEPTION))) return RUNTIME_EXCEPTION;
    return glb(this.env, upper.length ? upper : [OBJECT]);
  }

  private adopt(other: BoundSet): boolean {
    this.bounds = other.bounds;
    this.byVar = other.byVar;
    this.keys = other.keys;
    this.captured = other.captured;
    this.steps = other.steps;
    this.uncheckedConversions = other.uncheckedConversions;
    this.failed = other.failed;
    return !this.failed;
  }

  /** `t` with each variable that has an instantiation replaced by it. */
  apply(t: Type): Type {
    if (this.isProper(t)) return t;
    const theta: Bindings = new Map();
    for (const v of this.varsIn(t)) {
      const inst = this.instantiation(v);
      if (inst !== undefined) theta.set(v, inst);
    }
    return substitute(t, theta);
  }

  /** The instantiations of all the variables, once resolved. */
  solution(): Bindings {
    const out: Bindings = new Map();
    for (const v of this.vars) {
      const inst = this.instantiation(v);
      if (inst !== undefined) out.set(v, inst);
    }
    return out;
  }
}

function norm<T extends TypeArg>(t: T): T {
  return (t === "String" ? { className: "java/lang/String" } : t) as T;
}

/** The type variables bound `b` mentions, inference variables or not. */
function typeParamsIn(b: Bound): Set<TypeParam> {
  const out = new Set<TypeParam>();
  const add = (p: TypeParam) => { out.add(p); return false; }; // false: visit every variable
  mentions(b.s, add);
  mentions(b.t, add);
  return out;
}

function mentionsVar(b: Bound, v: TypeParam): boolean {
  return mentions(b.s, p => p === v) || mentions(b.t, p => p === v);
}
