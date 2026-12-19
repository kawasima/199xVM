import { lex } from "./lexer.js";
import { parseAll } from "./parser.js";
import type {
  ClassDecl,
  ClassType,
  Expr,
  FieldDecl,
  MethodDecl,
  ParamDecl,
  Stmt,
  SwitchCase,
  SwitchLabel,
  Type,
  TypeParam,
} from "./ast.js";
import {
  getKnownClassInfo,
  hasKnownMethodOwnerPrefix,
  knownMethodsDeclaredBy,
  knownMethodsOf,
  setMethodRegistry,
} from "./method-registry.js";
import type { MethodSig } from "./method-registry.js";
import {
  asSuper,
  classBindings,
  classTypeOf,
  erasureOfParam,
  eraseVars,
  functionTypeArg,
  parseClassSignature,
  parseFieldSignature,
  parseMethodSignature,
  substitute,
  typeVarErasures,
  unify,
  upperBound,
} from "./generics.js";
import type { Bindings, GenericClass, GenericEnv, GenericMethod } from "./generics.js";
import { binaryTypeName } from "./type-names.js";
import { computeCodeLimits, methodDescriptorSlots } from "./code-limits.js";

/** The single abstract method of a functional interface, erased (JLS 9.8). */
interface FunctionalSig {
  samMethod: string;
  params: Type[];
  returnType: Type;
}
export { setMethodRegistry };

// ============================================================================
// Code Generator — produces JVM .class file bytes
// ============================================================================

// Constant pool builder
interface CpEntry {
  tag: number;
  data: number[];
}

class ConstantPoolBuilder {
  private entries: CpEntry[] = [{ tag: 0, data: [] }]; // index 0 placeholder
  private utf8Cache = new Map<string, number>();
  private memberDescriptors = new Map<number, string>();

  descriptorOf(index: number): string {
    const descriptor = this.memberDescriptors.get(index);
    if (descriptor === undefined) throw new Error(`Constant #${index} has no descriptor`);
    return descriptor;
  }

  get count(): number { return this.entries.length; }

  addUtf8(s: string): number {
    const cached = this.utf8Cache.get(s);
    if (cached !== undefined) return cached;
    const bytes = new TextEncoder().encode(s);
    const data: number[] = [(bytes.length >> 8) & 0xff, bytes.length & 0xff, ...bytes];
    const idx = this.entries.length;
    this.entries.push({ tag: 1, data });
    this.utf8Cache.set(s, idx);
    return idx;
  }

  addInteger(v: number): number {
    const data = [(v >> 24) & 0xff, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];
    const idx = this.entries.length;
    this.entries.push({ tag: 3, data });
    return idx;
  }

  addFloat(v: number): number {
    const buf = new ArrayBuffer(4);
    new DataView(buf).setFloat32(0, v);
    const bytes = new Uint8Array(buf);
    const data = [bytes[0], bytes[1], bytes[2], bytes[3]];
    const idx = this.entries.length;
    this.entries.push({ tag: 4, data });
    return idx;
  }

  addDouble(v: number): number {
    const buf = new ArrayBuffer(8);
    new DataView(buf).setFloat64(0, v);
    const bytes = new Uint8Array(buf);
    const data = [...bytes];
    const idx = this.entries.length;
    this.entries.push({ tag: 6, data });
    this.entries.push({ tag: 0, data: [] }); // occupies 2 CP entries
    return idx;
  }

  addLong(v: bigint): number {
    const buf = new DataView(new ArrayBuffer(8));
    buf.setBigInt64(0, v);
    const data = [...new Uint8Array(buf.buffer)];
    const idx = this.entries.length;
    this.entries.push({ tag: 5, data });
    // Long/Double constants occupy two entries; add a placeholder
    this.entries.push({ tag: 0, data: [] });
    return idx;
  }

  addClass(name: string): number {
    const nameIdx = this.addUtf8(name);
    const idx = this.entries.length;
    this.entries.push({ tag: 7, data: [(nameIdx >> 8) & 0xff, nameIdx & 0xff] });
    return idx;
  }

  addString(s: string): number {
    const strIdx = this.addUtf8(s);
    const idx = this.entries.length;
    this.entries.push({ tag: 8, data: [(strIdx >> 8) & 0xff, strIdx & 0xff] });
    return idx;
  }

  addNameAndType(name: string, descriptor: string): number {
    const nameIdx = this.addUtf8(name);
    const descIdx = this.addUtf8(descriptor);
    const idx = this.entries.length;
    this.entries.push({ tag: 12, data: [
      (nameIdx >> 8) & 0xff, nameIdx & 0xff,
      (descIdx >> 8) & 0xff, descIdx & 0xff,
    ]});
    return idx;
  }

  addFieldref(className: string, fieldName: string, descriptor: string): number {
    const classIdx = this.addClass(className);
    const natIdx = this.addNameAndType(fieldName, descriptor);
    const idx = this.entries.length;
    this.entries.push({ tag: 9, data: [
      (classIdx >> 8) & 0xff, classIdx & 0xff,
      (natIdx >> 8) & 0xff, natIdx & 0xff,
    ]});
    this.memberDescriptors.set(idx, descriptor);
    return idx;
  }

  addMethodref(className: string, methodName: string, descriptor: string): number {
    const classIdx = this.addClass(className);
    const natIdx = this.addNameAndType(methodName, descriptor);
    const idx = this.entries.length;
    this.entries.push({ tag: 10, data: [
      (classIdx >> 8) & 0xff, classIdx & 0xff,
      (natIdx >> 8) & 0xff, natIdx & 0xff,
    ]});
    this.memberDescriptors.set(idx, descriptor);
    return idx;
  }

  addInterfaceMethodref(className: string, methodName: string, descriptor: string): number {
    const classIdx = this.addClass(className);
    const natIdx = this.addNameAndType(methodName, descriptor);
    const idx = this.entries.length;
    this.entries.push({ tag: 11, data: [
      (classIdx >> 8) & 0xff, classIdx & 0xff,
      (natIdx >> 8) & 0xff, natIdx & 0xff,
    ]});
    this.memberDescriptors.set(idx, descriptor);
    return idx;
  }

  addMethodHandle(referenceKind: number, referenceIndex: number): number {
    const idx = this.entries.length;
    this.entries.push({ tag: 15, data: [referenceKind & 0xff, (referenceIndex >> 8) & 0xff, referenceIndex & 0xff] });
    return idx;
  }

  addMethodType(descriptor: string): number {
    const descIdx = this.addUtf8(descriptor);
    const idx = this.entries.length;
    this.entries.push({ tag: 16, data: [(descIdx >> 8) & 0xff, descIdx & 0xff] });
    return idx;
  }

  addInvokeDynamic(bootstrapMethodAttrIndex: number, name: string, descriptor: string): number {
    const natIdx = this.addNameAndType(name, descriptor);
    const idx = this.entries.length;
    this.entries.push({ tag: 18, data: [
      (bootstrapMethodAttrIndex >> 8) & 0xff, bootstrapMethodAttrIndex & 0xff,
      (natIdx >> 8) & 0xff, natIdx & 0xff,
    ]});
    this.memberDescriptors.set(idx, descriptor);
    return idx;
  }

  serialize(): number[] {
    const out: number[] = [];
    // count (u16)
    const count = this.entries.length;
    out.push((count >> 8) & 0xff, count & 0xff);
    for (let i = 1; i < count; i++) {
      const e = this.entries[i];
      if (e.tag === 0) continue; // placeholder for long/double second slot — no bytes emitted
      out.push(e.tag, ...e.data);
    }
    return out;
  }
}

// Bytecode emitter
class BytecodeEmitter {
  constructor(readonly cp: ConstantPoolBuilder) {}
  code: number[] = [];
  exceptionTable: { startPc: number; endPc: number; handlerPc: number; catchType: number }[] = [];
  /**
   * Whether the next instruction can be reached. After goto, return or athrow
   * nothing is emitted until a branch is patched to land here or a handler
   * starts, so the method holds no unreachable code (JVMS 4.10.1 needs a
   * stack map frame for any).
   */
  alive = true;

  emit(byte: number) { if (this.alive) this.code.push(byte); }
  emitU16(v: number) { if (this.alive) this.code.push((v >> 8) & 0xff, v & 0xff); }

  get pc(): number { return this.code.length; }

  emitIconst(v: number) {
    if (v >= -1 && v <= 5) {
      this.emit(0x03 + v); // iconst_<n> (iconst_m1 = 0x02, iconst_0 = 0x03)
      if (v === -1) this.code[this.code.length - 1] = 0x02;
      else this.code[this.code.length - 1] = 0x03 + v;
    } else if (v >= -128 && v <= 127) {
      this.emit(0x10); // bipush
      this.emit(v & 0xff);
    } else if (v >= -32768 && v <= 32767) {
      this.emit(0x11); // sipush
      this.emitU16(v & 0xffff);
    } else {
      // Use ldc with integer constant
      return false; // caller should handle via ldc
    }
    return true;
  }


  emitFload(idx: number) {
    if (idx <= 3) this.emit(0x22 + idx); // fload_0..3
    else { this.emit(0x17); this.emit(idx); }
  }

  emitFstore(idx: number) {
    if (idx <= 3) this.emit(0x43 + idx); // fstore_0..3
    else { this.emit(0x38); this.emit(idx); }
  }

  emitDload(idx: number) {
    if (idx <= 3) this.emit(0x26 + idx); // dload_0..3
    else { this.emit(0x18); this.emit(idx); }
  }

  emitDstore(idx: number) {
    if (idx <= 3) this.emit(0x47 + idx); // dstore_0..3
    else { this.emit(0x39); this.emit(idx); }
  }

  emitFconst(v: number): void {
    if (Object.is(v, 0)) this.emit(0x0b); // fconst_0
    else if (v === 1.0) this.emit(0x0c); // fconst_1
    else if (v === 2.0) this.emit(0x0d); // fconst_2
    else this.emitLdc(this.cp.addFloat(v));
  }

  emitDconst(v: number): void {
    if (Object.is(v, 0)) this.emit(0x0e); // dconst_0
    else if (v === 1.0) this.emit(0x0f); // dconst_1
    else { this.emit(0x14); this.emitU16(this.cp.addDouble(v)); } // ldc2_w
  }

  emitLconst(v: bigint): void {
    if (v === 0n) this.emit(0x09); // lconst_0
    else if (v === 1n) this.emit(0x0a); // lconst_1
    else { this.emit(0x14); this.emitU16(this.cp.addLong(v)); } // ldc2_w
  }

  emitLdc(cpIdx: number) {
    if (cpIdx <= 255) {
      this.emit(0x12); // ldc
      this.emit(cpIdx);
    } else {
      this.emit(0x13); // ldc_w
      this.emitU16(cpIdx);
    }
  }

  emitAload(idx: number) {
    if (idx <= 3) this.emit(0x2a + idx); // aload_0..3
    else { this.emit(0x19); this.emit(idx); }
  }

  emitAstore(idx: number) {
    if (idx <= 3) this.emit(0x4b + idx); // astore_0..3
    else { this.emit(0x3a); this.emit(idx); }
  }

  emitIload(idx: number) {
    if (idx <= 3) this.emit(0x1a + idx); // iload_0..3
    else { this.emit(0x15); this.emit(idx); }
  }

  emitIstore(idx: number) {
    if (idx <= 3) this.emit(0x3b + idx); // istore_0..3
    else { this.emit(0x36); this.emit(idx); }
  }

  emitLload(idx: number) {
    if (idx <= 3) this.emit(0x1e + idx); // lload_0..3
    else { this.emit(0x16); this.emit(idx); }
  }

  emitLstore(idx: number) {
    if (idx <= 3) this.emit(0x3f + idx); // lstore_0..3
    else { this.emit(0x37); this.emit(idx); }
  }

  emitInvoke(opcode: number, ref: number) {
    this.emit(opcode);
    this.emitU16(ref);
    if (opcode === 0xb9) { this.emit(methodDescriptorSlots(this.cp.descriptorOf(ref)).args + 1); this.emit(0); }
    if (opcode === 0xba) { this.emit(0); this.emit(0); }
  }

  /** A branch whose offset `patchBranch` fills in; -1 when the branch is unreachable. */
  emitBranch(opcode: number): number {
    if (!this.alive) return -1;
    this.emit(opcode);
    const patchPos = this.code.length;
    this.emitU16(0);
    if (opcode === 0xa7) this.alive = false; // goto
    return patchPos;
  }

  /** Point the branch at `targetPc`; a branch to the current pc makes the code here reachable. */
  patchBranch(patchPos: number, targetPc: number) {
    if (patchPos < 0) return;
    const offset = targetPc - (patchPos - 1);
    this.code[patchPos] = (offset >> 8) & 0xff;
    this.code[patchPos + 1] = offset & 0xff;
    if (targetPc === this.pc) this.alive = true;
  }

  /** Start code that a jump not emitted here reaches, such as an exception handler, returning its pc. */
  startTarget(reachable: boolean): number {
    this.alive = reachable;
    return this.pc;
  }

  emitAthrow() {
    this.emit(0xbf);
    this.alive = false;
  }

  emitReturn(type: Type) {
    if (type === "void") this.emit(0xb1);
    else if (type === "long") this.emit(0xad); // lreturn
    else if (type === "float") this.emit(0xae); // freturn
    else if (type === "double") this.emit(0xaf); // dreturn
    else if (type === "int" || type === "boolean" || type === "short" || type === "byte" || type === "char") this.emit(0xac);
    else this.emit(0xb0); // areturn
    this.alive = false;
  }

}

// Type descriptor helpers
function typeToDescriptor(t: Type): string {
  if (t === "int") return "I";
  if (t === "long") return "J";
  if (t === "short") return "S";
  if (t === "byte") return "B";
  if (t === "char") return "C";
  if (t === "float") return "F";
  if (t === "double") return "D";
  if (t === "boolean") return "Z";
  if (t === "void") return "V";
  if (t === "String") return "Ljava/lang/String;";
  if (typeof t === "object" && "className" in t) return `L${t.className.replace(/\./g, "/")};`;
  if (typeof t === "object" && "array" in t) return `[${typeToDescriptor(t.array)}`;
  return "Ljava/lang/Object;";
}

function methodDescriptor(params: ParamDecl[], returnType: Type): string {
  return "(" + params.map(p => typeToDescriptor(p.type)).join("") + ")" + typeToDescriptor(returnType);
}

function enumConstructorDescriptor(paramTypes: Type[]): string {
  return "(Ljava/lang/String;I" + paramTypes.map(typeToDescriptor).join("") + ")V";
}

/** Local variable slots a value of type `t` takes: two for long and double (JVMS 2.6.1). */
function slotSize(t: Type): number {
  return t === "long" || t === "double" ? 2 : 1;
}

/** Locals for `params` starting at slot `first`, and the slot after them. */
function parameterLocals(params: ParamDecl[], first: number): { locals: LocalVar[]; nextSlot: number } {
  const locals: LocalVar[] = [];
  let slot = first;
  for (const p of params) {
    locals.push({ name: p.name, type: p.type, slot });
    slot += slotSize(p.type);
  }
  return { locals, nextSlot: slot };
}

function isRefType(t: Type): boolean {
  return !isPrimitiveType(t) && t !== "void";
}

function isPrimitiveType(t: Type): boolean {
  return t === "int" || t === "long" || t === "short" || t === "byte" || t === "char"
    || t === "float" || t === "double" || t === "boolean";
}

function sameType(a: Type, b: Type): boolean {
  if (a === b) return true;
  if (typeof a === "object" && typeof b === "object") {
    if ("className" in a && "className" in b) return a.className === b.className;
    if ("array" in a && "array" in b) return sameType(a.array, b.array);
  }
  return false;
}

function isKnownClass(ctx: CompileContext, cls: string): boolean {
  return cls === "java/lang/Object" || ctx.classSupers.has(cls) || !!getKnownClassInfo(cls);
}

/** Map from primitive type to its wrapper class and unbox method. */
const UNBOX_INFO: Record<string, { wrapper: string; method: string; desc: string }> = {
  int:     { wrapper: "java/lang/Integer",   method: "intValue",     desc: "()I" },
  long:    { wrapper: "java/lang/Long",      method: "longValue",    desc: "()J" },
  float:   { wrapper: "java/lang/Float",     method: "floatValue",   desc: "()F" },
  double:  { wrapper: "java/lang/Double",    method: "doubleValue",  desc: "()D" },
  boolean: { wrapper: "java/lang/Boolean",   method: "booleanValue", desc: "()Z" },
  byte:    { wrapper: "java/lang/Byte",      method: "byteValue",    desc: "()B" },
  short:   { wrapper: "java/lang/Short",     method: "shortValue",   desc: "()S" },
  char:    { wrapper: "java/lang/Character", method: "charValue",    desc: "()C" },
};

const BOX_INFO: Record<string, { wrapper: string; desc: string }> = {
  int:     { wrapper: "java/lang/Integer",   desc: "(I)Ljava/lang/Integer;" },
  long:    { wrapper: "java/lang/Long",      desc: "(J)Ljava/lang/Long;" },
  float:   { wrapper: "java/lang/Float",     desc: "(F)Ljava/lang/Float;" },
  double:  { wrapper: "java/lang/Double",    desc: "(D)Ljava/lang/Double;" },
  boolean: { wrapper: "java/lang/Boolean",   desc: "(Z)Ljava/lang/Boolean;" },
  byte:    { wrapper: "java/lang/Byte",      desc: "(B)Ljava/lang/Byte;" },
  short:   { wrapper: "java/lang/Short",     desc: "(S)Ljava/lang/Short;" },
  char:    { wrapper: "java/lang/Character", desc: "(C)Ljava/lang/Character;" },
};

/**
 * The type of a conditional expression whose operands have types `a` and `b`
 * (JLS 15.25): boolean, a numeric type, or else the boxed operands' least
 * upper bound. `bExpr`, when given, is the operand of type `b`, for the rule
 * that an int constant does not widen a byte, short or char operand.
 */
function mergeTernaryType(ctx: CompileContext, a: Type, b: Type, aExpr?: Expr, bExpr?: Expr): Type {
  if (sameType(a, b)) return a;
  if (isBooleanType(ctx, a) && isBooleanType(ctx, b)) return "boolean";
  const pa = isPrimitiveType(a) ? a : unboxedType(ctx, a);
  const pb = isPrimitiveType(b) ? b : unboxedType(ctx, b);
  if (pa && pb && pa !== "boolean" && pb !== "boolean") {
    if ((pa === "byte" && pb === "short") || (pa === "short" && pb === "byte")) return "short";
    const fits = (t: Type, other: Type, otherExpr?: Expr) => {
      if ((t !== "byte" && t !== "short" && t !== "char") || other !== "int" || !otherExpr) return false;
      const value = constantValue(ctx, otherExpr);
      return typeof value === "number" && narrowPrimitive(value, t) === value;
    };
    if (fits(pa, pb, bExpr)) return pa;
    if (fits(pb, pa, aExpr)) return pb;
    return binaryPromotion(ctx, pa, pb)!;
  }
  const ra = isPrimitiveType(a) ? boxedType(a)! : a;
  const rb = isPrimitiveType(b) ? boxedType(b)! : b;
  if (ra === "null") return rb;
  if (rb === "null") return ra;
  if (isSubtypeOf(ctx, ra, rb)) return ra;
  if (isSubtypeOf(ctx, rb, ra)) return rb;
  const cls = toInternalClassName(ctx, ra);
  const common = cls && ownerSearchOrder(ctx, cls).find(c => isSubtypeOf(ctx, { className: c }, rb));
  return { className: common || "java/lang/Object" };
}

/** Resolve a simple class name against wildcard (on-demand) package imports. */
function resolveWildcardImport(name: string, packageImports: string[]): string | undefined {
  if (!/^[A-Z]/.test(name) || packageImports.length === 0) return undefined;
  const matches = new Set<string>();
  for (const pkg of packageImports) {
    // `import p.*` imports p's classes, `import T.*` T's member types.
    const candidate = hasKnownMethodOwnerPrefix(pkg) ? `${pkg}$${name}` : `${pkg}/${name}`;
    if (hasKnownMethodOwnerPrefix(candidate)) {
      matches.add(candidate);
      if (matches.size > 1) {
        throw new Error(`Ambiguous class name '${name}': found in ${[...matches].join(" and ")}`);
      }
    }
  }
  return matches.size === 1 ? matches.values().next().value! : undefined;
}

/** What resolves type names in a class: its imports and the classes of its compilation unit. */
interface TypeNameScope {
  importMap: Map<string, string>;
  packageImports: string[];
  classDecls: { has(name: string): boolean };
}

/** The class a simple type name names in `scope` (JLS 6.5.5.1), if any. */
function resolveSimpleTypeName(scope: TypeNameScope, name: string): string | undefined {
  const explicit = scope.importMap.get(name);
  if (explicit) return explicit;
  if (scope.classDecls.has(name)) return name;
  const javaLangCandidate = `java/lang/${name}`;
  if (scope.packageImports.includes("java/lang") && hasKnownMethodOwnerPrefix(javaLangCandidate)) {
    return javaLangCandidate;
  }
  return resolveWildcardImport(name, scope.packageImports);
}

function isTypeName(scope: TypeNameScope, internalName: string): boolean {
  return scope.classDecls.has(internalName) || hasKnownMethodOwnerPrefix(internalName) || !!getKnownClassInfo(internalName);
}

/**
 * The internal name of the type `name` names in `scope`: simple, qualified
 * (`Map.Entry`, `java.util.Map.Entry`) or already internal. A name that
 * does not resolve is kept, with a qualified one read as a package path.
 */
function resolveTypeName(scope: TypeNameScope, name: string): string {
  if (name.includes("/")) return name;
  if (!name.includes(".")) return resolveSimpleTypeName(scope, name) ?? name;
  return binaryTypeName(name, simple => resolveSimpleTypeName(scope, simple), c => isTypeName(scope, c))
    ?? name.replace(/\./g, "/");
}

function resolveClassName(ctx: CompileContext, name: string): string {
  return resolveTypeName(ctx, name);
}

// ---------------------------------------------------------------------------
// Generic types. A type's `className` is its erasure; the functions below
// follow the type arguments beside it (generics.ts) so that expressions get
// their generic types (JLS 4.5.2), and code casts where javac would.
// ---------------------------------------------------------------------------

const parsedClassSignatures = new Map<string, GenericClass | null>();
const parsedMethodSignatures = new Map<string, GenericMethod | null>();
const parsedFieldSignatures = new Map<string, Type | null>();

function parsedClassSignature(signature: string): GenericClass | undefined {
  let g = parsedClassSignatures.get(signature);
  if (g === undefined) {
    try {
      g = parseClassSignature(signature);
    } catch {
      g = null;
    }
    parsedClassSignatures.set(signature, g);
  }
  return g ?? undefined;
}

/** Type variable erasures of a loaded class, for parsing its member signatures. */
function knownClassVars(owner: string): { classSig: string; vars: Map<string, string> } {
  const classSig = getKnownClassInfo(owner)?.signature ?? "";
  return { classSig, vars: typeVarErasures(classSig ? parsedClassSignature(classSig)?.typeParams ?? [] : []) };
}

function sameErasure(a: Type[], b: Type[]): boolean {
  return a.length === b.length && a.every((t, i) => typeToDescriptor(t) === typeToDescriptor(b[i]));
}

/**
 * The generic form of a loaded method from its Signature attribute, used only
 * when it erases to the method's descriptor (a constructor of an inner class,
 * for one, has parameters its signature leaves out).
 */
function knownMethodGeneric(sig: MethodSig): GenericMethod | undefined {
  if (!sig.signature) return undefined;
  const { classSig, vars } = knownClassVars(sig.owner);
  const descriptor = sig.paramTypes.map(typeToDescriptor).join("") + typeToDescriptor(sig.returnType);
  const key = `${classSig}\0${sig.signature}\0${descriptor}`;
  let g = parsedMethodSignatures.get(key);
  if (g === undefined) {
    g = null;
    try {
      const parsed = parseMethodSignature(sig.signature, vars);
      if (sameErasure(parsed.params, sig.paramTypes) && sameErasure([parsed.returnType], [sig.returnType])) g = parsed;
    } catch {
      g = null;
    }
    parsedMethodSignatures.set(key, g);
  }
  return g ?? undefined;
}

/** The generic type of a loaded field, when its Signature attribute erases to its descriptor. */
function knownFieldGeneric(owner: string, field: { descriptor: string; signature?: string }): Type | undefined {
  if (!field.signature) return undefined;
  const { classSig, vars } = knownClassVars(owner);
  const key = `${classSig}\0${field.signature}\0${field.descriptor}`;
  let t = parsedFieldSignatures.get(key);
  if (t === undefined) {
    t = null;
    try {
      const parsed = parseFieldSignature(field.signature, vars);
      if (typeToDescriptor(parsed) === field.descriptor) t = parsed;
    } catch {
      t = null;
    }
    parsedFieldSignatures.set(key, t);
  }
  return t ?? undefined;
}

/** Type parameters and generic supertypes of `cls`, from the source or a loaded class file. */
function genericClassOf(ctx: CompileContext, cls: string): GenericClass | undefined {
  const decl = ctx.classDecls.get(cls);
  if (decl) {
    return {
      typeParams: decl.typeParams ?? [],
      superType: decl.superType ?? { className: decl.superClass },
      interfaces: decl.interfaceTypes ?? (decl.interfaces ?? []).map(className => ({ className })),
    };
  }
  const info = getKnownClassInfo(cls);
  if (!info) return undefined;
  const parsed = info.signature ? parsedClassSignature(info.signature) : undefined;
  if (parsed) return parsed;
  return {
    typeParams: [],
    ...(info.superClass ? { superType: { className: info.superClass } } : {}),
    interfaces: info.interfaces.map(className => ({ className })),
  };
}

function genericEnv(ctx: CompileContext): GenericEnv {
  return {
    resolve: name => resolveClassName(ctx, name),
    genericClass: cls => genericClassOf(ctx, cls),
    isSubtype: (sup, sub) => isSubtypeOf(ctx, sup, sub),
  };
}

function typeVarType(p: TypeParam): ClassType {
  return { className: erasureOfParam(p).className, typeVar: p.name };
}

/** The type of `this` in the class being compiled: its class, parameterized by its own type variables. */
function thisType(ctx: CompileContext): ClassType {
  const params = ctx.classDecls.get(ctx.className)?.typeParams;
  return params?.length ? { className: ctx.className, typeArgs: params.map(typeVarType) } : { className: ctx.className };
}

/** Names of the type parameters of class `cls`. */
function classTypeVarNames(ctx: CompileContext, cls: string): string[] {
  return (genericClassOf(ctx, cls)?.typeParams ?? []).map(p => p.name);
}

/**
 * Bindings for the type variables of `owner` as a member of `receiver`
 * (JLS 4.5.2), or undefined when `owner` is not a supertype of `receiver`.
 */
function memberBindings(ctx: CompileContext, receiver: Type, owner: string): Bindings | undefined {
  const recv = classTypeOf(receiver);
  if (!recv) return undefined;
  const env = genericEnv(ctx);
  const view = asSuper(env, recv, owner);
  return view ? classBindings(env, view, owner) : undefined;
}

/**
 * The type of a member declared with `declared` in `owner`, accessed through
 * `receiver`. Type variables of `owner` that the receiver does not bind are
 * erased, as for a raw type (JLS 4.8).
 */
function memberType(ctx: CompileContext, declared: Type, owner: string, receiver: Type | undefined): Type {
  const bindings = receiver ? memberBindings(ctx, receiver, owner) : undefined;
  if (!bindings) {
    const ownerVars = classTypeVarNames(ctx, owner);
    return ownerVars.length > 0 ? eraseVars(declared, name => !ownerVars.includes(name)) : declared;
  }
  return substitute(declared, bindings);
}

/**
 * Parameter types and result type of `m` invoked with `argTypes`: the
 * receiver's type arguments substituted for the class's type variables, and
 * the method's own type variables inferred from the arguments (JLS 18.5.1,
 * simplified), lambdas last since their parameter types come from the rest.
 * A variable that nothing binds is erased. A constructor invoked through a
 * diamond (`new Box<>(x)`) infers the class's type arguments the same way.
 */
function instantiateMethod(
  ctx: CompileContext,
  m: MethodOverload,
  varargs: boolean,
  receiver: Type | undefined,
  argTypes: Type[],
  args: Expr[],
): { paramTypes: Type[]; resultType: Type } {
  const isCtor = m.name === "<init>";
  const recv = receiver ? classTypeOf(receiver) : undefined;
  const ownerParams = genericClassOf(ctx, m.owner)?.typeParams ?? [];
  const vars = new Set((m.typeParams ?? []).map(p => p.name));
  const bindings: Bindings = new Map();
  const diamond = isCtor && recv?.typeArgs?.length === 0;
  if (diamond) {
    for (const p of ownerParams) vars.add(p.name);
  } else if (!m.isStatic && ownerParams.length > 0) {
    const fromReceiver = recv && (!isCtor || recv.typeArgs) ? memberBindings(ctx, recv, m.owner) : undefined;
    if (fromReceiver) for (const [k, v] of fromReceiver) bindings.set(k, v);
    else for (const p of ownerParams) vars.add(p.name);
  }
  if (vars.size > 0 && argTypes.length > 0) {
    const params = invocationParamTypes(m, argTypes.length, varargs).map(p => substitute(p, bindings));
    inferTypeArgs(ctx, params, argTypes, args, vars, bindings);
  }
  const keep = (name: string) => !vars.has(name) || bindings.has(name);
  const inst = (t: Type) => substitute(eraseVars(t, keep), bindings);
  const resultType: Type = !isCtor ? inst(m.returnType)
    : ownerParams.length > 0 && (diamond || recv?.typeArgs?.length)
      ? { className: m.owner, typeArgs: ownerParams.map(p => bindings.get(p.name) ?? erasureOfParam(p)) }
      : { className: m.owner };
  return { paramTypes: m.paramTypes.map(inst), resultType };
}

function inferTypeArgs(
  ctx: CompileContext,
  params: Type[],
  argTypes: Type[],
  args: Expr[],
  vars: Set<string>,
  bindings: Bindings,
): void {
  const env = genericEnv(ctx);
  const inferred: Bindings = new Map();
  params.forEach((p, i) => {
    const arg = args[i];
    if (arg && (isFunctionalArg(arg) || arg.kind === "nullLit")) return;
    unify(env, p, argTypes[i], vars, inferred);
  });
  params.forEach((p, i) => {
    const arg = args[i];
    if (!arg || !isFunctionalArg(arg)) return;
    const fn = functionTypeOf(ctx, substitute(p, inferred));
    if (!fn || fn.returnType === "void") return;
    const result = functionalArgResultType(ctx, arg, fn.params);
    if (result && result !== "void") unify(env, fn.returnType, result, vars, inferred);
  });
  for (const [k, v] of inferred) bindings.set(k, v);
}

/** Function type of a functional interface type (JLS 9.9): its abstract method, with `t`'s type arguments in place. */
interface FunctionType {
  iface: string;
  sam: MethodOverload;
  params: Type[];
  returnType: Type;
}

function functionTypeOf(ctx: CompileContext, t: Type): FunctionType | undefined {
  const ct = classTypeOf(resolveTypeNames(ctx, t));
  if (!ct) return undefined;
  const iface = resolveClassName(ctx, ct.className);
  if (!isInterfaceType(ctx, iface)) return undefined;
  const sam = singleAbstractMethod(ctx, iface);
  if (!sam) return undefined;
  const bindings = memberBindings(ctx, ct, sam.owner);
  const fnBindings: Bindings = new Map();
  for (const [k, v] of bindings ?? []) fnBindings.set(k, functionTypeArg(v));
  const ownerVars = classTypeVarNames(ctx, sam.owner);
  const keep = (name: string) => !ownerVars.includes(name) || fnBindings.has(name);
  const inst = (x: Type) => substitute(eraseVars(x, keep), fnBindings);
  return { iface, sam, params: sam.paramTypes.map(inst), returnType: inst(sam.returnType) };
}

const OBJECT_PUBLIC_INSTANCE_METHODS = new Set([
  "toString()",
  "hashCode()",
  "equals(Ljava/lang/Object;)",
  "getClass()",
  "notify()",
  "notifyAll()",
  "wait()",
  "wait(J)",
  "wait(JI)",
]);

/**
 * The single abstract method of interface `iface` (JLS 9.8), or undefined
 * when it has none or several. Methods are compared by their parameter types
 * as members of `iface`, so a generic method and its override in a
 * subinterface count once, as do an abstract method and a default one that
 * overrides it.
 */
function singleAbstractMethod(ctx: CompileContext, iface: string): MethodOverload | undefined {
  const self: ClassType = { className: iface, typeArgs: (genericClassOf(ctx, iface)?.typeParams ?? []).map(typeVarType) };
  const seen = new Map<string, MethodOverload | null>();
  for (const owner of ownerSearchOrder(ctx, iface)) {
    if (owner === "java/lang/Object") continue;
    const bindings = memberBindings(ctx, self, owner) ?? new Map();
    for (const m of declaredMethods(ctx, owner)) {
      if (m.isStatic || m.name === "<init>") continue;
      const erased = `${m.name}(${m.paramTypes.map(typeToDescriptor).join("")})`;
      if (OBJECT_PUBLIC_INSTANCE_METHODS.has(erased)) continue;
      const key = `${m.name}(${m.paramTypes.map(p => typeToDescriptor(substitute(p, bindings))).join("")})`;
      if (!seen.has(key)) seen.set(key, m.isAbstract ? m : null);
    }
  }
  const abstract = [...seen.values()].filter((m): m is MethodOverload => m !== null);
  return abstract.length === 1 ? abstract[0] : undefined;
}

/**
 * The type a lambda body or a method reference produces for a function type
 * with `params`, or undefined when it cannot be told. Used only to infer type
 * arguments, so an error while typing the body just leaves them uninferred.
 */
function functionalArgResultType(ctx: CompileContext, arg: Expr, params: Type[]): Type | undefined {
  try {
    if (arg.kind === "lambda") return lambdaBodyType(ctx, arg, params);
    if (arg.kind === "methodRef") return methodRefResultType(ctx, arg, params);
  } catch {
    return undefined;
  }
  return undefined;
}

/** A context for typing a lambda body: the enclosing locals plus the lambda's parameters. */
function lambdaBodyContext(ctx: CompileContext, lambda: Expr & { kind: "lambda" }, params: Type[]): CompileContext {
  const locals = [
    ...ctx.locals,
    ...lambda.params.map((name, i) => ({ name, type: params[i] ?? OBJECT_TYPE, slot: -1, synthetic: true })),
  ];
  return { ...ctx, locals };
}

function lambdaBodyType(ctx: CompileContext, lambda: Expr & { kind: "lambda" }, params: Type[]): Type | undefined {
  const lctx = lambdaBodyContext(ctx, lambda, params);
  if (lambda.bodyExpr) return inferType(lctx, lambda.bodyExpr);
  return blockResultType(lctx, lambda.bodyStmts ?? []);
}

/** The type of the first `return e;` in `stmts`, typing locals declared before it. */
function blockResultType(ctx: CompileContext, stmts: Stmt[]): Type | undefined {
  for (const stmt of stmts) {
    if (stmt.kind === "varDecl") {
      const type = stmt.isVar && stmt.init ? inferType(ctx, stmt.init) : stmt.type;
      ctx.locals.push({ name: stmt.name, type, slot: -1, synthetic: true });
      continue;
    }
    if (stmt.kind === "return") return stmt.value ? inferType(ctx, stmt.value) : "void";
    for (const nested of nestedStatementLists(stmt)) {
      const t = blockResultType({ ...ctx, locals: [...ctx.locals] }, nested);
      if (t !== undefined) return t;
    }
  }
  return undefined;
}

/** Statement lists nested directly in `stmt` that run in the same method body. */
function nestedStatementLists(stmt: Stmt): Stmt[][] {
  switch (stmt.kind) {
    case "block": return [stmt.stmts];
    case "if": return stmt.else_ ? [stmt.then, stmt.else_] : [stmt.then];
    case "while": case "doWhile": case "for": case "synchronized": return [stmt.body];
    case "forEach": return [stmt.body];
    case "labeled": return [[stmt.stmt]];
    case "tryCatch": return [stmt.tryBody, ...stmt.catches.map(c => c.body), ...(stmt.finallyBody ? [stmt.finallyBody] : [])];
    case "switch": return stmt.cases.map(c => c.stmts ?? []);
    default: return [];
  }
}

/** The result type of method reference `ref` for a function type with `params` (JLS 15.13.2). */
function methodRefResultType(ctx: CompileContext, ref: Expr & { kind: "methodRef" }, params: Type[]): Type | undefined {
  const classRef = staticClassRefOf(ctx, ref.target);
  if (ref.isConstructor) {
    if (!classRef) return undefined;
    return resolveMethodCandidateByTypes(ctx, classRef, "<init>", params, false, [], { className: classRef, typeArgs: [] })?.resultType;
  }
  if (classRef) {
    const asStatic = resolveMethodCandidateByTypes(ctx, classRef, ref.method, params, true);
    if (asStatic) return asStatic.resultType;
    const [receiver, ...rest] = params;
    return resolveMethodCandidateByTypes(ctx, classRef, ref.method, rest, false, [], receiver)?.resultType;
  }
  const targetType = inferType(ctx, ref.target);
  const owner = toInternalClassName(ctx, targetType);
  return owner ? resolveMethodCandidateByTypes(ctx, owner, ref.method, params, false, [], targetType)?.resultType : undefined;
}

const OBJECT_TYPE: ClassType = { className: "java/lang/Object" };

/** The class a checkcast, instanceof or anewarray names for `t`: a class, or an array's descriptor (JVMS 4.4.1). */
function classRefOf(ctx: CompileContext, t: Type): string {
  if (t === "String") return "java/lang/String";
  if (typeof t === "object" && "array" in t) return resolvedDescriptor(ctx, t);
  if (typeof t === "object" && "className" in t) return resolveClassName(ctx, t.className);
  return "java/lang/Object";
}

/** `t` with the class names in it, its type arguments' included, resolved. */
function resolveTypeNames<T extends Type>(scope: TypeNameScope, t: T): T;
function resolveTypeNames(scope: TypeNameScope, t: Type): Type {
  if (typeof t !== "object") return t;
  if ("array" in t) return { array: resolveTypeNames(scope, t.array) };
  const className = resolveTypeName(scope, t.className);
  if (!t.typeArgs) return className === t.className ? t : { ...t, className };
  const typeArgs = t.typeArgs.map(arg =>
    typeof arg === "object" && "wildcard" in arg
      ? (arg.bound ? { ...arg, bound: resolveTypeNames(scope, arg.bound) } : arg)
      : resolveTypeNames(scope, arg));
  return { ...t, className, typeArgs };
}

function resolvedDescriptor(ctx: CompileContext, t: Type): string {
  if (typeof t === "object" && "array" in t) return `[${resolvedDescriptor(ctx, t.array)}`;
  if (typeof t === "object" && "className" in t) return `L${resolveClassName(ctx, t.className)};`;
  return typeToDescriptor(t);
}

function emitCheckcast(ctx: CompileContext, emitter: BytecodeEmitter, t: Type): void {
  emitter.emit(0xc0); // checkcast
  emitter.emitU16(ctx.cp.addClass(classRefOf(ctx, t)));
}

/**
 * A member declared with type `declared` was read as `actual`, its generic
 * type in this use; cast the value as javac does after erasure (JLS 4.6).
 */
function emitGenericCast(ctx: CompileContext, emitter: BytecodeEmitter, declared: Type, actual: Type): void {
  if (!isRefType(actual) || !isRefType(declared)) return;
  const target = classRefOf(ctx, actual);
  if (target === "java/lang/Object" || target === classRefOf(ctx, declared)) return;
  emitCheckcast(ctx, emitter, actual);
}

interface ResolvedMethodCandidate {
  owner: string;
  paramTypes: Type[];
  returnType: Type;
  isStatic: boolean;
  isInterface: boolean;
  /** The call is a variable-arity invocation: trailing arguments fill the last array parameter. */
  varargs?: boolean;
  /** The declaration, when the method is declared in the source being compiled. */
  decl?: MethodDecl;
  /** `paramTypes` with the type arguments of this invocation substituted. */
  instParamTypes?: Type[];
  /** The type of the invocation expression (JLS 15.12.3): the return type with type arguments substituted. */
  resultType?: Type;
  /** A signature polymorphic method (JVMS 2.9.3): its descriptor returns what the context of the call needs. */
  isSignaturePolymorphic?: boolean;
}

/**
 * A member method that a call may invoke, before overload resolution. Its
 * parameter and return types are the declared, generic ones; each erases
 * (through `className`) to the method's descriptor.
 */
interface MethodOverload {
  owner: string;
  name: string;
  paramTypes: Type[];
  returnType: Type;
  typeParams?: TypeParam[];
  isStatic: boolean;
  isPrivate: boolean;
  isAbstract: boolean;
  isInterface: boolean;
  isVarargs: boolean;
  isSignaturePolymorphic?: boolean;
  decl?: MethodDecl;
}

function ownerSearchOrder(ctx: CompileContext, startOwner: string): string[] {
  const classChain: string[] = [];
  const seenClass = new Set<string>();
  let cur: string | undefined = startOwner;
  while (cur && !seenClass.has(cur)) {
    seenClass.add(cur);
    classChain.push(cur);
    const decl = ctx.classDecls.get(cur);
    if (decl) cur = decl.superClass ? resolveClassName(ctx, decl.superClass) : undefined;
    else cur = superClassOf(ctx.classSupers, cur);
  }

  const interfaces: string[] = [];
  const seenIface = new Set<string>();
  const queue: string[] = [];
  for (const owner of classChain) {
    const decl = ctx.classDecls.get(owner);
    if (decl) {
      for (const itf of decl.interfaces ?? []) queue.push(resolveClassName(ctx, itf));
    } else {
      queue.push(...(getKnownClassInfo(owner)?.interfaces ?? []));
    }
  }
  while (queue.length > 0) {
    const itf = queue.shift()!;
    if (seenIface.has(itf)) continue;
    seenIface.add(itf);
    interfaces.push(itf);
    const decl = ctx.classDecls.get(itf);
    if (decl) {
      for (const parent of decl.interfaces ?? []) queue.push(resolveClassName(ctx, parent));
    } else {
      queue.push(...(getKnownClassInfo(itf)?.interfaces ?? []));
    }
  }

  // Every class ends at Object, and an interface has Object's public methods as
  // members (JLS 9.2), so Object closes the search either way.
  const order = [...classChain, ...interfaces];
  if (!seenClass.has("java/lang/Object")) order.push("java/lang/Object");
  return order;
}

/** Whether `cls` is an interface, from the source being compiled or loaded class files. */
function isInterfaceType(ctx: CompileContext, cls: string): boolean {
  const decl = ctx.classDecls.get(cls);
  if (decl) return decl.kind === "interface" || decl.kind === "annotation";
  return !!getKnownClassInfo(cls)?.isInterface;
}

/**
 * Emit invokestatic for `owner.method`. A static method of an interface must be
 * referenced through an InterfaceMethodref (JVMS 4.4.2, 6.5.invokestatic).
 */
type InvokeKind = "static" | "virtual" | "special";

/**
 * Compile `args` for `target` and invoke `method` through a symbolic
 * reference to `owner`. The reference is an InterfaceMethodref exactly when
 * `owner` is an interface, which also turns a virtual call into invokeinterface.
 */
function emitInvoke(
  ctx: CompileContext,
  emitter: BytecodeEmitter,
  kind: InvokeKind,
  owner: string,
  method: string,
  target: ResolvedMethodCandidate,
  args: Expr[],
): void {
  compileCallArgs(ctx, emitter, args, target.paramTypes, target.varargs, target.instParamTypes);
  const desc = "(" + target.paramTypes.map(typeToDescriptor).join("") + ")" + typeToDescriptor(target.returnType);
  const isInterface = ctx.classDecls.has(owner) || getKnownClassInfo(owner)
    ? isInterfaceType(ctx, owner)
    : target.isInterface;
  const mRef = isInterface
    ? ctx.cp.addInterfaceMethodref(owner, method, desc)
    : ctx.cp.addMethodref(owner, method, desc);
  const argCount = target.paramTypes.length;
  const hasReturn = target.returnType !== "void";
  if (kind === "static") emitter.emitInvoke(0xb8, mRef);
  else if (kind === "special") emitter.emitInvoke(0xb7, mRef);
  else if (isInterface) emitter.emitInvoke(0xb9, mRef);
  else emitter.emitInvoke(0xb6, mRef);
  if (hasReturn && target.resultType) emitGenericCast(ctx, emitter, target.returnType, target.resultType);
  const declaring = ctx.classDecls.get(target.owner);
  for (const t of target.decl?.throwsTypes ?? []) {
    addThrown(ctx, declaring ? resolveClassNameInDecl(declaring, ctx.classDecls, t) : resolveClassName(ctx, t));
  }
}

/** Record that the code being compiled may throw `exClass`, when it is a checked exception (JLS 11.1.1). */
function addThrown(ctx: CompileContext, exClass: string): void {
  const isSub = (sup: string) => isClassSupertypeInMaps(ctx.classSupers, sup, exClass);
  if (isSub("java/lang/Throwable") && (isSub("java/lang/RuntimeException") || isSub("java/lang/Error"))) return;
  ctx.thrown?.add(exClass);
}

/** The constructor that `new owner(args)` or `super(args)` calls; `created` is the type being instantiated. */
function constructorTarget(ctx: CompileContext, owner: string, args: Expr[], created?: Type): ResolvedMethodCandidate {
  return constructorCandidate(ctx, owner, args, created)
    ?? { owner, paramTypes: [], returnType: "void", isStatic: false, isInterface: false };
}

interface ResolvedField {
  /** The declared type, generic; it erases to the field's descriptor. */
  type: Type;
  isStatic: boolean;
  /** The class that declares the field. */
  owner: string;
}

/**
 * Find the field `name` as seen from `owner` (JVMS 5.4.3.2 order: the class,
 * its superinterfaces, then its superclass), using declarations in the source
 * and in loaded class files.
 */
function lookupField(ctx: CompileContext, owner: string, name: string): ResolvedField | undefined {
  const seen = new Set<string>();
  const visit = (cls: string | undefined): ResolvedField | undefined => {
    if (!cls || seen.has(cls)) return undefined;
    seen.add(cls);
    const decl = ctx.classDecls.get(cls);
    if (decl) {
      const f = decl.fields.find(f => f.name === name);
      if (f) return { type: f.type, isStatic: f.isStatic, owner: cls };
      for (const itf of decl.interfaces ?? []) {
        const r = visit(resolveClassName(ctx, itf));
        if (r) return r;
      }
      return visit(decl.superClass ? resolveClassName(ctx, decl.superClass) : undefined);
    }
    const info = getKnownClassInfo(cls);
    if (!info) return undefined;
    const f = info.fields[name];
    if (f) return { type: knownFieldGeneric(cls, f) ?? descriptorToType(f.descriptor), isStatic: f.isStatic, owner: cls };
    for (const itf of info.interfaces) {
      const r = visit(itf);
      if (r) return r;
    }
    return visit(info.superClass);
  };
  return visit(owner);
}

/** The type of an inherited field `name` in the class being compiled, its superclass's type arguments substituted. */
function inheritedFieldType(ctx: CompileContext, name: string, inherited: FieldDecl): Type {
  const field = lookupField(ctx, resolveClassName(ctx, ctx.superClass), name);
  return field ? memberType(ctx, field.type, field.owner, thisType(ctx)) : inherited.type;
}

/**
 * The type of the elements a for-each loop takes from `iterable` (JLS 14.14.2):
 * an array's component type, or the type argument of Iterable.
 */
function iterationElementType(ctx: CompileContext, iterable: Type): Type {
  if (typeof iterable === "object" && "array" in iterable) return iterable.array;
  const bindings = memberBindings(ctx, iterable, "java/lang/Iterable");
  const arg = bindings?.values().next().value;
  return arg ? upperBound(arg) : OBJECT_TYPE;
}

/** The type of an invocation; `unresolved` is the error when it does not resolve. */
function resultTypeOf(resolved: ResolvedMethodCandidate | undefined, unresolved: () => Error): Type {
  if (!resolved) throw unresolved();
  return resolved.resultType ?? resolved.returnType;
}

/** The class type `new C<...>(...)` creates, before a diamond's type arguments are inferred. */
function newExprType(ctx: CompileContext, expr: Expr & { kind: "newExpr" }): ClassType {
  const className = resolveClassName(ctx, expr.className);
  return expr.typeArgs ? { className, typeArgs: expr.typeArgs } : { className };
}

/** If `expr` names a class (`Foo` in `Foo.x`), return its internal name. */
function staticClassRefOf(ctx: CompileContext, expr: Expr): string | undefined {
  const name = qualifiedNameOf(expr);
  if (name === undefined) return undefined;
  const root = name.split(".")[0];
  if (findLocal(ctx, root)) return undefined;
  if (root === name) {
    const resolved = resolveClassName(ctx, name);
    const isClassRef = /^[A-Z]/.test(name) || ctx.importMap.has(name) || resolved !== name;
    return isClassRef ? resolved : undefined;
  }
  // A qualified name is a type only if no variable starts it (JLS 6.5.2).
  if (ctx.fieldMap.has(root)) return undefined;
  const resolved = binaryTypeName(name, simple => resolveSimpleTypeName(ctx, simple), c => isTypeName(ctx, c));
  return resolved !== undefined && isTypeName(ctx, resolved) ? resolved : undefined;
}

/** `a.b.c` for an expression of identifiers and field accesses only. */
function qualifiedNameOf(expr: Expr): string | undefined {
  if (expr.kind === "ident") return expr.name;
  if (expr.kind !== "fieldAccess") return undefined;
  const object = qualifiedNameOf(expr.object);
  return object === undefined ? undefined : `${object}.${expr.field}`;
}

/** The class a field access `object.field` is resolved against, and the field it finds. */
function resolveFieldAccessTarget(
  ctx: CompileContext,
  object: Expr,
  field: string,
): { owner: string; classRef: boolean; field: ResolvedField; valueType: Type } {
  const classRef = staticClassRefOf(ctx, object);
  if (classRef) {
    const resolved = requireField(ctx, classRef, field);
    return { owner: classRef, classRef: true, field: resolved, valueType: resolved.type };
  }
  const objType = inferType(ctx, object);
  const owner = toInternalClassName(ctx, objType) ?? ctx.className;
  const resolved = requireField(ctx, owner, field);
  const valueType = resolved.isStatic ? resolved.type : memberType(ctx, resolved.type, resolved.owner, objType);
  return { owner, classRef: false, field: resolved, valueType };
}

/**
 * Descriptor of the constructor `owner.<init>` for `args`. A constructor that
 * does not resolve is only accepted without arguments (the default constructor).
 */
function constructorCandidate(
  ctx: CompileContext,
  owner: string,
  args: Expr[],
  created?: Type,
): ResolvedMethodCandidate | undefined {
  const resolved = resolveMethodCandidate(ctx, owner, "<init>", args, false, created);
  if (!resolved && args.length > 0) {
    const argTypes = args.map(a => typeToDescriptor(inferType(ctx, a))).join("");
    throw new Error(`Cannot find symbol: constructor ${owner.replace(/\//g, ".")}(${argTypes})`);
  }
  return resolved;
}

function cannotResolveStaticMethod(ctx: CompileContext, owner: string, method: string, args: Expr[]): Error {
  return cannotResolveMethod(ctx, owner, method, args);
}

function cannotResolveMethod(ctx: CompileContext, owner: string, method: string, args: Expr[]): Error {
  const argTypes = args.map(a => typeToDescriptor(inferType(ctx, a))).join("");
  return new Error(`Cannot find symbol: method ${owner.replace(/\//g, ".")}.${method}(${argTypes})`);
}

function requireField(ctx: CompileContext, owner: string, name: string): ResolvedField {
  const field = lookupField(ctx, owner, name);
  if (!field) throw new Error(`Cannot find symbol: field ${owner.replace(/\//g, ".")}.${name}`);
  return field;
}

/**
 * Resolve `ownerClass.method(args)`. `receiver` is the static type of the
 * receiver expression (or of the class instance a constructor creates), whose
 * type arguments the invocation's types are instantiated with.
 */
function resolveMethodCandidate(
  ctx: CompileContext,
  ownerClass: string,
  method: string,
  args: Expr[],
  wantStatic: boolean,
  receiver?: Type,
): ResolvedMethodCandidate | undefined {
  const argTypes = args.map(a => inferType(ctx, a));
  return resolveMethodCandidateByTypes(ctx, ownerClass, method, argTypes, wantStatic, args, receiver);
}

/**
 * Resolve the method a call invokes (JLS 15.12.2): the member methods named
 * `method` of `ownerClass`, overridden ones left out, that apply by strict
 * invocation, else by loose invocation (boxing), else by variable arity; then
 * the most specific of them. Constructors are not inherited, so `<init>` is
 * looked up in `ownerClass` alone.
 */
function resolveMethodCandidateByTypes(
  ctx: CompileContext,
  ownerClass: string,
  method: string,
  argTypes: Type[],
  wantStatic: boolean,
  originalArgs: Expr[] = [],
  receiver?: Type,
): ResolvedMethodCandidate | undefined {
  const overloads = memberMethods(ctx, ownerClass, method).filter(m => m.isStatic === wantStatic);
  const toCandidate = (m: MethodOverload, varargs: boolean): ResolvedMethodCandidate => {
    const inst = instantiateMethod(ctx, m, varargs, receiver, argTypes, originalArgs);
    return {
      owner: m.owner,
      paramTypes: m.paramTypes,
      returnType: m.returnType,
      isStatic: m.isStatic,
      isInterface: m.isInterface,
      varargs: varargs || undefined,
      decl: m.decl,
      instParamTypes: inst.paramTypes,
      resultType: inst.resultType,
      isSignaturePolymorphic: m.isSignaturePolymorphic,
    };
  };
  const n = argTypes.length;
  const argExpr = (i: number): Expr | undefined => originalArgs[i];
  const fixedArity = overloads.filter(m => m.paramTypes.length === n);

  // A signature polymorphic method takes the arguments as they are typed and
  // returns Object, unless a cast or an expression statement gives the call
  // another result type (JLS 15.12.3); see compileCall.
  const polymorphic = overloads.length === 1 && overloads[0].isSignaturePolymorphic ? overloads[0] : undefined;
  if (polymorphic) {
    return toCandidate({ ...polymorphic, paramTypes: argTypes, returnType: OBJECT_TYPE }, false);
  }

  // An overload whose parameters are the argument types is the most specific
  // one that applies. Taking it first also keeps an argument typed Object
  // (often an erased type argument) from matching every reference parameter.
  const argDescs = argTypes.map(typeToDescriptor).join("");
  const exact = fixedArity.find(m => m.paramTypes.map(typeToDescriptor).join("") === argDescs
    && originalArgs.every(a => a.kind !== "nullLit"));
  if (exact) return toCandidate(exact, false);

  const phases: [MethodOverload[], (p: Type, a: Type, e?: Expr) => boolean, boolean][] = [
    [fixedArity, (p, a, e) => isStrictInvocationCompatible(ctx, p, a, e), false],
    [fixedArity, (p, a, e) => isLooseInvocationCompatible(ctx, p, a, e), false],
    [overloads.filter(m => m.isVarargs && n >= m.paramTypes.length - 1),
      (p, a, e) => isLooseInvocationCompatible(ctx, p, a, e), true],
  ];
  for (const [candidates, compatible, varargs] of phases) {
    const applicable = candidates.filter(m => {
      const params = invocationParamTypes(m, n, varargs);
      return argTypes.every((a, i) => compatible(params[i], a, argExpr(i)));
    });
    if (applicable.length === 0) continue;
    const best = applicable.filter(m1 => applicable.every(m2 => m1 === m2 || isMoreSpecific(ctx, m1, m2, n, varargs, originalArgs)));
    const chosen = best[0];
    if (!chosen) {
      const owner = ownerClass.replace(/\//g, ".");
      throw new Error(`Ambiguous method call: ${owner}.${method}(${argDescs}) matches ${applicable.map(signatureOf).join(" and ")}`);
    }
    return toCandidate(chosen, varargs);
  }
  return undefined;
}

function signatureOf(m: MethodOverload): string {
  return `${m.owner.replace(/\//g, ".")}(${m.paramTypes.map(typeToDescriptor).join("")})`;
}

/**
 * Member methods named `method` of `ownerClass`, from the source being compiled
 * and from loaded class files. A method of a subtype overrides or hides one
 * with the same parameters further up, so only the first is kept; private
 * methods of supertypes are not inherited (JLS 8.4.8).
 */
function memberMethods(ctx: CompileContext, ownerClass: string, method: string): MethodOverload[] {
  const owners = method === "<init>" ? [ownerClass] : ownerSearchOrder(ctx, ownerClass);
  const out: MethodOverload[] = [];
  const seen = new Set<string>();
  for (const owner of owners) {
    for (const m of declaredMethods(ctx, owner, method)) {
      if (m.isPrivate && owner !== ownerClass) continue;
      const key = `${m.isStatic}:${m.paramTypes.map(typeToDescriptor).join("")}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(m);
    }
  }
  return out;
}

/** Methods that `owner` itself declares (named `name`, if given), with their generic types. */
function declaredMethods(ctx: CompileContext, owner: string, name?: string): MethodOverload[] {
  const decl = ctx.classDecls.get(owner);
  if (decl) {
    const isInterface = decl.kind === "interface" || decl.kind === "annotation";
    return decl.methods
      .filter(m => name === undefined || m.name === name)
      .map(m => ({
        owner,
        name: m.name,
        paramTypes: m.params.map(p => p.type),
        returnType: m.returnType,
        typeParams: m.typeParams,
        isStatic: m.isStatic,
        isPrivate: !!m.isPrivate,
        isAbstract: !!m.isAbstract,
        isInterface,
        isVarargs: false,
        decl: m,
      }));
  }
  const sigs = name === undefined
    ? knownMethodsDeclaredBy(owner)
    : knownMethodsOf(owner, name).map(sig => ({ name, sig }));
  return sigs.map(({ name: methodName, sig }) => {
    const generic = knownMethodGeneric(sig);
    return {
      owner,
      name: methodName,
      paramTypes: generic?.params ?? sig.paramTypes,
      returnType: generic?.returnType ?? sig.returnType,
      typeParams: generic?.typeParams,
      isStatic: !!sig.isStatic,
      isPrivate: !!sig.isPrivate,
      isAbstract: !!sig.isAbstract,
      isInterface: !!sig.isInterface,
      isVarargs: !!sig.isVarargs,
      isSignaturePolymorphic: sig.isSignaturePolymorphic,
    };
  });
}

/** The parameter type each of `n` arguments is matched against. */
function invocationParamTypes(m: MethodOverload, n: number, varargs: boolean): Type[] {
  if (!varargs) return m.paramTypes;
  const fixed = m.paramTypes.length - 1;
  const last = m.paramTypes[fixed];
  const elem = typeof last === "object" && "array" in last ? last.array : { className: "java/lang/Object" };
  return Array.from({ length: Math.max(n, fixed) }, (_, i) => (i < fixed ? m.paramTypes[i] : elem));
}

/** `m1` is more specific than `m2` for an invocation with `n` arguments (JLS 15.12.2.5). */
function isMoreSpecific(
  ctx: CompileContext,
  m1: MethodOverload,
  m2: MethodOverload,
  n: number,
  varargs: boolean,
  args: Expr[],
): boolean {
  const p1 = invocationParamTypes(m1, n, varargs);
  const p2 = invocationParamTypes(m2, n, varargs);
  return p1.every((t, i) => isSubtypeOf(ctx, p2[i], t) || isMoreSpecificFunctionalType(ctx, t, p2[i], args[i]));
}

/**
 * For a lambda or method reference argument, functional interface `s` is more
 * specific than an unrelated `t` when `t`'s function type returns void and
 * `s`'s does not, or `s`'s return type is a subtype of `t`'s (JLS 15.12.2.5).
 */
function isMoreSpecificFunctionalType(ctx: CompileContext, s: Type, t: Type, arg: Expr | undefined): boolean {
  if (!isFunctionalArg(arg) || isSubtypeOf(ctx, s, t)) return false;
  const fs = functionTypeOf(ctx, s);
  const ft = functionTypeOf(ctx, t);
  if (!fs || !ft || fs.params.length !== ft.params.length) return false;
  if (ft.returnType === "void") return fs.returnType !== "void";
  return fs.returnType !== "void" && isSubtypeOf(ctx, ft.returnType, fs.returnType);
}

const PRIMITIVE_WIDENING: Record<string, string[]> = {
  byte: ["short", "int", "long", "float", "double"],
  short: ["int", "long", "float", "double"],
  char: ["int", "long", "float", "double"],
  int: ["long", "float", "double"],
  long: ["float", "double"],
  float: ["double"],
};

/** Identity or widening primitive conversion from `from` to `to` (JLS 5.1.1, 5.1.2). */
function isPrimitiveWidening(to: Type, from: Type): boolean {
  return to === from || (typeof from === "string" && !!PRIMITIVE_WIDENING[from]?.includes(to as string));
}

/**
 * `sub` is a subtype of `sup` (JLS 4.10), as far as the source and the loaded
 * classes tell: an unknown class is no subtype of anything but itself and Object.
 */
function isSubtypeOf(ctx: CompileContext, sup: Type, sub: Type): boolean {
  if (sameType(sup, sub)) return true;
  if (isPrimitiveType(sup) || isPrimitiveType(sub)) {
    return isPrimitiveType(sup) && isPrimitiveType(sub) && isPrimitiveWidening(sup, sub);
  }
  if (sub === "null") return isRefType(sup);
  if (isArrayType(sub)) {
    if (isArrayType(sup)) {
      return isPrimitiveType(sup.array) || isPrimitiveType(sub.array)
        ? sameType(sup.array, sub.array)
        : isSubtypeOf(ctx, sup.array, sub.array);
    }
    const supCls = toInternalClassName(ctx, sup);
    return supCls === "java/lang/Object" || supCls === "java/lang/Cloneable" || supCls === "java/io/Serializable";
  }
  if (isArrayType(sup)) return false;
  const supCls = toInternalClassName(ctx, sup);
  const subCls = toInternalClassName(ctx, sub);
  return !!supCls && !!subCls && isClassSupertype(ctx, supCls, subCls);
}

/**
 * Widening reference conversion (JLS 5.1.5): `sub` is a subtype of `sup`, or
 * one of two classes has supertypes this compiler cannot see, which is let through.
 */
function isWideningReference(ctx: CompileContext, sup: Type, sub: Type): boolean {
  if (isSubtypeOf(ctx, sup, sub)) return true;
  const supCls = toInternalClassName(ctx, sup);
  const subCls = toInternalClassName(ctx, sub);
  return !!supCls && !!subCls && (!isKnownClass(ctx, supCls) || !isKnownClass(ctx, subCls));
}

function isArrayType(t: Type): t is { array: Type } {
  return typeof t === "object" && "array" in t;
}

/** Wrapper class of a primitive type, and the primitive type a wrapper unboxes to. */
function boxedType(t: Type): Type | undefined {
  const info = BOX_INFO[t as string];
  return info ? { className: info.wrapper } : undefined;
}

function unboxedType(ctx: CompileContext, t: Type): Type | undefined {
  const cls = toInternalClassName(ctx, t);
  return Object.keys(UNBOX_INFO).find(p => UNBOX_INFO[p].wrapper === cls) as Type | undefined;
}

function isBooleanType(ctx: CompileContext, t: Type): boolean {
  return t === "boolean" || unboxedType(ctx, t) === "boolean";
}

/** The type of `a op b` (JLS 15.17-15.24), failing for operand types the operator does not take. */
function binaryType(ctx: CompileContext, op: string, a: Type, b: Type): Type {
  const fail = (): never => {
    throw new Error(`Bad operand types for '${op}': ${typeToDescriptor(a)} and ${typeToDescriptor(b)}`);
  };
  const isString = (t: Type) => t === "String" || toInternalClassName(ctx, t) === "java/lang/String";
  switch (op) {
    case "+":
      if (isString(a) || isString(b)) return "String";
      return binaryPromotion(ctx, a, b) ?? fail();
    case "-": case "*": case "/": case "%":
      return binaryPromotion(ctx, a, b) ?? fail();
    case "<<": case ">>": case ">>>": {
      const left = unaryPromotion(ctx, a);
      const right = unaryPromotion(ctx, b);
      const integral = (t: Type | undefined) => t === "int" || t === "long";
      return integral(left) && integral(right) ? left! : fail();
    }
    case "&": case "|": case "^": {
      if (isBooleanType(ctx, a) && isBooleanType(ctx, b)) return "boolean";
      const t = binaryPromotion(ctx, a, b);
      return t === "int" || t === "long" ? t : fail();
    }
    case "&&": case "||":
      return isBooleanType(ctx, a) && isBooleanType(ctx, b) ? "boolean" : fail();
    case "<": case ">": case "<=": case ">=":
      return binaryPromotion(ctx, a, b) ? "boolean" : fail();
    case "==": case "!=": {
      if (isPrimitiveType(a) || isPrimitiveType(b)) {
        const numeric = !!binaryPromotion(ctx, a, b);
        return numeric || (isBooleanType(ctx, a) && isBooleanType(ctx, b)) ? "boolean" : fail();
      }
      return isCastable(ctx, a, b) ? "boolean" : fail();
    }
  }
  return fail();
}

/** A value of a constant expression: char and the int-like types as numbers, long as a bigint. */
type Constant = number | bigint | boolean | string;

const fieldsBeingEvaluated = new Set<FieldDecl>();

/** The value of `expr` when it is a constant expression (JLS 15.29), or undefined. */
function constantValue(ctx: CompileContext, expr: Expr): Constant | undefined {
  switch (expr.kind) {
    case "intLit": case "charLit": case "floatLit": case "doubleLit": case "boolLit": case "stringLit": return expr.value;
    case "longLit": return expr.value;
    case "ident": {
      const local = findLocal(ctx, expr.name);
      if (local) return local.constant;
      const own = ctx.fieldMap.get(expr.name);
      return own ? fieldConstant(ctx, own) : memberConstant(ctx, ctx.className, expr.name);
    }
    case "fieldAccess": {
      const owner = staticClassRefOf(ctx, expr.object);
      return owner ? memberConstant(ctx, owner, expr.field) : undefined;
    }
    case "cast": {
      const value = constantValue(ctx, expr.expr);
      return value === undefined ? undefined : convertConstant(value, expr.type);
    }
    case "ternary": {
      const cond = constantValue(ctx, expr.cond);
      const a = constantValue(ctx, expr.thenExpr);
      const b = constantValue(ctx, expr.elseExpr);
      if (typeof cond !== "boolean" || a === undefined || b === undefined) return undefined;
      return convertConstant(cond ? a : b, inferType(ctx, expr));
    }
    case "unary": {
      const value = constantValue(ctx, expr.operand);
      if (value === undefined) return undefined;
      if (expr.op === "!") return typeof value === "boolean" ? !value : undefined;
      const type = inferType(ctx, expr);
      const v = convertConstant(value, type);
      if (expr.op === "-") return convertConstant(typeof v === "bigint" ? -v : -(v as number), type);
      if (expr.op === "~") return convertConstant(typeof v === "bigint" ? ~v : ~(v as number), type);
      return v;
    }
    case "binary": {
      const left = constantValue(ctx, expr.left);
      const right = constantValue(ctx, expr.right);
      if (left === undefined || right === undefined) return undefined;
      return binaryConstant(ctx, expr.op, left, right, inferType(ctx, expr.left), inferType(ctx, expr.right));
    }
    default: return undefined;
  }
}

/** The value of field `name` of `owner` or a supertype when it is a constant variable. */
function memberConstant(ctx: CompileContext, owner: string, name: string): Constant | undefined {
  const field = lookupField(ctx, owner, name);
  if (!field) return undefined;
  const decl = ctx.classDecls.get(field.owner);
  if (decl) return fieldConstant(ctx, decl.fields.find(f => f.name === name));
  const value = getKnownClassInfo(field.owner)?.fields[name]?.constant;
  if (value === undefined) return undefined;
  return field.type === "boolean" ? value !== 0 : convertConstant(value, field.type);
}

/** A final field initialized with a constant expression is a constant variable (JLS 4.12.4). */
function fieldConstant(ctx: CompileContext, field: FieldDecl | undefined): Constant | undefined {
  if (!field?.isFinal || !field.initializer || fieldsBeingEvaluated.has(field)) return undefined;
  fieldsBeingEvaluated.add(field);
  try {
    const value = constantValue(ctx, field.initializer);
    return value === undefined ? undefined : convertConstant(value, field.type);
  } finally {
    fieldsBeingEvaluated.delete(field);
  }
}

function binaryConstant(ctx: CompileContext, op: string, left: Constant, right: Constant, lt: Type, rt: Type): Constant | undefined {
  if (typeof left === "boolean" && typeof right === "boolean") {
    switch (op) {
      case "&&": case "&": return left && right;
      case "||": case "|": return left || right;
      case "^": case "!=": return left !== right;
      case "==": return left === right;
    }
    return undefined;
  }
  if (typeof left === "string" || typeof right === "string") {
    if (op !== "+") return undefined;
    const a = constantString(left, lt), b = constantString(right, rt);
    return a === undefined || b === undefined ? undefined : a + b;
  }
  if (typeof left === "boolean" || typeof right === "boolean") return undefined;
  if (op === "<<" || op === ">>" || op === ">>>") {
    const type = unaryPromotion(ctx, lt)!;
    const a = convertConstant(left, type);
    const n = Number(BigInt.asIntN(32, convertConstant(right, "long") as bigint)) & (type === "long" ? 63 : 31);
    if (typeof a === "bigint") {
      if (op === "<<") return BigInt.asIntN(64, a << BigInt(n));
      if (op === ">>") return a >> BigInt(n);
      return BigInt.asIntN(64, BigInt.asUintN(64, a) >> BigInt(n));
    }
    return op === "<<" ? (a as number) << n : op === ">>" ? (a as number) >> n : ((a as number) >>> n) | 0;
  }
  const type = binaryPromotion(ctx, lt, rt)!;
  const a = convertConstant(left, type) as number | bigint;
  const b = convertConstant(right, type) as number | bigint;
  switch (op) {
    case "<": return a < b;
    case ">": return a > b;
    case "<=": return a <= b;
    case ">=": return a >= b;
    case "==": return a == b;
    case "!=": return a != b;
  }
  if (typeof a === "bigint" && typeof b === "bigint") {
    if ((op === "/" || op === "%") && b === 0n) return undefined;
    switch (op) {
      case "+": return BigInt.asIntN(64, a + b);
      case "-": return BigInt.asIntN(64, a - b);
      case "*": return BigInt.asIntN(64, a * b);
      case "/": return BigInt.asIntN(64, a / b);
      case "%": return a % b;
      case "&": return a & b;
      case "|": return a | b;
      case "^": return a ^ b;
    }
    return undefined;
  }
  const x = a as number, y = b as number;
  if (type === "int") {
    if ((op === "/" || op === "%") && y === 0) return undefined;
    switch (op) {
      case "+": return (x + y) | 0;
      case "-": return (x - y) | 0;
      case "*": return Math.imul(x, y);
      case "/": return (x / y) | 0;
      case "%": return x % y;
      case "&": return x & y;
      case "|": return x | y;
      case "^": return x ^ y;
    }
    return undefined;
  }
  const result = op === "+" ? x + y : op === "-" ? x - y : op === "*" ? x * y : op === "/" ? x / y : op === "%" ? x % y : undefined;
  return result === undefined ? undefined : convertConstant(result, type);
}

/** A constant in a string concatenation (JLS 5.1.11); floating-point values are not folded. */
function constantString(value: Constant, type: Type): string | undefined {
  if (typeof value === "string" || typeof value === "boolean" || typeof value === "bigint") return String(value);
  if (type === "char") return String.fromCharCode(value);
  return type === "float" || type === "double" ? undefined : String(value);
}

/** `value` converted to `type` as a cast would (JLS 5.1.2, 5.1.3); a String stays a String. */
function convertConstant(value: Constant, type: Type): Constant | undefined {
  if (type === "String") return typeof value === "string" ? value : undefined;
  if (type === "boolean") return typeof value === "boolean" ? value : undefined;
  if (typeof value === "boolean" || typeof value === "string") return undefined;
  if (type === "long") return typeof value === "bigint" ? value : toLong(value);
  if (type === "float") return Math.fround(Number(value));
  if (type === "double") return Number(value);
  const int = typeof value === "bigint"
    ? Number(BigInt.asIntN(32, value))
    : Number.isNaN(value) ? 0 : Math.trunc(Math.min(Math.max(value, -2147483648), 2147483647));
  return narrowPrimitive(int, type);
}

/** A floating-point or integer value converted to long (JLS 5.1.3): NaN is 0, and out-of-range values saturate. */
function toLong(value: number): bigint {
  if (Number.isNaN(value)) return 0n;
  if (value >= 9223372036854775807) return 9223372036854775807n;
  if (value <= -9223372036854775808) return -9223372036854775808n;
  return BigInt(Math.trunc(value));
}

/** An int value narrowed to byte, short, char or kept as int (JLS 5.1.3). */
function narrowPrimitive(value: number, type: Type): number {
  switch (type) {
    case "byte": return (value << 24) >> 24;
    case "short": return (value << 16) >> 16;
    case "char": return value & 0xffff;
    default: return value | 0;
  }
}

/** A lambda or method reference argument. */
function isFunctionalArg(e: Expr | undefined): boolean {
  return e?.kind === "lambda" || e?.kind === "methodRef";
}

/**
 * A lambda or method reference argument is potentially compatible with
 * `param` (JLS 15.12.2.1): `param` is a functional interface, a lambda has as
 * many parameters as its function type, and its body is void-compatible for a
 * void function type and value-compatible otherwise. A lambda without
 * parameters is explicitly typed, so its expression body must also have a
 * value for a non-void function type (JLS 15.12.2.2). A class this compiler
 * cannot see stays a possible target.
 */
function isFunctionalArgCompatible(ctx: CompileContext, param: Type, arg: Expr): boolean {
  const fn = functionTypeOf(ctx, param);
  if (!fn) {
    const cls = toInternalClassName(ctx, param);
    return !!cls && !isKnownClass(ctx, cls);
  }
  if (arg.kind !== "lambda") return true;
  if (arg.params.length !== fn.params.length) return false;
  const isVoid = fn.returnType === "void";
  if (arg.bodyExpr) {
    if (isVoid) return isStatementExpression(arg.bodyExpr);
    if (arg.params.length > 0) return true;
    return functionalArgResultType(ctx, arg, []) !== "void";
  }
  const body = arg.bodyStmts ?? [];
  const returns: Stmt[] = [];
  collectReturns(body, returns);
  const valued = returns.filter(r => r.kind === "return" && r.value).length;
  if (isVoid) return valued === 0;
  const last = body[body.length - 1];
  const endsAbruptly = last?.kind === "return" || last?.kind === "throw";
  return valued === returns.length && (returns.length > 0 || endsAbruptly);
}

/** An expression that may stand as a statement (JLS 14.8), as a void lambda body must. */
function isStatementExpression(e: Expr): boolean {
  return e.kind === "call" || e.kind === "staticCall" || e.kind === "newExpr" || e.kind === "superCall"
    || e.kind === "postIncrement" || e.kind === "preIncrement";
}

/** The return statements of a lambda body, not counting those of lambdas or classes inside it. */
function collectReturns(stmts: Stmt[], out: Stmt[]): void {
  for (const stmt of stmts) {
    if (stmt.kind === "return") out.push(stmt);
    for (const nested of nestedStatementLists(stmt)) collectReturns(nested, out);
  }
}

/** Strict invocation context: identity and widening, no boxing (JLS 5.3). */
function isStrictInvocationCompatible(ctx: CompileContext, param: Type, arg: Type, argExpr?: Expr): boolean {
  if (argExpr && isFunctionalArg(argExpr)) return isFunctionalArgCompatible(ctx, param, argExpr);
  if (isPrimitiveType(param) || isPrimitiveType(arg)) {
    return isPrimitiveType(param) && isPrimitiveType(arg) && isPrimitiveWidening(param, arg);
  }
  return isWideningReference(ctx, param, arg);
}

/** Loose invocation context: strict, or boxing or unboxing followed by widening (JLS 5.3). */
function isLooseInvocationCompatible(ctx: CompileContext, param: Type, arg: Type, argExpr?: Expr): boolean {
  if (isStrictInvocationCompatible(ctx, param, arg, argExpr)) return true;
  if (isFunctionalArg(argExpr)) return false;
  if (isPrimitiveType(arg) && isRefType(param)) {
    const boxed = boxedType(arg);
    return !!boxed && isWideningReference(ctx, param, boxed);
  }
  const unboxed = isPrimitiveType(param) ? unboxedType(ctx, arg) : undefined;
  return !!unboxed && isPrimitiveWidening(param, unboxed);
}

/**
 * Assignment context (JLS 5.2): what an invocation allows loosely, and a
 * constant expression of type byte, short, char or int narrowed to byte, short
 * or char (boxed to Byte, Short or Character) when its value fits.
 */
function isAssignableTo(ctx: CompileContext, target: Type, expr: Expr): boolean {
  if (isFunctionalArg(expr)) return isFunctionalArgCompatible(ctx, target, expr);
  if (expr.kind === "switchExpr") {
    let assignable = true;
    visitSwitchResults(ctx, expr, result => { assignable &&= isAssignableTo(ctx, target, result); });
    return assignable;
  }
  if (isReferenceConditional(ctx, expr)) return [expr.thenExpr, expr.elseExpr].every(e => isAssignableTo(ctx, target, e));
  const type = inferType(ctx, expr);
  if (isLooseInvocationCompatible(ctx, target, type)) return true;
  const narrowed = isPrimitiveType(target) ? target : unboxedType(ctx, target);
  if (narrowed !== "byte" && narrowed !== "short" && narrowed !== "char") return false;
  if (type !== "byte" && type !== "short" && type !== "char" && type !== "int") return false;
  const value = constantValue(ctx, expr);
  return typeof value === "number" && narrowPrimitive(value, narrowed) === value;
}

/**
 * A conditional that is neither boolean nor numeric (JLS 15.25): in an
 * assignment or invocation context it is a poly expression, and the target
 * type must accept each operand.
 */
function isReferenceConditional(ctx: CompileContext, expr: Expr): expr is Expr & { kind: "ternary" } {
  if (expr.kind !== "ternary") return false;
  const operands = [expr.thenExpr, expr.elseExpr];
  return operands.some(isFunctionalArg)
    || !operands.every(o => { const t = inferType(ctx, o); return isPrimitiveType(t) || unboxedType(ctx, t); });
}

/** Visit each result expression and yielded value of a switch expression with the variables in scope where it is. */
function visitSwitchResults(ctx: CompileContext, expr: Expr & { kind: "switchExpr" }, visit: (result: Expr) => void): void {
  const scoped = (fn: () => void) => withScopedLocals(ctx, fn);
  const visitStmts = (stmts: Stmt[]) => scoped(() => stmts.forEach(visitStmt));
  const visitCases = (cases: SwitchCase[], results: boolean) => {
    for (const c of cases) scoped(() => {
      for (const l of c.labels) for (const b of patternBindings(ctx, l)) addLocal(ctx, b.name, b.type, true);
      if (c.expr && results) visit(c.expr);
      visitStmts(c.stmts ?? []);
    });
  };
  const visitStmt = (s: Stmt): void => {
    switch (s.kind) {
      case "yield": visit(s.value); break;
      case "varDecl": addLocal(ctx, s.name, s.isVar && s.init ? inferType(ctx, s.init) : s.type, true); break;
      case "block": visitStmts(s.stmts); break;
      case "labeled": visitStmt(s.stmt); break;
      case "if": visitStmts(s.then); visitStmts(s.else_ ?? []); break;
      case "while": case "doWhile": case "synchronized": visitStmts(s.body); break;
      case "for": scoped(() => { if (s.init) visitStmt(s.init); visitStmts(s.body); }); break;
      case "forEach": scoped(() => {
        addLocal(ctx, s.varName, s.isVar ? iterationElementType(ctx, inferType(ctx, s.iterable)) : s.varType, true);
        visitStmts(s.body);
      }); break;
      case "tryCatch":
        visitStmts(s.tryBody);
        for (const c of s.catches) scoped(() => { addLocal(ctx, c.varName, { className: resolveClassName(ctx, c.exType) }, true); visitStmts(c.body); });
        visitStmts(s.finallyBody ?? []);
        break;
      case "switch": visitCases(s.cases, false); break;
    }
  };
  visitCases(expr.cases, true);
}

function checkAssignable(ctx: CompileContext, target: Type, expr: Expr, what: string): void {
  if (!isAssignableTo(ctx, target, expr)) {
    if (isFunctionalArg(expr) && !functionTypeOf(ctx, target)) {
      throw new Error(`Unsupported functional interface for lambda/method reference: ${typeToDescriptor(target)}`);
    }
    throw new Error(`Type mismatch for ${what}: cannot assign ${typeToDescriptor(inferType(ctx, expr))} to ${typeToDescriptor(target)}`);
  }
}

/** Casting context (JLS 5.5). */
function isCastable(ctx: CompileContext, target: Type, type: Type): boolean {
  if (isPrimitiveType(target) && isPrimitiveType(type)) {
    return target === type || (target !== "boolean" && type !== "boolean");
  }
  if (isPrimitiveType(target)) {
    const unboxed = unboxedType(ctx, type);
    return unboxed ? isPrimitiveWidening(target, unboxed) : isWideningReference(ctx, type, boxedType(target)!);
  }
  if (isPrimitiveType(type)) return isWideningReference(ctx, target, boxedType(type)!);
  if (type === "null" || isWideningReference(ctx, target, type) || isWideningReference(ctx, type, target)) return true;
  if (isArrayType(target) && isArrayType(type)) {
    return !isPrimitiveType(target.array) && !isPrimitiveType(type.array) && isCastable(ctx, target.array, type.array);
  }
  const isInterface = (t: Type) => !isArrayType(t) && isInterfaceType(ctx, toInternalClassName(ctx, t) ?? "");
  return (isInterface(target) && !isArrayType(type)) || (isInterface(type) && !isArrayType(target));
}

/** Unary numeric promotion (JLS 5.6): the promoted type, or undefined for a non-numeric type. */
function unaryPromotion(ctx: CompileContext, type: Type): Type | undefined {
  const t = isPrimitiveType(type) ? type : unboxedType(ctx, type);
  if (t === undefined || t === "boolean") return undefined;
  return t === "byte" || t === "short" || t === "char" ? "int" : t;
}

/** Binary numeric promotion (JLS 5.6), or undefined when an operand is not numeric. */
function binaryPromotion(ctx: CompileContext, a: Type, b: Type): Type | undefined {
  const pa = unaryPromotion(ctx, a);
  const pb = unaryPromotion(ctx, b);
  if (!pa || !pb) return undefined;
  for (const t of ["double", "float", "long"] as const) if (pa === t || pb === t) return t;
  return "int";
}

function resolveUnqualifiedMethodCandidate(
  ctx: CompileContext,
  method: string,
  args: Expr[],
): ResolvedMethodCandidate | undefined {
  const staticResolved = resolveMethodCandidate(ctx, ctx.className, method, args, true);
  const instResolved = resolveMethodCandidate(ctx, ctx.className, method, args, false, thisType(ctx));
  if (ctx.ownerIsStatic) {
    if (instResolved && !staticResolved) {
      throw new Error(`Cannot call instance method '${method}' from static context`);
    }
    return staticResolved;
  }
  return instResolved ?? staticResolved;
}

/** Build a Map from inherited fields, preferring the nearest superclass (first occurrence wins). */
function buildNearestFieldMap(fields: FieldDecl[]): Map<string, FieldDecl> {
  const map = new Map<string, FieldDecl>();
  for (const f of fields) {
    if (!map.has(f.name)) map.set(f.name, f);
  }
  return map;
}

function findLocal(ctx: CompileContext, name: string): LocalVar | undefined {
  for (let i = ctx.locals.length - 1; i >= 0; i--) {
    if (ctx.locals[i].name === name) return ctx.locals[i];
  }
  return undefined;
}

/** The local `name` as the target of an assignment, which a final local with an initializer cannot be (JLS 4.12.4). */
function assignedLocal(ctx: CompileContext, name: string) {
  const local = findLocal(ctx, name);
  if (local?.isFinal) throw new Error(`Cannot assign a value to final variable '${name}'`);
  return local;
}

function addLocal(ctx: CompileContext, name: string, type: Type, synthetic = false): number {
  // In Java, a local variable cannot shadow another local or parameter in an enclosing scope.
  // Skip synthetic locals in the check — they use compiler-internal names that may collide.
  if (!synthetic) {
    for (let i = ctx.locals.length - 1; i >= 0; i--) {
      const l = ctx.locals[i];
      if (!l.synthetic && l.name === name) {
        throw new Error(`Variable '${name}' is already defined in the scope`);
      }
    }
  }
  const slot = ctx.nextSlot;
  ctx.nextSlot += slotSize(type);
  ctx.locals.push({ name, type: resolveTypeNames(ctx, type), slot, synthetic });
  return slot;
}

// Infer the type of an expression (best-effort)
function inferType(ctx: CompileContext, expr: Expr): Type {
  switch (expr.kind) {
    case "intLit": return "int";
    case "longLit": return "long";
    case "floatLit": return "float";
    case "doubleLit": return "double";
    case "charLit": return "char";
    case "stringLit": return "String";
    case "boolLit": return "boolean";
    case "nullLit": return "null";
    case "this": return thisType(ctx);
    case "ident": {
      const loc = findLocal(ctx, expr.name);
      if (loc) return loc.type;
      const field = ctx.fieldMap.get(expr.name);
      if (field) return field.type;
      const inherited = ctx.inheritedFieldMap.get(expr.name);
      if (inherited) return inheritedFieldType(ctx, expr.name, inherited);
      throw new Error(`Cannot find symbol: variable ${expr.name}`);
    }
    case "binary": return binaryType(ctx, expr.op, inferType(ctx, expr.left), inferType(ctx, expr.right));
    case "unary": {
      const t = inferType(ctx, expr.operand);
      const promoted = expr.op === "!" ? (isBooleanType(ctx, t) ? "boolean" : undefined) : unaryPromotion(ctx, t);
      if (!promoted || (expr.op === "~" && promoted !== "int" && promoted !== "long")) {
        throw new Error(`Bad operand type for '${expr.op}': ${typeToDescriptor(t)}`);
      }
      return promoted;
    }
    case "newExpr": {
      const created = newExprType(ctx, expr);
      if (created.typeArgs?.length !== 0) return created;
      return resolveMethodCandidate(ctx, created.className, "<init>", expr.args, false, created)?.resultType
        ?? { className: created.className };
    }
    case "call": {
      const classRef = expr.object && staticClassRefOf(ctx, expr.object);
      if (classRef) {
        return resultTypeOf(resolveMethodCandidate(ctx, classRef, expr.method, expr.args, true),
          () => cannotResolveMethod(ctx, classRef, expr.method, expr.args));
      }
      if (expr.object) {
        const objType = inferType(ctx, expr.object);
        const ownerClass = isArrayType(objType) ? "java/lang/Object" : toInternalClassName(ctx, objType) ?? "java/lang/Object";
        return resultTypeOf(resolveMethodCandidate(ctx, ownerClass, expr.method, expr.args, false, objType),
          () => cannotResolveMethod(ctx, ownerClass, expr.method, expr.args));
      }
      const resolved = resolveUnqualifiedMethodCandidate(ctx, expr.method, expr.args)
        ?? ctx.staticWildcardImports.map((owner: string) => resolveMethodCandidate(ctx, owner, expr.method, expr.args, true)).find(Boolean);
      return resultTypeOf(resolved, () => cannotResolveMethod(ctx, ctx.className, expr.method, expr.args));
    }
    case "staticCall": {
      const internalName = resolveClassName(ctx, expr.className);
      return resultTypeOf(resolveMethodCandidate(ctx, internalName, expr.method, expr.args, true),
        () => cannotResolveMethod(ctx, internalName, expr.method, expr.args));
    }
    case "fieldAccess": {
      const classRef = staticClassRefOf(ctx, expr.object);
      if (classRef) {
        const field = lookupField(ctx, classRef, expr.field);
        if (field) return field.type;
      }
      const objType = inferType(ctx, expr.object);
      if (expr.field === "length" && typeof objType === "object" && "array" in objType) return "int";
      const objClass = toInternalClassName(ctx, objType);
      if (objClass) {
        const field = lookupField(ctx, objClass, expr.field);
        if (field) return field.isStatic ? field.type : memberType(ctx, field.type, field.owner, objType);
      }
      const fld = ctx.fieldMap.get(expr.field);
      if (fld) return fld.type;
      return { className: "java/lang/Object" };
    }
    case "cast": return expr.type;
    case "postIncrement": return inferType(ctx, expr.operand);
    case "preIncrement": return inferType(ctx, expr.operand);
    case "instanceof": return "boolean";
    case "arrayAccess": {
      const arrType = inferType(ctx, expr.array);
      if (!isArrayType(arrType)) throw new Error(`Array required, but ${typeToDescriptor(arrType)} found`);
      if (unaryPromotion(ctx, inferType(ctx, expr.index)) !== "int") {
        throw new Error(`Array index must be an int, not ${typeToDescriptor(inferType(ctx, expr.index))}`);
      }
      return arrType.array;
    }
    case "arrayInit":
    case "newArray": return resolveTypeNames(ctx, expr.type);
    case "superCall": return "void";
    case "ternary": return mergeTernaryType(ctx, inferType(ctx, expr.thenExpr), inferType(ctx, expr.elseExpr), expr.thenExpr, expr.elseExpr);
    case "switchExpr": {
      let current: Type | undefined;
      visitSwitchResults(ctx, expr, e => {
        const t = inferType(ctx, e);
        current = current ? mergeTernaryType(ctx, current, t, undefined, e) : t;
      });
      return current ?? OBJECT_TYPE;
    }
    case "lambda": return { className: "java/lang/Object" };
    case "methodRef": return { className: "java/lang/Object" };
    case "classLit": return { className: "java/lang/Class" };
  }
}

const PRIMITIVE_ARRAY_TYPE_CODES: Record<string, number> = {
  boolean: 4, char: 5, float: 6, double: 7, byte: 8, short: 9, int: 10, long: 11,
};

/** Emit `newarray` or `anewarray` for an array of `elemType`; the length is on the stack. */
function emitNewArray(ctx: CompileContext, emitter: BytecodeEmitter, elemType: Type): void {
  const code = typeof elemType === "string" ? PRIMITIVE_ARRAY_TYPE_CODES[elemType] : undefined;
  if (code !== undefined) {
    emitter.emit(0xbc); emitter.emit(code); // newarray
    return;
  }
  const descriptor = typeToDescriptor(elemType);
  const classRef = descriptor.startsWith("L") ? descriptor.slice(1, -1) : descriptor;
  emitter.emit(0xbd); emitter.emitU16(ctx.cp.addClass(classRef)); // anewarray
}

function arrayLoadOpcode(elemType: Type): number {
  switch (elemType) {
    case "int": return 0x2e; // iaload
    case "long": return 0x2f; // laload
    case "float": return 0x30; // faload
    case "double": return 0x31; // daload
    case "byte": case "boolean": return 0x33; // baload
    case "char": return 0x34; // caload
    case "short": return 0x35; // saload
    default: return 0x32; // aaload
  }
}

function arrayStoreOpcode(elemType: Type): number {
  return arrayLoadOpcode(elemType) + (0x4f - 0x2e); // xastore = xaload + 0x21
}

/** Push a new array of `elemType` holding `elements`. */
function emitArrayOf(ctx: CompileContext, emitter: BytecodeEmitter, elemType: Type, elements: Expr[]): void {
  emitIntConst(ctx, emitter, elements.length);
  emitNewArray(ctx, emitter, elemType);
  elements.forEach((element, i) => {
    emitter.emit(0x59); // dup
    emitIntConst(ctx, emitter, i);
    compileExpr(ctx, emitter, element, elemType);
    emitter.emit(arrayStoreOpcode(elemType));
  });
}

/** The index of an array access, promoted to int (JLS 15.10.3); inferring the access checks its type. */
function compileIndex(ctx: CompileContext, emitter: BytecodeEmitter, access: Expr & { kind: "arrayAccess" }): void {
  inferType(ctx, access);
  compileExpr(ctx, emitter, access.index);
  emitAssignmentConversion(ctx, emitter, inferType(ctx, access.index), "int");
}

function emitArrayCreation(ctx: CompileContext, emitter: BytecodeEmitter, type: ArrayType, dims: Expr[]): void {
  for (const dim of dims) {
    const dimType = inferType(ctx, dim);
    if (unaryPromotion(ctx, dimType) !== "int") {
      throw new Error(`Array dimension must be an int, not ${typeToDescriptor(dimType)}`);
    }
    compileExpr(ctx, emitter, dim);
    emitAssignmentConversion(ctx, emitter, dimType, "int");
  }
  if (dims.length === 1) {
    emitNewArray(ctx, emitter, type.array);
    return;
  }
  emitter.emit(0xc5); // multianewarray
  emitter.emitU16(ctx.cp.addClass(typeToDescriptor(type)));
  emitter.emit(dims.length);
}

function emitIntConst(ctx: CompileContext, emitter: BytecodeEmitter, value: number): void {
  if (!emitter.emitIconst(value)) emitter.emitLdc(ctx.cp.addInteger(value));
}

function emitConstant(ctx: CompileContext, emitter: BytecodeEmitter, value: Constant, type: Type): void {
  if (typeof value === "string") emitter.emitLdc(ctx.cp.addString(value));
  else if (type === "long") emitter.emitLconst(value as bigint);
  else if (type === "float") emitter.emitFconst(value as number);
  else if (type === "double") emitter.emitDconst(value as number);
  else emitIntConst(ctx, emitter, typeof value === "boolean" ? +value : value as number);
}

/**
 * Push the arguments of a call to a method with `paramTypes`. For a
 * variable-arity invocation (JLS 15.12.4.2) the trailing arguments are
 * collected into an array of the last parameter's type.
 */
function compileCallArgs(
  ctx: CompileContext,
  emitter: BytecodeEmitter,
  args: Expr[],
  paramTypes: Type[],
  varargs = false,
  instParamTypes?: Type[],
): void {
  const fixed = varargs ? paramTypes.length - 1 : args.length;
  // A lambda or method reference takes its function type from the parameter
  // type of this invocation, with type arguments substituted (JLS 15.27.3).
  args.slice(0, fixed).forEach((arg, i) =>
    compileExpr(ctx, emitter, arg, isFunctionalArg(arg) && instParamTypes ? instParamTypes[i] : paramTypes[i]));
  if (!varargs) return;
  const arrayType = paramTypes[paramTypes.length - 1];
  const elemType = typeof arrayType === "object" && "array" in arrayType ? arrayType.array : { className: "java/lang/Object" };
  emitArrayOf(ctx, emitter, elemType, args.slice(fixed));
}

function compileExpr(ctx: CompileContext, emitter: BytecodeEmitter, expr: Expr, expectedType?: Type): void {
  // A name of a constant variable compiles to its value (JLS 13.1).
  const constant = expr.kind === "ident" || expr.kind === "fieldAccess" ? constantValue(ctx, expr) : undefined;
  if (constant !== undefined) {
    emitConstant(ctx, emitter, constant, inferType(ctx, expr));
    return;
  }
  switch (expr.kind) {
    case "intLit": case "longLit": case "floatLit": case "doubleLit": case "charLit": case "boolLit":
      emitConstant(ctx, emitter, expr.value, inferType(ctx, expr));
      break;
    case "stringLit": {
      const cpIdx = ctx.cp.addString(expr.value);
      emitter.emitLdc(cpIdx);
      break;
    }
    case "nullLit": {
      emitter.emit(0x01); // aconst_null
      break;
    }
    case "this": {
      emitter.emitAload(0);
      break;
    }
    case "ident": {
      const loc = findLocal(ctx, expr.name);
      if (loc) {
        emitLoadLocalByType(emitter, loc.slot, loc.type);
        break;
      }
      // Check own fields
      const field = ctx.fieldMap.get(expr.name);
      if (field) {
        if (field.isStatic) {
          const fRef = ctx.cp.addFieldref(ctx.className, expr.name, typeToDescriptor(field.type));
          emitter.emit(0xb2); // getstatic
          emitter.emitU16(fRef);
        } else {
          emitter.emitAload(0); // this
          const fRef = ctx.cp.addFieldref(ctx.className, expr.name, typeToDescriptor(field.type));
          emitter.emit(0xb4); // getfield
          emitter.emitU16(fRef);
        }
        break;
      }
      // Check inherited fields (superclass fields accessed without this.)
      const inherited = ctx.inheritedFieldMap.get(expr.name);
      if (inherited) {
        emitter.emitAload(0); // this
        const fRef = ctx.cp.addFieldref(ctx.superClass, expr.name, typeToDescriptor(inherited.type));
        emitter.emit(0xb4); // getfield
        emitter.emitU16(fRef);
        emitGenericCast(ctx, emitter, inherited.type, inheritedFieldType(ctx, expr.name, inherited));
        break;
      }
      throw new Error(`Cannot find symbol: variable ${expr.name}`);
    }
    case "binary": {
      const leftRaw = inferType(ctx, expr.left);
      const rightRaw = inferType(ctx, expr.right);

      // String concatenation: use StringBuilder
      if (expr.op === "+" && (leftRaw === "String" || rightRaw === "String")) {
        compileStringConcat(ctx, emitter, expr);
        break;
      }

      // An operand of a wrapper type is unboxed (JLS 5.6, 15.21.1, 15.23),
      // except when == or != compares two references (JLS 15.21.3).
      const refEquality = (expr.op === "==" || expr.op === "!=") && isRefType(leftRaw) && isRefType(rightRaw);
      const leftType = refEquality ? leftRaw : unboxedType(ctx, leftRaw) ?? leftRaw;
      const rightType = refEquality ? rightRaw : unboxedType(ctx, rightRaw) ?? rightRaw;
      const compileOperand = (operand: Expr, raw: Type, type: Type) => {
        compileExpr(ctx, emitter, operand);
        if (raw !== type) emitAssignmentConversion(ctx, emitter, raw, type);
      };
      binaryType(ctx, expr.op, leftRaw, rightRaw);

      // Logical operators with short-circuit
      if (expr.op === "&&") {
        compileOperand(expr.left, leftRaw, leftType);
        const patchFalse = emitter.emitBranch(0x99); // ifeq
        compileOperand(expr.right, rightRaw, rightType);
        const patchEnd = emitter.emitBranch(0xa7); // goto
        emitter.patchBranch(patchFalse, emitter.pc);
        emitter.emitIconst(0);
        emitter.patchBranch(patchEnd, emitter.pc);
        break;
      }
      if (expr.op === "||") {
        compileOperand(expr.left, leftRaw, leftType);
        const patchEvalRight = emitter.emitBranch(0x99); // ifeq
        emitter.emitIconst(1);
        const patchEnd = emitter.emitBranch(0xa7); // goto
        emitter.patchBranch(patchEvalRight, emitter.pc);
        compileOperand(expr.right, rightRaw, rightType);
        emitter.patchBranch(patchEnd, emitter.pc);
        break;
      }

      // Boolean bitwise operators (non short-circuit)
      if (["&", "|", "^"].includes(expr.op) && leftType === "boolean" && rightType === "boolean") {
        compileOperand(expr.left, leftRaw, leftType);
        compileOperand(expr.right, rightRaw, rightType);
        if (expr.op === "&") emitter.emit(0x7e); // iand
        else if (expr.op === "|") emitter.emit(0x80); // ior
        else emitter.emit(0x82); // ixor
        break;
      }

      const promoted = refEquality ? leftType : binaryPromotion(ctx, leftType, rightType)!;

      if (["<<", ">>", ">>>"].includes(expr.op)) {
        const promotedLeft = unaryPromotion(ctx, leftType)!;
        compileOperand(expr.left, leftRaw, leftType);
        emitPrimitiveConversion(emitter, leftType, promotedLeft);
        compileOperand(expr.right, rightRaw, rightType);
        emitPrimitiveConversion(emitter, rightType, "int");
        if (promotedLeft === "long") {
          if (expr.op === "<<") emitter.emit(0x79); // lshl
          else if (expr.op === ">>") emitter.emit(0x7b); // lshr
          else emitter.emit(0x7d); // lushr
        } else {
          if (expr.op === "<<") emitter.emit(0x78); // ishl
          else if (expr.op === ">>") emitter.emit(0x7a); // ishr
          else emitter.emit(0x7c); // iushr
        }
        break;
      }

      // Emit operands with widening
      compileOperand(expr.left, leftRaw, leftType);
      if (!isRefType(leftType)) emitPrimitiveConversion(emitter, leftType, promoted);
      compileOperand(expr.right, rightRaw, rightType);
      if (!isRefType(rightType)) emitPrimitiveConversion(emitter, rightType, promoted);

      // Emit operation based on promoted type
      if (promoted === "double") {
        switch (expr.op) {
          case "+": emitter.emit(0x63); break; // dadd
          case "-": emitter.emit(0x67); break; // dsub
          case "*": emitter.emit(0x6b); break; // dmul
          case "/": emitter.emit(0x6f); break; // ddiv
          case "%": emitter.emit(0x73); break; // drem
          case "==": case "!=": case "<": case ">": case "<=": case ">=": {
            emitter.emit(expr.op === "<" || expr.op === "<=" ? 0x98 : 0x97); // dcmpg / dcmpl: NaN makes the comparison false
            const jumpOp = { "==": 0x9a, "!=": 0x99, "<": 0x9c, ">": 0x9e, "<=": 0x9d, ">=": 0x9b }[expr.op]!;
            const patchFalse = emitter.emitBranch(jumpOp);
            emitter.emitIconst(1);
            const patchEnd = emitter.emitBranch(0xa7);
            emitter.patchBranch(patchFalse, emitter.pc);
            emitter.emitIconst(0);
            emitter.patchBranch(patchEnd, emitter.pc);
            break;
          }
          default: throw new Error(`Unsupported binary operator: ${expr.op}`);
        }
      } else if (promoted === "float") {
        switch (expr.op) {
          case "+": emitter.emit(0x62); break; // fadd
          case "-": emitter.emit(0x66); break; // fsub
          case "*": emitter.emit(0x6a); break; // fmul
          case "/": emitter.emit(0x6e); break; // fdiv
          case "%": emitter.emit(0x72); break; // frem
          case "==": case "!=": case "<": case ">": case "<=": case ">=": {
            emitter.emit(expr.op === "<" || expr.op === "<=" ? 0x96 : 0x95); // fcmpg / fcmpl: NaN makes the comparison false
            const jumpOp = { "==": 0x9a, "!=": 0x99, "<": 0x9c, ">": 0x9e, "<=": 0x9d, ">=": 0x9b }[expr.op]!;
            const patchFalse = emitter.emitBranch(jumpOp);
            emitter.emitIconst(1);
            const patchEnd = emitter.emitBranch(0xa7);
            emitter.patchBranch(patchFalse, emitter.pc);
            emitter.emitIconst(0);
            emitter.patchBranch(patchEnd, emitter.pc);
            break;
          }
          default: throw new Error(`Unsupported binary operator: ${expr.op}`);
        }
      } else if (promoted === "long") {
        switch (expr.op) {
          case "+": emitter.emit(0x61); break; // ladd
          case "-": emitter.emit(0x65); break; // lsub
          case "*": emitter.emit(0x69); break; // lmul
          case "/": emitter.emit(0x6d); break; // ldiv
          case "%": emitter.emit(0x71); break; // lrem
          case "&": emitter.emit(0x7f); break; // land
          case "|": emitter.emit(0x81); break; // lor
          case "^": emitter.emit(0x83); break; // lxor
          case "==": case "!=": case "<": case ">": case "<=": case ">=": {
            emitter.emit(0x94); // lcmp → int
            const jumpOp = { "==": 0x9a, "!=": 0x99, "<": 0x9c, ">": 0x9e, "<=": 0x9d, ">=": 0x9b }[expr.op]!;
            const patchFalse = emitter.emitBranch(jumpOp);
            emitter.emitIconst(1);
            const patchEnd = emitter.emitBranch(0xa7);
            emitter.patchBranch(patchFalse, emitter.pc);
            emitter.emitIconst(0);
            emitter.patchBranch(patchEnd, emitter.pc);
            break;
          }
          default: throw new Error(`Unsupported binary operator: ${expr.op}`);
        }
      } else {
        // int (includes byte/short/char promoted to int)
        switch (expr.op) {
          case "+": emitter.emit(0x60); break; // iadd
          case "-": emitter.emit(0x64); break; // isub
          case "*": emitter.emit(0x68); break; // imul
          case "/": emitter.emit(0x6c); break; // idiv
          case "%": emitter.emit(0x70); break; // irem
          case "&": emitter.emit(0x7e); break; // iand
          case "|": emitter.emit(0x80); break; // ior
          case "^": emitter.emit(0x82); break; // ixor
          case "==": case "!=": case "<": case ">": case "<=": case ">=": {
            const refCompare = (expr.op === "==" || expr.op === "!=")
              && (isRefType(leftType) || isRefType(rightType));
            const jumpOp = refCompare
              ? (expr.op === "==" ? 0xa6 : 0xa5) // if_acmpne / if_acmpeq
              : { "==": 0xa0, "!=": 0x9f, "<": 0xa2, ">": 0xa4, "<=": 0xa3, ">=": 0xa1 }[expr.op]!;
            const patchFalse = emitter.emitBranch(jumpOp);
            emitter.emitIconst(1);
            const patchEnd = emitter.emitBranch(0xa7);
            emitter.patchBranch(patchFalse, emitter.pc);
            emitter.emitIconst(0);
            emitter.patchBranch(patchEnd, emitter.pc);
            break;
          }
          default: throw new Error(`Unsupported binary operator: ${expr.op}`);
        }
      }
      break;
    }
    case "unary": {
      const promoted = inferType(ctx, expr);
      compileExpr(ctx, emitter, expr.operand);
      emitAssignmentConversion(ctx, emitter, inferType(ctx, expr.operand), promoted);
      if (expr.op === "-") {
        emitter.emit(promoted === "double" ? 0x77 : promoted === "float" ? 0x76 : promoted === "long" ? 0x75 : 0x74); // dneg, fneg, lneg, ineg
      } else if (expr.op === "!") {
        emitter.emitIconst(1);
        emitter.emit(0x82); // ixor
      } else if (expr.op === "~") {
        if (promoted === "long") {
          emitter.emitLconst(-1n);
          emitter.emit(0x83); // lxor
        } else {
          emitter.emitIconst(-1);
          emitter.emit(0x82); // ixor
        }
      }
      break;
    }
    case "newExpr": {
      const internalName = resolveClassName(ctx, expr.className);
      const classIdx = ctx.cp.addClass(internalName);
      emitter.emit(0xbb); // new
      emitter.emitU16(classIdx);
      emitter.emit(0x59); // dup

      emitInvoke(ctx, emitter, "special", internalName, "<init>", constructorTarget(ctx, internalName, expr.args, newExprType(ctx, expr)), expr.args);
      break;
    }
    case "call": {
      compileCall(ctx, emitter, expr);
      break;
    }
    case "staticCall": {
      const internalName = resolveClassName(ctx, expr.className);
      const resolved = resolveMethodCandidate(ctx, internalName, expr.method, expr.args, true);
      if (!resolved) throw cannotResolveStaticMethod(ctx, internalName, expr.method, expr.args);
      emitInvoke(ctx, emitter, "static", internalName, expr.method, resolved, expr.args);
      break;
    }
    case "fieldAccess": {
      compileFieldAccess(ctx, emitter, expr);
      break;
    }
    case "postIncrement":
    case "preIncrement": {
      compileIncDec(ctx, emitter, expr.operand, expr.op === "++" ? 1 : -1, expr.kind === "postIncrement", true);
      break;
    }
    case "cast": {
      const srcType = inferType(ctx, expr.expr);
      if (!isCastable(ctx, expr.type, srcType)) {
        throw new Error(`Invalid cast from ${typeToDescriptor(srcType)} to ${typeToDescriptor(expr.type)}`);
      }
      let produced = srcType;
      if (expr.expr.kind === "call") produced = compileCall(ctx, emitter, expr.expr, expr.type);
      else compileExpr(ctx, emitter, expr.expr);
      emitCastConversion(ctx, emitter, produced, expr.type);
      break;
    }
    case "instanceof": {
      compileExpr(ctx, emitter, expr.expr);
      const checkClass = resolveClassName(ctx, expr.checkType);
      const classIdx = ctx.cp.addClass(checkClass);
      emitter.emit(0xc1); // instanceof
      emitter.emitU16(classIdx);
      // If there's a pattern variable, store the object into a new local after the instanceof check
      // (The actual binding is handled in compileStmt for if-instanceof patterns)
      break;
    }
    case "newArray": {
      emitArrayCreation(ctx, emitter, resolveTypeNames(ctx, expr.type), expr.dims);
      break;
    }
    case "arrayInit": {
      const elemType = resolveTypeNames(ctx, expr.type).array;
      for (const element of expr.elements) {
        checkAssignable(ctx, elemType, element, "array element");
      }
      emitArrayOf(ctx, emitter, elemType, expr.elements);
      break;
    }
    case "arrayAccess": {
      compileExpr(ctx, emitter, expr.array);
      compileIndex(ctx, emitter, expr);
      emitter.emit(arrayLoadOpcode(inferType(ctx, expr)));
      break;
    }
    case "superCall": {
      // invokespecial SuperClass.<init>(args)V
      emitter.emitAload(0); // this
      emitInvoke(ctx, emitter, "special", ctx.superClass, "<init>", constructorTarget(ctx, ctx.superClass, expr.args), expr.args);
      break;
    }
    case "ternary": {
      // cond ? thenExpr : elseExpr
      checkCondition(ctx, expr.cond, "conditional expression");
      if (inferType(ctx, expr.thenExpr) === "void" || inferType(ctx, expr.elseExpr) === "void") {
        throw new Error("Ternary branches must have values");
      }
      // Each operand is converted to the type of the conditional (JLS 15.25); a lambda takes the target type.
      const resultType = inferType(ctx, expr);
      const compileOperand = (operand: Expr) => compileExpr(ctx, emitter, operand, isFunctionalArg(operand) ? expectedType : resultType);
      const patchElse = emitCondJump(ctx, emitter, expr.cond, false);
      compileOperand(expr.thenExpr);
      const patchEnd = emitter.emitBranch(0xa7);
      emitter.patchBranch(patchElse, emitter.pc);
      compileOperand(expr.elseExpr);
      emitter.patchBranch(patchEnd, emitter.pc);
      break;
    }
    case "switchExpr":
      // In an assignment or invocation context the switch is a poly expression whose
      // results are converted to the target type (JLS 15.28.1).
      compileSwitch(ctx, emitter, expr.selector, expr.cases, undefined, expectedType ?? inferType(ctx, expr));
      return;
    case "lambda": {
      if (!expectedType) {
        throw new Error("Lambda expression requires target type context");
      }
      const { sig, fn } = functionalSigForType(ctx, expectedType);
      if (expr.params.length !== sig.params.length) {
        throw new Error(`Lambda parameter count mismatch: expected ${sig.params.length}, got ${expr.params.length}`);
      }

      // Non-capturing lambdas only for now.
      const used = new Set<string>();
      if (expr.bodyExpr) collectExprIdentifiers(expr.bodyExpr, used);
      if (expr.bodyStmts) for (const s of expr.bodyStmts) collectStmtIdentifiers(s, used);
      const paramSet = new Set(expr.params);
      const captures = ctx.locals.filter(l => used.has(l.name) && !paramSet.has(l.name));

      // Check effectively-final: captured variables must not be assigned inside the lambda body
      const assignedInLambda = new Set<string>();
      if (expr.bodyStmts) for (const s of expr.bodyStmts) collectAssignedInStmt(s, assignedInLambda);
      if (expr.bodyExpr) collectAssignedInExpr(expr.bodyExpr, assignedInLambda);
      for (const cap of captures) {
        if (assignedInLambda.has(cap.name)) {
          throw new Error(`Variable '${cap.name}' must be effectively final when captured by a lambda`);
        }
      }

      const needsThisCapture = !ctx.ownerIsStatic;

      const lambdaId = ctx.lambdaCounter.value++;
      const implName = `lambda$${ctx.method.name}$${lambdaId}`;
      const captureParams: ParamDecl[] = captures.map(c => ({ name: c.name, type: c.type }));
      // The implementation method takes the function type's parameter types,
      // so the body sees the lambda parameters with their generic types.
      const lambdaParams: ParamDecl[] = expr.params.map((p, i) => ({ name: p, type: fn.params[i] }));
      const implParams: ParamDecl[] = [...captureParams, ...lambdaParams];
      const implBody: Stmt[] = expr.bodyExpr
        ? [{ kind: fn.returnType === "void" ? "exprStmt" : "return", ...(fn.returnType === "void" ? { expr: expr.bodyExpr } : { value: expr.bodyExpr }) } as Stmt]
        : (expr.bodyStmts ?? []);
      const implMethod: MethodDecl = {
        name: implName,
        returnType: fn.returnType,
        params: implParams,
        body: implBody,
        isStatic: !needsThisCapture,
      };
      ctx.generatedMethods.push(implMethod);

      const implDesc = methodDescriptor(implParams, fn.returnType);
      const capturedTypes: Type[] = [
        ...(needsThisCapture ? [{ className: ctx.className } as Type] : []),
        ...captures.map(c => c.type),
      ];
      for (const cap of captures) {
        if (cap.type === "void") throw new Error("Unsupported capture type: void");
      }
      for (let i = 0; i < capturedTypes.length; i++) {
        compileExpr(ctx, emitter, needsThisCapture && i === 0 ? ({ kind: "this" } as Expr) : ({ kind: "ident", name: captures[needsThisCapture ? i - 1 : i].name } as Expr));
      }
      const invokedDesc = "(" + capturedTypes.map(typeToDescriptor).join("") + ")L" + fn.iface + ";";
      const samDescriptor = "(" + sig.params.map(typeToDescriptor).join("") + ")" + typeToDescriptor(sig.returnType);
      ctx.lambdaBootstraps.push({
        samDescriptor,
        instantiatedDescriptor: functionDescriptor(fn),
        implOwner: ctx.className,
        implMethodName: implName,
        implDescriptor: implDesc,
        invokedName: sig.samMethod,
        invokedDescriptor: invokedDesc,
        implRefKind: needsThisCapture ? 5 : 6,
      });
      const bootstrapIdx = ctx.lambdaBootstraps.length - 1;
      const indyIdx = ctx.cp.addInvokeDynamic(bootstrapIdx, sig.samMethod, invokedDesc);
      emitter.emitInvoke(0xba, indyIdx);
      break;
    }
    case "methodRef": {
      if (!expectedType) throw new Error("Method reference requires target type context");
      const { sig, fn } = functionalSigForType(ctx, expectedType);

      let implOwner = "";
      let implName = expr.method;
      let implDescriptor = "";
      let implRefKind = 6;
      let implIsInterface = false;
      let captureTypes: Type[] = [];

      const classRef = staticClassRefOf(ctx, expr.target);

      if (expr.isConstructor) {
        if (!classRef) {
          throw new Error("Constructor method reference target must be a class name");
        }
        const targetClass = classRef;
        const ctorId = ctx.lambdaCounter.value++;
        const ctorImplName = `lambda$ctor$${ctorId}`;
        const ctorParams: ParamDecl[] = fn.params.map((p, i) => ({ name: `p${i}`, type: p }));
        const ctorResolved = resolveMethodCandidateByTypes(
          ctx,
          targetClass,
          "<init>",
          ctorParams.map(p => p.type),
          false,
        );
        const ctorTypes = ctorResolved?.paramTypes ?? ctorParams.map(p => p.type);
        const ctorArgs: Expr[] = ctorParams.map((p, i) => {
          const need = ctorTypes[i];
          if (need && !sameType(need, p.type)) {
            return { kind: "cast", type: need, expr: { kind: "ident", name: p.name } } as Expr;
          }
          return { kind: "ident", name: p.name } as Expr;
        });
        const ctorMethod: MethodDecl = {
          name: ctorImplName,
          returnType: fn.returnType,
          params: ctorParams,
          body: [{ kind: "return", value: { kind: "newExpr", className: targetClass, args: ctorArgs } }],
          isStatic: true,
        };
        ctx.generatedMethods.push(ctorMethod);
        const implDescCtor = methodDescriptor(ctorMethod.params, ctorMethod.returnType);
        const invokedDescriptorCtor = "()L" + fn.iface + ";";
        const samDescriptorCtor = "(" + sig.params.map(typeToDescriptor).join("") + ")" + typeToDescriptor(sig.returnType);
        ctx.lambdaBootstraps.push({
          samDescriptor: samDescriptorCtor,
          instantiatedDescriptor: functionDescriptor(fn),
          implOwner: ctx.className,
          implMethodName: ctorImplName,
          implDescriptor: implDescCtor,
          invokedName: sig.samMethod,
          invokedDescriptor: invokedDescriptorCtor,
          implRefKind: 6,
        });
        const bootstrapIdx = ctx.lambdaBootstraps.length - 1;
        const indyIdx = ctx.cp.addInvokeDynamic(bootstrapIdx, sig.samMethod, invokedDescriptorCtor);
        emitter.emitInvoke(0xba, indyIdx);
        break;
      }

      if (classRef) {
        implOwner = classRef;
        // Prefer static method reference
        const staticResolved = resolveMethodCandidateByTypes(ctx, implOwner, expr.method, fn.params, true);
        if (staticResolved) {
          implDescriptor = "(" + staticResolved.paramTypes.map(typeToDescriptor).join("") + ")" + typeToDescriptor(staticResolved.returnType);
          implRefKind = 6;
          implIsInterface = staticResolved.isInterface;
        } else {
          // Unbound instance: first SAM arg is receiver
          const instResolved = resolveMethodCandidateByTypes(
            ctx,
            implOwner,
            expr.method,
            fn.params.slice(1),
            false,
          );
          if (instResolved) {
            implDescriptor = "(" + instResolved.paramTypes.map(typeToDescriptor).join("") + ")" + typeToDescriptor(instResolved.returnType);
            implRefKind = instResolved.isInterface ? 9 : 5;
            implIsInterface = instResolved.isInterface;
          } else if (implOwner === ctx.className) {
            const staticUser = ctx.allMethods.find(m => m.name === expr.method && m.isStatic && m.params.length === sig.params.length);
            if (staticUser) {
              implDescriptor = methodDescriptor(staticUser.params, staticUser.returnType);
              implRefKind = 6;
            } else {
              const instUser = ctx.allMethods.find(m => m.name === expr.method && !m.isStatic && m.params.length === Math.max(0, sig.params.length - 1));
              if (!instUser) throw new Error(`Cannot resolve method reference ${implOwner}::${expr.method}`);
              implDescriptor = methodDescriptor(instUser.params, instUser.returnType);
              implRefKind = 5;
            }
          } else {
            throw new Error(`Cannot resolve method reference ${implOwner}::${expr.method}`);
          }
        }
      } else {
        const t = inferType(ctx, expr.target);
        implOwner = t === "String" ? "java/lang/String"
          : (typeof t === "object" && "className" in t ? resolveClassName(ctx, t.className) : "java/lang/Object");
        captureTypes = [t === "String" ? "String" : t];
        compileExpr(ctx, emitter, expr.target);

        const boundResolved = resolveMethodCandidateByTypes(ctx, implOwner, expr.method, fn.params, false);
        if (boundResolved) {
          implDescriptor = "(" + boundResolved.paramTypes.map(typeToDescriptor).join("") + ")" + typeToDescriptor(boundResolved.returnType);
          implRefKind = boundResolved.isInterface ? 9 : 5;
          implIsInterface = boundResolved.isInterface;
        } else if (implOwner === ctx.className) {
          const m = ctx.allMethods.find(mm => mm.name === expr.method && !mm.isStatic && mm.params.length === sig.params.length);
          if (!m) throw new Error(`Cannot resolve method reference target::${expr.method}`);
          implDescriptor = methodDescriptor(m.params, m.returnType);
          implRefKind = 5;
        } else {
          throw new Error(`Cannot resolve method reference target::${expr.method}`);
        }
      }

      const invokedDescriptor = "(" + captureTypes.map(typeToDescriptor).join("") + ")L" + fn.iface + ";";
      const samDescriptor = "(" + sig.params.map(typeToDescriptor).join("") + ")" + typeToDescriptor(sig.returnType);
      ctx.lambdaBootstraps.push({
        samDescriptor,
        instantiatedDescriptor: functionDescriptor(fn),
        implOwner,
        implMethodName: implName,
        implDescriptor,
        implIsInterface,
        invokedName: sig.samMethod,
        invokedDescriptor,
        implRefKind,
      });
      const bootstrapIdx = ctx.lambdaBootstraps.length - 1;
      const indyIdx = ctx.cp.addInvokeDynamic(bootstrapIdx, sig.samMethod, invokedDescriptor);
      emitter.emitInvoke(0xba, indyIdx);
      break;
    }
    case "classLit": {
      const className = resolveClassName(ctx, expr.className);
      const classIdx = ctx.cp.addClass(className);
      emitter.emitLdc(classIdx);
      break;
    }
    default:
      throw new Error(`Unsupported expression: ${(expr as Expr).kind}`);
  }

  if (expectedType) emitAssignmentConversion(ctx, emitter, inferType(ctx, expr), expectedType);
}

/**
 * Convert the value on the stack from `from` to `to` as an assignment or
 * invocation context does (JLS 5.2, 5.3): widen a primitive, box a primitive,
 * or unbox a wrapper and widen the result.
 */
/**
 * Convert the value on the stack from `from` to `to` as assignment and
 * invocation contexts do (JLS 5.2, 5.3): widening, constant narrowing,
 * boxing then widening reference, or unboxing then widening. A reference
 * converted to a primitive without being of a wrapper type is cast to the
 * wrapper of `to` first, as a cast does (JLS 5.5).
 */
function emitAssignmentConversion(ctx: CompileContext, emitter: BytecodeEmitter, from: Type, to: Type): void {
  if (isPrimitiveType(from) && isPrimitiveType(to)) {
    emitPrimitiveConversion(emitter, from, to);
  } else if (isPrimitiveType(from) && isRefType(to)) {
    const boxedFrom = unboxedType(ctx, to) ?? from;
    emitAssignmentConversion(ctx, emitter, from, boxedFrom);
    const info = BOX_INFO[boxedFrom as string];
    emitter.emitInvoke(0xb8, ctx.cp.addMethodref(info.wrapper, "valueOf", info.desc));
  } else if (isRefType(from) && isPrimitiveType(to)) {
    let unboxed = unboxedType(ctx, from);
    if (!unboxed) {
      emitCheckcast(ctx, emitter, boxedType(to)!);
      unboxed = to;
    }
    const info = UNBOX_INFO[unboxed as string];
    emitter.emitInvoke(0xb6, ctx.cp.addMethodref(info.wrapper, info.method, info.desc));
    emitAssignmentConversion(ctx, emitter, unboxed, to);
  }
}

/** Convert the value on the stack from `from` to `to` as a cast does (JLS 5.5): also narrowing, and a checked cast between reference types. */
function emitCastConversion(ctx: CompileContext, emitter: BytecodeEmitter, from: Type, to: Type): void {
  if (isRefType(from) && isRefType(to)) {
    if (from !== "null" && !isSubtypeOf(ctx, to, from)) emitCheckcast(ctx, emitter, to);
  } else if (isRefType(to) && !unboxedType(ctx, to)) {
    emitAssignmentConversion(ctx, emitter, from, boxedType(from)!);
  } else {
    emitAssignmentConversion(ctx, emitter, from, to);
  }
}

/**
 * `v++`, `v--`, `++v` or `--v` (JLS 15.14.2, 15.15.1): read the variable once,
 * add `delta` in its (unboxed) numeric type, narrow and box back, store, and
 * leave the old (postfix) or new (prefix) value when `wantValue`. A field's
 * receiver and an array element's array and index are evaluated once.
 */
function compileIncDec(
  ctx: CompileContext,
  emitter: BytecodeEmitter,
  operand: Expr,
  delta: 1 | -1,
  postfix: boolean,
  wantValue: boolean,
): void {
  const varType = inferType(ctx, operand);
  const numeric = unboxedType(ctx, varType) ?? varType;
  if (!isPrimitiveType(numeric) || numeric === "boolean") {
    throw new Error(`Operator '${delta > 0 ? "++" : "--"}' requires a numeric variable`);
  }
  const local = operand.kind === "ident" ? assignedLocal(ctx, operand.name) : undefined;
  if (local && varType === "int") {
    if (wantValue && postfix) emitter.emitIload(local.slot);
    emitter.emit(0x84); emitter.emit(local.slot); emitter.emit(delta & 0xff); // iinc
    if (wantValue && !postfix) emitter.emitIload(local.slot);
    return;
  }

  // Push the variable's location, then its value; `under` is the number of
  // stack words the location takes below the value.
  let under: 0 | 1 | 2;
  let store: () => void;
  const field = local ? undefined : incDecField(ctx, operand);
  if (local) {
    emitLoadLocalByType(emitter, local.slot, varType);
    under = 0;
    store = () => emitStoreLocalByType(emitter, local.slot, varType);
  } else if (field) {
    const fieldRef = ctx.cp.addFieldref(field.owner, field.name, typeToDescriptor(field.type));
    if (field.isStatic) {
      emitter.emit(0xb2); emitter.emitU16(fieldRef); // getstatic
      under = 0;
      store = () => { emitter.emit(0xb3); emitter.emitU16(fieldRef); }; // putstatic
    } else {
      compileExpr(ctx, emitter, field.receiver);
      emitter.emit(0x59); // dup
      emitter.emit(0xb4); emitter.emitU16(fieldRef); // getfield
      under = 1;
      store = () => { emitter.emit(0xb5); emitter.emitU16(fieldRef); }; // putfield
    }
  } else if (operand.kind === "arrayAccess") {
    compileExpr(ctx, emitter, operand.array);
    compileIndex(ctx, emitter, operand);
    emitter.emit(0x5c); // dup2
    emitter.emit(arrayLoadOpcode(varType));
    under = 2;
    store = () => { emitter.emit(arrayStoreOpcode(varType)); };
  } else {
    throw new Error("Invalid operand for ++/--: not a variable");
  }

  // dup, dup_x1, dup_x2; dup2, dup2_x1, dup2_x2 for a long or double.
  const wide = varType === "long" || varType === "double";
  const keepValue = () => { emitter.emit((wide ? 0x5c : 0x59) + under); };
  if (wantValue && postfix) keepValue();
  if (numeric !== varType) emitAssignmentConversion(ctx, emitter, varType, numeric);
  const computeType = numeric === "long" || numeric === "float" || numeric === "double" ? numeric : "int";
  if (computeType === "long") emitter.emitLconst(1n);
  else if (computeType === "float") emitter.emitFconst(1);
  else if (computeType === "double") emitter.emitDconst(1);
  else emitter.emitIconst(1);
  const addOps: Record<string, [number, number]> = { int: [0x60, 0x64], long: [0x61, 0x65], float: [0x62, 0x66], double: [0x63, 0x67] };
  emitter.emit(addOps[computeType][delta > 0 ? 0 : 1]);
  emitPrimitiveConversion(emitter, computeType, numeric);
  if (numeric !== varType) emitAssignmentConversion(ctx, emitter, numeric, varType);
  if (wantValue && !postfix) keepValue();
  store();
}

/** The field `operand` names, for ++ and --: a simple name of a field, or a field access. */
function incDecField(
  ctx: CompileContext,
  operand: Expr,
): { owner: string; name: string; type: Type; isStatic: boolean; receiver: Expr } | undefined {
  if (operand.kind === "ident") {
    const own = ctx.fieldMap.get(operand.name);
    if (own) return { owner: ctx.className, name: operand.name, type: own.type, isStatic: own.isStatic, receiver: { kind: "this" } };
    const inherited = ctx.inheritedFieldMap.get(operand.name);
    if (inherited) return { owner: ctx.superClass, name: operand.name, type: inherited.type, isStatic: false, receiver: { kind: "this" } };
    return undefined;
  }
  if (operand.kind !== "fieldAccess") return undefined;
  const target = resolveFieldAccessTarget(ctx, operand.object, operand.field);
  return { owner: target.owner, name: operand.field, type: target.field.type, isStatic: target.field.isStatic, receiver: operand.object };
}

function compileStringConcat(ctx: CompileContext, emitter: BytecodeEmitter, expr: Expr & { kind: "binary" }): void {
  // Flatten the concatenation tree
  const parts: Expr[] = [];
  function flatten(e: Expr) {
    if (e.kind === "binary" && e.op === "+") {
      const lt = inferType(ctx, e.left);
      const rt = inferType(ctx, e.right);
      if (lt === "String" || rt === "String") {
        flatten(e.left);
        flatten(e.right);
        return;
      }
    }
    parts.push(e);
  }
  flatten(expr);

  // new StringBuilder()
  const sbClass = ctx.cp.addClass("java/lang/StringBuilder");
  emitter.emit(0xbb); emitter.emitU16(sbClass); // new
  emitter.emit(0x59); // dup
  const initRef = ctx.cp.addMethodref("java/lang/StringBuilder", "<init>", "()V");
  emitter.emitInvoke(0xb7, initRef);

  // .append() for each part
  for (const part of parts) {
    const partType = inferType(ctx, part);
    compileExpr(ctx, emitter, part);
    let appendDesc: string;
    if (partType === "int" || partType === "short" || partType === "byte") {
      appendDesc = "(I)Ljava/lang/StringBuilder;";
    } else if (partType === "long") {
      appendDesc = "(J)Ljava/lang/StringBuilder;";
    } else if (partType === "float") {
      appendDesc = "(F)Ljava/lang/StringBuilder;";
    } else if (partType === "double") {
      appendDesc = "(D)Ljava/lang/StringBuilder;";
    } else if (partType === "char") {
      appendDesc = "(C)Ljava/lang/StringBuilder;";
    } else if (partType === "boolean") {
      appendDesc = "(Z)Ljava/lang/StringBuilder;";
    } else if (partType === "String") {
      appendDesc = "(Ljava/lang/String;)Ljava/lang/StringBuilder;";
    } else {
      appendDesc = "(Ljava/lang/Object;)Ljava/lang/StringBuilder;";
    }
    const appendRef = ctx.cp.addMethodref("java/lang/StringBuilder", "append", appendDesc);
    emitter.emitInvoke(0xb6, appendRef);
  }

  // .toString()
  const toStringRef = ctx.cp.addMethodref("java/lang/StringBuilder", "toString", "()Ljava/lang/String;");
  emitter.emitInvoke(0xb6, toStringRef);
}

/**
 * Compile a method invocation, returning the type it leaves on the stack.
 * `polymorphicResult` is the result type the context gives a signature
 * polymorphic method (JLS 15.12.3): the type of a cast around the call, or void
 * for an expression statement.
 */
function compileCall(ctx: CompileContext, emitter: BytecodeEmitter, expr: Expr & { kind: "call" }, polymorphicResult: Type = OBJECT_TYPE): Type {
  const invoke = (kind: InvokeKind, owner: string, resolved: ResolvedMethodCandidate): Type => {
    const target = resolved.isSignaturePolymorphic ? { ...resolved, returnType: polymorphicResult, resultType: undefined } : resolved;
    emitInvoke(ctx, emitter, kind, owner, expr.method, target, expr.args);
    return target.resultType ?? target.returnType;
  };
  if (expr.object) {
    // ClassName.method(...)
    const classRef = staticClassRefOf(ctx, expr.object);
    if (classRef) {
      const resolved = resolveMethodCandidate(ctx, classRef, expr.method, expr.args, true);
      if (!resolved) throw cannotResolveStaticMethod(ctx, classRef, expr.method, expr.args);
      return invoke("static", classRef, resolved);
    }

    // Instance method call
    const objType = inferType(ctx, expr.object);
    compileExpr(ctx, emitter, expr.object);
    const ownerClass = toInternalClassName(ctx, objType) ?? "java/lang/Object";
    const resolved = resolveMethodCandidate(ctx, ownerClass, expr.method, expr.args, false, objType);
    if (!resolved) throw cannotResolveMethod(ctx, ownerClass, expr.method, expr.args);
    // The symbolic reference names the receiver's static type, so its kind
    // (not the kind of the class that declares the method) picks
    // invokeinterface/InterfaceMethodref or invokevirtual/Methodref.
    return invoke("virtual", ownerClass, resolved);
  } else {
    // Unqualified method call — call on this or static
    const resolved = resolveUnqualifiedMethodCandidate(ctx, expr.method, expr.args);
    if (resolved) {
      if (resolved.isStatic) {
        return invoke("static", resolved.owner, resolved);
      } else {
        if (ctx.ownerIsStatic) {
          throw new Error(`Cannot call instance method '${expr.method}' from static context`);
        }
        emitter.emitAload(0); // this
        return invoke("virtual", resolved.owner, resolved);
      }
    } else if (ctx.staticWildcardImports.length > 0) {
      // Try static-import-on-demand owners in order
      let ownerClass = ctx.staticWildcardImports[0];
      let resolved: ResolvedMethodCandidate | undefined;
      for (const owner of ctx.staticWildcardImports) {
        const candidate = resolveMethodCandidate(ctx, owner, expr.method, expr.args, true);
        if (candidate) {
          ownerClass = owner;
          resolved = candidate;
          break;
        }
      }
      if (!resolved) throw cannotResolveStaticMethod(ctx, ownerClass, expr.method, expr.args);
      return invoke("static", ownerClass, resolved);
    } else {
      throw new Error(`Cannot resolve unqualified method call: ${expr.method}/${expr.args.length}`);
    }
  }
}

function compileFieldAccess(ctx: CompileContext, emitter: BytecodeEmitter, expr: Expr & { kind: "fieldAccess" }): void {
  // Check if the object is a class name (static field access)
  const classRef = staticClassRefOf(ctx, expr.object);
  if (classRef) {
    const desc = typeToDescriptor(requireField(ctx, classRef, expr.field).type);
    const fieldRef = ctx.cp.addFieldref(classRef, expr.field, desc);
    emitter.emit(0xb2); // getstatic
    emitter.emitU16(fieldRef);
    return;
  }

  // Array .length
  if (expr.field === "length") {
    const objType = inferType(ctx, expr.object);
    if (typeof objType === "object" && "array" in objType) {
      compileExpr(ctx, emitter, expr.object);
      emitter.emit(0xbe); // arraylength
      return;
    }
  }

  // Field through an expression. A static field read this way still
  // evaluates the expression (for side effects) and then uses getstatic.
  const target = resolveFieldAccessTarget(ctx, expr.object, expr.field);
  compileExpr(ctx, emitter, expr.object);
  const fieldRef = ctx.cp.addFieldref(target.owner, expr.field, typeToDescriptor(target.field.type));
  if (target.field.isStatic) {
    emitter.emit(0x57); // pop
    emitter.emit(0xb2); // getstatic
  } else {
    emitter.emit(0xb4); // getfield
  }
  emitter.emitU16(fieldRef);
  emitGenericCast(ctx, emitter, target.field.type, target.valueType);
}

function withScopedLocals(ctx: CompileContext, fn: () => void): void {
  const savedLen = ctx.locals.length;
  const savedNext = ctx.nextSlot;
  fn();
  ctx.locals.length = savedLen;
  ctx.nextSlot = savedNext;
}

type ExitAction = { kind: "monitor"; slot: number } | { kind: "finally"; body: Stmt[] };

function getExitActions(ctx: CompileContext): ExitAction[] {
  const anyCtx = ctx as unknown as { __exitActions?: ExitAction[] };
  if (!anyCtx.__exitActions) anyCtx.__exitActions = [];
  return anyCtx.__exitActions;
}

function emitPendingExitActions(ctx: CompileContext, emitter: BytecodeEmitter, minDepth = 0): void {
  const actions = getExitActions(ctx);
  for (let i = actions.length - 1; i >= minDepth; i--) {
    const action = actions[i];
    if (action.kind === "monitor") {
      emitter.emitAload(action.slot);
      emitter.emit(0xc3); // monitorexit
    } else {
      withScopedLocals(ctx, () => {
        for (const s of action.body) compileStmt(ctx, emitter, s);
      });
    }
  }
}

function collectExprIdentifiers(expr: Expr, out: Set<string>): void {
  switch (expr.kind) {
    case "ident": out.add(expr.name); break;
    case "binary": collectExprIdentifiers(expr.left, out); collectExprIdentifiers(expr.right, out); break;
    case "unary": collectExprIdentifiers(expr.operand, out); break;
    case "call":
      if (expr.object) collectExprIdentifiers(expr.object, out);
      for (const a of expr.args) collectExprIdentifiers(a, out);
      break;
    case "staticCall": for (const a of expr.args) collectExprIdentifiers(a, out); break;
    case "fieldAccess": collectExprIdentifiers(expr.object, out); break;
    case "newExpr": for (const a of expr.args) collectExprIdentifiers(a, out); break;
    case "cast": collectExprIdentifiers(expr.expr, out); break;
    case "postIncrement": collectExprIdentifiers(expr.operand, out); break;
    case "preIncrement": collectExprIdentifiers(expr.operand, out); break;
    case "instanceof": collectExprIdentifiers(expr.expr, out); break;
    case "arrayAccess": collectExprIdentifiers(expr.array, out); collectExprIdentifiers(expr.index, out); break;
    case "arrayInit": for (const e of expr.elements) collectExprIdentifiers(e, out); break;
    case "newArray": for (const d of expr.dims) collectExprIdentifiers(d, out); break;
    case "superCall": for (const a of expr.args) collectExprIdentifiers(a, out); break;
    case "ternary":
      collectExprIdentifiers(expr.cond, out);
      collectExprIdentifiers(expr.thenExpr, out);
      collectExprIdentifiers(expr.elseExpr, out);
      break;
    case "switchExpr":
      collectExprIdentifiers(expr.selector, out);
      for (const c of expr.cases) {
        if (c.guard) collectExprIdentifiers(c.guard, out);
        if (c.expr) collectExprIdentifiers(c.expr, out);
        if (c.stmts) for (const s of c.stmts) collectStmtIdentifiers(s, out);
      }
      break;
    case "lambda":
      // Nested lambdas are treated independently.
      break;
    case "methodRef":
      collectExprIdentifiers(expr.target, out);
      break;
    case "classLit":
      break;
    default:
      break;
  }
}

function collectStmtIdentifiers(stmt: Stmt, out: Set<string>): void {
  switch (stmt.kind) {
    case "varDecl": if (stmt.init) collectExprIdentifiers(stmt.init, out); break;
    case "assign": collectExprIdentifiers(stmt.target, out); collectExprIdentifiers(stmt.value, out); break;
    case "compoundAssign": collectExprIdentifiers(stmt.target, out); collectExprIdentifiers(stmt.value, out); break;
    case "exprStmt": collectExprIdentifiers(stmt.expr, out); break;
    case "return": if (stmt.value) collectExprIdentifiers(stmt.value, out); break;
    case "yield": collectExprIdentifiers(stmt.value, out); break;
    case "if":
      collectExprIdentifiers(stmt.cond, out);
      for (const s of stmt.then) collectStmtIdentifiers(s, out);
      if (stmt.else_) for (const s of stmt.else_) collectStmtIdentifiers(s, out);
      break;
    case "while":
      collectExprIdentifiers(stmt.cond, out);
      for (const s of stmt.body) collectStmtIdentifiers(s, out);
      break;
    case "for":
      if (stmt.init) collectStmtIdentifiers(stmt.init, out);
      if (stmt.cond) collectExprIdentifiers(stmt.cond, out);
      if (stmt.update) collectStmtIdentifiers(stmt.update, out);
      for (const s of stmt.body) collectStmtIdentifiers(s, out);
      break;
    case "switch":
      collectExprIdentifiers(stmt.selector, out);
      for (const c of stmt.cases) {
        if (c.guard) collectExprIdentifiers(c.guard, out);
        if (c.expr) collectExprIdentifiers(c.expr, out);
        if (c.stmts) for (const s of c.stmts) collectStmtIdentifiers(s, out);
      }
      break;
    case "doWhile":
      collectExprIdentifiers(stmt.cond, out);
      for (const s of stmt.body) collectStmtIdentifiers(s, out);
      break;
    case "forEach":
      collectExprIdentifiers(stmt.iterable, out);
      for (const s of stmt.body) collectStmtIdentifiers(s, out);
      break;
    case "assert":
      collectExprIdentifiers(stmt.cond, out);
      if (stmt.message) collectExprIdentifiers(stmt.message, out);
      break;
    case "synchronized":
      collectExprIdentifiers(stmt.monitor, out);
      for (const s of stmt.body) collectStmtIdentifiers(s, out);
      break;
    case "throw":
      collectExprIdentifiers(stmt.expr, out);
      break;
    case "tryCatch":
      for (const s of stmt.tryBody) collectStmtIdentifiers(s, out);
      for (const c of stmt.catches) for (const s of c.body) collectStmtIdentifiers(s, out);
      if (stmt.finallyBody) for (const s of stmt.finallyBody) collectStmtIdentifiers(s, out);
      break;
    case "break":
    case "continue":
      break;
    case "labeled":
      collectStmtIdentifiers(stmt.stmt, out);
      break;
    case "block":
      for (const s of stmt.stmts) collectStmtIdentifiers(s, out);
      break;
  }
}

/** Collect identifiers that are assignment targets (write operations) in a statement tree. */
function collectAssignedInStmt(stmt: Stmt, out: Set<string>): void {
  switch (stmt.kind) {
    case "assign":
      if (stmt.target.kind === "ident") out.add(stmt.target.name);
      collectAssignedInExpr(stmt.target, out);
      collectAssignedInExpr(stmt.value, out);
      break;
    case "compoundAssign":
      if (stmt.target.kind === "ident") out.add(stmt.target.name);
      collectAssignedInExpr(stmt.target, out);
      collectAssignedInExpr(stmt.value, out);
      break;
    case "exprStmt": collectAssignedInExpr(stmt.expr, out); break;
    case "if":
      collectAssignedInExpr(stmt.cond, out);
      for (const s of stmt.then) collectAssignedInStmt(s, out);
      if (stmt.else_) for (const s of stmt.else_) collectAssignedInStmt(s, out);
      break;
    case "for":
      if (stmt.init) collectAssignedInStmt(stmt.init, out);
      if (stmt.cond) collectAssignedInExpr(stmt.cond, out);
      if (stmt.update) collectAssignedInStmt(stmt.update, out);
      for (const s of stmt.body) collectAssignedInStmt(s, out);
      break;
    case "while":
    case "doWhile":
      collectAssignedInExpr(stmt.cond, out);
      for (const s of stmt.body) collectAssignedInStmt(s, out);
      break;
    case "forEach":
      collectAssignedInExpr(stmt.iterable, out);
      for (const s of stmt.body) collectAssignedInStmt(s, out);
      break;
    case "block":
      for (const s of stmt.stmts) collectAssignedInStmt(s, out);
      break;
    case "tryCatch":
      for (const s of stmt.tryBody) collectAssignedInStmt(s, out);
      for (const c of stmt.catches) for (const s of c.body) collectAssignedInStmt(s, out);
      if (stmt.finallyBody) for (const s of stmt.finallyBody) collectAssignedInStmt(s, out);
      break;
    case "switch":
      collectAssignedInExpr(stmt.selector, out);
      for (const c of stmt.cases) {
        if (c.guard) collectAssignedInExpr(c.guard, out);
        if (c.expr) collectAssignedInExpr(c.expr, out);
        if (c.stmts) for (const s of c.stmts) collectAssignedInStmt(s, out);
      }
      break;
    case "synchronized":
      collectAssignedInExpr(stmt.monitor, out);
      for (const s of stmt.body) collectAssignedInStmt(s, out);
      break;
    case "throw":
      collectAssignedInExpr(stmt.expr, out);
      break;
    case "assert":
      collectAssignedInExpr(stmt.cond, out);
      if (stmt.message) collectAssignedInExpr(stmt.message, out);
      break;
    case "labeled":
      collectAssignedInStmt(stmt.stmt, out);
      break;
    case "varDecl": if (stmt.init) collectAssignedInExpr(stmt.init, out); break;
    case "return": if (stmt.value) collectAssignedInExpr(stmt.value, out); break;
    case "yield": collectAssignedInExpr(stmt.value, out); break;
    default: break;
  }
}

function collectAssignedInExpr(expr: Expr, out: Set<string>): void {
  switch (expr.kind) {
    case "postIncrement":
    case "preIncrement":
      if (expr.operand.kind === "ident") out.add(expr.operand.name);
      collectAssignedInExpr(expr.operand, out);
      break;
    case "binary":
      collectAssignedInExpr(expr.left, out);
      collectAssignedInExpr(expr.right, out);
      break;
    case "unary":
      collectAssignedInExpr(expr.operand, out);
      break;
    case "call":
      if (expr.object) collectAssignedInExpr(expr.object, out);
      for (const a of expr.args) collectAssignedInExpr(a, out);
      break;
    case "staticCall":
      for (const a of expr.args) collectAssignedInExpr(a, out);
      break;
    case "newExpr":
      for (const a of expr.args) collectAssignedInExpr(a, out);
      break;
    case "fieldAccess":
      collectAssignedInExpr(expr.object, out);
      break;
    case "cast":
      collectAssignedInExpr(expr.expr, out);
      break;
    case "instanceof":
      collectAssignedInExpr(expr.expr, out);
      break;
    case "arrayAccess":
      collectAssignedInExpr(expr.array, out);
      collectAssignedInExpr(expr.index, out);
      break;
    case "arrayInit":
      for (const e of expr.elements) collectAssignedInExpr(e, out);
      break;
    case "newArray":
      for (const d of expr.dims) collectAssignedInExpr(d, out);
      break;
    case "ternary":
      collectAssignedInExpr(expr.cond, out);
      collectAssignedInExpr(expr.thenExpr, out);
      collectAssignedInExpr(expr.elseExpr, out);
      break;
    case "switchExpr":
      collectAssignedInExpr(expr.selector, out);
      for (const c of expr.cases) {
        if (c.guard) collectAssignedInExpr(c.guard, out);
        if (c.expr) collectAssignedInExpr(c.expr, out);
        if (c.stmts) for (const s of c.stmts) collectAssignedInStmt(s, out);
      }
      break;
    case "superCall":
      for (const a of expr.args) collectAssignedInExpr(a, out);
      break;
    case "methodRef":
      collectAssignedInExpr(expr.target, out);
      break;
    default: break;
  }
}

function descriptorToType(desc: string): Type {
  if (desc === "I") return "int";
  if (desc === "J") return "long";
  if (desc === "S") return "short";
  if (desc === "B") return "byte";
  if (desc === "C") return "char";
  if (desc === "F") return "float";
  if (desc === "D") return "double";
  if (desc === "Z") return "boolean";
  if (desc === "V") return "void";
  if (desc.startsWith("L") && desc.endsWith(";")) {
    const cls = desc.slice(1, -1);
    if (cls === "java/lang/String") return "String";
    return { className: cls };
  }
  if (desc.startsWith("[")) return { array: descriptorToType(desc.slice(1)) };
  return { className: "java/lang/Object" };
}

/** The erased descriptor of a function type: LambdaMetafactory's instantiatedMethodType. */
function functionDescriptor(fn: FunctionType): string {
  return "(" + fn.params.map(typeToDescriptor).join("") + ")" + typeToDescriptor(fn.returnType);
}

/**
 * The function type a lambda or method reference targeting `t` implements:
 * the erased abstract method, which the lambda class overrides, and the
 * parameter and return types with `t`'s type arguments in place.
 */
function functionalSigForType(ctx: CompileContext, t: Type): { ifaceName: string; sig: FunctionalSig; fn: FunctionType } {
  if (!(typeof t === "object" && "className" in t)) {
    throw new Error("Lambda target type must be a functional interface");
  }
  const fn = functionTypeOf(ctx, t);
  if (!fn) {
    throw new Error(`Unsupported functional interface for lambda/method reference: ${resolveClassName(ctx, t.className)}`);
  }
  return {
    ifaceName: fn.iface,
    sig: { samMethod: fn.sam.name, params: fn.sam.paramTypes, returnType: fn.sam.returnType },
    fn,
  };
}

/** Direct superclass of `cls`: from the source being compiled, else from loaded class files. */
function superClassOf(classSupers: Map<string, string>, cls: string): string | undefined {
  return classSupers.get(cls) ?? getKnownClassInfo(cls)?.superClass;
}


function toInternalClassName(ctx: CompileContext, t: Type): string | undefined {
  if (t === "String") return "java/lang/String";
  if (typeof t === "object" && "className" in t) return resolveClassName(ctx, t.className);
  return undefined;
}

/** Whether `maybeSuper` is `maybeSub` or one of its superclasses or superinterfaces (JLS 4.10.2). */
function isClassSupertype(ctx: CompileContext, maybeSuper: string, maybeSub: string): boolean {
  return ownerSearchOrder(ctx, maybeSub).includes(maybeSuper);
}

function isPatternTotalForSelector(ctx: CompileContext, selectorType: Type, patternTypeName: string): boolean {
  const selectorClass = toInternalClassName(ctx, selectorType);
  if (!selectorClass) return false;
  const patternClass = resolveClassName(ctx, patternTypeName);
  return isClassSupertype(ctx, patternClass, selectorClass);
}

function resolveClassDecl(ctx: CompileContext, typeName: string): ClassDecl | undefined {
  const internal = resolveClassName(ctx, typeName);
  return ctx.classDecls.get(internal) ?? ctx.classDecls.get(typeName);
}

const PRIMITIVE_CONVERSION_OPCODES: Record<string, number> = {
  IJ: 0x85, IF: 0x86, ID: 0x87, JI: 0x88, JF: 0x89, JD: 0x8a,
  FI: 0x8b, FJ: 0x8c, FD: 0x8d, DI: 0x8e, DJ: 0x8f, DF: 0x90,
};

/** Widening or narrowing primitive conversion of the value on the stack (JLS 5.1.2, 5.1.3, 5.1.4). */
function emitPrimitiveConversion(emitter: BytecodeEmitter, from: Type, to: Type): void {
  const kind = (t: Type) => t === "long" ? "J" : t === "float" ? "F" : t === "double" ? "D" : "I";
  const opcode = PRIMITIVE_CONVERSION_OPCODES[kind(from) + kind(to)];
  if (opcode !== undefined) emitter.emit(opcode);
  const fits = to === "byte" ? from === "byte"
    : to === "short" ? from === "byte" || from === "short"
    : to === "char" ? from === "char"
    : true;
  if (!fits) emitter.emit(to === "byte" ? 0x91 : to === "char" ? 0x92 : 0x93); // i2b / i2c / i2s
}

function emitStoreLocalByType(emitter: BytecodeEmitter, slot: number, t: Type): void {
  if (t === "long") emitter.emitLstore(slot);
  else if (t === "float") emitter.emitFstore(slot);
  else if (t === "double") emitter.emitDstore(slot);
  else if (t === "int" || t === "boolean" || t === "short" || t === "byte" || t === "char") emitter.emitIstore(slot);
  else emitter.emitAstore(slot);
}

function emitLoadLocalByType(emitter: BytecodeEmitter, slot: number, t: Type): void {
  if (t === "long") emitter.emitLload(slot);
  else if (t === "float") emitter.emitFload(slot);
  else if (t === "double") emitter.emitDload(slot);
  else if (t === "int" || t === "boolean" || t === "short" || t === "byte" || t === "char") emitter.emitIload(slot);
  else emitter.emitAload(slot);
}

function bindPatternLabelLocals(
  ctx: CompileContext,
  emitter: BytecodeEmitter,
  selectorSlot: number,
  selectorType: Type,
  label: SwitchLabel,
): void {
  if (label.kind !== "typePattern" && label.kind !== "recordPattern") {
    throw new Error("internal: expected pattern label");
  }
  emitLoadLocalByType(emitter, selectorSlot, selectorType);
  const checkClass = resolveClassName(ctx, label.typeName);
  const classIdx = ctx.cp.addClass(checkClass);
  emitter.emit(0xc0); emitter.emitU16(classIdx); // checkcast
  const bindings = patternBindings(ctx, label);

  if (label.kind === "typePattern") {
    emitter.emitAstore(addLocal(ctx, label.bindVar, bindings[0].type));
    return;
  }
  const recSlot = addLocal(ctx, "$rec_pat", { className: checkClass }, true);
  emitter.emitAstore(recSlot);
  bindings.forEach(({ name, type, component }) => {
    emitter.emitAload(recSlot);
    emitter.emitInvoke(0xb6, ctx.cp.addMethodref(checkClass, component!, "()" + typeToDescriptor(type)));
    emitStoreLocalByType(emitter, addLocal(ctx, name, type), type);
  });
}

/** The variables a type or record pattern binds and their types (JLS 14.30.1); a record pattern names each one's component. */
function patternBindings(ctx: CompileContext, label: SwitchLabel): { name: string; type: Type; component?: string }[] {
  if (label.kind === "typePattern") return [{ name: label.bindVar, type: { className: resolveClassName(ctx, label.typeName) } }];
  if (label.kind !== "recordPattern") return [];
  const components = resolveClassDecl(ctx, label.typeName)?.recordComponents;
  if (!components) throw new Error(`record pattern requires known record declaration: ${label.typeName}`);
  if (components.length !== label.bindVars.length) throw new Error(`record pattern arity mismatch for ${label.typeName}`);
  return label.bindVars.map((name, i) => ({ name, type: components[i].type, component: components[i].name }));
}

function isPatternLabel(label: SwitchLabel): label is SwitchLabel & { kind: "typePattern" | "recordPattern" } {
  return label.kind === "typePattern" || label.kind === "recordPattern";
}

function enumConstantsOf(ctx: CompileContext, type: Type): string[] | undefined {
  const cls = classTypeOf(type)?.className;
  if (!cls) return undefined;
  const decl = ctx.classDecls.get(cls);
  if (decl) return decl.kind === "enum" ? decl.fields.filter(f => f.isEnumConstant).map(f => f.name) : undefined;
  const info = getKnownClassInfo(cls);
  if (info?.superClass !== "java/lang/Enum") return undefined;
  return Object.keys(info.fields).filter(name => info.fields[name].isEnumConstant);
}

/** The type a case constant must be assignable to for a switch on `selectorType` (JLS 14.11.1). */
function caseConstantType(ctx: CompileContext, selectorType: Type): Type | undefined {
  if (selectorType === "String") return "String";
  const type = isPrimitiveType(selectorType) ? selectorType : unboxedType(ctx, selectorType);
  return type === "int" || type === "char" || type === "short" || type === "byte" || type === "boolean" ? type : undefined;
}

/** The value of a case constant; an enum constant is its name. */
function caseConstant(ctx: CompileContext, selectorType: Type, expr: Expr): Constant {
  const enumConstants = enumConstantsOf(ctx, selectorType);
  if (enumConstants) {
    const enumClass = classTypeOf(selectorType)!.className;
    const name = expr.kind === "ident" ? expr.name
      : expr.kind === "fieldAccess" && staticClassRefOf(ctx, expr.object) === enumClass ? expr.field : undefined;
    if (name === undefined || !enumConstants.includes(name)) throw new Error(`Case label is not a constant of enum ${enumClass}`);
    return name;
  }
  const type = caseConstantType(ctx, selectorType);
  if (!type || !isAssignableTo(ctx, type, expr)) {
    throw new Error(`Constant label of type ${typeToDescriptor(inferType(ctx, expr))} is not compatible with switch selector type ${typeToDescriptor(selectorType)}`);
  }
  const value = constantValue(ctx, expr);
  if (value === undefined) throw new Error("Constant expression required for a case label");
  return convertConstant(value, type)!;
}

/**
 * Check the labels of a switch block (JLS 14.11.1) and whether it covers every
 * value (JLS 14.11.1.1). Returns whether a value no label matches throws
 * MatchException: a switch expression or enhanced switch statement without default.
 */
function checkSwitch(ctx: CompileContext, selectorType: Type, cases: SwitchCase[], isExpr: boolean): boolean {
  const constants = new Set<Constant>();
  const patterns: string[] = [];
  let defaults = 0;
  let nulls = 0;
  let unconditional = false;
  let covered = false;
  for (const c of cases) {
    if (c.guard && !c.labels.some(isPatternLabel)) throw new Error("A guard requires a pattern case label");
    for (const l of c.labels) {
      if (l.kind === "default") {
        if (++defaults > 1) throw new Error("switch cannot have more than one default label");
        continue;
      }
      if (l.kind === "null") {
        if (!isRefType(selectorType)) throw new Error("null case label requires reference switch selector");
        if (++nulls > 1) throw new Error("duplicate switch label: null");
        continue;
      }
      if (unconditional) throw new Error("switch label is dominated by a preceding unconditional pattern");
      if (l.kind === "constant") {
        const value = caseConstant(ctx, selectorType, l.expr);
        if (constants.has(value)) throw new Error(`duplicate switch label: ${String(value)}`);
        constants.add(value);
        continue;
      }
      if (!isRefType(selectorType)) throw new Error("type pattern case requires reference switch selector");
      const pattern = resolveClassName(ctx, l.typeName);
      if (patterns.some(p => isClassSupertype(ctx, p, pattern))) throw new Error(`dominated switch label pattern: ${l.typeName}`);
      if (c.guard) continue;
      patterns.push(pattern);
      const total = isPatternTotalForSelector(ctx, selectorType, l.typeName);
      covered ||= total;
      unconditional ||= total && l.kind === "typePattern";
    }
  }
  const enumConstants = enumConstantsOf(ctx, selectorType);
  const enhanced = isExpr || nulls > 0 || patterns.length > 0 || cases.some(c => c.labels.some(isPatternLabel))
    || (!enumConstants && !caseConstantType(ctx, selectorType));
  if (!enhanced || defaults > 0) return false;
  covered ||= enumConstants?.every(name => constants.has(name)) ?? false;
  covered ||= caseConstantType(ctx, selectorType) === "boolean" && constants.has(true) && constants.has(false);
  if (!covered) throw new Error(`switch ${isExpr ? "expression" : "statement"} is not exhaustive: provide default or exhaustive labels`);
  return true;
}

/** Branch when `label` matches the selector, returning the branch to patch; -1 for default, which matches after every other label. */
function emitLabelMatch(ctx: CompileContext, emitter: BytecodeEmitter, slot: number, selectorType: Type, label: SwitchLabel): number {
  if (label.kind === "default") return -1;
  emitLoadLocalByType(emitter, slot, selectorType);
  if (label.kind === "null") return emitter.emitBranch(0xc6); // ifnull
  if (isPatternLabel(label)) {
    emitter.emit(0xc1); emitter.emitU16(ctx.cp.addClass(resolveClassName(ctx, label.typeName))); // instanceof
    return emitter.emitBranch(0x9a); // ifne
  }
  const value = caseConstant(ctx, selectorType, label.expr);
  const enumClass = enumConstantsOf(ctx, selectorType) && classTypeOf(selectorType)!.className;
  if (enumClass) {
    emitter.emit(0xb2); emitter.emitU16(ctx.cp.addFieldref(enumClass, value as string, `L${enumClass};`)); // getstatic
    return emitter.emitBranch(0xa5); // if_acmpeq
  }
  const type = caseConstantType(ctx, selectorType)!;
  if (isPrimitiveType(selectorType)) {
    emitConstant(ctx, emitter, value, type);
    return emitter.emitBranch(0x9f); // if_icmpeq
  }
  const isNull = emitter.emitBranch(0xc6); // ifnull
  emitLoadLocalByType(emitter, slot, selectorType);
  let match: number;
  if (type === "String") {
    emitConstant(ctx, emitter, value, type);
    emitter.emitInvoke(0xb6, ctx.cp.addMethodref("java/lang/String", "equals", "(Ljava/lang/Object;)Z"));
    match = emitter.emitBranch(0x9a); // ifne
  } else {
    emitAssignmentConversion(ctx, emitter, selectorType, type);
    emitConstant(ctx, emitter, value, type);
    match = emitter.emitBranch(0x9f); // if_icmpeq
  }
  emitter.patchBranch(isNull, emitter.pc);
  return match;
}

/**
 * A switch statement, or with `result` a switch expression whose value is
 * left on the stack (JLS 14.11, 15.28). The labels are tried in order, default
 * last; a statement group falls through into the next one.
 */
function compileSwitch(ctx: CompileContext, emitter: BytecodeEmitter, selector: Expr, cases: SwitchCase[], label: string | undefined, result?: Type): void {
  withScopedLocals(ctx, () => {
    const selectorType = inferType(ctx, selector);
    const throwsUnmatched = checkSwitch(ctx, selectorType, cases, result !== undefined);
    const slot = addLocal(ctx, "$switch", selectorType, true);
    compileExpr(ctx, emitter, selector, selectorType);
    if (isRefType(selectorType) && !cases.some(c => c.labels.some(l => l.kind === "null"))) {
      emitter.emit(0x59); // dup
      emitter.emitInvoke(0xb8, ctx.cp.addMethodref("java/util/Objects", "requireNonNull", "(Ljava/lang/Object;)Ljava/lang/Object;"));
      emitter.emit(0x57); // pop
    }
    emitStoreLocalByType(emitter, slot, selectorType);
    const reachable = emitter.alive;
    withJumpTarget(ctx, emitter, label, false, target => {
      let fallThrough = -1;
      let defaultPc = -1;
      for (const c of cases) {
        const matches = c.labels.map(l => emitLabelMatch(ctx, emitter, slot, selectorType, l));
        const next = emitter.emitBranch(0xa7); // goto: the next case's labels
        const isDefault = c.labels.some(l => l.kind === "default");
        const bodyPc = isDefault ? emitter.startTarget(reachable) : emitter.pc;
        if (isDefault) defaultPc = bodyPc;
        for (const m of matches) emitter.patchBranch(m, bodyPc);
        withScopedLocals(ctx, () => {
          const pattern = c.labels.find(isPatternLabel);
          if (pattern) bindPatternLabelLocals(ctx, emitter, slot, selectorType, pattern);
          let guardFail = -1;
          if (c.guard) {
            checkCondition(ctx, c.guard, "switch guard");
            guardFail = emitCondJump(ctx, emitter, c.guard, false);
          }
          emitter.patchBranch(fallThrough, emitter.pc);
          if (c.expr && result) {
            compileExpr(ctx, emitter, c.expr, result);
          } else {
            if (c.expr) compileStmt(ctx, emitter, { kind: "exprStmt", expr: c.expr });
            for (const s of c.stmts ?? []) compileStmt(ctx, emitter, s);
            if (result && !c.isGroup && emitter.alive) throw new Error("switch rule completes without providing a value");
          }
          if (c.isGroup && !c.expr) fallThrough = emitter.emitBranch(0xa7);
          else target.breaks.push(emitter.emitBranch(0xa7));
          emitter.patchBranch(guardFail, emitter.pc);
        });
        emitter.patchBranch(next, emitter.pc);
      }
      if (defaultPc >= 0) {
        emitter.patchBranch(emitter.emitBranch(0xa7), defaultPc);
      } else if (throwsUnmatched) {
        emitter.emit(0xbb); emitter.emitU16(ctx.cp.addClass("java/lang/MatchException")); // new
        emitter.emit(0x59); // dup
        emitter.emit(0x01); emitter.emit(0x01); // aconst_null, aconst_null
        emitter.emitInvoke(0xb7, ctx.cp.addMethodref("java/lang/MatchException", "<init>", "(Ljava/lang/String;Ljava/lang/Throwable;)V"));
        emitter.emitAthrow();
      }
      if (result && fallThrough >= 0) throw new Error("switch expression completes without providing a value");
      target.breaks.push(fallThrough);
    }, result === undefined, result);
  });
}

/** A statement that `break` or `continue` can leave (JLS 14.15, 14.16); `continues` is present for a loop. */
interface JumpTarget {
  label?: string;
  breakable: boolean;
  breaks: number[];
  continues?: number[];
  /** A switch expression's result type, which `yield` converts its value to. */
  result?: Type;
  exitDepth: number;
}

/** The innermost target with `label`, or without one the innermost that `unlabeled` accepts. */
function findJumpTarget(ctx: CompileContext, label: string | undefined, unlabeled: (t: JumpTarget) => boolean): JumpTarget | undefined {
  for (let i = ctx.jumpTargets.length - 1; i >= 0; i--) {
    const t: JumpTarget = ctx.jumpTargets[i];
    if (label === undefined ? unlabeled(t) : t.label === label) return t;
    // No jump leaves a switch expression (JLS 15.28.1).
    if (t.result) return undefined;
  }
  return undefined;
}

/** Compile `body` as a jump target; a break lands after it. */
function withJumpTarget(ctx: CompileContext, emitter: BytecodeEmitter, label: string | undefined, isLoop: boolean, body: (target: JumpTarget) => void, breakable = true, result?: Type): void {
  const target: JumpTarget = { label, breakable, breaks: [], continues: isLoop ? [] : undefined, result, exitDepth: getExitActions(ctx).length };
  ctx.jumpTargets.push(target);
  body(target);
  ctx.jumpTargets.pop();
  for (const p of target.breaks) emitter.patchBranch(p, emitter.pc);
}

/**
 * A loop that runs `test`, which emits the branch leaving the loop (-1 for
 * none), then `body`, then `update`, where a continue lands.
 */
function compileLoop(ctx: CompileContext, emitter: BytecodeEmitter, label: string | undefined, test: () => number, body: () => void, update = () => {}): void {
  withJumpTarget(ctx, emitter, label, true, target => {
    const loopStart = emitter.pc;
    const exit = test();
    body();
    for (const p of target.continues!) emitter.patchBranch(p, emitter.pc);
    update();
    emitter.patchBranch(emitter.emitBranch(0xa7), loopStart);
    emitter.patchBranch(exit, emitter.pc);
  });
}

/**
 * Branch when `cond` is `when`, returning the branch to patch, or -1 when a
 * constant condition never branches; a constant condition emits no test, so
 * `while (true)` has no exit (JLS 14.22).
 */
function emitCondJump(ctx: CompileContext, emitter: BytecodeEmitter, cond: Expr, when: boolean): number {
  const value = constantValue(ctx, cond);
  if (value === !when) return -1;
  if (value === when) return emitter.emitBranch(0xa7);
  compileExpr(ctx, emitter, cond, "boolean");
  emitAssignmentConversion(ctx, emitter, inferType(ctx, cond), "boolean");
  return emitter.emitBranch(when ? 0x9a : 0x99); // ifne / ifeq
}

function checkCondition(ctx: CompileContext, cond: Expr, what: string): void {
  if (!isBooleanType(ctx, inferType(ctx, cond))) throw new Error(`${what} condition must be boolean`);
}

function compileBlock(ctx: CompileContext, emitter: BytecodeEmitter, stmts: Stmt[]): void {
  withScopedLocals(ctx, () => {
    for (const s of stmts) compileStmt(ctx, emitter, s);
  });
}

/** Compile `stmt`; `label` is the label it carries, which a loop or switch takes as its own jump target. */
function compileStmt(ctx: CompileContext, emitter: BytecodeEmitter, stmt: Stmt, label?: string): void {
  if (label !== undefined && !["while", "for", "doWhile", "forEach", "switch"].includes(stmt.kind)) {
    withJumpTarget(ctx, emitter, label, false, () => compileStmt(ctx, emitter, stmt), false);
    return;
  }
  switch (stmt.kind) {
    case "varDecl": {
      // A `var` local has the type of its initializer (JLS 14.4.1).
      let declType = stmt.type;
      if (stmt.isVar && stmt.init) {
        declType = inferType(ctx, stmt.init);
        if (stmt.init.kind === "nullLit" || declType === "void") {
          throw new Error(`Cannot infer type for local variable '${stmt.name}'`);
        }
      }
      const slot = addLocal(ctx, stmt.name, declType);
      const local = ctx.locals[ctx.locals.length - 1];
      local.isFinal = stmt.isFinal && !!stmt.init;
      // A final local initialized with a constant expression is a constant variable (JLS 4.12.4).
      if (local.isFinal) {
        const value = constantValue(ctx, stmt.init!);
        if (value !== undefined) local.constant = convertConstant(value, declType);
      }
      if (stmt.init) {
        checkAssignable(ctx, declType, stmt.init, `local '${stmt.name}'`);
        compileExpr(ctx, emitter, stmt.init, declType);
        emitStoreLocalByType(emitter, slot, declType);
      }
      break;
    }
    case "assign": {
      if (stmt.target.kind === "ident") {
        const loc = assignedLocal(ctx, stmt.target.name);
        if (loc) {
          checkAssignable(ctx, loc.type, stmt.value, `local '${stmt.target.name}'`);
          compileExpr(ctx, emitter, stmt.value, loc.type);
          emitStoreLocalByType(emitter, loc.slot, loc.type);
        } else {
          // Field assignment
          const field = ctx.fieldMap.get(stmt.target.name);
          if (field) {
            checkAssignable(ctx, field.type, stmt.value, `field '${stmt.target.name}'`);
            if (field.isStatic) {
              compileExpr(ctx, emitter, stmt.value, field.type);
              const fRef = ctx.cp.addFieldref(ctx.className, field.name, typeToDescriptor(field.type));
              emitter.emit(0xb3); // putstatic
              emitter.emitU16(fRef);
            } else {
              emitter.emitAload(0); // this
              compileExpr(ctx, emitter, stmt.value, field.type);
              const fRef = ctx.cp.addFieldref(ctx.className, field.name, typeToDescriptor(field.type));
              emitter.emit(0xb5); // putfield
              emitter.emitU16(fRef);
            }
          }
        }
      } else if (stmt.target.kind === "fieldAccess") {
        const target = resolveFieldAccessTarget(ctx, stmt.target.object, stmt.target.field);
        const targetType = target.field.type;
        checkAssignable(ctx, targetType, stmt.value, `field '${stmt.target.field}'`);
        if (!target.classRef) {
          compileExpr(ctx, emitter, stmt.target.object);
          if (target.field.isStatic) emitter.emit(0x57); // pop
        }
        compileExpr(ctx, emitter, stmt.value, targetType);
        const fieldRef = ctx.cp.addFieldref(target.owner, stmt.target.field, typeToDescriptor(targetType));
        emitter.emit(target.field.isStatic ? 0xb3 : 0xb5); // putstatic / putfield
        emitter.emitU16(fieldRef);
      } else if (stmt.target.kind === "arrayAccess") {
        compileExpr(ctx, emitter, stmt.target.array);
        compileIndex(ctx, emitter, stmt.target);
        const elemType = inferType(ctx, stmt.target);
        checkAssignable(ctx, elemType, stmt.value, "array element");
        compileExpr(ctx, emitter, stmt.value, elemType);
        emitter.emit(arrayStoreOpcode(elemType));
      }
      break;
    }
    case "compoundAssign": {
      const tempName = (p: string) => `${p}${ctx.nextSlot}`;
      const emitBinaryIntoTarget = (leftExpr: Expr, targetType: Type, targetLabel: string): Type => {
        const binaryExpr: Expr = { kind: "binary", op: stmt.op, left: leftExpr, right: stmt.value };
        const resultType = inferType(ctx, binaryExpr);
        if (!isCastable(ctx, targetType, resultType)) {
          throw new Error(`Type mismatch for ${targetLabel}: cannot convert ${typeToDescriptor(resultType)} to ${typeToDescriptor(targetType)}`);
        }
        // Compound assignment narrows the result back to the target (JLS 15.26.2).
        compileExpr(ctx, emitter, binaryExpr);
        if (isPrimitiveType(resultType) && isPrimitiveType(targetType)) {
          emitPrimitiveConversion(emitter, resultType, targetType);
        } else {
          emitAssignmentConversion(ctx, emitter, resultType, targetType);
        }
        return resultType;
      };

      if (stmt.target.kind === "ident") {
        const loc = assignedLocal(ctx, stmt.target.name);
        if (loc) {
          emitBinaryIntoTarget({ kind: "ident", name: stmt.target.name }, loc.type, `local '${stmt.target.name}'`);
          emitStoreLocalByType(emitter, loc.slot, loc.type);
        } else {
          const field = ctx.fieldMap.get(stmt.target.name);
          if (field) {
            emitBinaryIntoTarget({ kind: "ident", name: stmt.target.name }, field.type, `field '${stmt.target.name}'`);
            if (field.isStatic) {
              const fRef = ctx.cp.addFieldref(ctx.className, field.name, typeToDescriptor(field.type));
              emitter.emit(0xb3); // putstatic
              emitter.emitU16(fRef);
            } else {
              const resultSlot = addLocal(ctx, tempName("$ca_res_"), field.type, true);
              emitStoreLocalByType(emitter, resultSlot, field.type);
              emitter.emitAload(0);
              emitLoadLocalByType(emitter, resultSlot, field.type);
              const fRef = ctx.cp.addFieldref(ctx.className, field.name, typeToDescriptor(field.type));
              emitter.emit(0xb5); // putfield
              emitter.emitU16(fRef);
            }
          } else {
            throw new Error(`compound assignment target not found: '${stmt.target.name}'`);
          }
        }
      } else if (stmt.target.kind === "fieldAccess" && resolveFieldAccessTarget(ctx, stmt.target.object, stmt.target.field).field.isStatic) {
        const target = resolveFieldAccessTarget(ctx, stmt.target.object, stmt.target.field);
        const targetType = target.field.type;
        const fieldRef = ctx.cp.addFieldref(target.owner, stmt.target.field, typeToDescriptor(targetType));
        if (!target.classRef) {
          compileExpr(ctx, emitter, stmt.target.object);
          emitter.emit(0x57); // pop
        }
        emitter.emit(0xb2); // getstatic
        emitter.emitU16(fieldRef);
        const leftName = tempName("$ca_left_");
        const leftSlot = addLocal(ctx, leftName, targetType, true);
        emitStoreLocalByType(emitter, leftSlot, targetType);
        emitBinaryIntoTarget({ kind: "ident", name: leftName }, targetType, `field '${stmt.target.field}'`);
        emitter.emit(0xb3); // putstatic
        emitter.emitU16(fieldRef);
      } else if (stmt.target.kind === "fieldAccess") {
        const target = resolveFieldAccessTarget(ctx, stmt.target.object, stmt.target.field);
        const targetType = target.field.type;
        const objType = inferType(ctx, stmt.target.object);
        const fieldRef = ctx.cp.addFieldref(target.owner, stmt.target.field, typeToDescriptor(targetType));
        // Evaluate receiver once
        compileExpr(ctx, emitter, stmt.target.object);
        const objSlot = addLocal(ctx, tempName("$ca_obj_"), objType, true);
        emitter.emitAstore(objSlot);
        // Load current field value once
        emitter.emitAload(objSlot);
        emitter.emit(0xb4); // getfield
        emitter.emitU16(fieldRef);
        const leftName = tempName("$ca_left_");
        const leftSlot = addLocal(ctx, leftName, targetType, true);
        emitStoreLocalByType(emitter, leftSlot, targetType);
        emitBinaryIntoTarget({ kind: "ident", name: leftName }, targetType, `field '${stmt.target.field}'`);
        const resSlot = addLocal(ctx, tempName("$ca_res_"), targetType, true);
        emitStoreLocalByType(emitter, resSlot, targetType);
        emitter.emitAload(objSlot);
        emitLoadLocalByType(emitter, resSlot, targetType);
        emitter.emit(0xb5); // putfield
        emitter.emitU16(fieldRef);
      } else if (stmt.target.kind === "arrayAccess") {
        const elemType = inferType(ctx, stmt.target);
        const arrType = inferType(ctx, stmt.target.array);
        // Evaluate array and index once
        compileExpr(ctx, emitter, stmt.target.array);
        const arrSlot = addLocal(ctx, tempName("$ca_arr_"), arrType, true);
        emitter.emitAstore(arrSlot);
        compileIndex(ctx, emitter, stmt.target);
        const idxSlot = addLocal(ctx, tempName("$ca_idx_"), "int", true);
        emitter.emitIstore(idxSlot);
        emitter.emitAload(arrSlot);
        emitter.emitIload(idxSlot);
        emitter.emit(arrayLoadOpcode(elemType));
        const leftName = tempName("$ca_left_");
        const leftSlot = addLocal(ctx, leftName, elemType, true);
        emitStoreLocalByType(emitter, leftSlot, elemType);
        emitBinaryIntoTarget({ kind: "ident", name: leftName }, elemType, "array element");
        const resSlot = addLocal(ctx, tempName("$ca_res_"), elemType, true);
        emitStoreLocalByType(emitter, resSlot, elemType);
        emitter.emitAload(arrSlot);
        emitter.emitIload(idxSlot);
        emitLoadLocalByType(emitter, resSlot, elemType);
        emitter.emit(arrayStoreOpcode(elemType));
      } else {
        throw new Error(`Unsupported compound assignment target of kind '${(stmt.target as Expr).kind}'`);
      }
      break;
    }
    case "exprStmt": {
      if (stmt.expr.kind === "postIncrement" || stmt.expr.kind === "preIncrement") {
        compileIncDec(ctx, emitter, stmt.expr.operand, stmt.expr.op === "++" ? 1 : -1, false, false);
        break;
      }
      let exprType: Type;
      if (stmt.expr.kind === "call") exprType = compileCall(ctx, emitter, stmt.expr, "void");
      else {
        compileExpr(ctx, emitter, stmt.expr);
        exprType = inferType(ctx, stmt.expr);
      }
      if (exprType !== "void") emitter.emit(slotSize(exprType) === 2 ? 0x58 : 0x57); // pop2 / pop
      break;
    }
    case "return": {
      if (stmt.value) {
        checkAssignable(ctx, ctx.method.returnType, stmt.value, `return in ${ctx.method.name}`);
        compileExpr(ctx, emitter, stmt.value, ctx.method.returnType);
      }
      emitPendingExitActions(ctx, emitter);
      emitter.emitReturn(ctx.method.returnType);
      break;
    }
    case "yield": {
      const target = findJumpTarget(ctx, undefined, t => t.result !== undefined);
      if (!target) throw new Error("yield outside of switch expression");
      compileExpr(ctx, emitter, stmt.value, target.result);
      if (getExitActions(ctx).length > target.exitDepth) {
        const slot = addLocal(ctx, "$yield", target.result!, true);
        emitStoreLocalByType(emitter, slot, target.result!);
        emitPendingExitActions(ctx, emitter, target.exitDepth);
        emitLoadLocalByType(emitter, slot, target.result!);
      }
      target.breaks.push(emitter.emitBranch(0xa7));
      break;
    }
    case "if": {
      if (inferType(ctx, stmt.cond) !== "boolean") throw new Error("if condition must be boolean");
      compileExpr(ctx, emitter, stmt.cond);
      const patchElse = emitter.emitBranch(0x99); // ifeq (jump if false)
      // If condition is instanceof with a pattern variable, bind it at the start of then-branch
      withScopedLocals(ctx, () => {
        if (stmt.cond.kind === "instanceof" && (stmt.cond.bindVar || stmt.cond.recordBindVars)) {
          const checkClass = resolveClassName(ctx, stmt.cond.checkType);
          // Re-load the source expression and cast it to the pattern type
          compileExpr(ctx, emitter, stmt.cond.expr);
          const classIdx = ctx.cp.addClass(checkClass);
          emitter.emit(0xc0); emitter.emitU16(classIdx); // checkcast
          if (stmt.cond.bindVar) {
            const slot = addLocal(ctx, stmt.cond.bindVar, { className: checkClass });
            emitter.emitAstore(slot);
          } else {
            const recordDecl = resolveClassDecl(ctx, stmt.cond.checkType);
            if (!recordDecl?.isRecord || !recordDecl.recordComponents) {
              throw new Error(`record pattern requires known record declaration: ${stmt.cond.checkType}`);
            }
            const bindVars = stmt.cond.recordBindVars ?? [];
            if (bindVars.length !== recordDecl.recordComponents.length) {
              throw new Error(`record pattern arity mismatch for ${stmt.cond.checkType}`);
            }
            const recSlot = addLocal(ctx, "$if_rec_pat", { className: checkClass }, true);
            emitter.emitAstore(recSlot);
            for (let i = 0; i < bindVars.length; i++) {
              const c = recordDecl.recordComponents[i];
              emitter.emitAload(recSlot);
              const mRef = ctx.cp.addMethodref(checkClass, c.name, "()" + typeToDescriptor(c.type));
              emitter.emitInvoke(0xb6, mRef);
              const slot = addLocal(ctx, bindVars[i], c.type);
              emitStoreLocalByType(emitter, slot, c.type);
            }
          }
        }
        for (const s of stmt.then) compileStmt(ctx, emitter, s);
      });
      if (stmt.else_) {
        const patchEnd = emitter.emitBranch(0xa7); // goto
        emitter.patchBranch(patchElse, emitter.pc);
        withScopedLocals(ctx, () => {
          for (const s of stmt.else_!) compileStmt(ctx, emitter, s);
        });
        emitter.patchBranch(patchEnd, emitter.pc);
      } else {
        emitter.patchBranch(patchElse, emitter.pc);
      }
      break;
    }
    case "while": {
      checkCondition(ctx, stmt.cond, "while");
      compileLoop(ctx, emitter, label, () => emitCondJump(ctx, emitter, stmt.cond, false), () => compileBlock(ctx, emitter, stmt.body));
      break;
    }
    case "for": {
      withScopedLocals(ctx, () => {
        if (stmt.init) compileStmt(ctx, emitter, stmt.init);
        if (stmt.cond) checkCondition(ctx, stmt.cond, "for");
        compileLoop(ctx, emitter, label,
          () => stmt.cond ? emitCondJump(ctx, emitter, stmt.cond, false) : -1,
          () => compileBlock(ctx, emitter, stmt.body),
          () => { if (stmt.update) compileStmt(ctx, emitter, stmt.update); });
      });
      break;
    }
    case "switch": {
      compileSwitch(ctx, emitter, stmt.selector, stmt.cases, label);
      break;
    }
    case "doWhile": {
      checkCondition(ctx, stmt.cond, "do-while");
      withJumpTarget(ctx, emitter, label, true, target => {
        const loopStart = emitter.pc;
        compileBlock(ctx, emitter, stmt.body);
        for (const p of target.continues!) emitter.patchBranch(p, emitter.pc);
        emitter.patchBranch(emitCondJump(ctx, emitter, stmt.cond, true), loopStart);
      });
      break;
    }
    case "forEach": {
      withScopedLocals(ctx, () => {
        const iterableType = inferType(ctx, stmt.iterable);
        const elementType = iterationElementType(ctx, iterableType);
        const varType = stmt.isVar ? elementType : stmt.varType;
        compileExpr(ctx, emitter, stmt.iterable);
        if (isArrayType(iterableType)) {
          // for (T x : arr) is int $i = 0; while ($i < arr.length) { T x = arr[$i]; ...; $i++; } (JLS 14.14.2)
          const arrSlot = addLocal(ctx, "$forEach_arr", iterableType, true);
          emitter.emitAstore(arrSlot);
          const idxSlot = addLocal(ctx, "$forEach_idx", "int", true);
          emitter.emitIconst(0);
          emitter.emitIstore(idxSlot);
          compileLoop(ctx, emitter, label, () => {
            emitter.emitIload(idxSlot);
            emitter.emitAload(arrSlot);
            emitter.emit(0xbe); // arraylength
            return emitter.emitBranch(0xa2); // if_icmpge
          }, () => withScopedLocals(ctx, () => {
            const elemSlot = addLocal(ctx, stmt.varName, varType);
            emitter.emitAload(arrSlot);
            emitter.emitIload(idxSlot);
            emitter.emit(arrayLoadOpcode(elementType));
            emitAssignmentConversion(ctx, emitter, elementType, varType);
            emitStoreLocalByType(emitter, elemSlot, varType);
            compileBlock(ctx, emitter, stmt.body);
          }), () => {
            emitter.emit(0x84); emitter.emit(idxSlot); emitter.emit(1); // iinc
          });
        } else {
          // for (T x : it) is Iterator $it = it.iterator(); while ($it.hasNext()) { T x = (T) $it.next(); ... }
          emitter.emitInvoke(0xb9, ctx.cp.addInterfaceMethodref("java/lang/Iterable", "iterator", "()Ljava/util/Iterator;"));
          const itSlot = addLocal(ctx, "$forEach_it", { className: "java/util/Iterator" }, true);
          emitter.emitAstore(itSlot);
          compileLoop(ctx, emitter, label, () => {
            emitter.emitAload(itSlot);
            emitter.emitInvoke(0xb9, ctx.cp.addInterfaceMethodref("java/util/Iterator", "hasNext", "()Z"));
            return emitter.emitBranch(0x99); // ifeq
          }, () => withScopedLocals(ctx, () => {
            const elemSlot = addLocal(ctx, stmt.varName, varType);
            emitter.emitAload(itSlot);
            emitter.emitInvoke(0xb9, ctx.cp.addInterfaceMethodref("java/util/Iterator", "next", "()Ljava/lang/Object;"));
            if (isPrimitiveType(varType)) {
              emitGenericCast(ctx, emitter, OBJECT_TYPE, elementType);
              emitAssignmentConversion(ctx, emitter, elementType, varType);
            } else if (classRefOf(ctx, varType) !== "java/lang/Object") {
              emitCheckcast(ctx, emitter, varType);
            }
            emitStoreLocalByType(emitter, elemSlot, varType);
            compileBlock(ctx, emitter, stmt.body);
          }));
        }
      });
      break;
    }
    case "throw": {
      const thrownType = inferType(ctx, stmt.expr);
      const synthetic = stmt.expr.kind === "ident" && stmt.expr.name.startsWith("\u0001twr_");
      if (!synthetic && typeof thrownType === "object" && "className" in thrownType) addThrown(ctx, toInternalClassName(ctx, thrownType)!);
      compileExpr(ctx, emitter, stmt.expr);
      emitter.emitAthrow();
      break;
    }
    case "assert": {
      if (inferType(ctx, stmt.cond) !== "boolean") throw new Error("assert condition must be boolean");
      compileExpr(ctx, emitter, stmt.cond);
      const patchOk = emitter.emitBranch(0x9a); // ifne
      const assertionClass = ctx.cp.addClass("java/lang/AssertionError");
      emitter.emit(0xbb); // new
      emitter.emitU16(assertionClass);
      emitter.emit(0x59); // dup
      if (stmt.message) {
        const msgType = inferType(ctx, stmt.message);
        compileExpr(ctx, emitter, stmt.message);
        if (isPrimitiveType(msgType)) {
          const info = BOX_INFO[msgType as string];
          if (!info) throw new Error("assert message boxing failed");
          const boxRef = ctx.cp.addMethodref(info.wrapper, "valueOf", info.desc);
          emitter.emit(0xb8); // invokestatic
          emitter.emitU16(boxRef);
        }
        const initRef = ctx.cp.addMethodref("java/lang/AssertionError", "<init>", "(Ljava/lang/Object;)V");
        emitter.emitInvoke(0xb7, initRef);
      } else {
        const initRef = ctx.cp.addMethodref("java/lang/AssertionError", "<init>", "()V");
        emitter.emitInvoke(0xb7, initRef);
      }
      emitter.emitAthrow();
      emitter.patchBranch(patchOk, emitter.pc);
      break;
    }
    case "synchronized": {
      const monitorType = inferType(ctx, stmt.monitor);
      if (!isRefType(monitorType)) throw new Error("synchronized monitor must be a reference type");
      withScopedLocals(ctx, () => {
        const syncMonName = `$sync_mon_${ctx.nextSlot}`;
        const syncExName = `$sync_ex_${ctx.nextSlot}`;
        compileExpr(ctx, emitter, stmt.monitor);
        const monSlot = addLocal(ctx, syncMonName, monitorType, true);
        emitter.emitAstore(monSlot);

        emitter.emitAload(monSlot);
        emitter.emit(0xc2); // monitorenter

        const syncStart = emitter.pc;
        const exitActions = getExitActions(ctx);
        exitActions.push({ kind: "monitor", slot: monSlot });
        withScopedLocals(ctx, () => {
          for (const s of stmt.body) compileStmt(ctx, emitter, s);
        });
        exitActions.pop();
        emitter.emitAload(monSlot);
        emitter.emit(0xc3); // monitorexit
        const syncEnd = emitter.pc;
        const patchEnd = emitter.emitBranch(0xa7); // goto end

        const handlerPc = emitter.startTarget(syncEnd > syncStart);
        const exSlot = addLocal(ctx, syncExName, { className: "java/lang/Throwable" }, true);
        emitter.emitAstore(exSlot);
        emitter.emitAload(monSlot);
        emitter.emit(0xc3); // monitorexit
        emitter.emitAload(exSlot);
        emitter.emitAthrow();
        emitter.exceptionTable.push({ startPc: syncStart, endPc: syncEnd, handlerPc, catchType: 0 });
        emitter.patchBranch(patchEnd, emitter.pc);
      });
      break;
    }
    case "tryCatch": {
      // Emit try/catch/finally with exception-table based finally handling.
      const tryStart = emitter.pc;
      const exitActions = getExitActions(ctx);
      if (stmt.finallyBody) exitActions.push({ kind: "finally", body: stmt.finallyBody });
      const outerThrown = ctx.thrown;
      ctx.thrown = new Set();
      withScopedLocals(ctx, () => {
        for (const s of stmt.tryBody) compileStmt(ctx, emitter, s);
      });
      const caught = stmt.catches.map(c => resolveClassName(ctx, c.exType));
      for (const ex of ctx.thrown) {
        if (!caught.some(c => isClassSupertypeInMaps(ctx.classSupers, c, ex))) outerThrown?.add(ex);
      }
      ctx.thrown = outerThrown;
      const tryEnd = emitter.pc;
      const patchEnd = emitter.emitBranch(0xa7); // goto after all catches
      const catchEndPatches: number[] = [patchEnd];
      const exceptionTable: { startPc: number; endPc: number; handlerPc: number; catchType: number }[] = [];
      const catchRanges: { startPc: number; endPc: number }[] = [];
      for (const c of stmt.catches) {
        const handlerPc = emitter.startTarget(tryEnd > tryStart);
        const catchClass = resolveClassName(ctx, c.exType);
        const classIdx = ctx.cp.addClass(catchClass);
        exceptionTable.push({ startPc: tryStart, endPc: tryEnd, handlerPc, catchType: classIdx });
        const catchStart = emitter.pc;
        withScopedLocals(ctx, () => {
          // The exception object is on the stack
          const slot = addLocal(ctx, c.varName, { className: catchClass });
          emitter.emitAstore(slot);
          for (const s of c.body) compileStmt(ctx, emitter, s);
        });
        const catchEnd = emitter.pc;
        catchRanges.push({ startPc: catchStart, endPc: catchEnd });
        catchEndPatches.push(emitter.emitBranch(0xa7)); // goto end
      }
      if (stmt.finallyBody) {
        // Disable this try's exitAction while emitting finally itself to avoid re-entry.
        exitActions.pop();
        const finallyStart = emitter.pc;
        for (const p of catchEndPatches) emitter.patchBranch(p, finallyStart);
        withScopedLocals(ctx, () => {
          for (const s of stmt.finallyBody!) compileStmt(ctx, emitter, s);
        });
        const patchAfterFinally = emitter.emitBranch(0xa7); // skip exceptional finally handler on normal flow
        const finallyHandlerPc = emitter.startTarget(tryEnd > tryStart || catchRanges.some(r => r.endPc > r.startPc));
        const exSlot = addLocal(ctx, `\u0001finally_ex_${ctx.nextSlot}`, { className: "java/lang/Throwable" }, true);
        emitter.emitAstore(exSlot);
        withScopedLocals(ctx, () => {
          for (const s of stmt.finallyBody!) compileStmt(ctx, emitter, s);
        });
        emitter.emitAload(exSlot);
        emitter.emitAthrow();
        exceptionTable.push({ startPc: tryStart, endPc: tryEnd, handlerPc: finallyHandlerPc, catchType: 0 });
        for (const r of catchRanges) exceptionTable.push({ ...r, handlerPc: finallyHandlerPc, catchType: 0 });
        emitter.patchBranch(patchAfterFinally, emitter.pc);
      } else {
        for (const p of catchEndPatches) emitter.patchBranch(p, emitter.pc);
      }
      emitter.exceptionTable.push(...exceptionTable.filter(e => e.startPc < e.endPc));
      break;
    }
    case "break": {
      const target = findJumpTarget(ctx, stmt.label, t => t.breakable);
      if (!target) throw new Error(stmt.label ? `break label '${stmt.label}' not found` : "break outside of loop/switch");
      emitPendingExitActions(ctx, emitter, target.exitDepth);
      target.breaks.push(emitter.emitBranch(0xa7));
      break;
    }
    case "continue": {
      const target = findJumpTarget(ctx, stmt.label, t => !!t.continues);
      if (!target?.continues) throw new Error(stmt.label ? `continue label '${stmt.label}' does not name a loop` : "continue outside of loop");
      emitPendingExitActions(ctx, emitter, target.exitDepth);
      target.continues.push(emitter.emitBranch(0xa7));
      break;
    }
    case "labeled": {
      compileStmt(ctx, emitter, stmt.stmt, stmt.label);
      break;
    }
    case "block": {
      withScopedLocals(ctx, () => {
        for (const s of stmt.stmts) compileStmt(ctx, emitter, s);
      });
      break;
    }
    default:
      throw new Error(`Unsupported statement: ${(stmt as Stmt).kind}`);
  }
}

function compileMethod(
  classDecl: ClassDecl,
  method: MethodDecl,
  cp: ConstantPoolBuilder,
  allMethods: MethodDecl[],
  inheritedFields: FieldDecl[],
  classSupers: Map<string, string>,
  classDecls: Map<string, ClassDecl>,
  lambdaCounter: { value: number },
  generatedMethods: MethodDecl[],
  lambdaBootstraps: LambdaBootstrap[],
): { code: number[]; exceptionTable: { startPc: number; endPc: number; handlerPc: number; catchType: number }[] } {
  const emitter = new BytecodeEmitter(cp);
  const locals: LocalVar[] = [];
  let nextSlot = 0;

  // For instance methods, slot 0 = this
  if (!method.isStatic) {
    locals.push({ name: "this", type: { className: classDecl.name }, slot: 0 });
    nextSlot = 1;
  }
  // Parameters
  for (const p of method.params) {
    locals.push({ name: p.name, type: p.type, slot: nextSlot });
    nextSlot += slotSize(p.type);
  }

  const ctx: CompileContext = {
    className: classDecl.name,
    superClass: classDecl.superClass,
    cp,
    method,
    locals,
    nextSlot,
    fields: classDecl.fields,
    fieldMap: new Map(classDecl.fields.map(f => [f.name, f])),
    inheritedFields,
    inheritedFieldMap: buildNearestFieldMap(inheritedFields),
    allMethods,
    importMap: classDecl.importMap,
    packageImports: classDecl.packageImports,
    staticWildcardImports: classDecl.staticWildcardImports,
    classSupers,
    classDecls,
    lambdaCounter,
    generatedMethods,
    lambdaBootstraps,
    ownerIsStatic: method.isStatic,
    jumpTargets: [],
    thrown: new Set<string>(),
  };

  for (const stmt of method.body) {
    compileStmt(ctx, emitter, stmt);
  }
  if (!method.name.startsWith("lambda$")) {
    const declared = (method.throwsTypes ?? []).map(t => resolveClassName(ctx, t));
    for (const ex of ctx.thrown!) {
      if (!declared.some(d => isClassSupertypeInMaps(classSupers, d, ex))) {
        throw new Error(`Unhandled checked exception in ${classDecl.name}.${method.name}: ${ex}`);
      }
    }
  }

  if (emitter.alive) {
    if (method.returnType !== "void") throw new Error(`Missing return statement in ${classDecl.name}.${method.name}`);
    emitter.emitReturn("void");
  }

  return { code: emitter.code, exceptionTable: emitter.exceptionTable };
}

function exprHasSuperCall(expr: Expr): boolean {
  switch (expr.kind) {
    case "superCall": return true;
    case "binary": return exprHasSuperCall(expr.left) || exprHasSuperCall(expr.right);
    case "unary": return exprHasSuperCall(expr.operand);
    case "call": return (expr.object ? exprHasSuperCall(expr.object) : false) || expr.args.some(exprHasSuperCall);
    case "staticCall": return expr.args.some(exprHasSuperCall);
    case "fieldAccess": return exprHasSuperCall(expr.object);
    case "newExpr": return expr.args.some(exprHasSuperCall);
    case "cast": return exprHasSuperCall(expr.expr);
    case "postIncrement": return exprHasSuperCall(expr.operand);
    case "preIncrement": return exprHasSuperCall(expr.operand);
    case "instanceof": return exprHasSuperCall(expr.expr);
    case "arrayAccess": return exprHasSuperCall(expr.array) || exprHasSuperCall(expr.index);
    case "arrayInit": return expr.elements.some(exprHasSuperCall);
    case "newArray": return expr.dims.some(exprHasSuperCall);
    case "ternary": return exprHasSuperCall(expr.cond) || exprHasSuperCall(expr.thenExpr) || exprHasSuperCall(expr.elseExpr);
    case "switchExpr":
      return exprHasSuperCall(expr.selector)
        || expr.cases.some(c => (c.expr && exprHasSuperCall(c.expr)) || (c.stmts && c.stmts.some(stmtHasSuperCall)));
    case "lambda":
      return !!expr.bodyExpr && exprHasSuperCall(expr.bodyExpr)
        || !!expr.bodyStmts && expr.bodyStmts.some(stmtHasSuperCall);
    case "methodRef":
      return exprHasSuperCall(expr.target);
    default: return false;
  }
}

function stmtHasSuperCall(stmt: Stmt): boolean {
  switch (stmt.kind) {
    case "varDecl": return !!stmt.init && exprHasSuperCall(stmt.init);
    case "assign": return exprHasSuperCall(stmt.target) || exprHasSuperCall(stmt.value);
    case "compoundAssign": return exprHasSuperCall(stmt.target) || exprHasSuperCall(stmt.value);
    case "exprStmt": return exprHasSuperCall(stmt.expr);
    case "return": return !!stmt.value && exprHasSuperCall(stmt.value);
    case "yield": return exprHasSuperCall(stmt.value);
    case "if": return exprHasSuperCall(stmt.cond) || stmt.then.some(stmtHasSuperCall) || !!stmt.else_?.some(stmtHasSuperCall);
    case "while": return exprHasSuperCall(stmt.cond) || stmt.body.some(stmtHasSuperCall);
    case "for": return !!stmt.init && stmtHasSuperCall(stmt.init) || !!stmt.cond && exprHasSuperCall(stmt.cond) || !!stmt.update && stmtHasSuperCall(stmt.update) || stmt.body.some(stmtHasSuperCall);
    case "switch":
      return exprHasSuperCall(stmt.selector)
        || stmt.cases.some(c => (c.expr && exprHasSuperCall(c.expr)) || (c.stmts && c.stmts.some(stmtHasSuperCall)));
    case "doWhile": return exprHasSuperCall(stmt.cond) || stmt.body.some(stmtHasSuperCall);
    case "forEach": return exprHasSuperCall(stmt.iterable) || stmt.body.some(stmtHasSuperCall);
    case "assert": return exprHasSuperCall(stmt.cond) || !!stmt.message && exprHasSuperCall(stmt.message);
    case "synchronized": return exprHasSuperCall(stmt.monitor) || stmt.body.some(stmtHasSuperCall);
    case "throw": return exprHasSuperCall(stmt.expr);
    case "tryCatch": return stmt.tryBody.some(stmtHasSuperCall)
      || stmt.catches.some(c => c.body.some(stmtHasSuperCall))
      || !!stmt.finallyBody?.some(stmtHasSuperCall);
    case "break": return false;
    case "continue": return false;
    case "labeled": return stmtHasSuperCall(stmt.stmt);
    case "block": return stmt.stmts.some(stmtHasSuperCall);
  }
}

function validateConstructorBody(method: MethodDecl): void {
  if (method.name !== "<init>") {
    if (method.body.some(stmtHasSuperCall)) {
      throw new Error("super(...) call is only allowed in constructors");
    }
    return;
  }
  const topLevelSuperCalls = method.body.filter(s => s.kind === "exprStmt" && s.expr.kind === "superCall");
  if (topLevelSuperCalls.length === 0) {
    if (method.body.some(stmtHasSuperCall)) {
      throw new Error("super(...) call must be the first statement in constructor");
    }
    return;
  }
  const first = method.body[0];
  if (!(first.kind === "exprStmt" && first.expr.kind === "superCall")) {
    throw new Error("super(...) call must be the first statement in constructor");
  }
  if (topLevelSuperCalls.length > 1) {
    throw new Error("super(...) call may appear at most once in constructor body");
  }
  for (let i = 1; i < method.body.length; i++) {
    if (stmtHasSuperCall(method.body[i])) {
      throw new Error("super(...) call must be the first statement in constructor");
    }
  }
}

function resolveClassNameInDecl(classDecl: ClassDecl, classDecls: Map<string, ClassDecl>, name: string): string {
  return resolveTypeName({ importMap: classDecl.importMap, packageImports: classDecl.packageImports, classDecls }, name);
}

function isClassSupertypeInMaps(
  classSupers: Map<string, string>,
  maybeSuper: string,
  maybeSub: string,
): boolean {
  if (maybeSuper === maybeSub) return true;
  let cur = maybeSub;
  const seen = new Set<string>();
  while (!seen.has(cur)) {
    seen.add(cur);
    const next = superClassOf(classSupers, cur);
    if (!next) return false;
    if (next === maybeSuper) return true;
    cur = next;
  }
  return false;
}

// Produce bundle bytes for all classes in source.
// Bundle format: for each class, 4-byte big-endian length followed by .class bytes.
// For a single class, returns just the raw .class bytes (backward compat with index.html).
// Recursively collect all nested classes into a flat list.
function flattenClasses(decls: ClassDecl[]): ClassDecl[] {
  const result: ClassDecl[] = [];
  for (const cd of decls) {
    result.push(cd);
    if (cd.nestedClasses.length > 0) {
      result.push(...flattenClasses(cd.nestedClasses));
    }
  }
  return result;
}

export function compile(source: string, implicitClassName?: string): Uint8Array {
  const tokens = lex(source);
  const classDecls = flattenClasses(parseAll(tokens, implicitClassName));
  // The class file names each direct supertype by its internal name (JVMS 4.1),
  // which the VM resolves when it loads the class.
  // Declared types are resolved once, so that descriptors and signatures name binary names (JLS 13.1).
  const declsByName = new Map(classDecls.map(cd => [cd.name, cd]));
  for (const cd of classDecls) {
    const scope = { importMap: cd.importMap, packageImports: cd.packageImports, classDecls: declsByName };
    cd.superClass = resolveTypeName(scope, cd.superClass);
    if (cd.interfaces) cd.interfaces = cd.interfaces.map(name => resolveTypeName(scope, name));
    for (const f of cd.fields) f.type = resolveTypeNames(scope, f.type);
    for (const c of cd.recordComponents ?? []) c.type = resolveTypeNames(scope, c.type);
    for (const m of cd.methods) {
      m.returnType = resolveTypeNames(scope, m.returnType);
      for (const p of m.params) p.type = resolveTypeNames(scope, p.type);
    }
  }
  if (classDecls.length === 1) {
    return generateClassFile(classDecls[0], classDecls);
  }
  // Multiple classes: build a length-prefixed bundle
  const classFiles = classDecls.map(cd => generateClassFile(cd, classDecls));
  let total = 0;
  for (const cf of classFiles) total += 4 + cf.length;
  const bundle = new Uint8Array(total);
  let off = 0;
  for (const cf of classFiles) {
    bundle[off++] = (cf.length >> 24) & 0xff;
    bundle[off++] = (cf.length >> 16) & 0xff;
    bundle[off++] = (cf.length >>  8) & 0xff;
    bundle[off++] =  cf.length        & 0xff;
    bundle.set(cf, off);
    off += cf.length;
  }
  return bundle;
}

/**
 * A bridge method (JLS 15.12.4.5): it has the descriptor of a supertype
 * method that `target` overrides with a different erasure, such as
 * `compareTo(Object)` for `compareTo(T)` of `Comparable<T>`, or a method whose
 * return type is covariant, and calls `target`.
 */
interface Bridge {
  name: string;
  params: Type[];
  returnType: Type;
  target: MethodDecl;
}

/**
 * The bridges `classDecl` needs: for every method of a supertype that a
 * method of the class, or of a superclass compiled with it, overrides with
 * another descriptor. A method overrides a supertype method when their
 * parameter types agree after the class's view of the supertype's type
 * arguments is substituted and both are erased (JLS 8.4.2, 8.4.8.1).
 */
function bridgeMethods(ctx: CompileContext, classDecl: ClassDecl): Bridge[] {
  const self = thisType(ctx);
  const descriptorOf = (params: Type[], ret: Type) =>
    `(${params.map(p => resolvedDescriptor(ctx, p)).join("")})${resolvedDescriptor(ctx, ret)}`;
  const implementations: MethodDecl[] = [];
  for (let cls: string | undefined = classDecl.name; cls && ctx.classDecls.has(cls);) {
    const decl: ClassDecl = ctx.classDecls.get(cls)!;
    implementations.push(...decl.methods.filter(m => m.name !== "<init>" && m.name !== "<clinit>"
      && !m.isStatic && !m.isPrivate && !m.isAbstract));
    cls = decl.superClass ? resolveClassName(ctx, decl.superClass) : undefined;
  }
  const declared = new Set(classDecl.methods.map(m => m.name + descriptorOf(m.params.map(p => p.type), m.returnType)));
  const bridges = new Map<string, Bridge>();
  for (const owner of ownerSearchOrder(ctx, classDecl.name).slice(1)) {
    const bindings = memberBindings(ctx, self, owner) ?? new Map();
    for (const sm of declaredMethods(ctx, owner)) {
      if (sm.isStatic || sm.isPrivate || sm.name === "<init>" || sm.name === "<clinit>") continue;
      const key = sm.name + descriptorOf(sm.paramTypes, sm.returnType);
      if (declared.has(key) || bridges.has(key)) continue;
      const params = descriptorOf(sm.paramTypes.map(p => substitute(p, bindings)), "void");
      const target = implementations.find(m => m.name === sm.name
        && descriptorOf(m.params.map(p => p.type), "void") === params);
      if (!target || sm.name + descriptorOf(target.params.map(p => p.type), target.returnType) === key) continue;
      bridges.set(key, { name: sm.name, params: sm.paramTypes, returnType: sm.returnType, target });
    }
  }
  return [...bridges.values()];
}

function emitBridge(ctx: CompileContext, cp: ConstantPoolBuilder, bridge: Bridge) {
  const emitter = new BytecodeEmitter(cp);
  emitter.emitAload(0);
  const targetParams = bridge.target.params.map(p => p.type);
  let slot = 1;
  bridge.params.forEach((type, i) => {
    emitLoadLocalByType(emitter, slot, type);
    emitGenericCast(ctx, emitter, type, targetParams[i]);
    slot += slotSize(type);
  });
  const targetRef = cp.addMethodref(ctx.className, bridge.target.name, methodDescriptor(bridge.target.params, bridge.target.returnType));
  emitter.emitInvoke(0xb6, targetRef);
  emitter.emitReturn(bridge.returnType);
  const access = bridge.target.isProtected ? 0x0004 : 0x0001;
  const descriptor = "(" + bridge.params.map(typeToDescriptor).join("") + ")" + typeToDescriptor(bridge.returnType);
  return {
    nameIdx: cp.addUtf8(bridge.name),
    descIdx: cp.addUtf8(descriptor),
    descriptor,
    accessFlags: access | 0x0040 | 0x1000, // ACC_BRIDGE | ACC_SYNTHETIC
    code: emitter.code,
  };
}

export function generateClassFile(classDecl: ClassDecl, allClassDecls: ClassDecl[] = [classDecl]): Uint8Array {
  const allMethods = allClassDecls.flatMap(cd => cd.methods);
  const classSupers = new Map<string, string>();
  const classDecls = new Map<string, ClassDecl>();
  for (const cd of allClassDecls) {
    classSupers.set(cd.name, cd.superClass);
    classDecls.set(cd.name, cd);
  }
  const lambdaCounter = { value: 0 };
  const generatedMethods: MethodDecl[] = [];
  const lambdaBootstraps: LambdaBootstrap[] = [];
  // Collect fields from superclass chain
  const inheritedFields: FieldDecl[] = [];
  let superName = classDecl.superClass;
  while (superName && superName !== "java/lang/Object") {
    const superDecl = allClassDecls.find(cd => cd.name === superName);
    if (!superDecl) break;
    inheritedFields.push(...superDecl.fields.filter(f => !f.isStatic));
    superName = superDecl.superClass;
  }
  const cp = new ConstantPoolBuilder();

  // Reserve this_class and super_class
  const thisClassIdx = cp.addClass(classDecl.name);
  const superClassIdx = cp.addClass(classDecl.superClass);
  const ifaceIndexes = (classDecl.interfaces ?? []).map(i => cp.addClass(i));

  const isInterfaceLike = classDecl.kind === "interface" || classDecl.kind === "annotation";
  const isEnumClass = classDecl.kind === "enum";
  // Add default constructor if none exists (not for interfaces/annotations)
  const hasInit = classDecl.methods.some(m => m.name === "<init>");
  if (!isInterfaceLike && !hasInit) {
    classDecl.methods.unshift({
      name: "<init>",
      returnType: "void",
      params: [],
      body: [],
      isStatic: false,
    });
  }

  // Compile all methods
  const compiledMethods: {
    nameIdx: number;
    descIdx: number;
    descriptor: string;
    accessFlags: number;
    code?: number[];
    hasCode: boolean;
    exceptionTable?: { startPc: number; endPc: number; handlerPc: number; catchType: number }[];
  }[] = [];

  const methodQueue: MethodDecl[] = [...classDecl.methods];
  let generatedDrain = 0;
  for (let mi = 0; mi < methodQueue.length; mi++) {
    const method = methodQueue[mi];
    validateConstructorBody(method);
    const nameIdx = cp.addUtf8(method.name);
    const desc = isEnumClass && method.name === "<init>"
      ? enumConstructorDescriptor(method.params.map(p => p.type))
      : methodDescriptor(method.params, method.returnType);
    const descIdx = cp.addUtf8(desc);

    let accessFlags = method.isPrivate ? 0x0002 : method.isProtected ? 0x0004 : 0x0001; // ACC_PRIVATE/ACC_PROTECTED/ACC_PUBLIC
    if (method.name === "<init>" && classDecl.kind === "enum") accessFlags = 0x0002; // ACC_PRIVATE
    if (method.isStatic) accessFlags |= 0x0008; // ACC_STATIC
    const methodIsAbstract = method.name !== "<init>" && !!method.isAbstract;
    if (method.isFinal && !methodIsAbstract) accessFlags |= 0x0010; // ACC_FINAL (invalid on abstract)
    if (method.isSynchronized && !methodIsAbstract) accessFlags |= 0x0020; // ACC_SYNCHRONIZED
    if (methodIsAbstract) accessFlags |= 0x0400; // ACC_ABSTRACT

    if (methodIsAbstract) {
      compiledMethods.push({ nameIdx, descIdx, descriptor: desc, accessFlags, hasCode: false });
    } else if (method.name === "<init>") {
      const emitter = new BytecodeEmitter(cp);
      const hasSuperCall = method.body.length > 0
        && method.body[0].kind === "exprStmt"
        && method.body[0].expr.kind === "superCall";
      if (isEnumClass) {
        if (hasSuperCall) {
          throw new Error("explicit super(...) call in enum constructor is not supported");
        }
        const superInitRef = cp.addMethodref("java/lang/Enum", "<init>", "(Ljava/lang/String;I)V");
        emitter.emitAload(0); // this
        emitter.emitAload(1); // enum name (synthetic)
        emitter.emitIload(2); // ordinal (synthetic)
        emitter.emitInvoke(0xb7, superInitRef);
      } else if (!hasSuperCall) {
        const superInitRef = cp.addMethodref(classDecl.superClass, "<init>", "()V");
        emitter.emitAload(0); // this
        emitter.emitInvoke(0xb7, superInitRef);
      }

      const initParamSlotBase = isEnumClass ? 3 : 1;
      const initLocals = parameterLocals(method.params, initParamSlotBase);
      // Set up locals for constructor params (slot 0 = this, enum adds synthetic name/ordinal)
      const initCtx: CompileContext = {
        className: classDecl.name, superClass: classDecl.superClass, cp, method,
        locals: initLocals.locals,
        nextSlot: initLocals.nextSlot,
        fields: classDecl.fields, fieldMap: new Map(classDecl.fields.map(f => [f.name, f])),
        inheritedFields, inheritedFieldMap: buildNearestFieldMap(inheritedFields),
        allMethods,
        importMap: classDecl.importMap,
        packageImports: classDecl.packageImports,
        staticWildcardImports: classDecl.staticWildcardImports,
        classSupers,
        classDecls,
        lambdaCounter,
        generatedMethods,
        lambdaBootstraps,
        ownerIsStatic: false,
        jumpTargets: [],
      };

      // Initialize instance fields with initializers
      for (const field of classDecl.fields) {
        if (!field.isStatic && field.initializer) {
          checkAssignable(initCtx, field.type, field.initializer, `field '${field.name}'`);
          emitter.emitAload(0); // this
          compileExpr(initCtx, emitter, field.initializer, field.type);
          const fRef = cp.addFieldref(classDecl.name, field.name, typeToDescriptor(field.type));
          emitter.emit(0xb5); // putfield
          emitter.emitU16(fRef);
        }
      }

      // Compile explicit constructor body statements
      for (const stmt of method.body) {
        compileStmt(initCtx, emitter, stmt);
      }

      // Compact canonical constructors: synthesize field assignments after user body
      if (method.isCompactConstructor && classDecl.isRecord && classDecl.recordComponents) {
        for (const c of classDecl.recordComponents) {
          const desc = typeToDescriptor(c.type);
          const local = findLocal(initCtx, c.name);
          if (!local) throw new Error(`Compact constructor: component ${c.name} not found in locals`);
          const slot = local.slot;
          emitter.emitAload(0); // this
          if (desc === "J") emitter.emitLload(slot);
          else if (desc === "F") emitter.emitFload(slot);
          else if (desc === "D") emitter.emitDload(slot);
          else if (desc === "I" || desc === "Z" || desc === "B" || desc === "C" || desc === "S") emitter.emitIload(slot);
          else emitter.emitAload(slot);
          const fRef = cp.addFieldref(classDecl.name, c.name, desc);
          emitter.emit(0xb5); // putfield
          emitter.emitU16(fRef);
        }
      }

      emitter.emitReturn("void");
      compiledMethods.push({
        nameIdx, descIdx, descriptor: desc, accessFlags,
        hasCode: true,
        code: emitter.code,
        exceptionTable: emitter.exceptionTable.length > 0 ? emitter.exceptionTable : undefined,
      });
    } else {
      const result = compileMethod(
        classDecl, method, cp, allMethods, inheritedFields,
        classSupers, classDecls,
        lambdaCounter, generatedMethods, lambdaBootstraps,
      );
      compiledMethods.push({
        nameIdx, descIdx, descriptor: desc, accessFlags,
        hasCode: true,
        code: result.code,
        exceptionTable: result.exceptionTable.length > 0 ? result.exceptionTable : undefined,
      });
    }
    while (generatedDrain < generatedMethods.length) {
      const gm = generatedMethods[generatedDrain++];
      methodQueue.push(gm);
      allMethods.push(gm);
    }
  }

  if (!isInterfaceLike) {
    const classCtx = {
      className: classDecl.name,
      superClass: classDecl.superClass,
      importMap: classDecl.importMap,
      packageImports: classDecl.packageImports,
      staticWildcardImports: classDecl.staticWildcardImports,
      classSupers,
      classDecls,
      locals: [],
    } as unknown as CompileContext;
    classCtx.cp = cp;
    for (const bridge of bridgeMethods(classCtx, classDecl)) {
      compiledMethods.push({ ...emitBridge(classCtx, cp, bridge), hasCode: true });
    }
  }

  // Synthesize static initialization for enum constants and static field initializers.
  const hasClinit = classDecl.methods.some(m => m.name === "<clinit>");
  const hasStaticFieldInitializers = classDecl.fields.some(f => f.isStatic && !!f.initializer);
  const enumConstantCount = isEnumClass ? classDecl.fields.filter(f => !!f.isEnumConstant).length : 0;
  if (!hasClinit && (hasStaticFieldInitializers || enumConstantCount > 0)) {
    const clinitMethod: MethodDecl = { name: "<clinit>", returnType: "void", params: [], body: [], isStatic: true };
    const clinitCtx: CompileContext = {
      className: classDecl.name,
      superClass: classDecl.superClass,
      cp,
      method: clinitMethod,
      locals: [],
      nextSlot: 0,
      fields: classDecl.fields,
      fieldMap: new Map(classDecl.fields.map(f => [f.name, f])),
      inheritedFields,
      inheritedFieldMap: buildNearestFieldMap(inheritedFields),
      allMethods,
      importMap: classDecl.importMap,
      packageImports: classDecl.packageImports,
      staticWildcardImports: classDecl.staticWildcardImports,
      classSupers,
      classDecls,
      lambdaCounter,
      generatedMethods,
      lambdaBootstraps,
      ownerIsStatic: true,
      jumpTargets: [],
    };
    const emitter = new BytecodeEmitter(cp);
    const classIdx = cp.addClass(classDecl.name);
    let enumOrdinal = 0;
    for (const field of classDecl.fields) {
      if (!field.isStatic) continue;
      if (field.isEnumConstant) {
        const init = field.initializer;
        if (!init || init.kind !== "newExpr") {
          throw new Error(`Enum constant ${field.name} must have initializer`);
        }
        const ctor = resolveMethodCandidate(clinitCtx, classDecl.name, "<init>", init.args, false)?.decl;
        if (!ctor) {
          throw new Error(`No enum constructor matches ${field.name}(${init.args.length} args)`);
        }
        emitter.emit(0xbb); // new
        emitter.emitU16(classIdx);
        emitter.emit(0x59); // dup
        emitter.emitLdc(cp.addString(field.name));
        emitter.emitIconst(enumOrdinal++);
        for (let ai = 0; ai < init.args.length; ai++) {
          compileExpr(clinitCtx, emitter, init.args[ai], ctor.params[ai]?.type);
        }
        const ctorDesc = enumConstructorDescriptor(ctor.params.map(p => p.type));
        const ctorRef = cp.addMethodref(classDecl.name, "<init>", ctorDesc);
        emitter.emitInvoke(0xb7, ctorRef);
        const fieldRef = cp.addFieldref(classDecl.name, field.name, typeToDescriptor(field.type));
        emitter.emit(0xb3); // putstatic
        emitter.emitU16(fieldRef);
        continue;
      }
      if (!field.initializer) continue;
      checkAssignable(clinitCtx, field.type, field.initializer, `field '${field.name}'`);
      compileExpr(clinitCtx, emitter, field.initializer, field.type);
      const fieldRef = cp.addFieldref(classDecl.name, field.name, typeToDescriptor(field.type));
      emitter.emit(0xb3); // putstatic
      emitter.emitU16(fieldRef);
    }
    // Synthesize $VALUES array for enum classes
    if (isEnumClass && enumConstantCount > 0) {
      const enumConstants = classDecl.fields.filter(f => !!f.isEnumConstant);
      const arrayType = `[L${classDecl.name};`;
      emitter.emitIconst(enumConstantCount);
      emitter.emit(0xbd); // anewarray
      emitter.emitU16(classIdx);
      for (let i = 0; i < enumConstants.length; i++) {
        emitter.emit(0x59); // dup
        emitter.emitIconst(i);
        emitter.emit(0xb2); // getstatic
        emitter.emitU16(cp.addFieldref(classDecl.name, enumConstants[i].name, `L${classDecl.name};`));
        emitter.emit(0x53); // aastore
      }
      const valuesFieldRef = cp.addFieldref(classDecl.name, "$VALUES", arrayType);
      emitter.emit(0xb3); // putstatic
      emitter.emitU16(valuesFieldRef);
    }
    emitter.emitReturn("void");
    compiledMethods.push({
      nameIdx: cp.addUtf8("<clinit>"),
      descIdx: cp.addUtf8("()V"),
      descriptor: "()V",
      accessFlags: 0x0008, // ACC_STATIC
      hasCode: true,
      code: emitter.code,
    });
  }

  // Build fields
  const compiledFields: { nameIdx: number; descIdx: number; accessFlags: number }[] = [];
  for (const field of classDecl.fields) {
    const nameIdx = cp.addUtf8(field.name);
    const descIdx = cp.addUtf8(typeToDescriptor(field.type));
    let accessFlags = field.isPrivate ? 0x0002 : field.isProtected ? 0x0004 : 0x0001; // ACC_PRIVATE/ACC_PROTECTED/ACC_PUBLIC
    if (field.isStatic) accessFlags |= 0x0008;
    if (field.isFinal) accessFlags |= 0x0010;
    if (field.isVolatile) accessFlags |= 0x0040; // ACC_VOLATILE
    if (field.isTransient) accessFlags |= 0x0080; // ACC_TRANSIENT
    if (isEnumClass && field.isEnumConstant) accessFlags |= 0x4000; // ACC_ENUM
    compiledFields.push({ nameIdx, descIdx, accessFlags });
  }
  // Add synthetic $VALUES field for enum classes
  if (isEnumClass) {
    compiledFields.push({
      nameIdx: cp.addUtf8("$VALUES"),
      descIdx: cp.addUtf8(`[L${classDecl.name};`),
      accessFlags: 0x101a, // ACC_PRIVATE | ACC_STATIC | ACC_FINAL | ACC_SYNTHETIC
    });
  }

  // Code attribute name
  const codeAttrName = cp.addUtf8("Code");
  const bootstrapAttrName = cp.addUtf8("BootstrapMethods");
  const recordAttrName = classDecl.isRecord ? cp.addUtf8("Record") : 0;
  const permittedAttrName = classDecl.isSealed ? cp.addUtf8("PermittedSubclasses") : 0;
  const permittedClassIndices: number[] = [];
  if (classDecl.isSealed && classDecl.permittedSubclasses) {
    for (const sub of classDecl.permittedSubclasses) {
      permittedClassIndices.push(cp.addClass(sub));
    }
  }

  // Pre-register record component names/descriptors in the constant pool
  const recordComponentCpEntries: { nameIdx: number; descIdx: number }[] = [];
  if (classDecl.isRecord && classDecl.recordComponents) {
    for (const c of classDecl.recordComponents) {
      recordComponentCpEntries.push({
        nameIdx: cp.addUtf8(c.name),
        descIdx: cp.addUtf8(typeToDescriptor(c.type)),
      });
    }
  }
  const serializedBootstrapMethods: { methodRef: number; args: number[] }[] = [];
  for (const lb of lambdaBootstraps) {
    const metafactoryRef = cp.addMethodref("java/lang/invoke/LambdaMetafactory", "metafactory",
      "(Ljava/lang/invoke/MethodHandles$Lookup;Ljava/lang/String;Ljava/lang/invoke/MethodType;Ljava/lang/invoke/MethodType;Ljava/lang/invoke/MethodHandle;Ljava/lang/invoke/MethodType;)Ljava/lang/invoke/CallSite;");
    const bootstrapMethodRef = cp.addMethodHandle(6, metafactoryRef);
    const implMethodRef = lb.implIsInterface
      ? cp.addInterfaceMethodref(lb.implOwner, lb.implMethodName, lb.implDescriptor)
      : cp.addMethodref(lb.implOwner, lb.implMethodName, lb.implDescriptor);
    const implHandle = cp.addMethodHandle(lb.implRefKind, implMethodRef);
    const samType = cp.addMethodType(lb.samDescriptor);
    const instantiatedType = cp.addMethodType(lb.instantiatedDescriptor ?? lb.samDescriptor);
    serializedBootstrapMethods.push({ methodRef: bootstrapMethodRef, args: [samType, implHandle, instantiatedType] });
  }

  // Now serialize the class file
  const out: number[] = [];

  // Magic
  out.push(0xCA, 0xFE, 0xBA, 0xBE);
  // Version: 0.52 (Java 8 — 199xVM supports up to 69 but 52 is safe)
  out.push(0x00, 0x00); // minor
  out.push(0x00, 0x34); // major = 52

  // Constant pool
  out.push(...cp.serialize());

  // Access flags
  const hasAbstractMethods = classDecl.methods.some(m => !!m.isAbstract);
  let classFlags: number;
  if (classDecl.kind === "annotation") classFlags = 0x2601; // PUBLIC | INTERFACE | ABSTRACT | ANNOTATION
  else if (classDecl.kind === "interface") classFlags = 0x0601; // PUBLIC | INTERFACE | ABSTRACT
  else if (classDecl.kind === "enum") classFlags = 0x4031; // PUBLIC | SUPER | FINAL | ENUM
  else if (classDecl.isImplicit) classFlags = 0x0031; // implicit (compact source) classes are final
  else classFlags = classDecl.isRecord ? 0x0031 : 0x0021; // record classes are final
  // Apply user-declared modifiers for regular classes
  if (classDecl.kind === "class" && !classDecl.isRecord && !classDecl.isImplicit) {
    if (classDecl.isFinal) classFlags |= 0x0010; // ACC_FINAL
    if (classDecl.isAbstract) classFlags |= 0x0400; // ACC_ABSTRACT
  }
  if (hasAbstractMethods && classDecl.kind !== "interface" && classDecl.kind !== "annotation") {
    classFlags &= ~0x0010; // clear FINAL
    classFlags |= 0x0400;  // set ABSTRACT
  }
  out.push((classFlags >> 8) & 0xff, classFlags & 0xff);
  // this_class
  out.push((thisClassIdx >> 8) & 0xff, thisClassIdx & 0xff);
  // super_class
  out.push((superClassIdx >> 8) & 0xff, superClassIdx & 0xff);
  // interfaces_count
  out.push((ifaceIndexes.length >> 8) & 0xff, ifaceIndexes.length & 0xff);
  for (const ii of ifaceIndexes) {
    out.push((ii >> 8) & 0xff, ii & 0xff);
  }

  // fields_count
  out.push((compiledFields.length >> 8) & 0xff, compiledFields.length & 0xff);
  for (const f of compiledFields) {
    out.push((f.accessFlags >> 8) & 0xff, f.accessFlags & 0xff);
    out.push((f.nameIdx >> 8) & 0xff, f.nameIdx & 0xff);
    out.push((f.descIdx >> 8) & 0xff, f.descIdx & 0xff);
    out.push(0x00, 0x00); // attributes_count = 0
  }

  // methods_count
  out.push((compiledMethods.length >> 8) & 0xff, compiledMethods.length & 0xff);
  for (const m of compiledMethods) {
    out.push((m.accessFlags >> 8) & 0xff, m.accessFlags & 0xff);
    out.push((m.nameIdx >> 8) & 0xff, m.nameIdx & 0xff);
    out.push((m.descIdx >> 8) & 0xff, m.descIdx & 0xff);
    if (!m.hasCode) {
      out.push(0x00, 0x00); // attributes_count = 0
    } else {
      out.push(0x00, 0x01); // attributes_count = 1 (Code)
      out.push((codeAttrName >> 8) & 0xff, codeAttrName & 0xff);
      const codeLen = m.code!.length;
      const exTblLen = m.exceptionTable ? m.exceptionTable.length : 0;
      const attrLen = 2 + 2 + 4 + codeLen + 2 + exTblLen * 8 + 2; // max_stack + max_locals + code_length + code + exception_table + attributes_count
      out.push((attrLen >> 24) & 0xff, (attrLen >> 16) & 0xff, (attrLen >> 8) & 0xff, attrLen & 0xff);
      const isStatic = (m.accessFlags & 0x0008) !== 0;
      const { maxStack, maxLocals } = computeCodeLimits(m.code!, m.exceptionTable ?? [], i => cp.descriptorOf(i),
        methodDescriptorSlots(m.descriptor).args + (isStatic ? 0 : 1));
      out.push((maxStack >> 8) & 0xff, maxStack & 0xff);
      out.push((maxLocals >> 8) & 0xff, maxLocals & 0xff);
      out.push((codeLen >> 24) & 0xff, (codeLen >> 16) & 0xff, (codeLen >> 8) & 0xff, codeLen & 0xff);
      out.push(...m.code!);
      out.push((exTblLen >> 8) & 0xff, exTblLen & 0xff);
      if (m.exceptionTable) {
        for (const e of m.exceptionTable) {
          out.push((e.startPc >> 8) & 0xff, e.startPc & 0xff);
          out.push((e.endPc >> 8) & 0xff, e.endPc & 0xff);
          out.push((e.handlerPc >> 8) & 0xff, e.handlerPc & 0xff);
          out.push((e.catchType >> 8) & 0xff, e.catchType & 0xff);
        }
      }
      out.push(0x00, 0x00); // attributes_count = 0
    }
  }

  // class attributes
  let classAttrCount = 0;
  if (serializedBootstrapMethods.length > 0) classAttrCount++;
  if (classDecl.isRecord && recordComponentCpEntries.length > 0) classAttrCount++;
  if (classDecl.isSealed && permittedClassIndices.length > 0) classAttrCount++;
  out.push((classAttrCount >> 8) & 0xff, classAttrCount & 0xff);
  if (serializedBootstrapMethods.length > 0) {
    out.push((bootstrapAttrName >> 8) & 0xff, bootstrapAttrName & 0xff);
    const bmCount = serializedBootstrapMethods.length;
    const bodyLen = 2 + serializedBootstrapMethods.reduce((s, bm) => s + 4 + bm.args.length * 2, 0);
    out.push((bodyLen >> 24) & 0xff, (bodyLen >> 16) & 0xff, (bodyLen >> 8) & 0xff, bodyLen & 0xff);
    out.push((bmCount >> 8) & 0xff, bmCount & 0xff);
    for (const bm of serializedBootstrapMethods) {
      out.push((bm.methodRef >> 8) & 0xff, bm.methodRef & 0xff);
      out.push((bm.args.length >> 8) & 0xff, bm.args.length & 0xff);
      for (const a of bm.args) out.push((a >> 8) & 0xff, a & 0xff);
    }
  }
  // Record attribute
  if (classDecl.isRecord && recordComponentCpEntries.length > 0) {
    out.push((recordAttrName >> 8) & 0xff, recordAttrName & 0xff);
    // Each component: name(2) + descriptor(2) + attributes_count(2) = 6 bytes
    const recBodyLen = 2 + recordComponentCpEntries.length * 6;
    out.push((recBodyLen >> 24) & 0xff, (recBodyLen >> 16) & 0xff, (recBodyLen >> 8) & 0xff, recBodyLen & 0xff);
    out.push((recordComponentCpEntries.length >> 8) & 0xff, recordComponentCpEntries.length & 0xff);
    for (const rc of recordComponentCpEntries) {
      out.push((rc.nameIdx >> 8) & 0xff, rc.nameIdx & 0xff);
      out.push((rc.descIdx >> 8) & 0xff, rc.descIdx & 0xff);
      out.push(0x00, 0x00); // attributes_count = 0
    }
  }
  // PermittedSubclasses attribute
  if (classDecl.isSealed && permittedClassIndices.length > 0) {
    out.push((permittedAttrName >> 8) & 0xff, permittedAttrName & 0xff);
    const permBodyLen = 2 + permittedClassIndices.length * 2;
    out.push((permBodyLen >> 24) & 0xff, (permBodyLen >> 16) & 0xff, (permBodyLen >> 8) & 0xff, permBodyLen & 0xff);
    out.push((permittedClassIndices.length >> 8) & 0xff, permittedClassIndices.length & 0xff);
    for (const ci of permittedClassIndices) {
      out.push((ci >> 8) & 0xff, ci & 0xff);
    }
  }

  return new Uint8Array(out);
}
