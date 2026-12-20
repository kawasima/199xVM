// constants.ts — Constant expressions (JLS 15.29) and constant variables (JLS 4.12.4).
//
// A constant is evaluated from the bound tree alone, with its type, so that
// every pass that needs one, from binding to code generation, gets the same
// answer.

import type { Expr, FieldDecl, Type } from "./ast.js";
import { fieldOf, prepareInitializer, symOf, typeNameOf, type FieldRef } from "./bind.js";
import { getKnownClassInfo } from "./method-registry.js";

/** A value of a constant expression: char and the int-like types as numbers, long as a bigint. */
export type Constant = number | bigint | boolean | string;

export type ConstantType = "int" | "long" | "float" | "double" | "char" | "short" | "byte" | "boolean" | "String";

export interface Typed {
  value: Constant;
  type: ConstantType;
}

const CONSTANT_TYPES = new Set<Type>(["int", "long", "float", "double", "char", "short", "byte", "boolean", "String"]);

function constantType(t: Type | undefined): ConstantType | undefined {
  return t !== undefined && CONSTANT_TYPES.has(t) ? t as ConstantType : undefined;
}

/**
 * The value and type of `e` when it is a constant expression (JLS 15.29):
 * literals, and names of constant variables, a simple name or a type's
 * field `T.x`, combined by casts to a primitive type or String and by the
 * operators other than assignment, increment and decrement.
 */
export function constantOf(e: Expr): Typed | undefined {
  switch (e.kind) {
    case "intLit": return { value: e.value, type: "int" };
    case "longLit": return { value: e.value, type: "long" };
    case "floatLit": return { value: e.value, type: "float" };
    case "doubleLit": return { value: e.value, type: "double" };
    case "charLit": return { value: e.value, type: "char" };
    case "boolLit": return { value: e.value, type: "boolean" };
    case "stringLit": return { value: e.value, type: "String" };
    case "ident": {
      const sym = symOf.get(e);
      if (sym) return sym.isFinal && sym.init ? variable(sym.type, sym.init) : undefined;
      const field = fieldOf.get(e);
      return field ? fieldConstant(field) : undefined;
    }
    case "fieldAccess": {
      const field = typeNameOf.has(e.object) ? fieldOf.get(e) : undefined;
      return field ? fieldConstant(field) : undefined;
    }
    case "cast": {
      const type = constantType(e.type);
      const value = type && constantOf(e.expr);
      if (!type || !value || (type === "String") !== (value.type === "String")) return undefined;
      return convert(value, type);
    }
    case "unary": {
      const v = constantOf(e.operand);
      if (!v) return undefined;
      if (e.op === "!") return v.type === "boolean" ? { value: !v.value, type: "boolean" } : undefined;
      const type = promoted(v.type);
      if (!type || (e.op !== "+" && e.op !== "-" && e.op !== "~")) return undefined;
      const x = convert(v, type)!.value as number | bigint;
      if (e.op === "+") return { value: x, type };
      if (e.op === "~") return type === "float" || type === "double" ? undefined : wrap(typeof x === "bigint" ? ~x : ~x, type);
      return wrap(typeof x === "bigint" ? -x : -x, type);
    }
    case "binary": {
      const l = constantOf(e.left);
      const r = l && constantOf(e.right);
      return r ? binary(e.op, l!, r) : undefined;
    }
    case "ternary": {
      const c = constantOf(e.cond);
      const a = constantOf(e.thenExpr);
      const b = constantOf(e.elseExpr);
      if (c?.type !== "boolean" || !a || !b) return undefined;
      const type = conditionalType(a, b);
      return type ? convert(c.value ? a : b, type) : undefined;
    }
    default: return undefined;
  }
}

/** The value of a constant boolean expression, such as a condition. */
export function booleanConstant(e: Expr): boolean | undefined {
  const c = constantOf(e);
  return c?.type === "boolean" ? c.value as boolean : undefined;
}

/** A final variable of type `type` (inferred for `var`) with initializer `init` is a constant variable when both are constant (JLS 4.12.4). */
function variable(type: Type | undefined, init: Expr): Typed | undefined {
  const value = constantOf(init);
  if (!value) return undefined;
  if (type === undefined) return value;
  const t = constantType(type);
  if (!t || (t === "String") !== (value.type === "String") || (t === "boolean") !== (value.type === "boolean")) return undefined;
  return convert(value, t);
}

const fieldConstants = new WeakMap<FieldDecl, Typed | null>();

function fieldConstant(ref: FieldRef): Typed | undefined {
  const decl = ref.decl;
  if (decl) {
    if (!decl.isFinal || !decl.initializer) return undefined;
    if (!fieldConstants.has(decl)) {
      // Null while being evaluated: a field whose initializer uses itself is not constant.
      fieldConstants.set(decl, null);
      prepareInitializer(decl);
      fieldConstants.set(decl, variable(decl.type, decl.initializer) ?? null);
    }
    return fieldConstants.get(decl) ?? undefined;
  }
  const field = getKnownClassInfo(ref.owner)?.fields.get(ref.name);
  if (field?.constant === undefined) return undefined;
  const type = constantType(DESCRIPTOR_TYPES[field.descriptor]);
  if (!type) return undefined;
  if (type === "boolean") return { value: field.constant !== 0, type };
  const value = convertConstant(field.constant, type);
  return value === undefined ? undefined : { value, type };
}

const DESCRIPTOR_TYPES: Record<string, ConstantType> = {
  I: "int", J: "long", F: "float", D: "double", C: "char", S: "short", B: "byte", Z: "boolean", "Ljava/lang/String;": "String",
};

/** Unary numeric promotion (JLS 5.6). */
function promoted(t: ConstantType): ConstantType | undefined {
  if (t === "boolean" || t === "String") return undefined;
  return t === "byte" || t === "short" || t === "char" ? "int" : t;
}

/** Binary numeric promotion (JLS 5.6). */
function promotedPair(a: ConstantType, b: ConstantType): ConstantType | undefined {
  const pa = promoted(a);
  const pb = promoted(b);
  if (!pa || !pb) return undefined;
  for (const t of ["double", "float", "long"] as const) if (pa === t || pb === t) return t;
  return "int";
}

/** The type of `c ? a : b` with constant operands (JLS 15.25), or undefined when it is not a constant expression. */
function conditionalType(a: Typed, b: Typed): ConstantType | undefined {
  if (a.type === b.type) return a.type;
  if (a.type === "String" || b.type === "String" || a.type === "boolean" || b.type === "boolean") return undefined;
  if ((a.type === "byte" && b.type === "short") || (a.type === "short" && b.type === "byte")) return "short";
  const fits = (t: ConstantType, other: Typed) =>
    (t === "byte" || t === "short" || t === "char") && other.type === "int" && narrow(other.value as number, t) === other.value;
  if (fits(a.type, b)) return a.type;
  if (fits(b.type, a)) return b.type;
  return promotedPair(a.type, b.type);
}

function binary(op: string, l: Typed, r: Typed): Typed | undefined {
  if (l.type === "String" || r.type === "String") {
    if (op === "+") return { value: constantString(l.value, l.type) + constantString(r.value, r.type), type: "String" };
    // Constant strings are interned, so two of them are the same object when they are equal (JLS 3.10.5).
    if ((op === "==" || op === "!=") && l.type === r.type) return { value: (l.value === r.value) === (op === "=="), type: "boolean" };
    return undefined;
  }
  if (l.type === "boolean" || r.type === "boolean") {
    if (l.type !== r.type) return undefined;
    const a = l.value as boolean, b = r.value as boolean;
    switch (op) {
      case "&&": case "&": return { value: a && b, type: "boolean" };
      case "||": case "|": return { value: a || b, type: "boolean" };
      case "^": case "!=": return { value: a !== b, type: "boolean" };
      case "==": return { value: a === b, type: "boolean" };
    }
    return undefined;
  }
  if (op === "<<" || op === ">>" || op === ">>>") {
    const type = promoted(l.type)!;
    const right = promoted(r.type)!;
    if (type === "float" || type === "double" || right === "float" || right === "double") return undefined;
    const a = convert(l, type)!.value;
    const n = Number(BigInt.asIntN(32, convert(r, "long")!.value as bigint)) & (type === "long" ? 63 : 31);
    if (typeof a === "bigint") {
      const v = op === "<<" ? a << BigInt(n) : op === ">>" ? a >> BigInt(n) : BigInt.asUintN(64, a) >> BigInt(n);
      return wrap(v, "long");
    }
    const x = a as number;
    return { value: op === "<<" ? x << n : op === ">>" ? x >> n : (x >>> n) | 0, type: "int" };
  }
  const type = promotedPair(l.type, r.type)!;
  const a = convert(l, type)!.value as number | bigint;
  const b = convert(r, type)!.value as number | bigint;
  switch (op) {
    case "<": return { value: a < b, type: "boolean" };
    case ">": return { value: a > b, type: "boolean" };
    case "<=": return { value: a <= b, type: "boolean" };
    case ">=": return { value: a >= b, type: "boolean" };
    case "==": return { value: a == b, type: "boolean" };
    case "!=": return { value: a != b, type: "boolean" };
  }
  if (type === "float" || type === "double") {
    if (op === "&" || op === "|" || op === "^") return undefined;
    const x = a as number, y = b as number;
    const v = op === "+" ? x + y : op === "-" ? x - y : op === "*" ? x * y : op === "/" ? x / y : op === "%" ? x % y : undefined;
    return v === undefined ? undefined : convert({ value: v, type: "double" }, type);
  }
  // Division by zero throws, so its expression is not constant (JLS 15.17.2).
  if ((op === "/" || op === "%") && (b === 0 || b === 0n)) return undefined;
  if (typeof a === "bigint" && typeof b === "bigint") {
    switch (op) {
      case "+": return wrap(a + b, type);
      case "-": return wrap(a - b, type);
      case "*": return wrap(a * b, type);
      case "/": return wrap(a / b, type);
      case "%": return wrap(a % b, type);
      case "&": return wrap(a & b, type);
      case "|": return wrap(a | b, type);
      case "^": return wrap(a ^ b, type);
    }
    return undefined;
  }
  const x = a as number, y = b as number;
  switch (op) {
    case "+": return wrap(x + y, type);
    case "-": return wrap(x - y, type);
    case "*": return wrap(Math.imul(x, y), type);
    case "/": return wrap(Math.trunc(x / y), type);
    case "%": return wrap(x % y, type);
    case "&": return wrap(x & y, type);
    case "|": return wrap(x | y, type);
    case "^": return wrap(x ^ y, type);
  }
  return undefined;
}

/** An int or long result, wrapped to its type (JLS 15.18.2). */
function wrap(value: number | bigint, type: ConstantType): Typed {
  if (typeof value === "bigint") return { value: BigInt.asIntN(64, value), type };
  return { value: type === "int" ? value | 0 : value, type };
}

/** `c` converted to `type` as a cast would (JLS 5.1.2, 5.1.3). */
export function convert(c: Typed, type: ConstantType): Typed | undefined {
  const value = convertConstant(c.value, type);
  return value === undefined ? undefined : { value, type };
}

/** `value` converted to `type` as a cast would (JLS 5.1.2, 5.1.3); a String stays a String. */
export function convertConstant(value: Constant, type: Type): Constant | undefined {
  if (type === "String") return typeof value === "string" ? value : undefined;
  if (type === "boolean") return typeof value === "boolean" ? value : undefined;
  if (typeof value === "boolean" || typeof value === "string") return undefined;
  if (type === "long") return typeof value === "bigint" ? value : toLong(value);
  if (type === "float") return typeof value === "bigint" ? longToFloat(value) : Math.fround(value);
  if (type === "double") return Number(value);
  const int = typeof value === "bigint"
    ? Number(BigInt.asIntN(32, value))
    : Number.isNaN(value) ? 0 : Math.trunc(Math.min(Math.max(value, -2147483648), 2147483647));
  return narrow(int, type);
}

/** A long converted to float, rounded once from its exact value (JLS 5.1.2). */
function longToFloat(value: bigint): number {
  const magnitude = roundToBinary(value < 0n ? -value : value, 0, 2n, true);
  return value < 0n ? -magnitude : magnitude;
}

/** A floating-point or integer value converted to long (JLS 5.1.3): NaN is 0, and out-of-range values saturate. */
function toLong(value: number): bigint {
  if (Number.isNaN(value)) return 0n;
  if (value >= 9223372036854775807) return 9223372036854775807n;
  if (value <= -9223372036854775808) return -9223372036854775808n;
  return BigInt(Math.trunc(value));
}

/** An int narrowed to byte, short or char (JLS 5.1.3). */
export function narrow(value: number, type: Type): number {
  switch (type) {
    case "byte": return (value << 24) >> 24;
    case "short": return (value << 16) >> 16;
    case "char": return value & 0xffff;
    default: return value | 0;
  }
}

/** A constant in a string concatenation (JLS 5.1.11). */
function constantString(value: Constant, type: ConstantType): string {
  if (typeof value === "string" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (type === "char") return String.fromCharCode(value);
  return type === "float" || type === "double" ? floatingString(value, type === "float") : String(value);
}

/**
 * `value` as Double.toString, or Float.toString with `isFloat`, writes it: of
 * the decimals that round to it, those with the fewest digits, at least two;
 * of them the closest, or of two the one whose last digit is even; plain from
 * 10^-3 up to 10^7 and in scientific notation otherwise, with at least one
 * digit after the point.
 */
export function floatingString(value: number, isFloat: boolean): string {
  if (Number.isNaN(value)) return "NaN";
  if (!Number.isFinite(value)) return value > 0 ? "Infinity" : "-Infinity";
  if (value === 0) return Object.is(value, -0) ? "-0.0" : "0.0";
  const roundsBack = (d: string, e: number) => {
    const n = Number(`${d}e${e - d.length + 1}`);
    return (isFloat ? Math.fround(n) : n) === Math.abs(value);
  };
  const exact = exactDecimal(Math.abs(value));
  let n = 2;
  let [digits, e] = roundDecimal(exact, n);
  while (!roundsBack(digits, e)) [digits, e] = roundDecimal(exact, ++n);
  digits = digits.replace(/0+$/, "") || "0";
  const sign = value < 0 ? "-" : "";
  const abs = Math.abs(value);
  if (abs < 1e-3 || abs >= 1e7) return `${sign}${digits[0]}.${digits.slice(1) || "0"}E${e}`;
  if (e < 0) return `${sign}0.${"0".repeat(-e - 1)}${digits}`;
  const whole = digits.slice(0, e + 1).padEnd(e + 1, "0");
  return `${sign}${whole}.${digits.slice(e + 1) || "0"}`;
}

/** The exact decimal value of a positive finite double: its digits, and the exponent of the first. */
function exactDecimal(value: number): { digits: string; exponent: number } {
  const bits = new DataView(new Float64Array([value]).buffer).getBigUint64(0, true);
  const biased = Number(bits >> 52n);
  const fraction = bits & ((1n << 52n) - 1n);
  const mantissa = biased === 0 ? fraction : fraction | (1n << 52n);
  const binaryExponent = (biased === 0 ? 1 : biased) - 1075;
  // mantissa * 2^e is mantissa * 5^-e / 10^-e when e < 0.
  const digits = binaryExponent >= 0 ? (mantissa << BigInt(binaryExponent)).toString() : (mantissa * 5n ** BigInt(-binaryExponent)).toString();
  const scale = binaryExponent >= 0 ? 0 : -binaryExponent;
  const trimmed = digits.replace(/0+$/, "");
  return { digits: trimmed, exponent: digits.length - 1 - scale };
}

/** `exact` rounded to `n` significant digits, half to even: its `n` digits, and the exponent of the first. */
function roundDecimal(exact: { digits: string; exponent: number }, n: number): [string, number] {
  const head = exact.digits.slice(0, n).padEnd(n, "0");
  const rest = exact.digits.slice(n);
  const up = rest.length > 0 && (rest[0] > "5" || (rest[0] === "5" && (/[1-9]/.test(rest.slice(1)) || Number(head[n - 1]) % 2 === 1)));
  if (!up) return [head, exact.exponent];
  const rounded = (BigInt(head) + 1n).toString();
  return rounded.length > n ? [rounded.slice(0, n), exact.exponent + 1] : [rounded, exact.exponent];
}

/** `significand` × `base`^`exp` rounded to the nearest float or double, ties to even; Infinity when it overflows. */
export function roundToBinary(significand: bigint, exp: number, base: bigint, isFloat: boolean): number {
  if (significand === 0n) return 0;
  const [precision, minUlp, maxExp] = isFloat ? [24, -149, 128] : [53, -1074, 1024];
  const bitLength = (x: bigint) => x.toString(2).length;
  // Far outside the range, skip the exact arithmetic: the value is surely infinite or zero.
  const log2 = base === 2n ? bitLength(significand) + exp : (significand.toString().length + exp) * Math.log2(10);
  if (log2 > maxExp + 64) return Infinity;
  if (log2 < minUlp - 64) return 0;
  const scale = base ** BigInt(Math.abs(exp));
  const [num, den] = exp >= 0 ? [significand * scale, 1n] : [significand, scale];
  // 2^e <= num/den < 2^(e+1)
  let e = bitLength(num) - bitLength(den);
  if (e >= 0 ? num < den << BigInt(e) : num << BigInt(-e) < den) e--;
  const ulp = Math.max(e - (precision - 1), minUlp);
  const [n, d] = ulp >= 0 ? [num, den << BigInt(ulp)] : [num << BigInt(-ulp), den];
  let m = n / d;
  const twiceRest = (n - m * d) * 2n;
  if (twiceRest > d || (twiceRest === d && (m & 1n) === 1n)) m++;
  if (m === 0n) return 0;
  if (ulp + bitLength(m) > maxExp) return Infinity;
  return Number(m) * 2 ** ulp;
}
