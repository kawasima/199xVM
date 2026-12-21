import { lex } from "./lexer.js";
import { parseAll } from "./parser.js";
import type {
  ArrayType,
  CatchClause,
  ClassDecl,
  ClassType,
  Expr,
  FieldDecl,
  MethodDecl,
  ParamDecl,
  Stmt,
  Pattern,
  SwitchCase,
  SwitchLabel,
  Type,
  TypeArg,
  TypeParam,
  VarDecl,
} from "./ast.js";
import {
  getKnownClassInfo,
  knownClassGeneric,
  KnownClassesCache,
  knownClassVars,
  knownMethodsDeclaredBy,
  loadedGenericClass,
  knownMethodsOf,
  setMethodRegistry,
} from "./method-registry.js";
import type { MethodSig } from "./method-registry.js";
import {
  asSuper,
  classBindings,
  outerBindings,
  arrayView,
  boundTypes,
  cvarUpperBound,
  wildcardOf,
  boundOf,
  classTypeOf,
  erasure,
  erasureOfParam,
  identicalTypes,
  typeVariable,
  eraseVars,
  functionTypeArg,
  isParameterized,
  isReifiable,
  isWildcard,
  memberTypes,
  parseFieldSignature,
  parseMethodSignature,
  substitute,
  writeClassSignature,
  writeFieldSignature,
  writeMethodSignature,
  upperBound,
} from "./generics.js";
import type { Bindings, GenericClass, GenericMethod } from "./generics.js";
import { capture, classesCastable, hasDistinctParameterizations, illFormedArgument, isSubtype, isUncheckedConvertible, lub, mentions, sameType, typeKey, typeText, upward, upwardSynthetic } from "./types.js";
import { BoundSet } from "./infer.js";
import type { InferenceEnv } from "./infer.js";
import { type BoundUnit, bindCreatedBody, bindUnit, capturesOf, constructorPlace, createdMemberClass, createdOuterOf, genericClassOfDecl, closeBinding, fieldOf, importedMethodsOf, pendingCreations, placeOf, qualifiedBodies, simplyAssigned, staticDeclOf, symOf, typeNameOf, typeVarNameOf, writtenTypesOf } from "./bind.js";
import type { LocalSym, Place } from "./bind.js";
import { enumConstantCreations, lowerUnit, resourceDecls, resourceReferences, syntheticName } from "./lower.js";
import { accessOf, importable, isInherited, mayOverride, membersNamed, packageOf } from "./access.js";
import { childrenOf, containsNode, forEachNode, type Node } from "./tree.js";
import { computeCodeLimits, methodDescriptorSlots } from "./code-limits.js";
import { canCompleteNormally, checkFlow, isEffectivelyFinal } from "./flow.js";
import { constantOf, convertConstant, narrow as narrowPrimitive, type Constant } from "./constants.js";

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
const u2 = (v: number): number[] => [(v >> 8) & 0xff, v & 0xff];
const u4 = (v: number): number[] => [(v >>> 24) & 0xff, (v >> 16) & 0xff, (v >> 8) & 0xff, v & 0xff];

/** The constant pool of a class file (JVMS 4.4); each constant is added once. */
class ConstantPoolBuilder {
  private bytes: number[] = [];
  private count_ = 1;
  private indexes = new Map<string, number>();
  private memberDescriptors = new Map<number, string>();
  /** The classes the pool names, which the InnerClasses attribute must describe when they are nested (JVMS 4.7.6). */
  readonly classNames: string[] = [];

  descriptorOf(index: number): string {
    const descriptor = this.memberDescriptors.get(index);
    if (descriptor === undefined) throw new Error(`Constant #${index} has no descriptor`);
    return descriptor;
  }

  get count(): number { return this.count_; }

  /**
   * The index of the constant `key` names, with `tag` and the data `encode`
   * gives, which is encoded only for a constant not yet in the pool; a long
   * or double takes two (JVMS 4.4.5).
   */
  private constant(key: string, tag: number, encode: () => number[]): number {
    const cached = this.indexes.get(key);
    if (cached !== undefined) return cached;
    const index = this.count_;
    this.bytes.push(tag, ...encode());
    this.count_ += tag === 5 || tag === 6 ? 2 : 1;
    if (this.count_ > 0xffff) throw new Error("Too many constants");
    this.indexes.set(key, index);
    return index;
  }

  /** The constant with `tag` and `data`, which name it. */
  private add(tag: number, data: number[]): number {
    return this.constant(`${tag}:${data.join(",")}`, tag, () => data);
  }

  /** A CONSTANT_Utf8, which the string names: each UTF-16 code unit is encoded on its own (JVMS 4.4.7). */
  addUtf8(s: string): number {
    return this.constant(`1:${s}`, 1, () => {
      // Modified UTF-8: each UTF-16 code unit on its own, NUL in two bytes.
      const bytes: number[] = [];
      for (let i = 0; i < s.length; i++) {
        const c = s.charCodeAt(i);
        if (c >= 0x01 && c <= 0x7f) bytes.push(c);
        else if (c <= 0x7ff) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
        else bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
      if (bytes.length > 0xffff) throw new Error("constant string too long");
      return [...u2(bytes.length), ...bytes];
    });
  }

  addInteger(v: number): number {
    return this.add(3, u4(v));
  }

  addFloat(v: number): number {
    const view = new DataView(new ArrayBuffer(4));
    view.setFloat32(0, v);
    return this.add(4, [...new Uint8Array(view.buffer)]);
  }

  addLong(v: bigint): number {
    const view = new DataView(new ArrayBuffer(8));
    view.setBigInt64(0, v);
    return this.add(5, [...new Uint8Array(view.buffer)]);
  }

  addDouble(v: number): number {
    const view = new DataView(new ArrayBuffer(8));
    view.setFloat64(0, v);
    return this.add(6, [...new Uint8Array(view.buffer)]);
  }

  addClass(name: string): number {
    const before = this.count_;
    const index = this.add(7, u2(this.addUtf8(name)));
    if (index >= before) this.classNames.push(name);
    return index;
  }

  addString(s: string): number {
    return this.add(8, u2(this.addUtf8(s)));
  }

  addNameAndType(name: string, descriptor: string): number {
    return this.add(12, [...u2(this.addUtf8(name)), ...u2(this.addUtf8(descriptor))]);
  }

  private addMemberref(tag: number, className: string, name: string, descriptor: string): number {
    const index = this.add(tag, [...u2(this.addClass(className)), ...u2(this.addNameAndType(name, descriptor))]);
    this.memberDescriptors.set(index, descriptor);
    return index;
  }

  addFieldref(className: string, fieldName: string, descriptor: string): number {
    return this.addMemberref(9, className, fieldName, descriptor);
  }

  addMethodref(className: string, methodName: string, descriptor: string): number {
    return this.addMemberref(10, className, methodName, descriptor);
  }

  addInterfaceMethodref(className: string, methodName: string, descriptor: string): number {
    return this.addMemberref(11, className, methodName, descriptor);
  }

  addMethodHandle(referenceKind: number, referenceIndex: number): number {
    return this.add(15, [referenceKind, ...u2(referenceIndex)]);
  }

  addMethodType(descriptor: string): number {
    return this.add(16, u2(this.addUtf8(descriptor)));
  }

  addInvokeDynamic(bootstrapMethodAttrIndex: number, name: string, descriptor: string): number {
    const index = this.add(18, [...u2(bootstrapMethodAttrIndex), ...u2(this.addNameAndType(name, descriptor))]);
    this.memberDescriptors.set(index, descriptor);
    return index;
  }

  serialize(): number[] {
    return [...u2(this.count_), ...this.bytes];
  }
}

/** A branch in reachable code that emits nothing: it makes its target reachable, but no instruction reaches it. */
const DEAD_JUMP = -2;

// Bytecode emitter
class BytecodeEmitter {
  constructor(readonly cp: ConstantPoolBuilder) {}
  /** Written only through emit, emitU16 and patchBranch, which keep unreachable code out. */
  #code: number[] = [];
  get code(): readonly number[] { return this.#code; }
  exceptionTable: { startPc: number; endPc: number; handlerPc: number; catchType: number }[] = [];
  /**
   * Whether the code here is reachable (JLS 14.22). After goto, return or
   * athrow it is not, until a branch is patched to land here or a handler
   * starts.
   */
  alive = true;
  /**
   * Reachable code that no instruction reaches, such as a handler of an
   * empty try block, which the JVM cannot run. Nothing is emitted for it or
   * for unreachable code, so the method holds no code without a stack map
   * frame (JVMS 4.10.1).
   */
  #dead = false;
  get emitting(): boolean { return this.alive && !this.#dead; }

  emit(byte: number) { if (this.emitting) this.#code.push(byte); }
  emitU16(v: number) { if (this.emitting) this.#code.push((v >> 8) & 0xff, v & 0xff); }

  get pc(): number { return this.#code.length; }

  emitIconst(v: number) {
    if (v >= -1 && v <= 5) {
      this.emit(0x03 + v); // iconst_m1 .. iconst_5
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
    if (!this.emitting) {
      const jumps = this.alive;
      if (opcode === 0xa7) this.alive = false;
      return jumps ? DEAD_JUMP : -1;
    }
    this.emit(opcode);
    const patchPos = this.#code.length;
    this.emitU16(0);
    if (opcode === 0xa7) this.alive = false; // goto
    return patchPos;
  }

  /** Point the branches at `targetPc`; a branch to the current pc makes the code here reachable. */
  patchBranch(patchPos: number | readonly number[], targetPc: number) {
    if (typeof patchPos !== "number") {
      for (const p of patchPos) this.patchBranch(p, targetPc);
      return;
    }
    if (patchPos === DEAD_JUMP) {
      if (targetPc === this.pc) this.alive = true;
      return;
    }
    if (patchPos < 0) return;
    const offset = targetPc - (patchPos - 1);
    this.#code[patchPos] = (offset >> 8) & 0xff;
    this.#code[patchPos + 1] = offset & 0xff;
    if (targetPc === this.pc) {
      this.alive = true;
      this.#dead = false;
    }
  }

  /** Start reachable code that a jump not emitted here reaches, such as an exception handler, if `reached`; returns its pc. */
  startTarget(reached: boolean): number {
    this.alive = true;
    this.#dead = !reached;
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
  if (typeof t === "object" && "typeVar" in t && t.typeVar) t = erasure(t);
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
  return methodTypeDescriptor(params.map(p => p.type), returnType);
}

function methodTypeDescriptor(params: Type[], returnType: Type): string {
  return "(" + params.map(typeToDescriptor).join("") + ")" + typeToDescriptor(returnType);
}

/** Local variable slots a value of type `t` takes: two for long and double (JVMS 2.6.1). */
function slotSize(t: Type): number {
  return t === "long" || t === "double" ? 2 : 1;
}

/** Where a local variable of the method being compiled is, and its type there. */
interface LocalVar {
  type: Type;
  slot: number;
}

interface LambdaBootstrap {
  samDescriptor: string;
  instantiatedDescriptor?: string;
  implOwner: string;
  implMethodName: string;
  implDescriptor: string;
  invokedName: string;
  invokedDescriptor: string;
  implRefKind: number;
  implIsInterface?: boolean;
  /** Further interfaces the function object implements, through altMetafactory. */
  markers?: string[];
  /** Further descriptors of its method that the function object implements, through altMetafactory. */
  bridges?: string[];
}

/** What is shared by every class of one compilation, and by every method of one class. */
interface CompilationUnitState {
  cp: ConstantPoolBuilder;
  /** The classes of the unit, the binder's own (BoundUnit), which have their superclasses. */
  classDecls: ReadonlyMap<string, ClassDecl>;
  lambdaCounter: { value: number };
  generatedMethods: MethodDecl[];
  lambdaBootstraps: LambdaBootstrap[];
  /** The accessors each class declares for the classes nested in it; see emitMemberInsn. */
  accessors: Map<string, Accessor[]>;
}

interface CompileContext extends CompilationUnitState {
  className: string;
  decl: ClassDecl;
  superClass: string;
  method: MethodDecl;
  /** The local variables of the method being compiled, by declaration. */
  vars: Map<LocalSym, LocalVar>;
  nextSlot: number;
  ownerIsStatic: boolean;
  /**
   * In a constructor of an inner class, the parameter holding the enclosing
   * instance, which `this$0` holds after it is stored; in a lambda body of
   * its prologue, the parameter it is passed on in (takesEnclosingInstance).
   */
  outerSlot?: number;
  /**
   * The method being compiled has no initialized object in slot 0: in the
   * prologue of a constructor, up to and in its explicit constructor
   * invocation (JLS 8.8.7.1), and in a lambda body of a prologue. How code
   * is compiled reads it; whether the source may use an object reads the
   * code's Place (checkObjectUse).
   */
  early?: boolean;
  jumpTargets: JumpTarget[];
  exitActions: ExitAction[];
  /** Fields of the class that an initializer being compiled may not name yet (JLS 8.3.3). */
  forwardFields?: Set<string>;
}

const CLASS_INIT: MethodDecl = { name: "<clinit>", returnType: "void", params: [], body: [], isStatic: true };

/** The scope of `decl`'s body, with no method in it yet. */
function classContext(decl: ClassDecl, unit: CompilationUnitState): CompileContext {
  return {
    cp: unit.cp, classDecls: unit.classDecls,
    lambdaCounter: unit.lambdaCounter, generatedMethods: unit.generatedMethods, lambdaBootstraps: unit.lambdaBootstraps,
    accessors: unit.accessors,
    className: decl.name,
    decl,
    superClass: decl.superClass,
    method: CLASS_INIT,
    vars: new Map(),
    nextSlot: 0,
    ownerIsStatic: true,
    jumpTargets: [],
    exitActions: [],
  };
}

/** The scope of `method`'s body: its class's scope with the local variables `vars` (its parameters) in it. */
function methodContext(classCtx: CompileContext, method: MethodDecl, vars: Map<LocalSym, LocalVar>, nextSlot: number): CompileContext {
  return { ...classCtx, method, vars, nextSlot, ownerIsStatic: method.isStatic, outerSlot: undefined, jumpTargets: [], exitActions: [] };
}

function isRefType(t: Type): boolean {
  return !isPrimitiveType(t) && t !== "void";
}

function isPrimitiveType(t: Type): boolean {
  return t === "int" || t === "long" || t === "short" || t === "byte" || t === "char"
    || t === "float" || t === "double" || t === "boolean";
}

/**
 * Whether a cast from `type` to `target` is checked, so that testing the
 * erasure decides it (JLS 5.1.6.1, 4.7): `target` is reifiable, a supertype
 * of `type`, or the one parameterization of its class that the type
 * arguments of `type` determine.
 */
function isCheckedCast(ctx: CompileContext, target: Type, type: Type): boolean {
  if (typeof target !== "object") return true;
  if ("array" in target) return isCheckedCast(ctx, target.array, arrayView(type)?.array ?? { className: "java/lang/Object" });
  if (isSubtypeOf(ctx, target, type)) return true;
  if (target.typeVar) return false;
  if (isReifiable(target)) return true;
  // The type arguments of the target, and of its outer types, must be those the source's determine (JLS 5.1.6.2).
  const env = genericEnv(ctx);
  const source = classTypeOf(type);
  const view = source && isParameterized(source) ? asSuper(env, thisTypeOf(ctx, target.className), source.className) : undefined;
  const determined = new Map<TypeParam, TypeArg>();
  const match = (v: ClassType | undefined, s: ClassType | undefined): void => {
    v?.typeArgs?.forEach((a, i) => {
      const x = s?.typeArgs?.[i];
      if (typeof a === "object" && "typeVar" in a && a.typeVar && x && !isWildcard(x)) determined.set(a.typeVar, x);
    });
    if (v?.outer && s?.outer) match(v.outer, s.outer);
  };
  match(view, source);
  const unbounded = (a: TypeArg) => isWildcard(a) && a.wildcard === "any";
  return [...classBindings(env, target, target.className)].every(([p, a]) => unbounded(a) || determined.has(p) && identicalTypes(determined.get(p)!, a));
}

function isKnownClass(ctx: CompileContext, cls: string): boolean {
  return cls === "java/lang/Object" || ctx.classDecls.has(cls) || !!getKnownClassInfo(cls);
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
 * (JLS 15.25): boolean, a numeric type, or else the capture of the boxed
 * operands' least upper bound. `bExpr`, when given, is the operand of type `b`, for the rule
 * that an int constant does not widen a byte, short or char operand.
 */
function mergeTernaryType(ctx: CompileContext, a: Type, b: Type, aExpr?: Expr, bExpr?: Expr): Type {
  if (identicalTypes(a, b)) return a;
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
  // An operand type the other is assignable to is the type, as javac's `Attr.condType` finds it before the lub, which
  // it is by JLS 4.10.4 too; javac's lub of a capture variable bounded by int[] and int[] is no int[].
  const assignable = (t: Type, s: Type) => isWideningReference(ctx, t, s) || isUncheckedConvertible(genericEnv(ctx), t, s);
  if (assignable(ra, rb)) return ra;
  if (assignable(rb, ra)) return rb;
  return captured(ctx, lub(genericEnv(ctx), [ra, rb]));
}

// ---------------------------------------------------------------------------
// Generic types. A type's `className` is its erasure; the functions below
// follow the type arguments beside it (generics.ts) so that expressions get
// their generic types (JLS 4.5.2), and code casts where javac would.
// ---------------------------------------------------------------------------

// The generic forms of a loaded method and field, one for each declaration, since a type variable is the
// type parameter that declares it (JLS 4.4): two methods with one Signature attribute declare type
// parameters of their own. Those of a loaded class are the class registry's (loadedGenericClass).
const parsedMethodSignatures = new KnownClassesCache<MethodSig, GenericMethod | null>();
const parsedFieldSignatures = new KnownClassesCache<object, Type | null>();

/**
 * The parameter types of a loaded method, as its descriptor gives them, but
 * for the object that encloses an inner class's, which a constructor of one
 * takes first and its Signature attribute leaves out, as the constructor
 * call passes it (constructorExtras), as javac's `ClassReader` drops it.
 */
function knownParamTypes(sig: MethodSig, name: string): Type[] {
  return name === "<init>" && getKnownClassInfo(sig.owner)?.outer ? sig.paramTypes.slice(1) : sig.paramTypes;
}

function sameErasure(a: Type[], b: Type[]): boolean {
  return a.length === b.length && a.every((t, i) => typeToDescriptor(t) === typeToDescriptor(b[i]));
}

/**
 * The generic form of a loaded method from its Signature attribute, used only
 * when it erases to the method's descriptor (a constructor of an inner class,
 * for one, has parameters its signature leaves out).
 */
function knownMethodGeneric(sig: MethodSig, name: string): GenericMethod | undefined {
  if (!sig.signature) return undefined;
  let g = parsedMethodSignatures.get(sig);
  if (g === undefined) {
    g = null;
    try {
      const parsed = parseMethodSignature(sig.signature, knownClassVars(sig.owner));
      if (sameErasure(parsed.params, knownParamTypes(sig, name)) && sameErasure([parsed.returnType], [sig.returnType])) g = parsed;
    } catch {
      g = null;
    }
    parsedMethodSignatures.set(sig, g);
  }
  return g ?? undefined;
}

/** The generic type of a loaded field, when its Signature attribute erases to its descriptor. */
function knownFieldGeneric(owner: string, field: { descriptor: string; signature?: string }): Type | undefined {
  if (!field.signature) return undefined;
  let t = parsedFieldSignatures.get(field);
  if (t === undefined) {
    t = null;
    try {
      const parsed = parseFieldSignature(field.signature, knownClassVars(owner));
      if (typeToDescriptor(parsed) === field.descriptor) t = parsed;
    } catch {
      t = null;
    }
    parsedFieldSignatures.set(field, t);
  }
  return t ?? undefined;
}

/** Type parameters and generic supertypes of `cls`, from the source or a loaded class file. */
function genericClassOf(ctx: CompileContext, cls: string): GenericClass | undefined {
  const decl = ctx.classDecls.get(cls);
  return decl ? genericClassOfDecl(decl, c => ctx.classDecls.get(c)) : loadedGenericClass(cls);
}

/** The type of `this` in class `cls`: the class, parameterized by its own type variables. */
function thisTypeOf(ctx: CompileContext, cls: string): ClassType {
  const g = genericClassOf(ctx, cls);
  const params = g?.typeParams;
  const typeArgs = params?.length ? params.map(typeVariable) : undefined;
  if (g?.outer) return typeArgs ? { className: cls, typeArgs, outer: thisTypeOf(ctx, g.outer) } : { className: cls, outer: thisTypeOf(ctx, g.outer) };
  return typeArgs ? { className: cls, typeArgs } : { className: cls };
}

function thisType(ctx: CompileContext): ClassType {
  return thisTypeOf(ctx, ctx.className);
}

/** The type parameters of class `cls`. */
function classTypeParams(ctx: CompileContext, cls: string): TypeParam[] {
  return genericClassOf(ctx, cls)?.typeParams ?? [];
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
  return memberTypeIn(ctx, owner, receiver)(declared);
}

/** How the types `owner` declares read as members of `receiver`, by `memberType`. */
function memberTypeIn(ctx: CompileContext, owner: string, receiver: Type | undefined): (declared: Type) => Type {
  const bindings = receiver ? memberBindings(ctx, receiver, owner) : undefined;
  if (bindings) return declared => substitute(declared, bindings);
  const ownerVars = classTypeParams(ctx, owner);
  return ownerVars.length > 0 ? declared => eraseVars(declared, p => !ownerVars.includes(p)) : declared => declared;
}

// ---------------------------------------------------------------------------
// Invocation type inference (JLS 15.12.2, 18.5). A method's applicability and
// its invocation type are inferred in a bound set (infer.ts) whose inference
// variables stand for the method's type parameters, and for a diamond's class
// type parameters (JLS 15.9.3). Arguments that are themselves generic
// invocations lift their own inference into it, so that a nested invocation's
// type arguments follow from the outer one's (JLS 18.2.1); lambdas and method
// references whose parameter types are not yet known wait until they are
// (JLS 18.5.2.2).
// ---------------------------------------------------------------------------

/**
 * An argument of an invocation: its expression, when there is one, and its
 * type as a standalone expression (JLS 15.2), which a poly expression does
 * not have and is not asked for; or, marked `result`, an expression a
 * lambda body returns, which is checked against what its function type
 * returns as an argument is against its parameter.
 */
interface Arg {
  expr?: Expr;
  readonly type: Type;
  result?: boolean;
}

/** Argument `expr`, or a lambda body's `result`, typed only if its type as a standalone expression is asked for. */
function argOf(ctx: CompileContext, expr: Expr, result?: boolean): Arg {
  let type: Type | undefined;
  return { expr, get type() { return type ??= inferType(ctx, expr); }, ...result ? { result } : {} };
}

/**
 * The type the applicability of a method checks argument `arg` by, against
 * its parameter's type `param`: for an argument whose type is a capture
 * variable, the variable's upper bound, unless the parameter's type is that
 * variable. This is javac's, which has checked arguments so since JDK-6391995
 * (`Resolve.MethodResultInfo.U`); JLS 18.5.1 keeps the capture variable,
 * which then becomes the lower bound inference resolves a type variable to,
 * so that `wrap(n.get())` of `B<? extends Number> n` would be a
 * `List<capture of ? extends Number>` where javac's is a `List<Number>`. The
 * results of a lambda body are checked by their types.
 */
function checkedType(arg: Arg, param: Type): Type {
  const t = arg.type;
  return arg.result || !classTypeOf(t)?.typeVar?.synthetic || identicalTypes(t, param) ? t : cvarUpperBound(t);
}

/** The phase of overload resolution a method is applicable in (JLS 15.12.2.2–4). */
type Phase = "strict" | "loose" | "varargs";

/**
 * A constraint the invocation type waits on (JLS 18.5.2.2): ‹expr → target›
 * for an argument not pertinent to applicability, or ‹expr →throws target›
 * for a lambda or method reference.
 */
interface Deferred {
  expr: Expr;
  target: Type;
  throws?: boolean;
  /** The constraint is about an argument of an invocation nested in this one, lifted into its inference (JLS 18.2.1). */
  lifted?: boolean;
}

/**
 * Where inference reduces constraints about the arguments of one invocation:
 * the bound set, which counts the unchecked conversions they take, the
 * constraints left for the invocation type, and the invocations nested in it
 * whose inference it lifted, each with its target.
 */
interface Session {
  ctx: CompileContext;
  bs: BoundSet;
  deferred: Deferred[];
  nested: Nested[];
}

/** Reduce in `session` with `reduce`, as constraints that are no argument of its invocation: an unchecked conversion they take is not its. */
function notItsArgument(session: Session, reduce: () => boolean): boolean {
  const n = session.bs.uncheckedConversions;
  const ok = reduce();
  session.bs.uncheckedConversions = n;
  return ok;
}

/** A poly invocation `expr` nested in another, whose inference the other's lifted, and the type it targets there (JLS 18.2.1). */
interface Nested {
  expr?: Expr;
  inf: Inference;
  target: Type;
}


/**
 * The inference of an invocation of `m` (JLS 18.5.1): the bound set B2 its
 * arguments pertinent to applicability give, how the method's types read
 * with its class's and its own type parameters instantiated (by inference
 * variables, the receiver's or explicit type arguments, or erasures), and
 * the constraints left for its invocation type.
 */
interface Inference {
  m: MethodOverload;
  varargs: boolean;
  bs: BoundSet;
  /** The method's declared types with its and its class's type parameters instantiated: `theta` applied, or erased for a raw type's member. */
  instantiate: (t: Type) => Type;
  /** The type each argument targets, instantiated. */
  params: Type[];
  /** The type of the invocation, instantiated: the return type, or the class a constructor creates. */
  returnType: Type;
  deferred: Deferred[];
  /** In an assignment or invocation context the invocation is a poly expression, whose type the target type helps infer (JLS 15.9, 15.12); not one applicable by an unchecked conversion. */
  poly: boolean;
  /** The type of `getClass()` is `Class<? extends |T|>` for the type T searched (JLS 15.12.2.6). */
  searched?: Type;
  /** An unchecked conversion made an argument pertinent to applicability compatible (JLS 15.12.2.6). */
  unchecked: boolean;
  /** The invocations nested in this one whose inference its bound set holds. */
  nested: Nested[];
}

/** The environment generics and inference read ctx's classes through; its functions read ctx when called, so one serves each ctx. */
const genericEnvs = new WeakMap<CompileContext, InferenceEnv>();

function genericEnv(ctx: CompileContext): InferenceEnv {
  const known = genericEnvs.get(ctx);
  if (known) return known;
  const env: InferenceEnv = {
    resolve: name => name,
    genericClass: cls => genericClassOf(ctx, cls),
    supertypesOf: cls => ownerSearchOrder(ctx, cls),
    isInterface: cls => isInterfaceType(ctx, cls),
    isFinal: cls => isFinalClass(ctx, cls),
    isKnown: cls => isKnownClass(ctx, cls),
    compatible: (t, s) => {
      if (!isInvocationCompatible(ctx, t, { type: s }, true)) return false;
      return isRefType(t) && isRefType(s) && !isWideningReference(ctx, t, s) ? "unchecked" : true;
    },
  };
  genericEnvs.set(ctx, env);
  return env;
}

/** The capture of `t` (JLS 5.1.10), the type of an expression whose type has wildcards when its members are used. */
function captured(ctx: CompileContext, t: Type): Type {
  return capture(genericEnv(ctx), t);
}

const expressionTypes = new WeakMap<Expr, Map<string, Type>>();

/**
 * The type of expression `e` where it is converted to a type: its type
 * captured (JLS 6.5.6.1, 15.11.1, 15.12.3). The capture is made once for
 * each type the expression has, so that an inference, which reduces a
 * lambda body again for each target it tries, and the check of the body
 * against the function type the inference chose see the same capture
 * variables, as javac sees them by typing the body once.
 */
function expressionType(ctx: CompileContext, e: Expr, t: Type = inferType(ctx, e)): Type {
  if (!classTypeOf(t)?.typeArgs?.some(isWildcard)) return t;
  let known = expressionTypes.get(e);
  if (!known) expressionTypes.set(e, known = new Map());
  const key = typeKey(t);
  let c = known.get(key);
  if (!c) known.set(key, c = captured(ctx, t));
  return c;
}

/** The type a `var` local takes from its initializer of type `t`: its upward projection (JLS 14.4.1). */
function localVarType(ctx: CompileContext, t: Type): Type {
  return upwardSynthetic(genericEnv(ctx), t);
}

/**
 * The inference that tests whether `m` is applicable to `args` in `phase`
 * (JLS 15.12.2.2–4, 18.5.1); none when it is not. The class's type variables
 * take the receiver's type arguments; a member of a raw type has the erasure
 * of its declared type and is not generic (JLS 4.8).
 */
function inferApplicability(
  ctx: CompileContext,
  m: MethodOverload,
  phase: Phase,
  receiver: Type | undefined,
  args: Arg[],
  typeArgs?: TypeArg[],
): Inference | undefined {
  const varargs = phase === "varargs";
  const isCtor = m.name === "<init>";
  const recv = receiver ? classTypeOf(receiver) : undefined;
  const ownerClass = genericClassOf(ctx, m.owner);
  const ownerParams = ownerClass?.typeParams ?? [];
  const diamond = isCtor && recv?.typeArgs?.length === 0;
  const env = genericEnv(ctx);
  const bs = new BoundSet(env);
  let outer: Bindings = new Map();
  let raw = false;
  // An instance member's class's type parameters, and those of the classes an inner class is declared in, are the receiver's (JLS 4.5, 8.1.3).
  const view = !m.isStatic && recv && (ownerParams.length > 0 || ownerClass?.outer) ? asSuper(env, recv, m.owner) : undefined;
  if (diamond) outer = recv ? outerBindings(env, recv, m.owner) : outer;
  else if (!m.isStatic && ownerParams.length > 0 && view?.typeArgs?.length !== ownerParams.length) raw = true;
  else if (view) outer = classBindings(env, view, m.owner);
  const own = raw ? [] : m.typeParams ?? [];
  // A generic method takes explicit type arguments, one for each of its type parameters, in place of inferred ones (JLS 15.12.2.1).
  const explicit = typeArgs?.length && own.length ? typeArgs : undefined;
  if (explicit && explicit.length !== own.length) return undefined;
  if (explicit) own.forEach((p, i) => outer.set(p, explicit[i]));
  const vars = diamond ? [...ownerParams, ...own] : explicit ? [] : own;
  const theta = bs.introduce(vars, outer);
  const inst = (t: Type) => raw ? erasure(t) : substitute(eraseVars(t, p => theta.has(p) || !ownerParams.includes(p)), theta);
  // Explicit type arguments are within their bounds (JLS 15.12.2.2).
  if (explicit && !own.every((p, i) => p.bounds.every(b => isSubtypeOf(ctx, inst(b), explicit[i] as Type)))) return undefined;
  for (const t of m.throwsTypes ?? []) if (t.typeVar && vars.includes(t.typeVar)) bs.addThrows(inst(t));
  const declared = invocationParamTypes(m, args.length, varargs);
  const params = declared.map(inst);
  const created = recv?.outer ? { outer: recv.outer } : {};
  const returnType: Type = !isCtor ? inst(m.returnType)
    : ownerParams.length > 0 && (diamond || recv?.typeArgs?.length)
      ? { className: m.owner, typeArgs: ownerParams.map(p => theta.get(p) ?? erasureOfParam(p)), ...created }
      : { className: m.owner, ...created };
  const generic = !raw && !explicit && (diamond || own.length > 0 && mentions(m.returnType, p => own.includes(p)));
  const session: Session = { ctx, bs, deferred: [], nested: [] };
  for (let i = 0; i < args.length; i++) {
    const { expr } = args[i];
    const target = params[i];
    const typeParamTarget = vars.length > 0 && !!classTypeOf(declared[i])?.typeVar && own.includes(classTypeOf(declared[i])!.typeVar!);
    // Only a method each argument is potentially compatible with is potentially applicable (JLS 15.12.2.1).
    if (expr && !isPotentiallyCompatible(ctx, bs, target, expr)) return undefined;
    if (expr && (expr.kind === "lambda" || expr.kind === "methodRef")) session.deferred.push({ expr, target, throws: true });
    if (expr && !isPertinent(ctx, expr, typeParamTarget)) {
      session.deferred.push({ expr, target });
      continue;
    }
    if (!reduceArg(session, args[i], target, phase !== "strict")) return undefined;
  }
  const searched = m.name === "getClass" && m.owner === "java/lang/Object" && args.length === 0 ? receiver : undefined;
  // An invocation applicable by an unchecked conversion takes no target type, as javac infers it: its type is its
  // return type instantiated from its arguments and erased (JLS 15.12.2.6), where JLS 18.5.2.1 would reduce ‹|R| → T›.
  const unchecked = bs.uncheckedConversions > 0;
  const poly = generic && !unchecked;
  return { m, varargs, bs, instantiate: inst, params, returnType, deferred: session.deferred, poly, unchecked, nested: session.nested, ...searched ? { searched } : {} };
}

/** Whether an inference shows its method applicable: its bound set can be resolved (JLS 18.5.1). */
function isApplicable(inf: Inference | undefined): inf is Inference {
  return !!inf && !inf.bs.failed && inf.bs.copy().resolveAll();
}

/**
 * The invocation type of the method an inference chose (JLS 15.12.2.6,
 * 18.5.2): with the target type `target` of a poly invocation, and the
 * lambdas and method references reduced once their parameter types are
 * known, every variable resolved. An unchecked conversion of one of its
 * arguments erases the return type and thrown types: of one pertinent to
 * applicability, as JLS 15.12.2.6 says, or, as javac also takes it, of a
 * lambda or method reference argument reduced here.
 */
function invocationType(ctx: CompileContext, inf: Inference, target?: Type): InvocationType {
  const { m } = inf;
  const session: Session = { ctx, bs: inf.bs.copy(), deferred: [...inf.deferred], nested: [...inf.nested] };
  const name = m.name === "<init>" ? simpleNameOf(m.owner) : m.name;
  const fail = () => new InferenceFailure(`incompatible types: cannot infer type arguments for ${name}`);
  if (target && target !== "void" && inf.poly && !notItsArgument(session, () => polyCompatibility(session, inf, target))) {
    throw new InferenceFailure(`incompatible types: inference variable has incompatible bounds: ${typeText(inf.returnType)} cannot be converted to ${typeText(target)}`);
  }
  if (!reduceDeferred(session) || !session.bs.resolveAll()) throw fail();
  const solution = session.bs.solution();
  // A nested invocation's variables are resolved with these, so its invocation type is read from them.
  for (const { expr, inf: inner, target } of session.nested) {
    if (!expr) continue;
    let known = nestedInvocations.get(expr);
    if (!known) nestedInvocations.set(expr, known = new Map());
    known.set(typeKey(substitute(target, solution)), solvedInvocation(inner, solution, inner.unchecked));
  }
  return solvedInvocation(inf, solution, session.bs.uncheckedConversions > 0);
}

/**
 * The invocation type of the method inference `inf` chose, its variables
 * instantiated by `solution` (JLS 15.12.2.6). After an unchecked conversion
 * its return type and thrown types are erased: as javac does it, once they
 * are instantiated, where JLS 15.12.2.6 erases the method's declared ones,
 * so that a type variable instantiated as String stays String.
 */
function solvedInvocation(inf: Inference, solution: Bindings, unchecked: boolean): InvocationType {
  const { m } = inf;
  const inst = (t: Type) => substitute(inf.instantiate(t), solution);
  const paramTypes = m.paramTypes.map(inst);
  const resultType = inf.searched
    ? { className: "java/lang/Class", typeArgs: [{ wildcard: "extends" as const, bound: erasure(inf.searched) }] }
    : substitute(inf.returnType, solution);
  const throwsTypes = (m.throwsTypes ?? []).map(t => inst(t) as ClassType);
  if (!unchecked) return { paramTypes, resultType, throwsTypes };
  return { paramTypes, resultType: erasure(resultType), throwsTypes: throwsTypes.map(t => erasure(t) as ClassType) };
}

/**
 * The invocation types of nested poly invocations, each for the target the
 * invocation it is nested in gives it, as the inference of that invocation
 * resolved them (JLS 18.5.2): inferred again for that target alone, a
 * capture's variables, which that inference made fresh type variables,
 * could not be found again.
 */
const nestedInvocations = new WeakMap<Expr, Map<string, InvocationType>>();

/** What an invocation's types are once its target type is known (JLS 15.12.2.6): those its parameters, its value and its throws clause take. */
interface InvocationType {
  paramTypes: Type[];
  resultType: Type;
  throwsTypes: ClassType[];
}

const invocationTypes = new WeakMap<ResolvedMethodCandidate, { epoch: number; byTarget: Map<string, InvocationType> }>();

/**
 * The invocation type of the method `method` invocation `at` chose, in a
 * context of type `target`, if it has one (JLS 15.12.2.6): where `at` is
 * nested in an invocation whose inference gave it that target, as that
 * inference resolved it.
 */
function invocationOf(ctx: CompileContext, method: ResolvedMethodCandidate, target?: Type, at?: Expr): InvocationType {
  const inf = method.inference;
  if (!inf) return method.invocation ?? { paramTypes: method.paramTypes, resultType: method.returnType, throwsTypes: [] };
  const nested = at && target !== undefined ? nestedInvocations.get(at)?.get(typeKey(target)) : undefined;
  if (nested) return nested;
  let known = invocationTypes.get(method);
  if (known?.epoch !== typingEpoch) invocationTypes.set(method, known = { epoch: typingEpoch, byTarget: new Map() });
  const key = target === undefined ? "" : typeKey(target);
  const cached = known.byTarget.get(key);
  if (cached) return cached;
  const epoch = typingEpoch;
  const inv = invocationType(ctx, inf, target);
  if (typingEpoch === epoch) known.byTarget.set(key, inv);
  return inv;
}

/**
 * Reduce ‹arg → target› (JLS 18.2.1): against a proper type, the argument is
 * compatible with it; a lambda or method reference constrains what its
 * function type returns, a conditional or switch each of its results, and a
 * poly invocation lifts its own inference into this one; any other
 * expression is compatible by its type.
 */
function reduceArg(session: Session, arg: Arg, target: Type, loose: boolean): boolean {
  const { ctx, bs } = session;
  const { expr } = arg;
  if (bs.isProper(target)) {
    if (!isInvocationCompatible(ctx, target, arg, loose)) return bs.fail();
    if (isUncheckedArg(ctx, arg, target)) bs.uncheckedConversions++;
    return true;
  }
  if (expr?.kind === "lambda") return reduceLambda(session, expr, target);
  if (expr?.kind === "methodRef") return reduceMethodRef(session, expr, target);
  const results = expr && polyResults(ctx, expr);
  if (results) return results.every(r => reduceArg(session, argOf(ctx, r, arg.result), target, loose));
  const inner = expr && polyInvocation(ctx, expr);
  if (inner) return liftInvocation(session, inner, target, expr);
  // By strict invocation an argument is not boxed (JLS 15.12.2.2); a target that is not proper is a reference type.
  if (!loose && isPrimitiveType(arg.type)) return bs.fail();
  // A lower bound with wildcards would be captured anew each time incorporation compares it, each time a different type.
  const type = checkedType(arg, target);
  return bs.compatible(expr ? expressionType(ctx, expr, type) : captured(ctx, type), target);
}

/**
 * Whether argument `arg`, compatible with proper type `target`, is so by an
 * unchecked conversion (JLS 5.1.9): its type, or that of a result of it, is
 * a raw type `target` parameterizes. A lambda's results are compatible with
 * what its function type returns; a poly invocation is by its return type,
 * which is no raw type. A method reference is not taken apart.
 */
function isUncheckedArg(ctx: CompileContext, arg: Arg, target: Type): boolean {
  const e = arg.expr;
  const results = e && polyResults(ctx, e);
  if (results) return results.some(r => isUncheckedArg(ctx, argOf(ctx, r, arg.result), target));
  if (e?.kind === "lambda") {
    const fn = functionTypeOf(ctx, target);
    if (!fn || fn.returnType === "void") return false;
    const lctx = lambdaBodyContext(ctx, e, e.params.map((p, i) => p.type ?? fn.params[i]));
    return lambdaResults(e).some(r => isUncheckedArg(lctx, argOf(lctx, r, true), fn.returnType));
  }
  if (e?.kind === "methodRef" || e && polyInvocation(ctx, e)) return false;
  return isUncheckedConvertible(genericEnv(ctx), target, checkedType(arg, target));
}

/**
 * Lift a nested poly invocation's inference into `session` and reduce its
 * compatibility with `target` there (JLS 18.2.1, 18.5.2.1). The constraints
 * its own arguments left are its own: no conversion in them is one of this
 * invocation's arguments.
 */
function liftInvocation(session: Session, inner: Inference, target: Type, expr?: Expr): boolean {
  session.bs.merge(inner.bs);
  session.deferred.push(...inner.deferred.map(d => ({ ...d, lifted: true })));
  session.nested.push({ expr, inf: inner, target }, ...inner.nested);
  return polyCompatibility(session, inner, target);
}

/**
 * Reduce the compatibility of poly invocation `inf` with `target` (JLS
 * 18.5.2.1): its return type is compatible with the target. A return type
 * with wildcards is captured where the target mentions variables of an
 * outer inference, and compared as it is otherwise; a return type that is a
 * variable is resolved first where its bounds would otherwise lose what the
 * target needs.
 */
function polyCompatibility(session: Session, inf: Inference, target: Type): boolean {
  const { ctx, bs } = session;
  const env = genericEnv(ctx);
  const r = inf.returnType;
  const rc = classTypeOf(r);
  // As javac takes it, a return type is captured only for a target that mentions variables of an outer inference.
  if (rc?.typeArgs?.some(isWildcard) && !rc.typeVar && !bs.isProper(target)) return bs.compatible(bs.captureOf(rc), target);
  const alpha = bs.varOf(r);
  if (alpha && resolvesEagerly(ctx, bs, alpha, target)) {
    if (!bs.resolve([alpha])) return false;
    return bs.compatible(capture(env, bs.instantiation(alpha)!), target);
  }
  return bs.compatible(r, target);
}

/** The cases where the variable an invocation returns is resolved before its target type is used (JLS 18.5.2.1). */
function resolvesEagerly(ctx: CompileContext, bs: BoundSet, alpha: TypeParam, target: Type): boolean {
  const env = genericEnv(ctx);
  const below = bs.boundsBelow(alpha);
  const wildcardParameterized = (t: Type) => !!classTypeOf(t)?.typeArgs?.some(isWildcard);
  if (isPrimitiveType(target)) {
    const { lower, upper } = bs.properBounds(alpha);
    const inst = bs.instantiation(alpha);
    return [...lower, ...upper, ...inst ? [inst] : []].some(t => unboxedType(ctx, t) !== undefined);
  }
  const tc = classTypeOf(target);
  if (tc?.typeArgs?.length && !tc.typeVar && below.some(s => {
    const sc = classTypeOf(s);
    if (!sc || bs.varOf(s)) return false;
    const view = asSuper(env, sc, tc.className);
    return !!view && !view.typeArgs?.length;
  })) return true;
  if (!isRefType(target) || wildcardParameterized(target)) return false;
  if (below.some(wildcardParameterized)) return true;
  // Two lower bounds with different parameterizations of one generic class; those of types that mention variables
  // may yet be the same, as javac takes it.
  const lowers = below.filter(t => bs.isProper(t)).map(classTypeOf).filter((c): c is ClassType => !!c);
  for (let i = 0; i < lowers.length; i++) {
    for (let j = i + 1; j < lowers.length; j++) {
      const common = ownerSearchOrder(ctx, lowers[i].className).filter(g => isClassSupertype(ctx, g, lowers[j].className) && classTypeParams(ctx, g).length);
      for (const g of common) {
        const [x, y] = [asSuper(env, lowers[i], g), asSuper(env, lowers[j], g)];
        if (x?.typeArgs && y?.typeArgs && !identicalTypes(x, y)) return true;
      }
    }
  }
  return false;
}

/**
 * Reduce the constraints an invocation type waits on (JLS 18.5.2.2), each
 * once its input variables, those its parameter types need, are resolved,
 * those no other constraint's output can change first.
 */
function reduceDeferred(session: Session): boolean {
  const { ctx, bs } = session;
  const pending: Deferred[] = [];
  for (;;) {
    pending.push(...session.deferred.splice(0));
    if (pending.length === 0) return !bs.failed;
    const connected = bs.connected();
    const inputs = pending.map(c => inputVars(session, c));
    const outputs = pending.map((c, i) => bs.varsIn(c.target).filter(v => !inputs[i].includes(v)));
    let i = pending.findIndex((_, i) => pending.every((_, j) => j === i || !inputs[i].some(a => outputs[j].some(b => connected(a, b)))));
    if (i < 0) i = 0;
    const [c] = pending.splice(i, 1);
    if (!bs.resolve(inputs[i])) return false;
    const target = bs.apply(c.target);
    const reduce = () => c.throws ? reduceThrows(session, c.expr, target) : reduceArg(session, argOf(ctx, c.expr), target, true);
    // A conversion in a nested invocation's argument is that invocation's.
    if (!(c.lifted ? notItsArgument(session, reduce) : reduce())) return false;
  }
}

/** The input variables of a deferred constraint (JLS 18.5.2.2): those its function type's parameter types, and the input variables of its results, mention. */
function inputVars(session: Session, c: Deferred): TypeParam[] {
  const { ctx, bs } = session;
  const e = c.expr;
  const results = resultExprs(e);
  if (results) return [...new Set(results.flatMap(r => inputVars(session, { ...c, expr: r })))];
  if (e.kind !== "lambda" && e.kind !== "methodRef") return [];
  const alpha = bs.varOf(c.target);
  if (alpha) return [alpha];
  const fn = functionTypeOf(ctx, c.target);
  if (!fn) return [];
  const out = new Set<TypeParam>();
  const implicit = e.kind === "lambda" ? isImplicitLambda(e) : !exactMethodRefDeclaration(ctx, e);
  if (implicit) for (const p of fn.params) for (const v of bs.varsIn(p)) out.add(v);
  if (c.throws) {
    if (implicit || e.kind === "lambda") for (const v of bs.varsIn(fn.returnType)) out.add(v);
  } else if (e.kind === "lambda" && fn.returnType !== "void") {
    for (const r of lambdaResults(e)) for (const v of inputVars(session, { expr: r, target: fn.returnType })) out.add(v);
  }
  return [...out];
}

/** A lambda all of whose parameters are declared without types (JLS 15.27.1). */
function isImplicitLambda(e: Expr & { kind: "lambda" }): boolean {
  return e.params.length > 0 && e.params.some(p => !p.type);
}

/**
 * Whether an argument is pertinent to applicability (JLS 15.12.2.2): not an
 * implicitly typed lambda or inexact method reference, nor, where its
 * target is a type parameter of the generic method, an explicitly typed one
 * or an exact one, nor a poly expression with such a result: a lambda's, or
 * a conditional's or switch expression's (JLS 15.12.2.2 names only the
 * conditional; a switch expression is taken alike, as JLS 15.12.2.1 and
 * 18.2.1 take it, and as javac does).
 */
function isPertinent(ctx: CompileContext, e: Expr, typeParamTarget: boolean): boolean {
  switch (e.kind) {
    case "lambda":
      if (isImplicitLambda(e) || typeParamTarget) return false;
      return lambdaResults(e).every(r => isPertinent(ctx, r, false));
    case "methodRef":
      return !typeParamTarget && !!exactMethodRefDeclaration(ctx, e);
    default:
      return resultExprs(e)?.every(r => isPertinent(ctx, r, typeParamTarget)) ?? true;
  }
}

/**
 * Whether an argument may be compatible with `target` (JLS 15.12.2.1): a
 * lambda or method reference is compatible with a function type of its arity
 * that returns as its body does, or with any where `target` is a type
 * parameter of the method.
 */
function isPotentiallyCompatible(ctx: CompileContext, bs: BoundSet, target: Type, e: Expr): boolean {
  if (bs.varOf(target)) return true;
  const results = resultExprs(e);
  if (results) return results.every(r => isPotentiallyCompatible(ctx, bs, target, r));
  if (e.kind !== "lambda" && e.kind !== "methodRef") return true;
  return isFunctionalArgCompatible(ctx, target, e, true);
}

/**
 * The results of a conditional or a switch expression, by its form: the
 * second and third operands, or the switch's results. Potential
 * compatibility, pertinence to applicability, input variables and more
 * specific functional results take an expression apart so (JLS 15.12.2.1,
 * 15.12.2.2, 15.12.2.5, 18.5.2.2), which needs no types: inside an
 * implicitly typed lambda, where they are asked before its parameters have
 * types, a conditional cannot be classified yet (JLS 15.25).
 */
function resultExprs(e: Expr): Expr[] | undefined {
  if (e.kind === "ternary") return [e.thenExpr, e.elseExpr];
  if (e.kind !== "switchExpr") return undefined;
  const out: Expr[] = [];
  visitSwitchResults(e, r => { out.push(r); });
  return out;
}

/** The results of a reference conditional or a switch expression in an assignment or invocation context, which take its target type (JLS 15.25, 15.28.1): a poly expression's, which reduction and compatibility take apart (JLS 15.2, 18.2.1). */
function polyResults(ctx: CompileContext, e: Expr): Expr[] | undefined {
  return e.kind === "ternary" && !isReferenceConditional(ctx, e) ? undefined : resultExprs(e);
}

/** An argument that is a poly expression where it has a target type (JLS 15.2). */
function isPolyArg(ctx: CompileContext, e: Expr): boolean {
  return isFunctionalArg(e) || polyResults(ctx, e) !== undefined || polyInvocation(ctx, e) !== undefined;
}

/**
 * The inference of a method invocation or class instance creation that is a
 * poly expression where it has a target (JLS 15.9, 15.12): a generic method
 * invoked without type arguments that returns a type its type parameters
 * appear in, or a diamond.
 */
function polyInvocation(ctx: CompileContext, e: Expr): Inference | undefined {
  return polyCandidate(ctx, e)?.inference;
}

/** The method or constructor a poly invocation `e` invokes (JLS 15.12, 15.9). */
function polyCandidate(ctx: CompileContext, e: Expr): ResolvedMethodCandidate | undefined {
  const m = e.kind === "call" && !e.typeArgs?.length ? resolveCall(ctx, e).method
    : e.kind === "newExpr" && e.typeArgs?.length === 0 ? newExprTarget(ctx, e).target
    : undefined;
  return m?.inference?.poly ? m : undefined;
}

/**
 * Whether poly invocation `e` of `m` has an invocation type with target
 * `target` (JLS 18.5.2): in an assignment context, javac checks it with its
 * lambdas and method references reduced too, where compatibility alone
 * (JLS 18.5.2.1) leaves them out.
 */
function hasInvocationType(ctx: CompileContext, m: ResolvedMethodCandidate, target: Type, e: Expr): boolean {
  try {
    invocationOf(ctx, m, target, e);
    return true;
  } catch (err) {
    if (err instanceof InferenceFailure) return false;
    throw err;
  }
}

/** An invocation whose type arguments cannot be inferred (JLS 18.5.2). */
class InferenceFailure extends Error {}

/** Whether poly invocation `inf` is compatible with `target` (JLS 18.5.2.1): what its target asks of its variables can be resolved. */
function isPolyCompatible(ctx: CompileContext, inf: Inference, target: Type, loose: boolean): boolean {
  if (!loose && isPrimitiveType(target)) return false;
  const session: Session = { ctx, bs: inf.bs.copy(), deferred: [], nested: [] };
  return polyCompatibility(session, inf, target) && session.bs.resolveAll();
}

/**
 * Reduce ‹lambda → target› (JLS 18.2.1): the lambda has its function type's
 * arity and a body that returns as it does; an explicitly typed one's
 * parameter types are the function type's, and each result is compatible
 * with what it returns, a poly result constraining it in turn.
 */
function reduceLambda(session: Session, lambda: Expr & { kind: "lambda" }, target: Type): boolean {
  const { ctx, bs } = session;
  const fn = functionTypeOf(ctx, target);
  if (!fn || lambda.params.length !== fn.params.length) return bs.fail();
  if (isImplicitLambda(lambda) && !fn.params.every(p => bs.isProper(p))) return bs.fail();
  if (!isFunctionalArgCompatible(ctx, target, lambda, true)) return bs.fail();
  for (let i = 0; i < fn.params.length; i++) {
    const declared = lambda.params[i].type;
    if (declared && !bs.equal(declared, fn.params[i])) return false;
  }
  if (fn.returnType === "void") return true;
  const params = lambda.params.map((p, i) => p.type ?? fn.params[i]);
  const lctx = lambdaBodyContext(ctx, lambda, params);
  const results = lambdaResults(lambda);
  // Each result is compatible in an assignment context (JLS 15.27.3).
  if (bs.isProper(fn.returnType)) {
    if (!results.every(r => isAssignableTo(lctx, fn.returnType, r))) return bs.fail();
    if (results.some(r => isUncheckedArg(lctx, argOf(lctx, r, true), fn.returnType))) bs.uncheckedConversions++;
    return true;
  }
  return results.every(r => reduceArg(session, argOf(lctx, r, true), fn.returnType, true));
}

/**
 * Reduce ‹methodRef → target› (JLS 18.2.1): an exact method reference's
 * declaration takes the function type's parameter types and returns what it
 * returns; an inexact one's declaration is searched for with them, a generic
 * one lifting its inference as a nested invocation does.
 */
function reduceMethodRef(session: Session, ref: Expr & { kind: "methodRef" }, target: Type): boolean {
  const { ctx, bs } = session;
  const fn = functionTypeOf(ctx, target);
  if (!fn) return bs.fail();
  const env = genericEnv(ctx);
  const exact = exactMethodRefDeclaration(ctx, ref);
  if (exact) {
    const { form, type: refType } = methodRefSearch(ctx, ref);
    // A constructor's and an instance method's types are those of the members of the type searched (JLS 15.13.1).
    const member = memberOf(ctx, exact, exact.isStatic && form !== "new" ? undefined : refType);
    const explicit: Bindings = new Map((exact.typeParams ?? []).map((p, i) => [p, ref.typeArgs?.[i] ?? OBJECT_TYPE]));
    const fs = member.params.map(t => substitute(t, explicit));
    const ps = fn.params;
    // Only `ReferenceType::m` takes its receiver as the first parameter (JLS 18.2.1).
    if (form === "type" && !exact.isStatic && ps.length === fs.length + 1) {
      if (!refType || !bs.subtype(ps[0], refType)) return bs.fail();
      if (!ps.slice(1).every((p, i) => bs.compatible(p, fs[i]))) return false;
    } else if (ps.length === fs.length) {
      if (!ps.every((p, i) => bs.compatible(p, fs[i]))) return false;
    } else {
      return bs.fail();
    }
    if (fn.returnType === "void") return true;
    const r = form === "new" ? refType : substitute(member.returnType, explicit);
    if (r === "void") return bs.fail();
    return bs.compatible(capture(env, r), fn.returnType);
  }
  if (!fn.params.every(p => bs.isProper(p))) return bs.fail();
  const decl = methodRefCandidate(ctx, ref, fn.params);
  if (!decl) return bs.fail();
  if (fn.returnType === "void") return true;
  const inner = decl.inference;
  if (inner?.poly && !ref.typeArgs?.length) {
    if (mentions(fn.returnType, p => (fn.sam.typeParams ?? []).includes(p))) return bs.fail();
    return liftInvocation(session, inner, fn.returnType);
  }
  const r = invocationOf(ctx, decl).resultType;
  if (r === "void") return bs.fail();
  return bs.compatible(capture(env, r), fn.returnType);
}

/**
 * Reduce ‹expr →throws target› (JLS 18.2.5): each checked exception the
 * lambda body or the method reference's declaration throws, and its function
 * type does not declare by a proper type, is a subtype of each variable its
 * throws clause names, which resolution makes unchecked where it may.
 */
function reduceThrows(session: Session, e: Expr, target: Type): boolean {
  const { ctx, bs } = session;
  const fn = functionTypeOf(ctx, target);
  if (!fn) return bs.fail();
  const throwsTypes = fn.throwsTypes ?? [];
  const vars = throwsTypes.filter(t => !bs.isProper(t));
  if (vars.length === 0) return true;
  if (e.kind === "lambda" && isImplicitLambda(e) && !fn.params.every(p => bs.isProper(p))) return bs.fail();
  // A result type with inference variables in it gives the body no target yet.
  const result = bs.isProper(fn.returnType) ? fn.returnType : undefined;
  const thrown = e.kind === "lambda"
    ? lambdaThrown(ctx, e, e.params.map((p, i) => p.type ?? fn.params[i]), result)
    : thrownByMethodRef(ctx, e as Expr & { kind: "methodRef" }, fn.params, result).map(t => t.className).filter(c => isCheckedException(ctx, c));
  for (const x of thrown) {
    if (throwsTypes.some(t => bs.isProper(t) && isClassSupertype(ctx, t.className, x))) continue;
    for (const v of vars) if (!bs.subtype({ className: x }, v)) return false;
  }
  for (const v of vars) bs.addThrows(v);
  return true;
}

/** Function type of a functional interface type (JLS 9.9): its abstract method, with `t`'s type arguments in place. */
interface FunctionType {
  iface: string;
  sam: MethodOverload;
  params: Type[];
  returnType: Type;
  /** What the function type's method may throw (JLS 9.9). */
  throwsTypes?: ClassType[];
  /** The other interfaces of an intersection type, which its objects also implement (JLS 9.8). */
  markers?: string[];
  /** Descriptors of the other abstract methods the function type's method overrides, which the object implements too (JLS 9.9). */
  bridges?: string[];
}

/**
 * The function type of `t` (JLS 9.8, 9.9): that of an interface, or of an
 * intersection's notional interface, whose abstract methods other than
 * Object's public methods have override-equivalent signatures; the method
 * they stand for, as `preferredMethod` gives it. An intersection's class may
 * only be Object, which the notional interface does not name (JLS 4.9).
 */
function functionTypeOf(ctx: CompileContext, t: Type): FunctionType | undefined {
  const ct = classTypeOf(t);
  if (!ct || ct.typeVar) return undefined;
  const ifaces = ct.bounds?.filter(b => b.className !== "java/lang/Object") ?? [ct];
  // A sealed interface is not functional (JLS 9.8).
  if (ifaces.length === 0 || ifaces.some(b => !isInterfaceType(ctx, b.className) || isSealedType(ctx, b.className))) return undefined;
  const abstract = inheritedMethods(ctx, ct, ifaces.map(b => b.className))
    .filter(g => notOverridden(ctx, false, g).every(x => x.m.isAbstract) && !g.some(x => x.m.owner === "java/lang/Object"));
  if (abstract.length !== 1) return undefined;
  const group = abstract[0];
  // The methods as members of the function type's notional interface, a wildcard-parameterized type's type arguments as JLS 9.9 gives them.
  const asFunction = (m: MethodOverload): Member => {
    const fnBindings: Bindings = new Map([...memberBindings(ctx, ct, m.owner) ?? []].map(([k, v]) => [k, functionTypeArg(v)]));
    const ownerVars = classTypeParams(ctx, m.owner);
    return memberWith(m, x => substitute(eraseVars(x, p => !ownerVars.includes(p) || fnBindings.has(p)), fnBindings));
  };
  const fn = preferredMethod(ctx, notOverridden(ctx, false, group).map(x => asFunction(x.m)));
  if (!fn) return undefined;
  const sam = fn.m;
  const erasedDescriptor = (m: MethodOverload) => `(${m.paramTypes.map(typeToDescriptor).join("")})${typeToDescriptor(m.returnType)}`;
  const bridges = [...new Set(group.map(x => erasedDescriptor(x.m)))].filter(d => d !== erasedDescriptor(sam));
  const extra = { ...(ifaces.length > 1 ? { markers: ifaces.slice(1).map(b => b.className) } : {}), ...(bridges.length ? { bridges } : {}) };
  return { iface: ifaces[0].className, sam, params: fn.params, returnType: fn.returnType, throwsTypes: fn.throwsTypes, ...extra };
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

// ---------------------------------------------------------------------------
// Supertypes and inherited methods. A class or interface declaration, an
// intersection type and a type variable's bounds are each checked as a class
// or interface with those supertypes (JLS 4.9), by the same rules.

/**
 * A method as a member of a type (JLS 4.5.2, 8.4.8): its type parameters,
 * parameter types, return type and thrown types, with the type's type
 * arguments for those of the class that declares the method. A type
 * parameter whose bounds they change is a new one with the new bounds.
 */
interface Member {
  m: MethodOverload;
  typeParams: TypeParam[];
  params: Type[];
  returnType: Type;
  throwsTypes: ClassType[];
}

/**
 * Method `m` with its types read through `as`, which substitutes for its
 * class's type parameters. Its own type parameters are new ones where their
 * bounds change, and with `fresh` always, for a method declared with them.
 */
function memberWith(m: MethodOverload, as: (t: Type) => Type, fresh = false): Member {
  const own = m.typeParams ?? [];
  const bounds = own.map(p => p.bounds.map(as));
  let typeParams = own;
  let inst = as;
  if (fresh || own.some((p, i) => p.bounds.some((b, j) => !identicalTypes(b, bounds[i][j])))) {
    typeParams = own.map(p => ({ name: p.name, bounds: [] }));
    const rename: Bindings = new Map(own.map((p, i) => [p, typeVariable(typeParams[i])]));
    typeParams.forEach((p, i) => { p.bounds = bounds[i].map(b => substitute(b, rename)); });
    inst = t => substitute(as(t), rename);
  }
  return {
    m,
    typeParams,
    params: m.paramTypes.map(inst),
    returnType: inst(m.returnType),
    throwsTypes: (m.throwsTypes ?? []).map(t => inst(t) as ClassType),
  };
}

/** Method `m` as a member of `self`, or, without one, with its class's type parameters erased. */
function memberOf(ctx: CompileContext, m: MethodOverload, self: Type | undefined, fresh = false): Member {
  return memberWith(m, memberTypeIn(ctx, m.owner, self), fresh);
}

const signatureKey = (name: string, params: Type[]) => `${name}(${params.map(typeToDescriptor).join("")})`;
const simpleNameOf = (cls: string) => cls.slice(cls.lastIndexOf("/") + 1).replace(/^.*\$/, "");
const typeName = (t: Type): string =>
  typeof t !== "object" ? t : "array" in t ? `${typeName(t.array)}[]` : t.typeVar?.name ?? simpleNameOf(t.className);
const methodName = (m: MethodOverload) =>
  `${m.typeParams?.length ? `<${m.typeParams.map(p => p.name).join(",")}>` : ""}${m.name === "<init>" ? simpleNameOf(m.owner) : m.name}(${m.paramTypes.map(typeName).join(",")})`;

/**
 * Where a member is used (JLS 6.6): in the body of class `from`, as a member
 * of class `via`, the type it is looked up in, and, for an access qualified
 * by an expression or a constructor's class instance creation, through
 * `qualifier`, the class of that expression or class (JLS 6.6.2); none for
 * a simple name, `super.m` or `super(...)`.
 */
interface AccessSite {
  from: string;
  via: string;
  qualifier?: string;
}

/** The top level class whose body `cls` is declared in. */
function outermostClass(ctx: CompileContext, cls: string): string {
  if (!ctx.classDecls.has(cls)) {
    // A class file's class is nested as its InnerClasses attribute says, not as its name might.
    for (let outer = getKnownClassInfo(cls)?.declaredIn; outer; outer = getKnownClassInfo(cls)?.declaredIn) cls = outer;
    return cls;
  }
  for (let outer = enclosingClass(ctx, cls); outer; outer = enclosingClass(ctx, outer)) cls = outer;
  return cls;
}

/**
 * Why a member of `owner` with access `access` cannot be used at `site`, as
 * javac says it after the member's name, or none where it can (JLS 6.6). As javac takes
 * them, membership is part of it: a private member is one only of the class
 * that declares it (JLS 8.2), and a member with package access only of
 * the subclasses reached from it through classes of its package (JLS 8.4.8),
 * so `via` must be one. A protected instance member or
 * constructor is used from another package only in the body of a subclass S
 * of `owner`, through S or a subclass of it: `super(...)` and an anonymous
 * class are, `new C(...)` is not (JLS 6.6.2).
 */
function accessError(ctx: CompileContext, owner: string, access: number, isStatic: boolean, site: AccessSite): string | undefined {
  switch (access) {
    case 3:
      return undefined;
    case 0:
      return site.via === owner && outermostClass(ctx, site.from) === outermostClass(ctx, owner) ? undefined : inaccessible(owner, access);
    case 1:
      return packageOf(site.from) === packageOf(owner) && isInherited(owner, access, site.via, c => superClassOf(ctx, c))
        ? undefined : inaccessible(owner, access);
    default:
      for (let s: string | undefined = site.from; s; s = enclosingClass(ctx, s)) {
        if (protectedAccessibleIn(ctx, s, owner, isStatic, site.qualifier)) return undefined;
      }
      return inaccessible(owner, access);
  }
}

/** What javac reports of a member of `owner` with access `access`, private, package or protected, that may not be used where it is. */
function inaccessible(owner: string, access: number): string {
  const cls = simpleNameOf(owner);
  return access === 0 ? `has private access in ${cls}`
    : access === 1 ? `is not public in ${cls}; cannot be accessed from outside package`
    : `has protected access in ${cls}`;
}

/**
 * Whether code of class `cls` may use a protected member of `owner` through
 * `qualifier`, if any: from its package, or as a subclass, through itself
 * or a subclass of it for an instance member (JLS 6.6.2.1, JVMS 5.4.4).
 */
function protectedAccessibleIn(ctx: CompileContext, cls: string, owner: string, isStatic: boolean, qualifier: string | undefined): boolean {
  return packageOf(cls) === packageOf(owner)
    || isClassSupertype(ctx, owner, cls) && (isStatic || !qualifier || isClassSupertype(ctx, cls, qualifier));
}

/**
 * The methods (named `name`, if given) of the supertypes `supers` of a class
 * or interface of type `self`, as its members, in groups of override-
 * equivalent signatures (JLS 8.4.2), each joined through any of its methods;
 * overridden ones included, see `notOverridden`. Signatures with one erasure
 * need not be override-equivalent, nor override-equivalent ones have one
 * erasure: a type variable's erasure is its first bound's (JLS 4.6). A
 * private method or a static method of an interface is a member only of the
 * class that declares it, and a method with package access only of the
 * subclasses reached from it through classes of its package (JLS 8.4.8,
 * 9.4.1). Of Object's methods, an interface has
 * the public instance ones, as abstract methods of its own (JLS 9.2); see
 * `overridesFrom`.
 */
function inheritedMethods(ctx: CompileContext, self: ClassType, supers: string[], name?: string): Member[][] {
  const byName = new Map<string, Member[]>();
  const own = self.bounds || self.typeVar ? undefined : self.className;
  const isInterface = !isClassLike(ctx, self);
  for (const owner of new Set(supers.flatMap(s => ownerSearchOrder(ctx, s)))) {
    const as = memberTypeIn(ctx, owner, self);
    for (const m of declaredMethods(ctx, owner, name)) {
      if (m.name === "<init>" || m.name === "<clinit>") continue;
      if (isInterface && owner === "java/lang/Object" && (m.access !== 3 || m.isStatic)) continue;
      if (owner !== own && (m.isStatic && m.isInterface || !isMemberOf(ctx, owner, m.access, self))) continue;
      const key = `${m.name}/${m.paramTypes.length}`;
      byName.set(key, [...byName.get(key) ?? [], memberWith(m, as)]);
    }
  }
  return [...byName.values()].flatMap(ms => {
    const groups: Member[][] = [];
    for (const x of ms) {
      const joined = groups.filter(g => g.some(y => isSubsignature(ctx, x, y) || isSubsignature(ctx, y, x)));
      groups.push([...joined.flatMap(g => groups.splice(groups.indexOf(g), 1)[0]), x].sort((a, b) => ms.indexOf(a) - ms.indexOf(b)));
    }
    return groups;
  });
}

/**
 * Whether a member that class or interface `owner` declares with access
 * `access` is a member of type `self`, a subtype of `owner` (JLS 8.2, 9.2).
 * A class or interface has the members it inherits down to it (isInherited).
 * An intersection type, and a type variable as the intersection of its
 * bounds even when it has one, has the members of a notional class that
 * extends the intersection's class, implements its interfaces and is declared
 * in the package where the type is used (JLS 4.4, 4.9): not a private member,
 * and one with package access only in its package and as that class inherits
 * it. Every lookup of a member in a type asks this, for methods and fields.
 */
function isMemberOf(ctx: CompileContext, owner: string, access: number, self: ClassType): boolean {
  const superclassOf = (c: string) => superClassOf(ctx, c);
  if (!self.bounds && !self.typeVar) return isInherited(owner, access, self.className, superclassOf);
  if (access !== 1) return access !== 0;
  const cls = memberTypes(self).find(b => !isInterfaceType(ctx, b.className))?.className ?? "java/lang/Object";
  return packageOf(ctx.className) === packageOf(owner) && isInherited(owner, access, cls, superclassOf);
}

/** Whether a type is a class, as its members are inherited: a class, or an intersection whose first type is one (JLS 4.9). */
function isClassLike(ctx: CompileContext, self: ClassType): boolean {
  return !isInterfaceType(ctx, self.className);
}

/** Of the methods `g` of a type, those that no other overrides or hides from it: the ones it has (JLS 8.4.8, 9.4.1). */
function notOverridden(ctx: CompileContext, fromClass: boolean, g: Member[]): Member[] {
  return g.filter(x => !g.some(y => overridesFrom(ctx, fromClass, y, x)));
}

/**
 * Whether `sub` overrides or hides `sup` from a type, both its members (JLS
 * 8.4.8.1, 8.4.8.2, 9.4.1.1): `sub` has a subsignature of `sup`'s, `sup` is
 * neither private nor of another package without being public or protected,
 * and `sub` is declared in a subclass or subinterface of `sup`'s class or
 * interface, or, from a class, is a concrete method of a class and `sup` an
 * interface's. An interface's method overrides no class's but, from an
 * interface, the method an interface has for one of Object's (JLS 9.2).
 */
function overridesFrom(ctx: CompileContext, fromClass: boolean, sub: Member, sup: Member): boolean {
  const [s, p] = [sub.m, sup.m];
  if (s === p || s.owner === p.owner || !mayOverride(p.owner, p.access, s.owner) || !isSubsignature(ctx, sub, sup)) return false;
  if (s.isInterface && !p.isInterface) return !fromClass && p.owner === "java/lang/Object";
  if (isClassSupertype(ctx, p.owner, s.owner)) return true;
  return fromClass && p.isInterface && !s.isInterface && !s.isAbstract;
}

/** A default method: an interface's instance method with a body (JLS 9.4.3). */
const isDefault = (m: MethodOverload) => m.isInterface && !m.isAbstract && !m.isStatic && !m.isPrivate;

/** Whether `a` and `b` are the same type (JLS 4.3.4), as `sameType` takes it; identical types, primitive types and String need no classes to tell. */
function isSameType(ctx: CompileContext, a: Type, b: Type): boolean {
  return identicalTypes(a, b) || typeof a === "object" && typeof b === "object" && sameType(genericEnv(ctx), a, b);
}

/**
 * Whether `d`'s signature is a subsignature of `x`'s (JLS 8.4.2), both as
 * members of one type: the same, that is, as many type parameters with the
 * same bounds and the same parameter types once `x`'s type parameters are
 * renamed to `d`'s (JLS 8.4.4), or the erasure of `x`'s when `d` is not
 * generic.
 */
function isSubsignature(ctx: CompileContext, d: Member, x: Member): boolean {
  if (d.m.name !== x.m.name || d.params.length !== x.params.length) return false;
  const [dp, xp] = [d.typeParams, x.typeParams];
  const adapt = (t: Type) => adaptTypeParams(dp, xp, t);
  const boundsOf = (p: TypeParam) => p.bounds.length ? p.bounds : [OBJECT_TYPE];
  const same = (a: Type, b: Type) => isSameType(ctx, a, b);
  const sameBounds = (a: Type[], b: Type[]) => a.every(t => b.some(u => same(t, u))) && b.every(u => a.some(t => same(t, u)));
  if (dp.length === xp.length && dp.every((p, i) => sameBounds(boundsOf(p), boundsOf(xp[i]).map(adapt)))
    && d.params.every((t, i) => same(t, adapt(x.params[i])))) return true;
  return dp.length === 0 && d.params.every((t, i) => same(t, erasure(x.params[i])));
}

/**
 * `t`, a type in `y`'s signature, adapted to `x`'s type parameters (JLS
 * 8.4.4): `y`'s renamed to `x`'s when they are as many, erased when only `y`
 * is generic.
 */
function adaptTypeParams(xp: TypeParam[], yp: TypeParam[], t: Type): Type {
  if (yp.length === 0) return t;
  if (xp.length === yp.length) return substitute(t, new Map(yp.map((p, i) => [p, typeVariable(xp[i])])));
  return xp.length === 0 ? erasure(t) : t;
}

/**
 * Whether `d`'s return type may stand for `x`'s (JLS 8.4.5): the same
 * primitive type or void, or a subtype of it adapted to `d`'s type parameters.
 */
function returnSubstitutable(ctx: CompileContext, d: Member, x: Member): boolean {
  const [r1, r2] = [d.returnType, x.returnType];
  if (!isRefType(r1) || !isRefType(r2)) return r1 === r2;
  return isSubtypeOf(ctx, adaptTypeParams(d.typeParams, x.typeParams, r2), r1);
}

/**
 * The one method that methods `ms` with override-equivalent signatures stand
 * for (JLS 9.9, 15.12.2.5): one with a subsignature of all of theirs and a
 * return type the same as or a subtype of each of theirs, else one whose
 * return type is substitutable for each of theirs; it throws each type that
 * one of them throws and that each of them may throw, adapted to its type
 * parameters. None when no method has such a return type.
 */
function preferredMethod(ctx: CompileContext, ms: Member[]): Member | undefined {
  const candidates = ms.filter(x => ms.every(y => isSubsignature(ctx, x, y)));
  const sameOrSubtype = (x: Member, y: Member) => {
    const r = adaptTypeParams(x.typeParams, y.typeParams, y.returnType);
    return isSameType(ctx, x.returnType, r) || isRefType(x.returnType) && isSubtypeOf(ctx, r, x.returnType);
  };
  const m = candidates.find(x => ms.every(y => sameOrSubtype(x, y))) ?? candidates.find(x => ms.every(y => returnSubstitutable(ctx, x, y)));
  if (!m) return undefined;
  const clauses = ms.map(y => y.throwsTypes.map(t => adaptTypeParams(m.typeParams, y.typeParams, t) as ClassType));
  const throwsTypes = clauses.flat().filter((e, i, all) =>
    clauses.every(c => c.some(u => isSubtypeOf(ctx, u, e))) && all.findIndex(u => identicalTypes(u, e)) === i);
  return { ...m, throwsTypes };
}

/** That `d` may override or hide `x` (JLS 8.4.8.1–3). */
function checkOverride(ctx: CompileContext, d: Member, x: Member): void {
  const verb = x.m.isInterface && !d.m.isInterface ? "implement" : "override";
  const fail = (why: string): never => {
    throw new Error(`${methodName(d.m)} in ${simpleNameOf(d.m.owner)} cannot ${verb} ${methodName(x.m)} in ${simpleNameOf(x.m.owner)}; ${why}`);
  };
  if (d.m.isStatic !== x.m.isStatic) fail(d.m.isStatic ? "overriding method is static" : "overridden method is static");
  if (x.m.isFinal) fail("overridden method is final");
  if (d.m.access < x.m.access) fail(`attempting to assign weaker access privileges; was ${["private", "package", "protected", "public"][x.m.access]}`);
  if (!returnSubstitutable(ctx, d, x)) fail(`return type ${typeName(d.returnType)} is not compatible with ${typeName(x.returnType)}`);
  const unhandled = d.throwsTypes.find(t => isCheckedException(ctx, t.className) && !x.throwsTypes.some(u => isClassSupertype(ctx, u.className, t.className)));
  if (unhandled) fail(`overridden method does not throw ${typeName(unhandled)}`);
}

/**
 * Check the supertypes of `what`, a class (with `superclass`), an interface
 * or an intersection type, and the methods it declares and inherits (JLS
 * 8.1.4, 8.1.5, 9.1.3, 8.4.2, 8.4.8, 9.4.1): a class extends a class, the
 * other supertypes are distinct interfaces, a generic one is a supertype in
 * one parameterization; no two declared methods are override-equivalent, no
 * two methods have signatures of one erasure unless one overrides the other,
 * each method overrides as it may, the methods inherited with
 * override-equivalent signatures may be inherited together, and a `concrete`
 * class implements every abstract one.
 */
function checkInheritance(ctx: CompileContext, what: string, self: ClassType, superclass: ClassType | undefined, interfaces: ClassType[], declared: MethodOverload[], concrete: boolean): void {
  const fail = (message: string): never => { throw new Error(message); };
  if (superclass && isInterfaceType(ctx, superclass.className)) fail("no interface expected here");
  interfaces.forEach((t, i) => {
    if (!isInterfaceType(ctx, t.className)) fail("interface expected here");
    if (interfaces.slice(0, i).some(u => u.className === t.className)) fail("repeated interface");
  });
  const supers = superclass ? [superclass, ...interfaces] : interfaces;
  const views = new Map<string, ClassType>();
  for (const s of supers) {
    for (const c of ownerSearchOrder(ctx, s.className)) {
      const view = genericClassOf(ctx, c)?.typeParams.length ? asSuper(genericEnv(ctx), s, c) : undefined;
      if (!view) continue;
      const seen = views.get(c);
      if (seen && !isSameType(ctx, seen, view)) fail(`${simpleNameOf(c)} cannot be inherited with different arguments`);
      views.set(c, view);
    }
  }

  const fromClass = superclass !== undefined || isClassLike(ctx, self);
  // An interface has members for Object's public methods (JLS 9.2).
  const all = inheritedMethods(ctx, self, [...supers.map(s => s.className), ...fromClass ? [] : ["java/lang/Object"]]);
  const asMember = (d: MethodOverload): Member => memberWith(d, t => t);
  const own = declared.filter(d => d.name !== "<init>" && d.name !== "<clinit>").map(asMember);
  const notAbstract = (m: MethodOverload) => `${what} is not abstract and does not override abstract method ${methodName(m)} in ${simpleNameOf(m.owner)}`;
  // No two declared methods are override-equivalent, nor have signatures of one erasure (JLS 8.4.2, 8.4.8.3).
  declared.forEach((d, i) => {
    for (const e of declared.slice(0, i)) {
      if (e.name !== d.name || e.paramTypes.length !== d.paramTypes.length) continue;
      const [x, y] = [asMember(d), asMember(e)];
      if (isSubsignature(ctx, x, y) && isSubsignature(ctx, y, x)) fail(`${d.name === "<init>" ? "constructor" : "method"} ${methodName(d)} is already defined in ${what}`);
      if (isSubsignature(ctx, x, y) || isSubsignature(ctx, y, x) || sameErasure(d.paramTypes, e.paramTypes)) fail(`name clash: ${methodName(e)} and ${methodName(d)} have the same erasure`);
    }
  });

  // A member method and a method of the type or a supertype that it does not override have signatures of
  // different erasures, each as declared or as declared by a method it overrides (JLS 8.4.8.3).
  const byName = new Map<string, Member[]>();
  for (const x of [...own, ...all.flat()]) byName.set(x.m.name, [...byName.get(x.m.name) ?? [], x]);
  for (const methods of byName.values()) {
    if (methods.length < 2) continue;
    const erasures = new Map(methods.map(x => [x, methods
      .filter(y => y === x || overridesFrom(ctx, fromClass, x, y))
      .map(y => signatureKey(y.m.name, y.m.paramTypes.map(erasure)))]));
    for (const x of methods.filter(x => !methods.some(y => overridesFrom(ctx, fromClass, y, x)))) {
      for (const y of methods) {
        if (y === x || isSubsignature(ctx, x, y) || own.includes(x) && own.includes(y)) continue;
        if (y.m.isPrivate && y.m.owner !== self.className) continue;
        if (!erasures.get(x)!.some(e => erasures.get(y)!.includes(e))) continue;
        const where = (z: Member) => `${methodName(z.m)} in ${simpleNameOf(z.m.owner)}`;
        fail(`name clash: ${where(x)} and ${where(y)} have the same erasure, yet neither overrides the other`);
      }
    }
  }

  for (const g of all) {
    // The overriding this declaration brings about is checked here (JLS 8.4.8.3): each method a declared method
    // overrides or hides, else each the type's inherited class method overrides from it that its own class did
    // not already override, its interfaces' methods.
    const overriders = own.filter(d => g.some(x => overridesFrom(ctx, fromClass, d, x)));
    for (const d of overriders) for (const x of g) if (overridesFrom(ctx, fromClass, d, x)) checkOverride(ctx, d, x);
    if (overriders.length > 0) continue;
    const inherited = notOverridden(ctx, fromClass, g);
    for (const c of inherited) {
      for (const x of g) if (overridesFrom(ctx, fromClass, c, x) && !isClassSupertype(ctx, x.m.owner, c.m.owner)) checkOverride(ctx, c, x);
    }
    if (inherited.length === 1) {
      if (concrete && inherited[0].m.isAbstract) fail(notAbstract(inherited[0].m));
      continue;
    }
    // Override-equivalent methods inherited together (JLS 8.4.8.4, 9.4.1.3).
    const [a, b] = inherited;
    const incompatible = `types ${simpleNameOf(a.m.owner)} and ${simpleNameOf(b.m.owner)} are incompatible; `;
    const concreteOne = inherited.find(x => !x.m.isAbstract && !isDefault(x.m));
    if (concreteOne) fail(`methods ${methodName(a.m)} from ${simpleNameOf(a.m.owner)} and ${methodName(b.m)} from ${simpleNameOf(b.m.owner)} are inherited with the same signature`);
    const defaults = inherited.filter(x => isDefault(x.m));
    if (defaults.length > 0 && !inherited.some(x => !x.m.isInterface && x.m.isAbstract)) {
      fail(`${incompatible}${what} inherits ${defaults.length > 1 ? "unrelated defaults" : "abstract and default"} for ${methodName(defaults[0].m)}`);
    }
    if (!inherited.some(x => inherited.every(y => returnSubstitutable(ctx, x, y)))) {
      fail(`${incompatible}both define ${methodName(a.m)}, but with unrelated return types`);
    }
    if (concrete) fail(notAbstract(inherited.find(x => x.m.isAbstract)!.m));
  }
  for (const d of own) {
    if (d.m.isAbstract && concrete) fail(notAbstract(d.m));
    if (isDefault(d.m) && OBJECT_PUBLIC_INSTANCE_METHODS.has(signatureKey(d.m.name, d.params))) {
      fail(`default method ${d.m.name} in ${what} overrides a member of java.lang.Object`);
    }
  }
}

/**
 * Check the bounds of a type variable or the types of an intersection cast
 * (JLS 4.4, 4.9, 15.16): a type variable alone, or a class or interface
 * followed by interfaces, as the supertypes of a notional class or interface.
 */
function checkBounds(ctx: CompileContext, bounds: ClassType[]): void {
  if (bounds.length < 2) return;
  if (bounds[0].typeVar) throw new Error("a type variable may not be followed by other bounds");
  const [first, ...rest] = bounds;
  const isClass = !isInterfaceType(ctx, first.className);
  checkInheritance(ctx, "INT#1", { className: first.className, bounds }, isClass ? first : undefined, isClass ? rest : bounds, [], false);
}

/** Check a class or interface declaration's supertypes, methods and type parameters' bounds. */
function checkDeclaration(ctx: CompileContext, decl: ClassDecl): void {
  const g = genericClassOf(ctx, decl.name)!;
  const isInterface = decl.kind === "interface" || decl.kind === "annotation";
  // An enum whose constants all have class bodies is abstract (JLS 8.9).
  const constants = decl.fields.filter(f => f.isEnumConstant);
  const bodies = constants.length > 0 && constants.every(f => f.initializer?.kind === "newExpr" && f.initializer.body);
  const concrete = !isInterface && !decl.isAbstract && !(decl.kind === "enum" && bodies);
  const what = decl.simpleName || decl.name.replace(/^.*\//, "").replace(/\$/g, ".");
  if (!isInterface && isFinalClass(ctx, decl.superClass)) throw new Error(`cannot inherit from final ${simpleNameOf(decl.superClass)}`);
  // A direct supertype is named once, and with type arguments that are types (JLS 8.1.4, 8.1.5, 9.1.3).
  const supers = [...isInterface || !g.superType ? [] : [g.superType], ...g.interfaces];
  for (const s of supers) {
    if (s.typeVar) throw new Error(`unexpected type: required class, found type parameter ${s.typeVar.name}`);
    if (s.typeArgs?.some(isWildcard)) throw new Error("unexpected type: required class or interface without bounds, found ?");
  }
  const repeated = g.interfaces.find((s, i) => g.interfaces.findIndex(t => t.className === s.className) !== i);
  if (repeated) throw new Error(`repeated interface ${simpleNameOf(repeated.className)}`);
  checkInheritance(ctx, what, thisTypeOf(ctx, decl.name), isInterface ? undefined : g.superType, g.interfaces, declaredMethods(ctx, decl.name), concrete);
  for (const p of [...decl.typeParams ?? [], ...decl.methods.flatMap(m => m.typeParams ?? [])]) {
    checkBounds(ctx, p.bounds.map(classTypeOf).filter((b): b is ClassType => b !== undefined));
  }
  for (const t of writtenTypesOf.get(decl) ?? []) {
    if (t.bounds) checkBounds(ctx, t.bounds);
    else checkTypeArguments(ctx, t);
  }
  // A sealed class's permitted subclasses are named once and extend it directly (JLS 8.1.6, 9.1.4).
  const permits = decl.isSealed ? decl.permittedSubclasses ?? [] : [];
  const twice = permits.find((p, i) => permits.indexOf(p) !== i);
  if (twice) throw new Error(`invalid permits clause: repeated class ${simpleNameOf(twice)}`);
  for (const p of permits) {
    const sub = genericClassOf(ctx, p);
    if (sub && sub.superType?.className !== decl.name && !sub.interfaces.some(i => i.className === decl.name)) {
      throw new Error(`invalid permits clause: subclass ${simpleNameOf(p)} must extend sealed class`);
    }
  }
  // A class or interface extends a sealed one that permits it, and is then final, sealed or non-sealed (JLS 8.1.1.2, 8.1.4, 9.1.1.4).
  const sealed = [decl.superClass, ...decl.interfaces ?? []].filter(s => s && isSealedType(ctx, s));
  for (const s of sealed) {
    if (!typeInfo(ctx, s)!.permits!.includes(decl.name) || decl.isLocal) throw new Error(`${what} is not allowed to extend sealed class: ${simpleNameOf(s)}`);
    if (!isFinalDecl(decl) && !decl.isSealed && !decl.isNonSealed) throw new Error("sealed, non-sealed or final modifiers expected");
  }
  if (decl.isNonSealed && sealed.length === 0) throw new Error("non-sealed modifier not allowed here");
}

/**
 * A parameterized type is well-formed (JLS 4.5): its class is generic, with a
 * type argument for each type parameter, and its capture has an upper bound
 * for each capture variable, which is a subtype of the bounds of its type
 * parameter. As javac checks it (`Check.firstIncompatibleTypeArg`), each type
 * argument is first checked against its parameter's bounds with the type
 * arguments as written in place of the type parameters (`withinBound`), and
 * then the capture is checked to exist (`illFormedArgument`), whose
 * variables' bounds are glbs of the written and the declared bounds. The
 * first argument that fails either is reported. A class whose type
 * parameters are not known is not checked.
 *
 * javac's substitution leaves a written wildcard where its type parameter
 * stands, and reads it there by where it stands: within `? super` as its
 * lower bound, none for `? extends` and `?` (`wildLowerBound`), so that
 * `List<? super X>` with `?` for X contains what `List<?>` does, though a
 * cast finds it distinct from `List<Integer>` (see `Wildcard.substituted`);
 * within `? extends` and as a bound to cast to as its upper bound, which for
 * `?` and `? super` is its capture variable's (`wildUpperBound`).
 */
function checkTypeArguments(ctx: CompileContext, t: ClassType): void {
  const info = ctx.classDecls.has(t.className) ? undefined : getKnownClassInfo(t.className);
  const g = genericClassOf(ctx, t.className);
  if (!g || info?.signature && !knownClassGeneric(info)) return;
  const params = g.typeParams;
  const args = t.typeArgs ?? [];
  if (params.length === 0 && args.length > 0) throw new Error(`type ${simpleNameOf(t.className)} does not take parameters`);
  if (args.length !== params.length) throw new Error(`wrong number of type arguments; required ${params.length}`);
  // A type argument is a reference type or a wildcard (JLS 4.5.1).
  const primitive = args.find(a => !isWildcard(a) && !isRefType(a));
  if (primitive) throw new Error(`unexpected type: required reference, found ${typeName(primitive as Type)}`);
  const env = genericEnv(ctx);
  let captured: ClassType | undefined;
  const upper = (a: TypeArg): Type => {
    if (!isWildcard(a)) return a;
    if (a.wildcard === "extends") return a.bound!;
    captured ??= classTypeOf(capture(env, t));
    const v = classTypeOf(captured?.typeArgs?.[args.indexOf(a)] as Type)?.typeVar;
    return v ? boundOf(v) : { className: "java/lang/Object" };
  };
  const written = (b: Type): TypeArg => {
    const c = classTypeOf(b);
    const i = c?.typeVar ? params.indexOf(c.typeVar) : -1;
    if (i >= 0) return args[i];
    if (isArrayType(b)) return { array: upper(written(b.array)) };
    if (!c?.typeArgs) return b;
    return { ...c, typeArgs: c.typeArgs.map(a => {
      if (!isWildcard(a)) return written(a);
      if (!a.bound) return a;
      const w = written(a.bound);
      if (!isWildcard(w)) return wildcardOf(a.wildcard, w);
      if (a.wildcard === "super") return w.wildcard === "super" ? { ...w, substituted: true } : { wildcard: "any", substituted: true };
      return wildcardOf("extends", upper(w));
    }) };
  };
  // The type parameters of the classes it is declared in are its outer type's type arguments (JLS 4.5, 8.1.3).
  const outer = outerBindings(env, t, t.className);
  let bad = params.findIndex((p, i) => !p.bounds.every(b => {
    const bound = written(substitute(b, outer));
    return withinBound(ctx, args[i], bound, upper(bound));
  }));
  if (bad < 0) bad = illFormedArgument(env, t) ?? -1;
  if (bad < 0) return;
  const arg = args[bad];
  const text = isWildcard(arg) ? `? ${arg.wildcard}${arg.bound ? ` ${typeName(arg.bound)}` : ""}` : typeName(arg);
  throw new Error(`type argument ${text} is not within bounds of type-variable ${params[bad].name}`);
}

/**
 * Whether type argument `a` is within `bound`, a bound of its type parameter
 * with the written type arguments in place of the type parameters, which
 * may make it a wildcard, `upper` its upper bound (javac's
 * `Check.checkExtends`): a type is a subtype of it; `? extends U` may be cast
 * to its upper bound; `? super L` is not proven to be no subtype of it
 * (`notSoftSubtype`).
 */
function withinBound(ctx: CompileContext, a: TypeArg, bound: TypeArg, upper: Type): boolean {
  if (!isWildcard(a)) return isSubtypeOfArg(ctx, bound, a);
  if (a.wildcard === "any") return true;
  if (a.wildcard === "extends") return isCastable(ctx, a.bound!, upper);
  return !notSoftSubtype(ctx, a.bound!, bound);
}

/** `sub` is a subtype of `sup`, which may be a wildcard: then of its lower bound, the one type known to be below it. */
function isSubtypeOfArg(ctx: CompileContext, sup: TypeArg, sub: Type): boolean {
  if (!isWildcard(sup)) return isSubtypeOf(ctx, sup, sub);
  return sup.wildcard === "super" && isSubtypeOf(ctx, sup.bound!, sub);
}

/**
 * Whether no type that `t` may stand for can be a subtype of `s` (javac's
 * `Types.notSoftSubtype`): a type variable may stand for a type below its
 * bound, so it is one only where its bound cannot be cast to `s`; a type is
 * one where it is no subtype of `s`. A type variable `s` stands as its
 * upper bound with wildcards for the type variables that names (`relaxBound`).
 */
function notSoftSubtype(ctx: CompileContext, t: Type, s: TypeArg): boolean {
  const relaxed = (u: TypeArg): TypeArg => {
    if (isWildcard(u) || !classTypeOf(u)?.typeVar) return u;
    let b: Type = u;
    for (let c = classTypeOf(b); c?.typeVar; c = classTypeOf(b)) b = boundOf(c.typeVar);
    return upward(genericEnv(ctx), b, () => true);
  };
  const v = classTypeOf(t)?.typeVar;
  if (v) return !isCastable(ctx, upperBound(relaxed(s)), boundOf(v));
  return !isSubtypeOfArg(ctx, relaxed(s), t);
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

/**
 * The checked exceptions the body of `lambda` can throw, its parameters
 * having the types `params` and what it returns the type `result`, if
 * known; none if it cannot be typed yet.
 */
function lambdaThrown(ctx: CompileContext, lambda: Expr & { kind: "lambda" }, params: Type[], result: Type | undefined): string[] {
  try {
    // An expression body is the value the lambda returns, as it is compiled.
    const body: Node[] = lambda.bodyExpr ? [result && result !== "void" ? { kind: "return", value: lambda.bodyExpr } : lambda.bodyExpr] : lambda.bodyStmts ?? [];
    return [...thrownBy(lambdaBodyContext(ctx, lambda, params), body, { result })];
  } catch {
    return [];
  }
}

/** The context in which the body of `lambda` is typed, its parameters having the types `params`. */
function lambdaBodyContext(ctx: CompileContext, lambda: Expr & { kind: "lambda" }, params: Type[]): CompileContext {
  lambda.params.forEach((p, i) => { if (!p.type) setInferredLocalType(symOf.get(p)!, params[i] ?? OBJECT_TYPE); });
  return ctx;
}

function lambdaBodyType(ctx: CompileContext, lambda: Expr & { kind: "lambda" }, params: Type[]): Type | undefined {
  const lctx = lambdaBodyContext(ctx, lambda, params);
  if (lambda.bodyExpr) return inferType(lctx, lambda.bodyExpr);
  return blockResultType(lctx, lambda.bodyStmts ?? []);
}

/** The type of the value the first return statement of a lambda body returns, "void" for none. */
function blockResultType(ctx: CompileContext, stmts: Stmt[]): Type | undefined {
  let type: Type | undefined;
  for (const s of stmts) forEachNode(s, n => {
    if (type !== undefined) return false;
    if (n.kind === "return") type = n.value ? inferType(ctx, n.value) : "void";
    return n.kind !== "lambda";
  });
  return type;
}

/** The result type of method reference `ref` for a function type with `params` (JLS 15.13.2). */
function methodRefResultType(ctx: CompileContext, ref: Expr & { kind: "methodRef" }, params: Type[]): Type | undefined {
  const decl = methodRefCandidate(ctx, ref, params);
  return decl && invocationOf(ctx, decl).resultType;
}

/**
 * What the compile-time declaration of method reference `ref` throws for a
 * function type with `params` and return type `result` (JLS 11.2.3,
 * 15.13.2): its invocation type's throws clause, `result` its target.
 */
function thrownByMethodRef(ctx: CompileContext, ref: Expr & { kind: "methodRef" }, params: Type[], result: Type | undefined): ClassType[] {
  const decl = methodRefCandidate(ctx, ref, params);
  return decl ? invocationOf(ctx, decl, result === "void" ? undefined : result).throwsTypes : [];
}

/**
 * What method reference `ref` searches (JLS 15.13.1), by its form: `T::new`
 * a constructor of class T, or creates an array of type T; `T::m` type T,
 * for a static method or an instance method of the first parameter;
 * `super::m`, `T.super::m` and `I.super::m` the type `super` stands for
 * (superOf), for an instance method of `this` or `T.this`; `e::m` the type
 * of e, for an instance method of its value. Typing, inference, overload
 * resolution and code generation all read a method reference through this.
 */
type MethodRefSearch = { form: "new" | "type" | "super" | "expr"; type: Type };

function methodRefSearch(ctx: CompileContext, ref: Expr & { kind: "methodRef" }): MethodRefSearch {
  const target = ref.target;
  const named = staticClassRefOf(ctx, target);
  const typeName: Type | undefined = target.kind === "typeRef" ? target.type : typeVarNameOf.get(target) ?? (named !== undefined ? { className: named } : undefined);
  if (ref.isConstructor) {
    if (!typeName) throw new Error("Constructor method reference target must be a class name");
    return { form: "new", type: typeName };
  }
  if (typeName) return { form: "type", type: typeName };
  if (target.kind === "super") return { form: "super", type: superOf(ctx, target.qualifier, true).superType };
  return { form: "expr", type: inferType(ctx, target) };
}

/** The member methods named `name` of type `t` (JLS 8.4.8, 9.4.1): of a type variable or intersection, those of its notional class (JLS 4.4, 4.9). */
function memberMethodsOfType(ctx: CompileContext, t: ClassType, name: string): readonly MethodOverload[] {
  if (!t.bounds && !t.typeVar) return memberMethods(ctx, t.className, name);
  const types = memberTypes(t);
  return methodsOfType(ctx, { className: t.className, bounds: types }, types.map(b => b.className), name);
}

/** The notional method `ArrayType::new` stands for, which takes an int and creates an array of `type` (JLS 15.13.1). */
function arrayCreation(ctx: CompileContext, type: Type): MethodOverload {
  return {
    owner: classRefOf(ctx, type), name: "<init>", paramTypes: ["int"], returnType: type,
    isStatic: true, isPrivate: false, access: 3, isAbstract: false, isInterface: false, isVarargs: false,
  };
}

/**
 * The compile-time declaration of method reference `ref` for a function type
 * with `params` (JLS 15.13.1), in what it searches (methodRefSearch): a
 * constructor of the class, a static method of the type or else an instance
 * method of the first parameter, or an instance method of the type of
 * `super` or of the target expression.
 */
function methodRefCandidate(ctx: CompileContext, ref: Expr & { kind: "methodRef" }, params: Type[]): ResolvedMethodCandidate | undefined {
  const { form, type } = methodRefSearch(ctx, ref);
  if (form === "new" && isArrayType(type)) {
    return params.length === 1 && isInvocationCompatible(ctx, "int", { type: params[0] }, true) ? arrayCreation(ctx, type) : undefined;
  }
  const ct = classTypeOf(type);
  if (!ct) return undefined;
  if (form === "new") {
    // A raw generic class is created as with a diamond (JLS 15.13.1).
    const created = ct.typeArgs || !genericClassOf(ctx, ct.className)?.typeParams.length ? ct : { ...ct, typeArgs: [] };
    return resolveMethodCandidateByTypes(ctx, ct.className, "<init>", typedArgs(params), false, created);
  }
  if (form === "type") {
    const asStatic = resolveMethodCandidateByTypes(ctx, ct.className, ref.method, typedArgs(params), true, undefined, ref.typeArgs);
    if (asStatic) return asStatic;
    const [receiver, ...rest] = params;
    return resolveMethodCandidateByTypes(ctx, ct.className, ref.method, typedArgs(rest), false, receiver, ref.typeArgs);
  }
  return resolveMethodCandidateByTypes(ctx, ct.className, ref.method, typedArgs(params), false, type, ref.typeArgs, form === "super" ? { unqualified: true } : {});
}

const OBJECT_TYPE: ClassType = { className: "java/lang/Object" };

/** The class a checkcast, instanceof or anewarray names for `t`: a class, or an array's descriptor (JVMS 4.4.1). */
function classRefOf(ctx: CompileContext, t: Type): string {
  if (typeof t === "object" && "typeVar" in t && t.typeVar) t = erasure(t);
  if (t === "String") return "java/lang/String";
  if (typeof t === "object" && "array" in t) return resolvedDescriptor(ctx, t);
  if (typeof t === "object" && "className" in t) return t.className;
  return "java/lang/Object";
}

function resolvedDescriptor(ctx: CompileContext, t: Type): string {
  if (typeof t === "object" && "typeVar" in t && t.typeVar) t = erasure(t);
  if (typeof t === "object" && "array" in t) return `[${resolvedDescriptor(ctx, t.array)}`;
  if (typeof t === "object" && "className" in t) return `L${t.className};`;
  return typeToDescriptor(t);
}

function emitCheckcast(ctx: CompileContext, emitter: BytecodeEmitter, t: Type): void {
  emitter.emit(0xc0); // checkcast
  emitter.emitU16(ctx.cp.addClass(classRefOf(ctx, t)));
}

/**
 * A member declared with type `declared` is used as `actual`: after erasure
 * the value is cast to `actual`'s erasure unless `declared`'s is already a
 * subtype of it (JLS 4.6), as javac casts it.
 */
function emitGenericCast(ctx: CompileContext, emitter: BytecodeEmitter, declared: Type, actual: Type): void {
  if (!isRefType(actual) || !isRefType(declared) || isSubtypeOf(ctx, erasure(actual), erasure(declared))) return;
  emitCheckcast(ctx, emitter, actual);
}

interface ResolvedMethodCandidate {
  owner: string;
  paramTypes: Type[];
  returnType: Type;
  isStatic: boolean;
  isInterface: boolean;
  /** Private, package, protected or public, from 0 to 3 (JLS 6.6); public where absent. */
  access?: number;
  /** The call is a variable-arity invocation: trailing arguments fill the last array parameter. */
  varargs?: boolean;
  /** The declaration, when the method is declared in the source being compiled. */
  decl?: MethodDecl;
  /** A signature polymorphic method (JVMS 2.9.3): its descriptor returns what the context of the call needs. */
  isSignaturePolymorphic?: boolean;
  /** The inference that showed the method applicable (JLS 18.5.1), from which the invocation type follows with a target type. */
  inference?: Inference;
  /** The invocation type of a method chosen without inference: a signature polymorphic one, or an array's `clone`. */
  invocation?: InvocationType;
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
  /** Private, package, protected or public, from 0 to 3 (JLS 6.6). */
  access: number;
  isFinal?: boolean;
  isAbstract: boolean;
  isInterface: boolean;
  isVarargs: boolean;
  isSignaturePolymorphic?: boolean;
  decl?: MethodDecl;
  /** The throws clause, which may name type variables (JLS 8.4.6). */
  throwsTypes?: ClassType[];
}

/**
 * What a class or interface has, worked out once for each in a unit: its
 * supertypes, and its member methods by name. Both follow from its
 * declaration and its supertypes', which after binding change only where
 * the unit's classes do (classesChanged).
 */
interface ClassMembers {
  supertypes: string[];
  methods: Map<string, MethodOverload[]>;
}

const unitMembers = new WeakMap<ReadonlyMap<string, ClassDecl>, Map<string, ClassMembers>>();

function membersOf(ctx: CompileContext, cls: string): ClassMembers {
  let known = unitMembers.get(ctx.classDecls);
  if (!known) unitMembers.set(ctx.classDecls, known = new Map());
  let members = known.get(cls);
  if (!members) known.set(cls, members = { supertypes: supertypesOf(ctx, cls), methods: new Map() });
  return members;
}

/**
 * The unit's classes have changed, which after binding they do in two ways:
 * a qualified creation binds the body of its anonymous class, and a
 * diamond gives an anonymous class its supertype (JLS 15.9.5).
 */
function classesChanged(ctx: CompileContext): void {
  unitMembers.delete(ctx.classDecls);
}

/** `startOwner` and its superclasses, then its superinterfaces breadth first, then Object: the order members are looked up in. */
function ownerSearchOrder(ctx: CompileContext, startOwner: string): readonly string[] {
  return membersOf(ctx, startOwner).supertypes;
}

function supertypesOf(ctx: CompileContext, startOwner: string): string[] {
  const classChain: string[] = [];
  const seenClass = new Set<string>();
  let cur: string | undefined = startOwner;
  while (cur && !seenClass.has(cur)) {
    seenClass.add(cur);
    classChain.push(cur);
    const decl = ctx.classDecls.get(cur);
    if (decl) cur = decl.superClass ? decl.superClass : undefined;
    else cur = superClassOf(ctx, cur);
  }

  const interfaces: string[] = [];
  const seenIface = new Set<string>();
  const queue: string[] = [];
  for (const owner of classChain) {
    const decl = ctx.classDecls.get(owner);
    if (decl) {
      for (const itf of decl.interfaces ?? []) queue.push(itf);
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
      for (const parent of decl.interfaces ?? []) queue.push(parent);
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

/** Whether `cls` is a final class (JLS 8.1.1.2): declared final, a record, or an enum none of whose constants has a class body (JLS 8.9). */
function isFinalClass(ctx: CompileContext, cls: string): boolean {
  return !!typeInfo(ctx, cls)?.isFinal;
}

function isFinalDecl(decl: ClassDecl): boolean {
  return !!decl.isFinal || decl.kind === "record" || !!decl.isImplicit
    || decl.kind === "enum" && !decl.fields.some(f => f.isEnumConstant && f.initializer?.kind === "newExpr" && f.initializer.body);
}

/** Whether `cls` is an interface, from the source being compiled or loaded class files. */
function isInterfaceType(ctx: CompileContext, cls: string): boolean {
  return !!typeInfo(ctx, cls)?.isInterface;
}

function isSealedType(ctx: CompileContext, cls: string): boolean {
  return !!typeInfo(ctx, cls)?.permits;
}

/** What a class or interface declares of itself, alike from the source and from its class file. */
interface TypeInfo {
  isInterface: boolean;
  /** An interface, or a class declared abstract (JLS 8.1.1.1, 9.1.1.1). */
  isAbstract: boolean;
  isFinal: boolean;
  /** A sealed class's or interface's permitted direct subclasses (JLS 8.1.6, 9.1.4). */
  permits?: string[];
}

function typeInfo(ctx: CompileContext, cls: string): TypeInfo | undefined {
  const decl = ctx.classDecls.get(cls);
  if (decl) {
    const isInterface = decl.kind === "interface" || decl.kind === "annotation";
    return { isInterface, isAbstract: isInterface || !!decl.isAbstract, isFinal: isFinalDecl(decl), ...decl.isSealed ? { permits: decl.permittedSubclasses ?? [] } : {} };
  }
  const info = getKnownClassInfo(cls);
  if (!info) return undefined;
  return { isInterface: info.isInterface, isAbstract: info.isInterface || !!info.isAbstract, isFinal: !!info.isFinal, ...info.permittedSubclasses ? { permits: info.permittedSubclasses } : {} };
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
 * `self` is the class whose `super` a call goes through; see emitMemberInsn.
 */
function emitInvoke(
  ctx: CompileContext,
  emitter: BytecodeEmitter,
  kind: InvokeKind,
  owner: string,
  method: string,
  target: ResolvedMethodCandidate,
  inv: InvocationType,
  args: Expr[],
  self?: string,
): void {
  compileCallArgs(ctx, emitter, args, target.paramTypes, target.varargs, inv.paramTypes);
  const desc = "(" + target.paramTypes.map(typeToDescriptor).join("") + ")" + typeToDescriptor(target.returnType);
  const isInterface = ctx.classDecls.has(owner) || getKnownClassInfo(owner)
    ? isInterfaceType(ctx, owner)
    : target.isInterface;
  const op = kind === "static" ? 0xb8 : kind === "special" ? 0xb7 : isInterface ? 0xb9 : 0xb6;
  emitMemberInsn(ctx, emitter, op, { cls: owner, name: method, desc, isInterface }, target.owner, target.access ?? 3, self);
}

/** A symbolic reference to a field or method (JVMS 4.4.2): its class, name and descriptor. */
interface MemberRef {
  cls: string;
  name: string;
  desc: string;
  isInterface?: boolean;
}

/**
 * A static method a class declares that performs field or method instruction
 * `op` on `ref` for a class nested in it, on an object of class `self` where
 * the instruction goes through `self`'s `super`; see emitMemberInsn.
 */
interface Accessor {
  name: string;
  op: number;
  ref: MemberRef;
  self?: string;
}

const isStaticInsn = (op: number) => op === 0xb2 || op === 0xb3 || op === 0xb8;
const isFieldInsn = (op: number) => op >= 0xb2 && op <= 0xb5;

/**
 * Emit field or method instruction `op` on `ref`, a member that class
 * `owner` declares with access `access`. Three classes are apart here: the
 * one that declares the member, the one `ref` names it by (JLS 13.1), and
 * the class of the object an instance instruction takes, which for an
 * access through `super` or `T.super` is `self`, this class or T, and is
 * otherwise `ref`'s. The JVM may then ask for the instruction to be in
 * another class than this one, an enclosing class it is accessible in:
 * a protected member of another package is accessible in an inner class
 * of a subclass (JLS 6.6.2.1), but to the JVM only in a subclass, through
 * an object of that subclass (JVMS 5.4.4); and `T.super.m()` invokes
 * `m` nonvirtually on T's object, which only T may do (JVMS 6.5
 * invokespecial). The innermost class that may then declares a static
 * accessor that performs the instruction, taking what it takes and leaving
 * what it leaves, and this class invokes that, as javac's access$NNN
 * methods do.
 */
function emitMemberInsn(ctx: CompileContext, emitter: BytecodeEmitter, op: number, ref: MemberRef, owner: string, access: number, self?: string): void {
  const accessibleIn = (cls: string) => protectedAccessibleIn(ctx, cls, owner, isStaticInsn(op), self ?? ref.cls);
  let host: string | undefined;
  if (op === 0xb7 && self && self !== ctx.className) host = self;
  else if (access === 2 && op !== 0xb7 && !accessibleIn(ctx.className)) {
    for (let cls = enclosingClass(ctx, ctx.className); cls && !host; cls = enclosingClass(ctx, cls)) if (accessibleIn(cls)) host = cls;
  }
  if (host) {
    const accessors = ctx.accessors.get(host) ?? [];
    ctx.accessors.set(host, accessors);
    let accessor = accessors.find(a => a.op === op && a.self === self && a.ref.cls === ref.cls && a.ref.name === ref.name && a.ref.desc === ref.desc);
    if (!accessor) {
      const declared = ctx.classDecls.get(host)?.methods.map(m => m.name) ?? [];
      const name = syntheticName(n => `access$${String(n).padStart(3, "0")}`, accessors.length, n => declared.includes(n) || accessors.some(a => a.name === n));
      accessors.push(accessor = { name, op, ref, ...(self ? { self } : {}) });
    }
    emitter.emitInvoke(0xb8, ctx.cp.addMethodref(host, accessor.name, accessorDescriptor(accessor)));
    return;
  }
  const index = isFieldInsn(op) ? ctx.cp.addFieldref(ref.cls, ref.name, ref.desc)
    : ref.isInterface ? ctx.cp.addInterfaceMethodref(ref.cls, ref.name, ref.desc) : ctx.cp.addMethodref(ref.cls, ref.name, ref.desc);
  if (isFieldInsn(op)) { emitter.emit(op); emitter.emitU16(index); } else emitter.emitInvoke(op, index);
}

const syntheticFieldNames = new WeakMap<ClassDecl, Map<string, string>>();

/**
 * The name of the field class `decl` keeps `base` in: `this$0` for its
 * enclosing instance, `val$x` for captured variable x, with `$` appended
 * while the class declares a field so named or has given the name to another,
 * as javac names them. Another class reads the field by this name too.
 */
function syntheticFieldName(decl: ClassDecl, base: string): string {
  let names = syntheticFieldNames.get(decl);
  if (!names) syntheticFieldNames.set(decl, names = new Map());
  let name = names.get(base);
  if (name === undefined) {
    const given = new Set(names.values());
    name = syntheticName(n => base + "$".repeat(n), 0, x => given.has(x) || decl.fields.some(f => f.name === x));
    names.set(base, name);
  }
  return name;
}

/** The descriptor of `accessor`: what its instruction takes, the object first for an instance member, and what it leaves. */
function accessorDescriptor({ op, ref, self }: Accessor): string {
  const object = isStaticInsn(op) ? "" : `L${self ?? ref.cls};`;
  if (op === 0xb2 || op === 0xb4) return `(${object})${ref.desc}`;
  if (op === 0xb3 || op === 0xb5) return `(${object}${ref.desc})V`;
  return `(${object}${ref.desc.slice(1)}`;
}

/** The code of `accessor`: load its parameters, perform its instruction and return what that leaves. */
function accessorCode(ctx: CompileContext, accessor: Accessor, descriptor: string): CompiledCode {
  const emitter = new BytecodeEmitter(ctx.cp);
  const [params, result] = descriptor.slice(1).split(")");
  let slot = 0;
  for (const param of params.match(/\[*(?:L[^;]+;|[BCDFIJSZ])/g) ?? []) {
    const type = descriptorToType(param);
    emitLoadLocalByType(emitter, slot, type);
    slot += slotSize(type);
  }
  emitMemberInsn(ctx, emitter, accessor.op, accessor.ref, accessor.ref.cls, 3);
  emitter.emitReturn(descriptorToType(result));
  return { code: emitter.code, exceptionTable: [] };
}

function isCheckedException(ctx: CompileContext, cls: string): boolean {
  return !isClassSupertype(ctx, "java/lang/RuntimeException", cls) && !isClassSupertype(ctx, "java/lang/Error", cls);
}

/** The exceptions a rethrown catch parameter can throw: those of its try block that it catches (JLS 11.2.2). */
const preciseRethrows = new WeakMap<LocalSym, string[]>();

/**
 * Where in a body an exception analysis is: the type its return statements
 * return, and the result type of the switch expression its yield statements
 * yield from, which is standalone or not, as a JumpTarget has them.
 */
interface BodyPlace {
  result?: Type;
  yields?: { result: Type; standalone: boolean };
}

/** Where the statement being compiled is, as an exception analysis starting there takes it. */
function bodyPlace(ctx: CompileContext): BodyPlace {
  const sw = [...ctx.jumpTargets].reverse().find(t => t.result !== undefined);
  return { result: ctx.method.returnType, ...sw ? { yields: { result: sw.result!, standalone: !!sw.standalone } } : {} };
}

/**
 * The checked exception classes `nodes` can throw (JLS 11.2.1, 11.2.2): what
 * the methods and constructors they invoke throw and what their throw
 * statements throw, less what their try statements catch. An invocation
 * throws what its invocation type does, which the invocation's target type
 * can decide (JLS 15.12.2.6, 18.5.2): each expression has the target type
 * `contextTarget` gives it, as it is compiled with. A lambda body or class
 * body inside is not entered, but an anonymous class's initializers are, as
 * creating it runs them.
 */
function thrownBy(ctx: CompileContext, nodes: Node[], place: BodyPlace = {}): Set<string> {
  const out = new Set<string>();
  const add = (types: Iterable<string | ClassType> = []) => {
    for (const t of types) {
      const cls = typeof t === "string" ? t : t.className;
      if (isCheckedException(ctx, cls)) out.add(cls);
    }
  };
  const visit = (n: Node, target: Type | undefined, where: BodyPlace): void => {
    switch (n.kind) {
      case "lambda": return;
      case "call": add(invocationOf(ctx, resolveCall(ctx, n).method, target, n).throwsTypes); break;
      case "ctorCall": add(invocationOf(ctx, explicitConstructorTarget(ctx, n)).throwsTypes); break;
      case "newExpr": {
        add(newExprInvocation(ctx, n, target).throwsTypes);
        if (n.body) add(thrownByInitializers(classContext(n.body, ctx), false));
        break;
      }
      case "throw": {
        const sym = symOf.get(n.expr);
        add((sym && preciseRethrows.get(sym)) ?? [classRefOf(ctx, inferType(ctx, n.expr))]);
        break;
      }
      case "tryCatch": {
        for (const ex of thrownByTry(ctx, n, where)) out.add(ex);
        return;
      }
      // Its yield statements convert their values to its type: its target, or its own type when standalone (JLS 15.28.1).
      case "switchExpr": where = { ...where, yields: { result: target ?? inferType(ctx, n), standalone: target === undefined } }; break;
    }
    for (const child of childrenOf(n)) visit(child, contextTarget(ctx, n, child, target, where), where);
  };
  for (const n of nodes) visit(n, undefined, place);
  return out;
}

/**
 * The target type the context of `child`, which `n` evaluates, gives it, `n`
 * having the target type `target` (JLS 5.2, 5.3): a declared local's, a
 * field's or an assigned variable's type, the type a return statement
 * returns, an invocation's parameter types (JLS 15.12.2.6), an array
 * initializer's component type, a poly conditional's or switch expression's
 * (JLS 15.25, 15.28.1); and, as javac gives them, boolean to a condition and
 * int to an array index or dimension. Code generation compiles each
 * expression with the same target.
 */
function contextTarget(ctx: CompileContext, n: Node, child: Node, target: Type | undefined, where: BodyPlace): Type | undefined {
  switch (n.kind) {
    case "varDecl": return child === n.init ? n.type : undefined;
    case "return": return where.result;
    case "yield": return where.yields && operandTarget(ctx, where.yields.result, where.yields.standalone, n.value);
    case "assign": return child === n.value && !n.op ? inferType(ctx, n.target) : undefined;
    case "call": {
      const i = n.args.indexOf(child as Expr);
      if (i < 0) return undefined;
      const m = resolveCall(ctx, n).method;
      return argTarget(invocationOf(ctx, m, target, n), m.varargs, i);
    }
    case "newExpr": {
      const i = n.args.indexOf(child as Expr);
      return i < 0 ? undefined : argTarget(newExprInvocation(ctx, n, target), newExprTarget(ctx, n).target.varargs, i);
    }
    case "ctorCall": {
      const i = n.args.indexOf(child as Expr);
      const m = explicitConstructorTarget(ctx, n);
      return i < 0 ? undefined : argTarget(invocationOf(ctx, m), m.varargs, i);
    }
    case "ternary": return child === n.cond ? "boolean" : resultTarget(ctx, n, target, child as Expr);
    case "switchExpr": return n.cases.some(c => c.expr === child) ? resultTarget(ctx, n, target, child as Expr) : undefined;
    case "arrayInit": return n.type.array;
    // A lambda or method reference takes the cast's type as its target; any other operand is standalone (JLS 15.16).
    case "cast": return isFunctionalArg(n.expr) ? n.type : undefined;
    case "arrayAccess": return child === n.index ? "int" : undefined;
    case "newArray": return "int";
    case "if":
    case "while":
    case "doWhile":
    case "for": return child === n.cond ? "boolean" : undefined;
    default: return undefined;
  }
}

/** The target type of argument `i` of an invocation of invocation type `inv` (JLS 15.12.2.6): an element of the variable arity parameter's array type for a trailing one. */
function argTarget(inv: InvocationType, varargs: boolean | undefined, i: number): Type {
  const last = inv.paramTypes.length - 1;
  return varargs && i >= last ? (inv.paramTypes[last] as ArrayType).array : inv.paramTypes[i];
}

/**
 * The target type result `r` of conditional or switch expression `e` takes
 * when `e` has the target type `target` (JLS 15.25, 15.28.1): a poly one's
 * target, else the type of `e`; a reference type does not reach a result of
 * a standalone one, but for boxing.
 */
function resultTarget(ctx: CompileContext, e: Expr & { kind: "ternary" | "switchExpr" }, target: Type | undefined, r: Expr): Type | undefined {
  const type = target !== undefined && (e.kind === "switchExpr" || isReferenceConditional(ctx, e)) ? target : inferType(ctx, e);
  return operandTarget(ctx, type, target === undefined, r);
}

/** What a try statement can throw; it notes what each rethrown catch parameter can (JLS 11.2.2). */
function thrownByTry(ctx: CompileContext, s: Stmt & { kind: "tryCatch" }, place: BodyPlace = {}): Set<string> {
  const inTry = thrownBy(ctx, s.tryBody, place);
  const caughtTypes = (c: CatchClause) => c.types.map(t => t.className);
  const caught = s.catches.flatMap(caughtTypes);
  const out = new Set([...inTry].filter(ex => !caught.some(t => isClassSupertype(ctx, t, ex))));
  s.catches.forEach((c, i) => {
    const sym = symOf.get(c)!;
    if (isEffectivelyFinal(sym)) {
      preciseRethrows.set(sym, caughtBy(ctx, inTry, caughtTypes(c), s.catches.slice(0, i).flatMap(caughtTypes)));
    }
    for (const ex of thrownBy(ctx, c.body, place)) out.add(ex);
  });
  if (!s.finallyBody) return out;
  // A finally block that cannot complete normally discards what the try and catch blocks throw.
  const inFinally = thrownBy(ctx, s.finallyBody, place);
  return canCompleteNormally(s.finallyBody) ? new Set([...out, ...inFinally]) : inFinally;
}

function thrownByInitializers(classCtx: CompileContext, isStatic: boolean): Set<string> {
  const init: MethodDecl = isStatic ? CLASS_INIT : { name: "<init>", returnType: "void", params: [], body: [], isStatic: false };
  // A variable initializer is assigned to its field (JLS 8.3.2).
  const nodes = classCtx.decl.initializers.flatMap((d): Node[] => d.isStatic !== isStatic ? [] : "body" in d ? d.body
    : d.initializer ? [{ kind: "varDecl", name: d.name, type: d.type, init: d.initializer }] : []);
  return thrownBy(methodContext(classCtx, init, new Map(), isStatic ? 0 : 1), nodes);
}

/**
 * What the body of `method` can throw: for a constructor, with the
 * constructor it invokes, implicitly `super()`, and the instance
 * initializers that run after a superclass constructor (JLS 8.8.7, 12.5);
 * for a class initializer, the static initializers.
 */
function thrownByMethod(ctx: CompileContext, classCtx: CompileContext, method: MethodDecl): Set<string> {
  const thrown = thrownBy(ctx, method.body, { result: method.returnType });
  if (method.name === "<clinit>") return new Set([...thrown, ...thrownByInitializers(classCtx, true)]);
  if (method.name !== "<init>") return thrown;
  const explicit = method.body.find(isConstructorCall);
  if (!explicit) for (const ex of thrownBy(ctx, [{ kind: "ctorCall", isSuper: true, args: [] }])) thrown.add(ex);
  if (!explicit || (explicit.kind === "exprStmt" && explicit.expr.kind === "ctorCall" && explicit.expr.isSuper)) {
    for (const ex of thrownByInitializers(classCtx, false)) thrown.add(ex);
  }
  return thrown;
}

/**
 * The constructor that `new owner(args)` or `super(args)` calls; `created`
 * is the type being instantiated (JLS 15.9.3), and `site` where it is
 * invoked.
 */
function constructorTarget(ctx: CompileContext, owner: string, args: Expr[], created?: Type, site?: CallSite): ResolvedMethodCandidate {
  const resolved = resolveMethodCandidate(ctx, owner, "<init>", args, false, created, undefined, site);
  if (!resolved) {
    const argTypes = args.map(a => typeToDescriptor(inferType(ctx, a))).join("");
    throw new Error(`Cannot find symbol: constructor ${owner.replace(/\//g, ".")}(${argTypes})`);
  }
  return resolved;
}

interface ResolvedField {
  /** The declared type, generic; it erases to the field's descriptor. */
  type: Type;
  isStatic: boolean;
  /** The class that declares the field. */
  owner: string;
  /** Private, package, protected or public, from 0 to 3 (JLS 6.6). */
  access: number;
}

/** The field `name` that class `cls` declares, if it declares one. */
function declaredField(ctx: CompileContext, cls: string, name: string): ResolvedField | undefined {
  const decl = ctx.classDecls.get(cls);
  if (decl) {
    const f = decl.fields.find(f => f.name === name);
    return f && { type: f.type, isStatic: f.isStatic, owner: cls, access: accessOf(f, decl.kind === "interface" || decl.kind === "annotation") };
  }
  const info = getKnownClassInfo(cls);
  const f = info?.fields.get(name);
  return f && { type: knownFieldGeneric(cls, f) ?? descriptorToType(f.descriptor), isStatic: f.isStatic, owner: cls, access: accessOf(f, info!.isInterface) };
}

/** The direct superclass and superinterfaces of class or interface `cls`. */
function directSupertypes(ctx: CompileContext, cls: string): string[] {
  const decl = ctx.classDecls.get(cls);
  if (decl) return [...decl.superClass && decl.superClass !== cls ? [decl.superClass] : [], ...decl.interfaces ?? []];
  const info = getKnownClassInfo(cls);
  return info ? [...info.superClass ? [info.superClass] : [], ...info.interfaces] : [];
}

/**
 * The fields named `name` that are members of type `self` (JLS 8.3, 9.3):
 * of a class or interface those membersNamed gives; of a type variable or
 * intersection those of its types that are members of its notional class
 * (isMemberOf, JLS 4.4, 4.9), each once. More than one is ambiguous.
 */
function memberFields(ctx: CompileContext, self: ClassType, name: string): ResolvedField[] {
  const of = (cls: string) => membersNamed(cls, c => declaredField(ctx, c, name), c => directSupertypes(ctx, c), c => superClassOf(ctx, c));
  if (!self.bounds && !self.typeVar) return of(self.className);
  const byOwner = new Map<string, ResolvedField>();
  for (const t of memberTypes(self)) for (const f of of(t.className)) if (isMemberOf(ctx, f.owner, f.access, self)) byOwner.set(f.owner, f);
  return [...byOwner.values()];
}

/**
 * The field `name` of type `owner` (memberFields), an error where it is
 * ambiguous. Where none is a member, the field a supertype declares, found
 * in JVMS 5.4.3.2 order (the class, its superinterfaces, then its
 * superclass), for the access check to report, as javac reports a private
 * field of a superclass as private rather than as not found.
 */
function lookupField(ctx: CompileContext, owner: string | ClassType, name: string): ResolvedField | undefined {
  const members = memberFields(ctx, typeof owner === "string" ? { className: owner } : owner, name);
  if (members.length > 1) throw new Error(`reference to ${name} is ambiguous`);
  if (members.length === 1) return members[0];
  const start = typeof owner === "string" ? [owner] : memberTypes(owner).map(t => t.className);
  for (const s of start) {
    const declared = declaredFieldIn(ctx, s, name);
    if (declared) return declared;
  }
  return undefined;
}

/** The field `name` declared in `owner` or a supertype, in JVMS 5.4.3.2 order. */
function declaredFieldIn(ctx: CompileContext, owner: string, name: string): ResolvedField | undefined {
  const seen = new Set<string>();
  const visit = (cls: string | undefined): ResolvedField | undefined => {
    if (!cls || seen.has(cls)) return undefined;
    seen.add(cls);
    const decl = ctx.classDecls.get(cls);
    if (decl) {
      const f = decl.fields.find(f => f.name === name);
      if (f) return { type: f.type, isStatic: f.isStatic, owner: cls, access: accessOf(f, decl.kind === "interface" || decl.kind === "annotation") };
      for (const itf of decl.interfaces ?? []) {
        const r = visit(itf);
        if (r) return r;
      }
      return visit(decl.superClass ? decl.superClass : undefined);
    }
    const info = getKnownClassInfo(cls);
    if (!info) return undefined;
    const f = info.fields.get(name);
    if (f) return { type: knownFieldGeneric(cls, f) ?? descriptorToType(f.descriptor), isStatic: f.isStatic, owner: cls, access: accessOf(f, info.isInterface) };
    for (const itf of info.interfaces) {
      const r = visit(itf);
      if (r) return r;
    }
    return visit(info.superClass);
  };
  return visit(owner);
}

/**
 * The type of the elements a for-each loop takes from `iterable` (JLS 14.14.2):
 * an array's component type, or the type argument X of the Iterable<X> that
 * the captured type of the expression is a subtype of, Object for a raw one.
 */
function iterationElementType(ctx: CompileContext, iterable: Type): Type {
  const array = arrayView(iterable);
  if (array) return array.array;
  const bindings = memberBindings(ctx, captured(ctx, iterable), "java/lang/Iterable");
  const arg = bindings?.values().next().value;
  return arg ? upperBound(arg) : OBJECT_TYPE;
}

/**
 * The class type `expr` creates (JLS 15.9.1), before a diamond's type
 * arguments are inferred: of an inner member class, a
 * member of the type of its qualifying expression or of the type it is named
 * in (`ClassType.outer`). `o.new C()` creates the member class C of the
 * class of the type of `o`; an inner class is a member of a class, and only
 * the class of an intersection, its first bound, is one, so that is its
 * erasure's. Of `o.new C() {...}`, this binds the anonymous class's body,
 * which waits for C (bindCreatedBody).
 */
function newExprType(ctx: CompileContext, expr: Expr & { kind: "newExpr" }): ClassType {
  const qualifier = expr.outer && captured(ctx, inferType(ctx, expr.outer));
  const owner = qualifier && toInternalClassName(ctx, qualifier);
  if (expr.outer && !owner) throw new Error(`Cannot find symbol: class ${expr.className}`);
  const className = owner ? createdMemberClass(expr, owner) : expr.className;
  const declaredIn = genericClassOf(ctx, className)?.outer;
  // The outer type is the parameterization of the class that declares the created class (javac's `asOuterSuper`).
  const qualifierType = declaredIn && qualifier ? classTypeOf(qualifier) : undefined;
  const outer = !declaredIn ? undefined
    : qualifierType ? asSuper(genericEnv(ctx), qualifierType, declaredIn) ?? { className: declaredIn } : createdOuterOf.get(expr);
  const created = { className, ...expr.typeArgs ? { typeArgs: expr.typeArgs } : {}, ...outer ? { outer } : {} };
  if (expr.body && expr.outer) {
    // The anonymous class extends C as a member of the type of `o`, which must be one that can be written, as javac requires.
    if (created.outer && !isDenotable(created.outer)) {
      throw new Error(`enclosing class type: ${typeText(created.outer)} is non-denotable, try casting to a denotable type`);
    }
    bindCreatedBody(expr, created);
    classesChanged(ctx);
  }
  return created;
}

/** The class `expr` names when it is a type name, such as `Math` in `Math.abs(x)` (JLS 6.5.2). */
function staticClassRefOf(_ctx: CompileContext, expr: Expr): string | undefined {
  return typeNameOf.get(expr);
}

/**
 * A field as an expression names it: `owner` is the class the field reference
 * qualifies it by (JLS 13.1), `valueType` its type in this use, and `receiver`
 * the expression whose value an instance field is read from; a static field
 * read through an expression evaluates the expression and discards it.
 */
interface FieldTarget {
  owner: string;
  name: string;
  field: ResolvedField;
  valueType: Type;
  receiver?: Expr;
  /** The class whose `super` the field is accessed through; see emitMemberInsn. */
  self?: string;
}

/** The field `object.field` names. */
function resolveFieldAccessTarget(ctx: CompileContext, access: Expr & { kind: "fieldAccess" }): FieldTarget {
  const { object, field } = access;
  // `super.f` and `T.super.f` name a field of the superclass of this class or of T, in this object or T's (JLS 15.11.2).
  if (object.kind === "super") {
    const { self, superType: sup, receiver } = superOf(ctx, object.qualifier);
    checkObjectUse(ctx, placeOfNode(object), self, SUPER_USE);
    const resolved = requireField(ctx, sup.className, field);
    const valueType = resolved.isStatic ? resolved.type : memberType(ctx, resolved.type, resolved.owner, sup);
    return { owner: sup.className, name: field, field: resolved, valueType, receiver, self };
  }
  const classRef = staticClassRefOf(ctx, object);
  if (classRef) {
    // A type variable's static fields are its notional class's (JLS 4.4), referred to through the bound that has it (JLS 13.1).
    // The field is the one the binder found (fieldOf); where it found none, what is wrong is reported.
    const tv = typeVarNameOf.get(object);
    const ref = fieldOf.get(access);
    const resolved = ref ? declaredField(ctx, ref.owner, field) : undefined;
    if (!resolved) {
      requireField(ctx, tv ?? classRef, field, classRef, tv);
      throw new Error(`Cannot find symbol: field ${classRef.replace(/\//g, ".")}.${field}`);
    }
    checkFieldAccess(ctx, resolved, field, tv?.className ?? classRef, classRef, tv);
    if (!resolved.isStatic) throw new Error(`Non-static variable '${field}' cannot be referenced from a static context`);
    const owner = tv ? memberTypes(tv).map(t => t.className).find(c => memberFields(ctx, { className: c }, field).some(f => f.owner === resolved.owner)) ?? classRef : classRef;
    return { owner, name: field, field: resolved, valueType: resolved.type };
  }
  const objType = inferType(ctx, object);
  const ct = classTypeOf(objType);
  // A type variable's or intersection's fields are its notional class's (JLS 4.4, 4.9).
  const self = ct && (ct.bounds || ct.typeVar) ? ct : undefined;
  const erased = toInternalClassName(ctx, objType);
  // A primitive value has no fields, nor null; an array has only `length` (JLS 10.7, 15.11.1).
  if (erased === undefined) throw notDereferenced(objType, `field ${field}`);
  const resolved = requireField(ctx, self ?? erased, field, erased, self);
  // The field is a member of the captured type of the expression (JLS 15.11.1), and referred to through the type of
  // the notional class's that has it (JLS 13.1), as an invocation is (qualifyingType).
  const owner = self ? memberTypes(self).map(t => t.className).find(c => memberFields(ctx, { className: c }, field).some(f => f.owner === resolved.owner)) ?? erased : erased;
  const valueType = resolved.isStatic ? resolved.type : memberType(ctx, resolved.type, resolved.owner, captured(ctx, objType));
  if (object.kind === "this") {
    // `this.f` and `C.this.f` use the object as the field's simple name does, and may be assigned as it may (JLS 15.8.3, 15.8.4).
    const assigns = simplyAssigned.has(access) && !resolved.isStatic;
    checkFieldUse(ctx, placeOfNode(object), object.qualifier ?? ctx.className, resolved.owner, field, { ...THIS_USE, assigns });
  }
  return { owner, name: field, field: resolved, valueType, receiver: object };
}

/**
 * What `super`, `T.super` or `I.super` stands for, as the qualifier of a
 * field access, method invocation or method reference (JLS 15.11.2,
 * 15.12.1, 15.13.1): the type a member is looked up in, the superclass of
 * `self`, this class or T, which must enclose it, or, where `interfaces` lets
 * the qualifier be one, I, a direct superinterface of this class; and the
 * object the member is used on, `self`'s, `this` or `T.this`.
 */
function superOf(ctx: CompileContext, qualifier: string | undefined, interfaces = false): { self: string; superType: ClassType; receiver: Expr } {
  if (interfaces && qualifier && isInterfaceType(ctx, qualifier)) {
    const superType = ctx.decl.interfaceTypes?.find(t => t.className === qualifier);
    if (!superType && !(ctx.decl.interfaces ?? []).includes(qualifier)) {
      throw new Error(`Not an enclosing class or a direct superinterface: ${qualifier.replace(/\//g, ".")}`);
    }
    return { self: ctx.className, superType: superType ?? { className: qualifier }, receiver: checkedReceiver(ctx, ctx.className) };
  }
  const self = qualifier ?? ctx.className;
  let encloses = false;
  for (let c: string | undefined = ctx.className; c && !encloses; c = enclosingClass(ctx, c)) encloses = c === self;
  const decl = ctx.classDecls.get(self);
  if (!encloses || !decl || decl.kind === "interface") throw new Error(`Not an enclosing class: ${self.split("/").join(".")}`);
  return { self, superType: decl.superType ?? { className: decl.superClass }, receiver: checkedReceiver(ctx, self) };
}

/** The class whose body declares `cls`, if any. */
function enclosingClass(ctx: CompileContext, cls: string): string | undefined {
  return ctx.classDecls.get(cls)?.outer;
}

/** The types of `var` locals and of implicitly typed lambda parameters, fixed where they are compiled. */
const inferredLocalTypes = new WeakMap<LocalSym, Type>();

/** The type of local variable `sym` where `ctx` is. */
function localType(ctx: CompileContext, sym: LocalSym): Type {
  const known = ctx.vars.get(sym)?.type ?? sym.type ?? inferredLocalTypes.get(sym);
  if (known) return known;
  // A `var` local typed before its declaration is compiled, as in a lambda body being inferred.
  if (sym.iterable) return localVarType(ctx, iterationElementType(ctx, inferType(ctx, sym.iterable)));
  return sym.init ? localVarType(ctx, inferType(ctx, sym.init)) : OBJECT_TYPE;
}

/**
 * Where local variable `sym` is read from where `ctx` is: a local of the
 * method being compiled, or the field `val$name` that a local or anonymous
 * class keeps the value of a variable it captures in.
 */
function localAccess(ctx: CompileContext, sym: LocalSym): LocalVar | FieldTarget {
  const local = ctx.vars.get(sym);
  if (local) return local;
  if (capturesOf.get(ctx.decl)?.includes(sym)) {
    const type = localType(ctx, sym);
    const name = syntheticFieldName(ctx.decl, `val$${sym.name}`);
    return { owner: ctx.className, name, field: { type, isStatic: false, owner: ctx.className, access: 0 }, valueType: type, receiver: checkedReceiver(ctx, ctx.className) };
  }
  throw new Error(`Cannot find symbol: variable ${sym.name}`);
}

/**
 * The field a simple name that no local variable has denotes (JLS 6.5.6.1),
 * as the binder decided it (fieldOf): one of the innermost enclosing class
 * that has a field so named, else one a static import brings in. It is
 * referred to through that class.
 */
function boundField(ctx: CompileContext, node: Expr | undefined): { cls: string; field: ResolvedField; place?: Place } | undefined {
  const ref = node && fieldOf.get(node);
  if (!ref?.via) return undefined;
  const field = declaredField(ctx, ref.owner, ref.name);
  if (!field) throw new Error(`internal error: no field ${ref.name} in ${ref.owner}`);
  const error = accessError(ctx, field.owner, field.access, field.isStatic, { from: ctx.className, via: ref.via });
  if (error) throw new Error(`${ref.name} ${error}`);
  return { cls: ref.via, field, ...ref.place ? { place: ref.place } : {} };
}

/** The variable the simple name `node` denotes where it is used. */
function resolveName(ctx: CompileContext, name: string, node?: Expr): LocalVar | FieldTarget | undefined {
  const sym = node && symOf.get(node);
  if (sym) return localAccess(ctx, sym);
  const found = boundField(ctx, node);
  if (!found) return undefined;
  const { cls, field, place } = found;
  if (cls === ctx.className && field.owner === cls && ctx.forwardFields?.has(name)) {
    throw new Error(`Illegal forward reference to '${name}'`);
  }
  if (field.isStatic) return { owner: cls, name, field, valueType: field.type };
  if (!place) throw new Error(`internal error: no place recorded for the name ${name}`);
  checkFieldUse(ctx, place, cls, field.owner, name, { what: `variable '${name}'`, name, assigns: simplyAssigned.has(node!) });
  const receiver = checkedReceiver(ctx, cls);
  const valueType = field.owner === cls ? field.type : memberType(ctx, field.type, field.owner, thisTypeOf(ctx, cls));
  return { owner: cls, name, field, valueType, receiver };
}

/**
 * Where `node` is in the source, as the binder recorded it (placeOf). An
 * expression the compiler makes is given the place of the source it is
 * made for where it is made; one without is an error of the compiler.
 */
function placeOfNode(node: Expr): Place {
  const place = placeOf.get(node);
  if (!place) throw new Error(`internal error: no place recorded for a ${node.kind} expression`);
  return place;
}

/** How code uses an object, as each form's rules (checkObjectUse) and its errors name it. */
interface ObjectUse {
  /** In the error from a static context: `variable 'x'`, `method 'm'`, `variable this`, `variable super`. */
  what: string;
  /** In the error from an early construction context: `x`, `m()`, `this`, `super`. */
  name: string;
  /** The use invokes a method, which javac reports differently where the object is a lexically enclosing one not yet initialized. */
  isMethod?: boolean;
  /**
   * The use writes a field by a simple assignment, as its left-hand operand
   * or the `this` or `C.this` that qualifies it, which the prologue itself
   * may do (JLS 6.5.6.1, 15.8.4).
   */
  assigns?: boolean;
}

const THIS_USE: ObjectUse = { what: "variable this", name: "this" };
const SUPER_USE: ObjectUse = { what: "variable super", name: "super" };

/** The lexically enclosing instance of class `cls` as the object of a member whose use was checked where it was named (`implicit`). */
function checkedReceiver(ctx: CompileContext, cls: string): Expr {
  return cls === ctx.className ? { kind: "this", implicit: true } : { kind: "this", qualifier: cls, implicit: true };
}

/**
 * Of the classes from the class the code is in out to class `target`,
 * which must lexically enclose it, without `target`: whether one is
 * declared in a static context, and whether one is declared in the early
 * construction context of `target` (JLS 8.1.3, 8.8.7).
 */
function lexicalChain(ctx: CompileContext, target: string): { length: number; staticBetween: boolean; earlyOfTarget: boolean } {
  let length = 0, staticBetween = false, earlyOfTarget = false;
  for (let cls = ctx.className; cls !== target; length++) {
    const decl = ctx.classDecls.get(cls);
    if (!decl?.outer) throw new Error(`Not an enclosing class: ${target.replace(/\//g, ".")}`);
    staticBetween ||= !decl.hasEnclosingInstance;
    earlyOfTarget ||= !!decl.inEarlyConstruction && decl.outer === target;
    cls = decl.outer;
  }
  return { length, staticBetween, earlyOfTarget };
}

/**
 * Check that code at `place` may use, as `use` does, the lexically
 * enclosing instance of class `target`, `this` for the class the code is in
 * (JLS 8.1.3, 15.8.3, 15.8.4). There is none in a static context, nor where
 * a class between is declared in one. The object being constructed is not
 * used in an early construction context of its class (JLS 8.8.7.1): code in
 * the prologue may only assign its fields, and code in a lambda body or a
 * class declared there not even that (JLS 6.5.6.1, 15.8.4). A qualified
 * `T.super` is restricted as `T.this` is, as javac does and JLS 26 has it
 * for a method invocation (JLS 15.12.3); `super` alone as `this`.
 */
function checkObjectUse(ctx: CompileContext, place: Place, target: string, use: ObjectUse): void {
  const chain = lexicalChain(ctx, target);
  if (place.isStatic || chain.staticBetween) throw new Error(`Non-static ${use.what} cannot be referenced from a static context`);
  const early = chain.length === 0 ? !!place.early && !(use.assigns && place.early === "body") : chain.earlyOfTarget;
  if (!early) return;
  throw new Error(use.isMethod && chain.length > 0
    ? `No enclosing instance of type ${target.replace(/\//g, ".")} is in scope`
    : `Cannot reference ${use.name} before supertype constructor has been called`);
}

/**
 * checkObjectUse for instance field `name` of class `owner` in the
 * lexically enclosing instance of `cls`: the prologue assigns only a field
 * its class declares without an initializer (JLS 6.5.6.1).
 */
function checkFieldUse(ctx: CompileContext, place: Place, cls: string, owner: string, name: string, use: ObjectUse): void {
  checkObjectUse(ctx, place, cls, use);
  if (use.assigns && cls === ctx.className && place.early && !assignableInPrologue(ctx, owner, name)) {
    throw new Error(`Cannot assign ${name} before supertype constructor has been called`);
  }
}

/**
 * Push the lexically enclosing instance of class `target`, `this` for the
 * class the code is in, whose use checkObjectUse has let the code have
 * (JLS 8.1.3). It is reached from `this`, or, where the method has no
 * initialized object or none at all, from the enclosing instance it has in
 * a parameter (outerSlot), through the `this$0` of each object on the way,
 * which holds the instance heldEnclosingClass says.
 */
function emitInstance(ctx: CompileContext, emitter: BytecodeEmitter, target: string): void {
  const hasThis = !ctx.ownerIsStatic && !ctx.early;
  let cls = ctx.className;
  if (target === cls || ctx.outerSlot === undefined) {
    if (!hasThis) throw new Error(`internal error: no object of ${target.replace(/\//g, ".")} where ${ctx.className.replace(/\//g, ".")}.${ctx.method.name} is compiled`);
    emitter.emitAload(0);
  } else {
    emitter.emitAload(ctx.outerSlot);
    cls = heldEnclosingClass(ctx, ctx.decl)!;
  }
  while (cls !== target) {
    const decl = ctx.classDecls.get(cls);
    const next = decl && heldEnclosingClass(ctx, decl);
    if (!next) throw new Error(`internal error: no enclosing instance of ${target.replace(/\//g, ".")} is held from ${cls.replace(/\//g, ".")}`);
    emitter.emit(0xb4); // getfield
    emitter.emitU16(ctx.cp.addFieldref(cls, syntheticFieldName(decl, "this$0"), `L${next};`));
    cls = next;
  }
}

/**
 * The value of `expr` where `ctx` is, when it is a constant expression (JLS
 * 15.29). Its names are resolved as when it is not folded, so that folding
 * leaves out none of their checks, such as a static context or a forward reference.
 */
function constantValue(ctx: CompileContext, expr: Expr): Constant | undefined {
  const c = constantOf(expr);
  if (!c) return undefined;
  forEachNode(expr, n => {
    // Resolving a name checks that the code may use the object an instance field is read from (checkFieldUse).
    if (n.kind === "ident" && !symOf.has(n)) requireName(ctx, n.name, n);
    else if (n.kind === "fieldAccess") resolveFieldAccessTarget(ctx, n);
    return n.kind !== "fieldAccess";
  });
  return c.value;
}

function requireName(ctx: CompileContext, name: string, node?: Expr): LocalVar | FieldTarget {
  const resolved = resolveName(ctx, name, node);
  if (resolved) return resolved;
  // A name that denotes nothing, where a supertype of a class around it declares a field of it that is not
  // inherited, is reported as that field not accessible, as javac reports it.
  for (let cls: string | undefined = ctx.className; cls; cls = enclosingClass(ctx, cls)) {
    const field = lookupField(ctx, cls, name);
    const error = field && accessError(ctx, field.owner, field.access, field.isStatic, { from: ctx.className, via: cls });
    if (error) throw new Error(`${name} ${error}`);
  }
  throw new Error(`Cannot find symbol: variable ${name}`);
}

/** Emit field instruction `op` on the field `target` names. */
function emitFieldInsn(ctx: CompileContext, emitter: BytecodeEmitter, op: number, target: FieldTarget): void {
  emitMemberInsn(ctx, emitter, op, { cls: target.owner, name: target.name, desc: typeToDescriptor(target.field.type) }, target.field.owner, target.field.access, target.self);
}

/** Read the field `target` names. */
function emitFieldRead(ctx: CompileContext, emitter: BytecodeEmitter, target: FieldTarget): void {
  if (target.receiver) compileExpr(ctx, emitter, target.receiver);
  if (target.field.isStatic && target.receiver) emitter.emit(0x57); // pop
  emitFieldInsn(ctx, emitter, target.field.isStatic ? 0xb2 : 0xb4, target); // getstatic / getfield
  emitGenericCast(ctx, emitter, target.field.type, target.valueType);
}

/**
 * The variable `target` denotes as the left operand of an assignment or the
 * operand of ++ and -- (JLS 15.26, 15.14.2). `locate` evaluates what the
 * store needs, `under` stack words of it; `load` then pushes the variable's
 * value above a copy of them; `store` writes the value on top of them.
 */
interface VariableAccess {
  type: Type;
  label: string;
  under: 0 | 1 | 2;
  local?: LocalVar;
  locate(): void;
  load(): void;
  store(): void;
}

function variableAccess(ctx: CompileContext, emitter: BytecodeEmitter, target: Expr): VariableAccess {
  if (target.kind === "arrayAccess") {
    const type = inferType(ctx, target);
    return {
      type, label: "array element", under: 2,
      locate: () => { compileExpr(ctx, emitter, target.array); compileIndex(ctx, emitter, target); },
      load: () => { emitter.emit(0x5c); emitter.emit(arrayLoadOpcode(type)); }, // dup2
      store: () => emitter.emit(arrayStoreOpcode(type)),
    };
  }
  const resolved = target.kind === "ident" ? requireName(ctx, target.name, target)
    : target.kind === "fieldAccess" ? resolveFieldAccessTarget(ctx, target)
    : undefined;
  if (!resolved) throw new Error("Invalid assignment target: not a variable");
  const name = target.kind === "ident" ? target.name : (target as Expr & { kind: "fieldAccess" }).field;
  if ("slot" in resolved) {
    return {
      type: resolved.type, label: `local '${name}'`, under: 0, local: resolved,
      locate: () => {},
      load: () => emitLoadLocalByType(emitter, resolved.slot, resolved.type),
      store: () => emitStoreLocalByType(emitter, resolved.slot, resolved.type),
    };
  }
  const { field, receiver } = resolved;
  checkFinalFieldAssignment(ctx, resolved, target.kind === "ident");
  // A field of the object the prologue constructs, which resolving the target let it assign (checkFieldUse), is
  // written through the object in slot 0, not yet initialized, which nothing reads (JLS 8.8.7.1).
  const prologue = ctx.early && !field.isStatic && receiver?.kind === "this" && (receiver.qualifier ?? ctx.className) === ctx.className;
  if (prologue && ctx.ownerIsStatic) throw new Error(`internal error: a field of the object assigned where ${ctx.className.replace(/\//g, ".")}.${ctx.method.name} has none`);
  const access = (op: number) => emitFieldInsn(ctx, emitter, op, resolved);
  const label = `field '${resolved.name}'`;
  if (field.isStatic) {
    return {
      type: resolved.valueType, label, under: 0,
      locate: () => { if (receiver) { compileExpr(ctx, emitter, receiver); emitter.emit(0x57); } }, // pop
      load: () => { access(0xb2); emitGenericCast(ctx, emitter, field.type, resolved.valueType); },
      store: () => access(0xb3),
    };
  }
  return {
    type: resolved.valueType, label, under: 1,
    locate: () => prologue ? emitter.emitAload(0) : compileExpr(ctx, emitter, receiver!),
    load: () => { emitter.emit(0x59); access(0xb4); emitGenericCast(ctx, emitter, field.type, resolved.valueType); }, // dup
    store: () => access(0xb5),
  };
}

/** Whether field `name` of `owner` may be assigned in the prologue of the constructor being compiled: one its class declares without an initializer. */
function assignableInPrologue(ctx: CompileContext, owner: string, name: string): boolean {
  return owner === ctx.className && ctx.decl.fields.some(f => f.name === name && !f.isStatic && !f.initializer);
}

/**
 * A final field is assigned only if it is blank, by the constructors or the
 * initializers of its own class, by its simple name or, for an instance
 * field, as `this.name` (JLS 8.3.1.2, 16); whether it is assigned exactly
 * once there is the flow analysis's to check.
 */
function checkFinalFieldAssignment(ctx: CompileContext, target: FieldTarget, simpleName: boolean): void {
  const decl = ctx.classDecls.get(target.field.owner)?.fields.find(f => f.name === target.name);
  if (decl ? !decl.isFinal : !getKnownClassInfo(target.field.owner)?.fields.get(target.name)?.isFinal) return;
  const initializer = target.field.isStatic ? "<clinit>" : "<init>";
  const byName = simpleName || (!target.field.isStatic && target.receiver?.kind === "this" && !target.receiver.qualifier);
  if (!decl || decl.initializer || target.field.owner !== ctx.className || ctx.method.name !== initializer || !byName) {
    throw new Error(`Cannot assign a value to final variable '${target.name}'`);
  }
}

function cannotResolveMethod(ctx: CompileContext, owner: string, method: string, args: Expr[]): Error {
  const argTypes = args.map(a => typeToDescriptor(inferType(ctx, a))).join("");
  return new Error(`Cannot find symbol: method ${owner.replace(/\//g, ".")}.${method}(${argTypes})`);
}

/** A member `what` used on a value of type `type`, which is not of a class type (JLS 15.11.1, 15.12.1). */
function notDereferenced(type: Type, what: string): Error {
  return new Error(isRefType(type) && type !== "null" ? `Cannot find symbol: ${what}` : `${typeText(type)} cannot be dereferenced`);
}

/**
 * The field `name` of class `owner`, accessible where the code is (JLS
 * 6.6), through `qualifier`, the class of the expression it is accessed
 * through, if any. Where that expression's type `self` is a type variable or
 * an intersection, `owner` is the one of its types the field is found in,
 * and the field must be a member of `self` (isMemberOf).
 */
function requireField(ctx: CompileContext, owner: string | ClassType, name: string, qualifier?: string, self?: ClassType): ResolvedField {
  const field = lookupField(ctx, owner, name);
  const via = typeof owner === "string" ? owner : owner.className;
  if (!field) throw new Error(`Cannot find symbol: field ${via.replace(/\//g, ".")}.${name}`);
  checkFieldAccess(ctx, field, name, via, qualifier, self);
  return field;
}

/** An error where `field`, found in `via`, is not accessible where the code is (requireField). */
function checkFieldAccess(ctx: CompileContext, field: ResolvedField, name: string, via: string, qualifier?: string, self?: ClassType): void {
  const error = self && !isMemberOf(ctx, field.owner, field.access, self)
    ? inaccessible(field.owner, field.access)
    : accessError(ctx, field.owner, field.access, field.isStatic, { from: ctx.className, via, qualifier });
  if (error) throw new Error(`${name} ${error}`);
}

/**
 * Resolve `ownerClass.method(args)`. `receiver` is the static type of the
 * receiver expression (or of the class instance a constructor creates), whose
 * type arguments the invocation's types are instantiated with.
 */
function resolveMethodCandidate(
  ctx: CompileContext,
  ownerClass: string | string[],
  method: string,
  args: Expr[],
  wantStatic: boolean | undefined,
  receiver?: Type,
  typeArgs?: TypeArg[],
  site?: CallSite,
): ResolvedMethodCandidate | undefined {
  return resolveMethodCandidateByTypes(ctx, ownerClass, method, args.map(a => argOf(ctx, a)), wantStatic, receiver, typeArgs, site);
}

/**
 * Where an invocation is (JLS 6.6): in the body of class `from`, by default
 * the class being compiled; `unqualified` for `super.m(...)`, `super(...)`
 * and the superclass constructor an anonymous class invokes, which are not
 * accessed through the receiver's class (JLS 6.6.2).
 */
interface CallSite {
  from?: string;
  unqualified?: boolean;
  /** Of a method static imports import, a class of the compilation unit: only the methods importable into it are (importable). */
  importedInto?: string;
}

/** Arguments that are no expressions, only types: a function type's parameters, which a method reference passes on. */
function typedArgs(types: Type[]): Arg[] {
  return types.map(type => ({ type }));
}

/**
 * Resolve the method a call invokes (JLS 15.12.2): the member methods named
 * `method` of `ownerClass`, or of each class that static imports name,
 * overridden ones left out, that apply by strict
 * invocation, else by loose invocation (boxing), else by variable arity; then
 * the most specific of them. Constructors are not inherited, so `<init>` is
 * looked up in `ownerClass` alone. The receiver's type is captured (JLS
 * 5.1.10). The choice does not depend on a target type, which only the
 * invocation type does (JLS 15.12.2.6): see `invocationOf`.
 */
function resolveMethodCandidateByTypes(
  ctx: CompileContext,
  ownerClass: string | string[],
  method: string,
  args: Arg[],
  wantStatic: boolean | undefined,
  uncaptured?: Type,
  typeArgs?: TypeArg[],
  site: CallSite = {},
): ResolvedMethodCandidate | undefined {
  const receiver = uncaptured && captured(ctx, uncaptured);
  // The members of a type variable or intersection type are those of its notional class (JLS 4.4, 4.9); static imports
  // bring in the members of each class they name.
  const owners = [ownerClass].flat();
  const recv = receiver ? classTypeOf(receiver) : undefined;
  const members = recv && (recv.bounds || recv.typeVar)
    ? methodsOfType(ctx, { className: recv.className, bounds: memberTypes(recv) }, owners, method)
    : [...new Map(owners.flatMap(o => memberMethods(ctx, o, method)).map(m => [`${m.owner}.${signatureKey(m.name, m.paramTypes)}`, m] as const)).values()];
  // Only methods accessible where the invocation is are candidates (JLS 15.12.2.1); one that is not, but would be
  // chosen, is reported as not accessible, as javac reports it.
  const qualifier = site.unqualified ? undefined : toInternalClassName(ctx, uncaptured ?? "void");
  const denied = (m: MethodOverload) => accessError(ctx, m.owner, m.access, m.isStatic, { from: site.from ?? ctx.className, via: m.owner, qualifier });
  const all = members.filter(m => (wantStatic === undefined || m.isStatic === wantStatic) && (site.importedInto === undefined || importable(m.owner, m.access, site.importedInto)));
  const overloads = all.filter(m => !denied(m));
  const chosen = chooseMethod(ctx, method, overloads, args, receiver, typeArgs);
  if (chosen || overloads.length === all.length) return chosen;
  const inaccessible = chooseMethod(ctx, method, all.filter(m => denied(m)), args, receiver, typeArgs);
  const declaring = inaccessible && all.find(m => m.owner === inaccessible.owner && m.paramTypes === inaccessible.paramTypes);
  if (declaring) throw new Error(`${methodName(declaring)} ${denied(declaring)}`);
  return undefined;
}

/**
 * Of `overloads`, the method a call with `args` invokes (JLS 15.12.2.2–5):
 * those that apply by strict invocation, else by loose invocation, else by
 * variable arity, and of them the most specific; none if none applies.
 */
function chooseMethod(
  ctx: CompileContext,
  method: string,
  overloads: MethodOverload[],
  args: Arg[],
  receiver: Type | undefined,
  typeArgs: TypeArg[] | undefined,
): ResolvedMethodCandidate | undefined {
  const toCandidate = (m: MethodOverload, varargs: boolean, typing: { inference?: Inference } | { invocation: InvocationType }): ResolvedMethodCandidate => ({
    owner: m.owner,
    paramTypes: m.paramTypes,
    returnType: m.returnType,
    isStatic: m.isStatic,
    isInterface: m.isInterface,
    access: m.access,
    varargs: varargs || undefined,
    decl: m.decl,
    isSignaturePolymorphic: m.isSignaturePolymorphic,
    ...typing,
  });
  const n = args.length;
  const fixedArity = overloads.filter(m => m.paramTypes.length === n);

  // A signature polymorphic method takes the arguments as they are typed (JLS 15.12.3).
  // returns Object, unless a cast or an expression statement gives the call
  // another result type (JLS 15.12.3); see compileCall.
  const polymorphic = overloads.length === 1 && overloads[0].isSignaturePolymorphic ? overloads[0] : undefined;
  if (polymorphic) {
    const paramTypes = args.map(a => a.type);
    return toCandidate({ ...polymorphic, paramTypes }, false, { invocation: { paramTypes, resultType: polymorphic.returnType, throwsTypes: polymorphic.throwsTypes ?? [] } });
  }

  const phases: [MethodOverload[], Phase][] = [
    [fixedArity, "strict"],
    [fixedArity, "loose"],
    [overloads.filter(m => m.isVarargs && n >= m.paramTypes.length - 1), "varargs"],
  ];
  for (const [candidates, phase] of phases) {
    const varargs = phase === "varargs";
    // A method is applicable when the inference of its type arguments from the arguments succeeds (JLS 15.12.2.2–4, 18.5.1).
    const inferences = new Map<MethodOverload, Inference>();
    const applicable = candidates.filter(m => {
      const inf = inferApplicability(ctx, m, phase, receiver, args, typeArgs);
      if (!isApplicable(inf)) return false;
      inferences.set(m, inf);
      return true;
    });
    if (applicable.length === 0) continue;
    const more = (m1: MethodOverload, m2: MethodOverload) => isMoreSpecific(ctx, m1, m2, n, varargs, args.map(a => a.expr), receiver);
    const maximal = applicable.filter(m => !applicable.some(o => o !== m && more(o, m) && !more(m, o)));
    const chosen = maximal.length === 1 ? maximal[0] : mostSpecificOf(ctx, maximal, receiver);
    if (!chosen) {
      const argDescs = args.map(a => typeToDescriptor(a.type)).join("");
      throw new Error(`Ambiguous method call: ${method}(${argDescs}) matches ${maximal.map(signatureOf).join(" and ")}`);
    }
    return toCandidate(chosen, varargs, { inference: inferences.get(chosen) ?? inferApplicability(ctx, chosen, phase, receiver, args, typeArgs) });
  }
  return undefined;
}

/**
 * The most specific of several maximally specific methods (JLS 15.12.2.5):
 * with override-equivalent signatures as members of `receiver`, the one that
 * is concrete, else, when all are abstract or default and their declarations
 * have the same erased parameter types, the method `preferredMethod` gives,
 * as an abstract method. None when the invocation is ambiguous.
 */
function mostSpecificOf(ctx: CompileContext, maximal: MethodOverload[], receiver: Type | undefined): MethodOverload | undefined {
  const members = maximal.map(m => memberOf(ctx, m, receiver));
  if (!members.every(x => members.every(y => isSubsignature(ctx, x, y) || isSubsignature(ctx, y, x)))) return undefined;
  const concrete = maximal.filter(m => !m.isAbstract && !isDefault(m));
  if (concrete.length > 0) return concrete.length === 1 ? concrete[0] : undefined;
  const erased = (m: MethodOverload) => m.paramTypes.map(t => typeToDescriptor(erasure(t))).join("");
  if (!maximal.every(m => erased(m) === erased(maximal[0]))) return undefined;
  const preferred = preferredMethod(ctx, members);
  if (!preferred) return undefined;
  // The invocation instantiates the declaration's type parameters, which the member's stand for.
  const declaration: Bindings = new Map(preferred.typeParams.map((p, i) => [p, typeVariable(preferred.m.typeParams![i])]));
  return { ...preferred.m, isAbstract: true, throwsTypes: preferred.throwsTypes.map(t => substitute(t, declaration) as ClassType) };
}

function signatureOf(m: MethodOverload): string {
  return `${m.owner.replace(/\//g, ".")}.${m.name}(${m.paramTypes.map(typeToDescriptor).join("")})`;
}

/**
 * Member methods named `method` of `ownerClass`, from the source being
 * compiled and from loaded class files: those it declares and inherits that
 * no other overrides or hides (JLS 8.4.8, 9.4.1). Methods with one signature
 * inherited from several supertypes are all members; the invocation picks
 * one of them (JLS 15.12.2.5). Constructors are not inherited.
 */
function memberMethods(ctx: CompileContext, ownerClass: string, method: string): readonly MethodOverload[] {
  const { methods } = membersOf(ctx, ownerClass);
  let known = methods.get(method);
  if (!known) {
    known = method === "<init>" ? declaredMethods(ctx, ownerClass, method) : methodsOfType(ctx, thisTypeOf(ctx, ownerClass), [ownerClass], method);
    methods.set(method, known);
  }
  return known;
}

/** The member methods named `method` of `self`, a class or interface type or an intersection of `owners` (JLS 4.9, 8.4.8, 9.4.1). */
function methodsOfType(ctx: CompileContext, self: ClassType, owners: string[], method: string): MethodOverload[] {
  const fromClass = isClassLike(ctx, self);
  return inheritedMethods(ctx, self, owners, method).flatMap(g => notOverridden(ctx, fromClass, g).map(x => x.m));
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
        access: accessOf(m, isInterface),
        isFinal: m.isFinal,
        isAbstract: m.implementation === "abstract",
        isInterface,
        isVarargs: !!m.isVarargs,
        decl: m,
        throwsTypes: m.throwsTypes,
      }));
  }
  const sigs = name === undefined
    ? knownMethodsDeclaredBy(owner)
    : knownMethodsOf(owner, name).map(sig => ({ name, sig }));
  return sigs.map(({ name: methodName, sig }) => {
    const generic = knownMethodGeneric(sig, methodName);
    return {
      owner,
      name: methodName,
      paramTypes: generic?.params ?? knownParamTypes(sig, methodName),
      returnType: generic?.returnType ?? sig.returnType,
      typeParams: generic?.typeParams,
      isStatic: !!sig.isStatic,
      isPrivate: !!sig.isPrivate,
      access: accessOf(sig, !!sig.isInterface),
      isFinal: sig.isFinal,
      isAbstract: !!sig.isAbstract,
      isInterface: !!sig.isInterface,
      isVarargs: !!sig.isVarargs,
      isSignaturePolymorphic: sig.isSignaturePolymorphic,
      throwsTypes: generic?.throwsTypes ?? sig.throws?.map(className => ({ className })),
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

/**
 * `m1` is more specific than `m2` for an invocation with arguments `args`, `n`
 * of them, of a receiver of type `receiver` (JLS 15.12.2.5): each parameter
 * type of `m1`, as a member of the receiver, is more specific than `m2`'s for
 * its argument, and for a variable arity invocation where `m2` has `n + 1`
 * parameters, `m1`'s `n + 1`th is a subtype of `m2`'s. Where `m2` is generic,
 * the parameter types of `m2` that mention its type parameters are
 * constraints on inference variables for them, which must be resolvable
 * (JLS 18.5.4); `m1`'s own type parameters stay type variables.
 */
function isMoreSpecific(
  ctx: CompileContext,
  m1: MethodOverload,
  m2: MethodOverload,
  n: number,
  varargs: boolean,
  args: (Expr | undefined)[],
  receiver: Type | undefined,
): boolean {
  const k = varargs && m2.paramTypes.length === n + 1 ? n + 1 : n;
  const [x1, x2] = [memberOf(ctx, m1, receiver), memberOf(ctx, m2, receiver)];
  const bs = new BoundSet(genericEnv(ctx));
  const theta = bs.introduce(x2.typeParams);
  const s = invocationParamTypes({ ...x1.m, paramTypes: x1.params }, k, varargs);
  const t = invocationParamTypes({ ...x2.m, paramTypes: x2.params.map(p => substitute(p, theta)) }, k, varargs);
  for (let i = 0; i < k; i++) {
    if (!(i < n ? reduceMoreSpecific(ctx, bs, s[i], t[i], args[i]) : bs.subtype(s[i], t[i]))) return false;
  }
  return !bs.failed && bs.resolveAll();
}

/**
 * Reduce, in `bs`, what makes parameter type `s` more specific than `t`, a
 * type that may mention its inference variables, for argument `e` (JLS
 * 18.5.4): for a proper `t`, `s` is more specific than it; for two unrelated
 * functional interface types, their function types are compared; otherwise
 * `s <: t`.
 */
function reduceMoreSpecific(ctx: CompileContext, bs: BoundSet, s: Type, t: Type, e: Expr | undefined): boolean {
  if (bs.isProper(t)) return isMoreSpecificFor(ctx, s, t, e) || bs.fail();
  if (!e || !functionTypeOf(ctx, s) || !functionTypeOf(ctx, t) || relatedInterfaces(ctx, s, t)) return bs.subtype(s, t);
  return reduceMoreSpecificFunction(ctx, bs, s, t, e);
}

/** Type `s` is more specific than type `t` for argument `e` (JLS 15.12.2.5): a subtype of it, or a functional interface type whose function type is more specific for `e`. */
function isMoreSpecificFor(ctx: CompileContext, s: Type, t: Type, e: Expr | undefined): boolean {
  if (isSubtypeOf(ctx, t, s)) return true;
  if (!e || interfacesOf(ctx, s).length === 0 || interfacesOf(ctx, t).length === 0 || relatedInterfaces(ctx, s, t)) return false;
  const bs = new BoundSet(genericEnv(ctx));
  return reduceMoreSpecificFunction(ctx, bs, s, t, e) && !bs.failed;
}

/** The interfaces of a type, as the functional interface rules count them: itself, or the interfaces of an intersection. */
function interfacesOf(ctx: CompileContext, t: Type): string[] {
  const ct = classTypeOf(t);
  return ct && !ct.typeVar ? memberTypes(ct).map(b => b.className).filter(c => isInterfaceType(ctx, c)) : [];
}

/** Whether an interface of `s` is a superinterface or subinterface of one of `t` (JLS 15.12.2.5, 18.5.4). */
function relatedInterfaces(ctx: CompileContext, s: Type, t: Type): boolean {
  const ti = interfacesOf(ctx, t);
  return interfacesOf(ctx, s).some(a => ti.some(b => isClassSupertype(ctx, a, b) || isClassSupertype(ctx, b, a)));
}

/**
 * Reduce what makes the function type of functional interface type `s` more
 * specific than that of `t` for argument `e` (JLS 15.12.2.5, 18.5.4): as many
 * type parameters with the same bounds and as many parameters, `t`'s
 * parameter types those of `s`, and a return type `RS` of `s` more specific
 * than `t`'s `RT` for the results of `e`. Where `s`'s function type mentions
 * its own type parameters and `t`'s is not proper there, no constraint can
 * name them, and `s` is not more specific.
 */
function reduceMoreSpecificFunction(ctx: CompileContext, bs: BoundSet, s: Type, t: Type, e: Expr): boolean {
  const [ms, ms0, mt] = [functionTypeOf(ctx, captured(ctx, s)), functionTypeOf(ctx, s), functionTypeOf(ctx, t)];
  if (!ms || !ms0 || !mt) return false;
  const [as, bt] = [ms.sam.typeParams ?? [], mt.sam.typeParams ?? []];
  if (as.length !== bt.length || ms.params.length !== mt.params.length) return false;
  const theta = (x: Type) => adaptTypeParams(as, bt, x);
  const own = (x: Type) => mentions(x, p => as.includes(p));
  for (let j = 0; j < as.length; j++) {
    const [x, y] = [as[j].bounds, bt[j].bounds];
    if (x.length !== y.length || x.some(own) && y.some(b => !bs.isProper(b))) return false;
    if (!x.every((b, i) => bs.equal(b, theta(y[i])))) return false;
  }
  for (let j = 0; j < ms.params.length; j++) {
    const [u, v] = [ms.params[j], mt.params[j]];
    if (own(u) && !bs.isProper(v)) return false;
    if (!bs.subtype(theta(v), u) || !bs.equal(theta(v), ms0.params[j])) return false;
  }
  const [rs, rt] = [ms.returnType, mt.returnType];
  if (own(rs) && !bs.isProper(rt)) return false;
  return reduceMoreSpecificResult(ctx, bs, rs, theta(rt), e);
}

/**
 * Reduce what makes return type `rs` more specific than `rt` for the results
 * of argument `e` (JLS 15.12.2.5, 18.5.4): for an explicitly typed lambda,
 * `rt` is void, the results take two functional interface types as an
 * argument does, the primitive one of the two is the kind of every result,
 * or else `rs <: rt`; for an exact method reference likewise with what its
 * compile-time declaration returns; for a conditional or switch expression,
 * for each of its results.
 */
function reduceMoreSpecificResult(ctx: CompileContext, bs: BoundSet, rs: Type, rt: Type, e: Expr): boolean {
  const results = resultExprs(e);
  if (results) return results.every(r => reduceMoreSpecificResult(ctx, bs, rs, rt, r));
  const subtype = () => rs !== "void" && bs.subtype(rs, rt);
  if (e.kind === "lambda" && !isImplicitLambda(e)) {
    if (rt === "void") return true;
    const values = lambdaResults(e);
    if (values.length === 0) return subtype();
    if (functionTypeOf(ctx, rs) && functionTypeOf(ctx, rt)) return values.every(v => reduceMoreSpecific(ctx, bs, rs, rt, v));
    const lctx = lambdaBodyContext(ctx, e, e.params.map(p => p.type!));
    const standalone = (v: Expr) => !isPolyArg(lctx, v);
    if (isPrimitiveType(rs) && isRefType(rt) && values.every(v => standalone(v) && isPrimitiveType(inferType(lctx, v)))) return true;
    if (isPrimitiveType(rt) && isRefType(rs) && values.every(v => !standalone(v) || isRefType(inferType(lctx, v)))) return true;
    return subtype();
  }
  if (e.kind === "methodRef") {
    const decl = exactMethodRefDeclaration(ctx, e);
    if (!decl) return false;
    if (rt === "void") return true;
    const declReturn = decl.name === "<init>" && !isArrayType(decl.returnType) ? OBJECT_TYPE : decl.returnType;
    if (isPrimitiveType(rs) && isRefType(rt) && isPrimitiveType(declReturn)) return true;
    if (isPrimitiveType(rt) && isRefType(rs) && isRefType(declReturn)) return true;
    return subtype();
  }
  return false;
}

/** The values a lambda body results in: its expression, or the values of its block's return statements (JLS 15.27.2). */
function lambdaResults(lambda: Expr & { kind: "lambda" }): Expr[] {
  if (lambda.bodyExpr) return [lambda.bodyExpr];
  const values: Expr[] = [];
  for (const s of lambda.bodyStmts ?? []) forEachNode(s, n => {
    if (n.kind === "return" && n.value) values.push(n.value);
    return n.kind !== "lambda";
  });
  return values;
}

/**
 * The compile-time declaration of an exact method reference (JLS 15.13.1):
 * the one accessible member method of the type it searches (methodRefSearch),
 * which a type name names without being raw, or the one constructor of a
 * class, neither variable arity nor generic without type arguments. None for
 * an inexact one.
 */
function exactMethodRefDeclaration(ctx: CompileContext, ref: Expr & { kind: "methodRef" }): MethodOverload | undefined {
  const { form, type } = methodRefSearch(ctx, ref);
  // `ArrayType::new` is exact, as a method that takes the length and returns the array (JLS 15.13.1).
  if (form === "new" && isArrayType(type)) return arrayCreation(ctx, type);
  const ct = classTypeOf(type);
  if (!ct) return undefined;
  if ((form === "type" || form === "new") && !ct.typeArgs && genericClassOf(ctx, ct.className)?.typeParams.length) return undefined;
  // Of the member methods accessible where the reference is (JLS 15.13.1); `super` is no qualifier (JLS 6.6.2.1).
  const qualifier = form === "super" ? undefined : ct.className;
  const methods = (form === "new" ? declaredMethods(ctx, ct.className, "<init>") : memberMethodsOfType(ctx, ct, ref.method))
    .filter(m => !accessError(ctx, m.owner, m.access, m.isStatic, { from: ctx.className, via: m.owner, qualifier }));
  const [m] = methods;
  return methods.length === 1 && !m.isVarargs && (!m.typeParams?.length || !!ref.typeArgs?.length) ? m : undefined;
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
 * `sub` is a subtype of `sup` (JLS 4.10), type arguments included, as far as
 * the source and the loaded classes tell: an unknown class is no subtype of
 * anything but itself and Object.
 */
function isSubtypeOf(ctx: CompileContext, sup: Type, sub: Type): boolean {
  return isSubtype(genericEnv(ctx), sup, sub);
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
    const [da, db] = typeNames(a, b);
    throw new Error(`Bad operand types for '${op}': ${da} and ${db}`);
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
      // The operands' types are captured (JLS 6.5.6.1), and one is cast to the other (JLS 15.21.3).
      return isCastable(ctx, captured(ctx, a), captured(ctx, b)) ? "boolean" : fail();
    }
  }
  return fail();
}

/** The fields of `owner` that `field`'s initializer may not use by simple name: itself and those declared after it with the same staticness (JLS 8.3.3). */
function forwardFields(owner: ClassDecl, field: FieldDecl): Set<string> {
  const fields = owner.fields.slice(owner.fields.indexOf(field));
  return new Set(fields.filter(f => f.isStatic === field.isStatic).map(f => f.name));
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
 * value for a non-void function type (JLS 15.12.2.2). A method reference
 * searches a method that takes the function type's arity. A class this
 * compiler cannot see stays a possible target. With `shapeOnly`, an explicitly typed
 * lambda's parameter types are left to inference (JLS 18.2.1).
 */
function isFunctionalArgCompatible(ctx: CompileContext, param: Type, arg: Expr, shapeOnly = false): boolean {
  const fn = functionTypeOf(ctx, param);
  if (!fn) {
    const cls = toInternalClassName(ctx, param);
    return !!cls && !isKnownClass(ctx, cls);
  }
  if (arg.kind === "methodRef") return supportsArity(ctx, arg, fn.params.length);
  if (arg.kind !== "lambda") return true;
  if (arg.params.length !== fn.params.length) return false;
  // An explicitly typed lambda's parameter types are the function type's (JLS 15.27.3).
  if (!shapeOnly && !arg.params.every((p, i) => !p.type || isSameType(ctx, p.type, fn.params[i]))) return false;
  const isVoid = fn.returnType === "void";
  if (arg.bodyExpr) {
    if (isVoid) return isStatementExpression(arg.bodyExpr);
    if (arg.params.length > 0) return true;
    return functionalArgResultType(ctx, arg, []) !== "void";
  }
  // A block body is void-compatible when no return has a value, and value-compatible
  // when every one has and the body cannot complete normally (JLS 15.27.2).
  const body = arg.bodyStmts ?? [];
  const returns: Stmt[] = [];
  for (const s of body) forEachNode(s, n => n.kind === "lambda" ? false : void (n.kind === "return" && returns.push(n)));
  const valued = returns.filter(r => r.kind === "return" && r.value).length;
  if (isVoid) return valued === 0;
  return valued === returns.length && !canCompleteNormally(body);
}

/**
 * Whether method reference `ref` may target a function type of arity `n`
 * (JLS 15.12.2.1): one of the methods it searches (JLS 15.13.1) takes `n`
 * arguments, or `n - 1` for an instance method that a type name refers to,
 * which takes the first as its receiver; an array's constructor takes one.
 */
function supportsArity(ctx: CompileContext, ref: Expr & { kind: "methodRef" }, n: number): boolean {
  const takes = (m: MethodOverload, k: number) => m.isVarargs ? k >= m.paramTypes.length - 1 : m.paramTypes.length === k;
  const { form, type } = methodRefSearch(ctx, ref);
  if (form === "new" && isArrayType(type)) return n === 1;
  const ct = classTypeOf(type);
  if (!ct || !memberTypes(ct).every(b => isKnownClass(ctx, b.className))) return true;
  if (form === "new") return declaredMethods(ctx, ct.className, "<init>").some(m => takes(m, n));
  const methods = memberMethodsOfType(ctx, ct, ref.method);
  return form === "type"
    ? methods.some(m => m.isStatic ? takes(m, n) : takes(m, n - 1))
    : methods.some(m => !m.isStatic && takes(m, n));
}

/** An expression that may stand as a statement (JLS 14.8), as a void lambda body must. */
function isStatementExpression(e: Expr): boolean {
  return e.kind === "call" || e.kind === "newExpr" || e.kind === "assign";
}

/**
 * Whether an argument `argExpr` of type `arg` is compatible with `param` in a
 * strict invocation context (identity and widening), or with `loose` in a
 * loose one (boxing or unboxing too) (JLS 5.3, 15.12.2.2–3). A conditional or
 * switch that is a poly expression is compatible when each of its results is.
 */
function isInvocationCompatible(ctx: CompileContext, param: Type, a: Arg, loose: boolean): boolean {
  const argExpr = a.expr;
  if (argExpr && isFunctionalArg(argExpr)) return isFunctionalArgCompatible(ctx, param, argExpr);
  const poly = argExpr && polyResults(ctx, argExpr)?.every(r => isInvocationCompatible(ctx, param, argOf(ctx, r, a.result), loose));
  if (poly !== undefined) return poly;
  const inv = argExpr && polyInvocation(ctx, argExpr);
  if (inv) return isPolyCompatible(ctx, inv, param, loose);
  const arg = checkedType(a, param);
  if (isPrimitiveType(param) && isPrimitiveType(arg) && isPrimitiveWidening(param, arg)) return true;
  // A reference converts by widening, and a raw type to a parameterization of it by unchecked conversion (JLS 5.3).
  if (!isPrimitiveType(param) && !isPrimitiveType(arg) && (isWideningReference(ctx, param, arg) || isUncheckedConvertible(genericEnv(ctx), param, arg))) return true;
  if (!loose) return false;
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
  const poly = polyResults(ctx, expr)?.every(e => isAssignableTo(ctx, target, e));
  if (poly !== undefined) return poly;
  const m = polyCandidate(ctx, expr);
  if (m) return hasInvocationType(ctx, m, target, expr);
  const type = expressionType(ctx, expr);
  if (isInvocationCompatible(ctx, target, { type }, true)) return true;
  const narrowed = isPrimitiveType(target) ? target : unboxedType(ctx, target);
  if (narrowed !== "byte" && narrowed !== "short" && narrowed !== "char") return false;
  if (type !== "byte" && type !== "short" && type !== "char" && type !== "int") return false;
  const value = constantValue(ctx, expr);
  return typeof value === "number" && narrowPrimitive(value, narrowed) === value;
}

/**
 * A conditional that is neither boolean nor numeric (JLS 15.25): in an
 * assignment or invocation context it is a poly expression, and the target
 * type must accept each operand. Its operands classify it before any of them
 * is typed in a context, so that classifying it infers nothing.
 */
function isReferenceConditional(ctx: CompileContext, expr: Expr): expr is Expr & { kind: "ternary" } {
  return expr.kind === "ternary" && !(isBooleanOrNumeric(ctx, expr.thenExpr) && isBooleanOrNumeric(ctx, expr.elseExpr));
}

/**
 * Whether operand `e` of a conditional is a boolean or numeric expression
 * (JLS 15.25), as javac classifies it, not telling the two apart: a lambda
 * or method reference is neither; an instance creation is by its class; a
 * method invocation by the return type of the method it chooses as a member
 * of the type it searches, its own type parameters not instantiated; a
 * conditional or switch by its operands or results; and an expression of
 * standalone form by its type. A null literal is either, so `b ? 1 : null`
 * is an Integer.
 */
function isBooleanOrNumeric(ctx: CompileContext, e: Expr): boolean {
  const primitiveOrBoxed = (t: Type) => !classTypeOf(t)?.typeVar && (isPrimitiveType(t) || !!unboxedType(ctx, t));
  switch (e.kind) {
    case "nullLit": return true;
    case "lambda":
    case "methodRef": return false;
    case "ternary": return isBooleanOrNumeric(ctx, e.thenExpr) && isBooleanOrNumeric(ctx, e.elseExpr);
    case "switchExpr": {
      let all = true;
      visitSwitchResults(e, r => { all &&= isBooleanOrNumeric(ctx, r); });
      return all;
    }
    case "newExpr": return primitiveOrBoxed({ className: newExprType(ctx, e).className });
    case "call": {
      const m = resolveCall(ctx, e).method;
      return primitiveOrBoxed(m.inference?.returnType ?? m.invocation?.resultType ?? m.returnType);
    }
    default: return primitiveOrBoxed(inferType(ctx, e));
  }
}

/** A method invocation of a method that returns void, the one expression with no value (JLS 15.12.3). */
function isVoidCall(ctx: CompileContext, e: Expr): boolean {
  return e.kind === "call" && resolveCall(ctx, e).method.returnType === "void";
}

/** Visit each result expression and yielded value of a switch expression. */
function visitSwitchResults(expr: Expr & { kind: "switchExpr" }, visit: (result: Expr) => void): void {
  for (const c of expr.cases) {
    if (c.expr) visit(c.expr);
    for (const s of c.stmts ?? []) forEachNode(s, n => {
      if (n.kind === "yield") visit(n.value);
      return n.kind !== "switchExpr" && n.kind !== "lambda";
    });
  }
}

/** The error for a lambda or method reference whose target type has no function type (JLS 9.9, 15.27.3, 15.13.2). */
function notFunctional(target: Type): Error {
  return new Error(classTypeOf(target)?.bounds
    ? "incompatible types: bad intersection type target for lambda or method reference"
    : `incompatible types: ${typeName(target)} is not a functional interface`);
}

/** Two types as an error message names them: by their descriptors, or with their type arguments where those are all that tells them apart. */
function typeNames(a: Type, b: Type): [string, string] {
  const [da, db] = [typeToDescriptor(a), typeToDescriptor(b)];
  return da === db ? [typeText(a), typeText(b)] : [da, db];
}

function checkAssignable(ctx: CompileContext, target: Type, expr: Expr, what: string): void {
  if (!isAssignableTo(ctx, target, expr)) {
    if (isFunctionalArg(expr) && !functionTypeOf(ctx, target)) {
      throw notFunctional(target);
    }
    const [from, to] = typeNames(inferType(ctx, expr), target);
    throw new Error(`Type mismatch for ${what}: cannot assign ${from} to ${to}`);
  }
}

/** Casting context (JLS 5.5). */
function isCastable(ctx: CompileContext, target: Type, type: Type): boolean {
  // A cast to or from a type variable is one to or from its bound, and one to or from an intersection type to or from each of its types (JLS 5.5.1).
  const [t, s] = [classTypeOf(target), classTypeOf(type)];
  if (t && (t.typeVar || t.bounds)) return boundTypes(t).every(b => isCastable(ctx, b, type));
  if (s && (s.typeVar || s.bounds)) return boundTypes(s).every(b => isCastable(ctx, target, b));
  if (isPrimitiveType(target) && isPrimitiveType(type)) {
    return target === type || (target !== "boolean" && type !== "boolean");
  }
  if (isPrimitiveType(target)) {
    const unboxed = unboxedType(ctx, type);
    return unboxed ? isPrimitiveWidening(target, unboxed) : isWideningReference(ctx, type, boxedType(target)!);
  }
  if (isPrimitiveType(type)) return isWideningReference(ctx, target, boxedType(type)!);
  // No two supertypes of the types are provably distinct parameterizations of one generic class (JLS 5.5.1). javac
  // casts still when the type whose erasure is a subtype of the other's is a subtype of it (`Types.isCastable`).
  if (s && t && hasDistinctParameterizations(genericEnv(ctx), s, t)) {
    if (genericEnv(ctx).supertypesOf(s.className).includes(t.className)) return isSubtypeOf(ctx, t, s);
    return genericEnv(ctx).supertypesOf(t.className).includes(s.className) && isSubtypeOf(ctx, s, t);
  }
  if (type === "null" || isWideningReference(ctx, target, type) || isWideningReference(ctx, type, target)) return true;
  if (isArrayType(target) && isArrayType(type)) {
    return !isPrimitiveType(target.array) && !isPrimitiveType(type.array) && isCastable(ctx, target.array, type.array);
  }
  if (isArrayType(target) || isArrayType(type)) return false;
  return classesCastable(genericEnv(ctx), toInternalClassName(ctx, type) ?? "", toInternalClassName(ctx, target) ?? "");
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

// Infer the type of an expression (best-effort)
function inferType(ctx: CompileContext, expr: Expr, target?: Type): Type {
  switch (expr.kind) {
    case "intLit": return "int";
    case "longLit": return "long";
    case "floatLit": return "float";
    case "doubleLit": return "double";
    case "charLit": return "char";
    case "stringLit": return "String";
    case "boolLit": return "boolean";
    case "nullLit": return "null";
    case "this": return expr.qualifier ? thisTypeOf(ctx, expr.qualifier) : thisType(ctx);
    case "ident": {
      // A local may be typed before the code that declares it is compiled, as a switch expression's results are.
      const sym = symOf.get(expr);
      if (sym) return localType(ctx, sym);
      const resolved = requireName(ctx, expr.name, expr);
      return "slot" in resolved ? resolved.type : resolved.valueType;
    }
    case "assign": return inferType(ctx, expr.target);
    case "ctorCall": return "void";
    case "super":
    case "typeRef":
      throw new Error(`'${expr.kind === "super" ? "super" : "a type"}' is not an expression`);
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
      if (expr.body) {
        if (expr.typeArgs?.length === 0) newExprInvocation(ctx, expr, target);
        return { className: expr.body.name };
      }
      return created.typeArgs?.length !== 0 ? created : newExprInvocation(ctx, expr, target).resultType;
    }
    case "call": return invocationOf(ctx, resolveCall(ctx, expr).method, target, expr).resultType;
    case "fieldAccess": {
      if (expr.field === "length" && !staticClassRefOf(ctx, expr.object) && arrayView(inferType(ctx, expr.object))) return "int";
      return resolveFieldAccessTarget(ctx, expr).valueType;
    }
    case "cast": return expr.type;
    case "instanceof": return "boolean";
    case "arrayAccess": {
      const arrType = inferType(ctx, expr.array);
      if (!isArrayType(arrType)) throw new Error(`Array required, but ${typeName(arrType)} found`);
      if (unaryPromotion(ctx, inferType(ctx, expr.index, "int")) !== "int") {
        throw new Error(`Array index must be an int, not ${typeToDescriptor(inferType(ctx, expr.index, "int"))}`);
      }
      return arrType.array;
    }
    case "arrayInit":
    case "newArray": return expr.type;
    case "ternary": return mergeTernaryType(ctx, inferType(ctx, expr.thenExpr), inferType(ctx, expr.elseExpr), expr.thenExpr, expr.elseExpr);
    case "switchExpr": {
      let current: Type | undefined;
      visitSwitchResults(expr, e => {
        const t = inferType(ctx, e);
        current = current ? mergeTernaryType(ctx, current, t, undefined, e) : t;
      });
      return current ?? OBJECT_TYPE;
    }
    case "lambda": return { className: "java/lang/Object" };
    case "methodRef": return { className: "java/lang/Object" };
    // C.class is a Class<C>, and p.class for a primitive type a Class of its wrapper class (JLS 15.8.2).
    case "classLit": return { className: "java/lang/Class", typeArgs: [expr.type === "void" ? { className: "java/lang/Void" } : boxedType(expr.type) ?? expr.type] };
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

/** Push a new array of `elemType` holding `elements`, each converted to `elementTarget`, the type each targets. */
function emitArrayOf(ctx: CompileContext, emitter: BytecodeEmitter, elemType: Type, elements: Expr[], elementTarget = elemType): void {
  emitIntConst(ctx, emitter, elements.length);
  emitNewArray(ctx, emitter, elemType);
  elements.forEach((element, i) => {
    emitter.emit(0x59); // dup
    emitIntConst(ctx, emitter, i);
    compileExpr(ctx, emitter, element, elementTarget);
    emitter.emit(arrayStoreOpcode(elemType));
  });
}

/** The index of an array access, promoted to int (JLS 15.10.3); inferring the access checks its type. */
function compileIndex(ctx: CompileContext, emitter: BytecodeEmitter, access: Expr & { kind: "arrayAccess" }): void {
  inferType(ctx, access);
  compileExpr(ctx, emitter, access.index, "int");
}

function emitArrayCreation(ctx: CompileContext, emitter: BytecodeEmitter, type: ArrayType, dims: Expr[]): void {
  for (const dim of dims) {
    const dimType = inferType(ctx, dim, "int");
    if (unaryPromotion(ctx, dimType) !== "int") {
      throw new Error(`Array dimension must be an int, not ${typeToDescriptor(dimType)}`);
    }
    compileExpr(ctx, emitter, dim, "int");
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
  varargs: boolean | undefined,
  types: Type[],
): void {
  const fixed = varargs ? paramTypes.length - 1 : args.length;
  // Each argument targets the parameter type of this invocation, `types`, with type arguments substituted (JLS
  // 15.12.3), which a lambda or method reference takes its function type from (JLS 15.27.3) and a poly invocation its type.
  args.slice(0, fixed).forEach((arg, i) => compileExpr(ctx, emitter, arg, types[i]));
  if (!varargs) return;
  const element = (types[types.length - 1] as ArrayType).array;
  // The array is of the erasure of this invocation's parameter type (JLS 15.12.4.2): `new String[]` for `X...` with String for X.
  emitArrayOf(ctx, emitter, erasure(element), args.slice(fixed), element);
}

/**
 * Compile `expr`, converted to `target` when given (JLS 5.2, 5.3), returning
 * the type of the value left on the stack. Every way of producing a value
 * goes through this one conversion.
 */
function compileExpr(ctx: CompileContext, emitter: BytecodeEmitter, expr: Expr, target?: Type): Type {
  const produced = emitValue(ctx, emitter, expr, target);
  if (!target) return produced;
  emitAssignmentConversion(ctx, emitter, produced, target);
  return target;
}

/** The value of `expr`, returning its type; a poly expression takes `expectedType` as its own. */
function emitValue(ctx: CompileContext, emitter: BytecodeEmitter, expr: Expr, expectedType?: Type): Type {
  // A constant expression compiles to its value, a String one to an interned string (JLS 13.1, 15.29).
  const folds = ["ident", "fieldAccess", "binary", "unary", "ternary", "cast"].includes(expr.kind);
  const constant = folds ? constantValue(ctx, expr) : undefined;
  if (constant !== undefined) {
    const type = inferType(ctx, expr);
    emitConstant(ctx, emitter, constant, type);
    return type;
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
      const target = expr.qualifier ?? ctx.className;
      if (!expr.implicit) checkObjectUse(ctx, placeOfNode(expr), target, THIS_USE);
      emitInstance(ctx, emitter, target);
      break;
    }
    case "ident": {
      const resolved = requireName(ctx, expr.name, expr);
      if ("slot" in resolved) emitLoadLocalByType(emitter, resolved.slot, resolved.type);
      else emitFieldRead(ctx, emitter, resolved);
      break;
    }
    case "assign":
      return compileAssign(ctx, emitter, expr, true);
    case "binary": {
      binaryType(ctx, expr.op, inferType(ctx, expr.left), inferType(ctx, expr.right));
      if (CONDITION_OPERATORS.has(expr.op)) {
        emitConditionValue(ctx, emitter, expr);
      } else if (inferType(ctx, expr) === "String") {
        compileStringConcat(ctx, emitter, expr);
      } else {
        emitBinaryOperation(ctx, emitter, expr.op, compileExpr(ctx, emitter, expr.left), expr.right);
      }
      break;
    }
    case "unary": {
      const promoted = inferType(ctx, expr);
      if (expr.op === "!") {
        emitConditionValue(ctx, emitter, expr);
        break;
      }
      compileExpr(ctx, emitter, expr.operand, promoted);
      if (expr.op === "-") {
        emitter.emit(0x74 + TYPE_OPCODE_OFFSET[promoted as string]); // ineg, lneg, fneg, dneg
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
    case "newExpr":
      return compileNew(ctx, emitter, expr, expectedType);
    case "call":
      return compileCall(ctx, emitter, expr, undefined, expectedType);
    case "ctorCall":
      throw new Error("An explicit constructor invocation is a statement of a constructor body");
    case "fieldAccess":
      compileFieldAccess(ctx, emitter, expr);
      break;
    case "cast": {
      const functional = contextTarget(ctx, expr, expr.expr, expectedType, {});
      if (functional !== undefined) {
        compileExpr(ctx, emitter, expr.expr, functional);
        break;
      }
      const srcType = inferType(ctx, expr.expr);
      if (!isCastable(ctx, expr.type, captured(ctx, srcType))) {
        const [from, to] = typeNames(srcType, expr.type);
        throw new Error(`Invalid cast from ${from} to ${to}`);
      }
      const produced = expr.expr.kind === "call" ? compileCall(ctx, emitter, expr.expr, expr.type) : compileExpr(ctx, emitter, expr.expr);
      emitCastConversion(ctx, emitter, produced, expr.type);
      break;
    }
    case "instanceof":
      emitConditionValue(ctx, emitter, expr);
      break;
    case "newArray": {
      emitArrayCreation(ctx, emitter, expr.type, expr.dims);
      break;
    }
    case "arrayInit": {
      const elemType = expr.type.array;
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
    case "ternary": {
      // cond ? thenExpr : elseExpr
      if (isVoidCall(ctx, expr.thenExpr) || isVoidCall(ctx, expr.elseExpr)) {
        throw new Error("Ternary branches must have values");
      }
      // Each operand is converted to the type of the conditional; a reference
      // conditional in a context with a target type takes that type (JLS 15.25).
      const resultType = expectedType && isReferenceConditional(ctx, expr) ? expectedType : inferType(ctx, expr);
      const patchElse = emitCondJump(ctx, emitter, expr.cond, false);
      compileExpr(ctx, emitter, expr.thenExpr, resultTarget(ctx, expr, expectedType, expr.thenExpr));
      const patchEnd = emitter.emitBranch(0xa7);
      emitter.patchBranch(patchElse, emitter.pc);
      compileExpr(ctx, emitter, expr.elseExpr, resultTarget(ctx, expr, expectedType, expr.elseExpr));
      emitter.patchBranch(patchEnd, emitter.pc);
      return resultType;
    }
    case "switchExpr":
      // In an assignment or invocation context the switch is a poly expression whose
      // results are converted to the target type (JLS 15.28.1).
      return compileSwitch(ctx, emitter, expr.selector, expr.cases, undefined, expectedType ?? inferType(ctx, expr), expectedType === undefined);
    case "lambda": {
      if (!expectedType) throw new Error("Lambda expression requires target type context");
      const typed = typedLambdaTargets.get(expr);
      if (typed && !identicalTypes(typed, expectedType)) {
        throw new Error(`internal error: a lambda typed for ${typeText(typed)} is compiled for ${typeText(expectedType)}`);
      }
      const { sig, fn } = functionalSigForType(ctx, expectedType);
      // A lambda cannot implement a generic method (JLS 15.27.3).
      if (fn.sam.typeParams?.length) throw new Error(`invalid functional descriptor for lambda expression: method ${fn.sam.name} is generic`);
      if (expr.params.length !== fn.params.length) {
        throw new Error(`Lambda parameter count mismatch: expected ${fn.params.length}, got ${expr.params.length}`);
      }
      const params = expr.params.map((p, i): ParamDecl => {
        const sym = symOf.get(p)!;
        const decl: ParamDecl = { name: p.name, type: p.type ?? fn.params[i] };
        symOf.set(decl, sym);
        return decl;
      });
      const body: Stmt[] = expr.bodyStmts ?? [fn.returnType === "void"
        ? { kind: "exprStmt", expr: expr.bodyExpr! }
        : { kind: "return", value: expr.bodyExpr! }];
      emitFunctionObject(ctx, emitter, fn, sig, capturesOf.get(expr) ?? [], params, body);
      break;
    }
    case "methodRef": {
      if (!expectedType) throw new Error("Method reference requires target type context");
      compileMethodRef(ctx, emitter, expr, expectedType);
      break;
    }
    case "classLit":
      emitClassLiteral(ctx, emitter, expr.type);
      break;
    case "super":
    case "typeRef":
      throw new Error(`'${expr.kind === "super" ? "super" : "a type"}' is not an expression`);
    default:
      throw new Error(`Unsupported expression: ${(expr as Expr).kind}`);
  }
  return inferType(ctx, expr);
}

/** The type of a variable `sym` as its declaration or its compilation gave it, where no method's context is needed. */
function symType(sym: LocalSym): Type {
  return sym.type ?? inferredLocalTypes.get(sym) ?? OBJECT_TYPE;
}

/** Push the value of local variable `sym`. */
function emitLoadLocal(ctx: CompileContext, emitter: BytecodeEmitter, sym: LocalSym): void {
  const access = localAccess(ctx, sym);
  if ("slot" in access) emitLoadLocalByType(emitter, access.slot, access.type);
  else emitFieldRead(ctx, emitter, access);
}

/**
 * What a constructor of `cls` takes besides the parameters it declares: the
 * enclosing instance of an inner class first (JLS 8.1.3, 15.9.2), which its
 * object holds in `this$0` (`outer`, the class of that instance), except
 * that a class declared in the early construction context of its enclosing
 * class takes the enclosing instance of the object being constructed, which
 * it can use, as javac's does (heldEnclosingClass); then, of
 * an anonymous class `o.new C() {...}`, the value of `o`, of C's enclosing
 * class, which it passes on as the enclosing instance of its superclass
 * (JLS 15.9.5.1); and the local variables a local or anonymous class
 * captures last.
 */
function constructorExtras(ctx: CompileContext, cls: string): { outer?: string; qualifier?: string; captures: LocalSym[] } {
  const decl = ctx.classDecls.get(cls);
  if (!decl) {
    const outer = getKnownClassInfo(cls)?.outer;
    return outer ? { outer, captures: [] } : { captures: [] };
  }
  const qualifier = qualifiedBodies.has(decl) ? constructorExtras(ctx, decl.superClass).outer : undefined;
  const outer = heldEnclosingClass(ctx, decl);
  return { ...outer ? { outer } : {}, ...qualifier ? { qualifier } : {}, captures: capturesOf.get(decl) ?? [] };
}

/** The class of the enclosing instance an object of `decl` holds (constructorExtras). */
function heldEnclosingClass(ctx: CompileContext, decl: ClassDecl): string | undefined {
  if (!decl.hasEnclosingInstance) return undefined;
  if (!decl.inEarlyConstruction) return decl.outer;
  const constructed = ctx.classDecls.get(decl.outer!);
  return constructed && heldEnclosingClass(ctx, constructed);
}

/**
 * The class whose lexically enclosing instance a constructor of `owner`
 * takes as its enclosing instance (constructorExtras), invoked by `site` at
 * `place`, after checking that the source may create an object of `owner`
 * there (JLS 15.9.2, 8.8.7.1), whatever the JVM passes it. `this(...)`
 * passes on what its constructor took. An anonymous class's is the object
 * that creates it, if any. A local class declared in a static context has
 * none, and is created only in the static method, field or initializer that
 * declares it; an inner local class is not created in a static context,
 * and its is the instance of the class that declares it. An inner member
 * class's is the instance of the innermost class around the creation, or
 * around the class whose constructor invokes its constructor as a
 * superclass's, that has it as a member (JLS 15.9.2, 8.8.7.1), which the
 * code must be able to use (checkObjectUse). As javac does, that is the
 * class that declares it or a subclass of that class, even where the
 * member class is private or hidden there and so not inherited (JLS 8.2,
 * 8.5). None for a class that takes no enclosing instance.
 */
function enclosingInstanceOfCreation(ctx: CompileContext, place: Place, owner: string, site: "new" | "super" | "this"): string | undefined {
  const decl = ctx.classDecls.get(owner);
  const held = constructorExtras(ctx, owner).outer;
  if (site === "this" || decl?.simpleName === "") return held;
  if (decl?.isLocal && !decl.isStatic) {
    const cannot = () => new Error(`local class ${decl.simpleName} cannot be instantiated from a static context`);
    if (!decl.hasEnclosingInstance) {
      if (place.staticDecl !== staticDeclOf(decl)) throw cannot();
      return undefined;
    }
    if (place.isStatic) throw cannot();
    if (lexicalChain(ctx, decl.outer!).staticBetween) throw new Error(`No enclosing instance of type ${decl.outer!.replace(/\//g, ".")} is in scope`);
    return held;
  }
  if (!held) return undefined;
  if (place.isStatic) throw new Error(`Non-static ${THIS_USE.what} cannot be referenced from a static context`);
  for (let cls = site === "super" ? enclosingClass(ctx, ctx.className) : ctx.className; cls; cls = enclosingClass(ctx, cls)) {
    if (!isClassSupertype(ctx, held, cls)) continue;
    checkObjectUse(ctx, place, cls, THIS_USE);
    return cls;
  }
  throw new Error(`No enclosing instance of type ${held.replace(/\//g, ".")} is in scope`);
}

function constructorDescriptor(ctx: CompileContext, cls: string, params: Type[]): string {
  return methodTypeDescriptor(jvmParameters(ctx, cls, "<init>", params.map(type => ({ type }))).map(p => p.type), "void");
}

const ACC_FINAL = 0x0010, ACC_SYNTHETIC = 0x1000, ACC_MANDATED = 0x8000;

/**
 * A parameter of a method as the JVM passes it (JVMS 4.3.3), as javac's
 * MethodSymbol has it: an enclosing instance (`outer`), or an enum's name
 * and ordinal (`extra`), it passes before the parameters of the method's
 * type (`declared`, JLS 8.4.1), and the variables a local class captures
 * after them (`captured`). Its flags are those of the MethodParameters
 * attribute (JVMS 4.7.24): synthetic when the language does not have it,
 * mandated when it is implicit in the source (JLS 13.1).
 */
interface JvmParameter {
  kind: "outer" | "extra" | "declared" | "captured";
  type: Type;
  name?: string;
  flags: number;
}

/**
 * The parameters method `name` of class `cls`, declaring `params`, takes in
 * the JVM. Its descriptor, its Signature attribute and its MethodParameters
 * attribute are each made from these, as javac makes them from its symbol.
 */
function jvmParameters(ctx: CompileContext, cls: string, name: string, params: readonly Pick<ParamDecl, "type" | "name" | "isFinal" | "origin">[]): JvmParameter[] {
  const own = params.map((p): JvmParameter => ({
    kind: p.origin === "synthetic" ? "extra" : "declared", type: p.type, ...p.name ? { name: p.name } : {},
    flags: (p.isFinal ? ACC_FINAL : 0) | (p.origin === "synthetic" ? ACC_SYNTHETIC : p.origin === "mandated" ? ACC_MANDATED : 0),
  }));
  if (name !== "<init>") return own;
  const { outer, qualifier, captures } = constructorExtras(ctx, cls);
  // The enclosing instance is mandated to the constructor of an anonymous class and of an inner class that is not
  // private (JLS 8.8.1, 15.9.5.1); javac makes it synthetic to the others (Lower.outerThisDef).
  const decl = ctx.classDecls.get(cls);
  const mandated = !decl || decl.simpleName === "" || decl.access !== "private";
  return [
    ...outer ? [{ kind: "outer" as const, type: { className: outer }, flags: ACC_FINAL | (mandated ? ACC_MANDATED : ACC_SYNTHETIC) }] : [],
    // The qualifier an anonymous class passes on to its superclass constructor is a parameter of its constructor's type.
    ...qualifier ? [{ kind: "declared" as const, type: { className: qualifier }, flags: 0 }] : [],
    ...own,
    ...captures.map(sym => ({ kind: "captured" as const, type: symType(sym), flags: ACC_FINAL | ACC_SYNTHETIC })),
  ];
}

/**
 * Invoke constructor `target` of `owner` on the object on the stack with
 * `args`, passing what `constructorExtras` adds: the value of the qualifier
 * `outer`, which must not be null (JLS 15.9.4), as the enclosing instance of
 * an inner class or the qualifier an anonymous class takes, and otherwise
 * the lexically enclosing instance `enclosingInstanceOfCreation` chooses
 * for `site`, the creation or explicit constructor invocation it is, at `place`.
 */
function emitConstructorCall(ctx: CompileContext, emitter: BytecodeEmitter, owner: string, site: "new" | "super" | "this", place: Place, callee: { paramTypes: Type[]; varargs?: boolean }, inv: InvocationType, args: Expr[], outer?: Expr): void {
  const extras = constructorExtras(ctx, owner);
  // A qualified creation of an inner member class has the qualifier's value for its enclosing instance (JLS 15.9.2).
  const qualified = !!outer && !extras.qualifier;
  const enclosing = qualified ? undefined : enclosingInstanceOfCreation(ctx, place, owner, site);
  if (extras.outer && !qualified) {
    if (!enclosing) throw new Error(`internal error: no enclosing instance chosen for ${owner.replace(/\//g, ".")}`);
    emitInstance(ctx, emitter, enclosing);
  }
  if (outer) {
    if (!extras.outer && !extras.qualifier) throw new Error(`${owner.replace(/\//g, ".")} is not an inner class`);
    compileExpr(ctx, emitter, outer);
    emitter.emit(0x59); // dup
    emitter.emitInvoke(0xb8, ctx.cp.addMethodref("java/util/Objects", "requireNonNull", "(Ljava/lang/Object;)Ljava/lang/Object;"));
    emitter.emit(0x57); // pop
  }
  compileCallArgs(ctx, emitter, args, callee.paramTypes, callee.varargs, inv.paramTypes);
  for (const sym of extras.captures) emitLoadLocal(ctx, emitter, sym);
  emitter.emitInvoke(0xb7, ctx.cp.addMethodref(owner, "<init>", constructorDescriptor(ctx, owner, callee.paramTypes)));
}

/** The superclass constructor an anonymous class's creation chose (JLS 15.9.5.1). */
const anonymousSuperConstructors = new WeakMap<ClassDecl, MethodOverload>();

/**
 * The constructor of anonymous class `decl` (JLS 15.9.5.1), as javac makes
 * it: the superclass constructor `cs` its creation chose, as a member of its
 * superclass type, with type parameters of its own where `cs` is generic.
 * Its declaration and its invocation both take it from here.
 */
function anonymousConstructorType(ctx: CompileContext, decl: ClassDecl): Member & { varargs: boolean } {
  const cs = anonymousSuperConstructors.get(decl);
  if (!cs) throw new Error(`Anonymous class ${decl.name} is created nowhere`);
  return { ...memberOf(ctx, cs, decl.superType ?? { className: decl.superClass }, true), varargs: cs.isVarargs };
}

/** `new C(...)`, `outer.new C(...)` or an anonymous class instance creation (JLS 15.9.4). */
/**
 * The class `expr` creates and the constructor it invokes; an anonymous
 * class's constructor takes what the superclass constructor the arguments
 * select takes (JLS 15.9.3, 15.9.5.1).
 */
function newExprTarget(ctx: CompileContext, expr: Expr & { kind: "newExpr" }): { cls: string; created: ClassType; target: ResolvedMethodCandidate } {
  return untargeted(newExprTargets, ctx, expr, () => {
    const created = newExprType(ctx, expr);
    const anonymous = expr.body;
    // What cannot be instantiated is reported before its constructors are looked at (JLS 15.9.1).
    if (!anonymous && typeInfo(ctx, created.className)?.isAbstract) {
      throw new Error(`${created.className.replace(/\//g, ".")} is abstract; cannot be instantiated`);
    }
    if (ctx.classDecls.get(created.className)?.kind === "enum" && !enumConstantCreations.has(expr)) throw new Error("Enum classes may not be instantiated");
    if (!anonymous) return { cls: created.className, created, target: constructorTarget(ctx, created.className, expr.args, created) };
    const ofInterface = anonymous.superClass === "java/lang/Object" && !!anonymous.interfaces?.length;
    // The anonymous class's constructor invokes the superclass constructor (JLS 15.9.5.1, 6.6.2.2).
    const site: CallSite = { from: anonymous.name, unqualified: true };
    const superTarget = ofInterface
      ? constructorTarget(ctx, "java/lang/Object", expr.args, undefined, site)
      : constructorTarget(ctx, anonymous.superClass, expr.args, created, site);
    // An interface's type arguments are inferred as if it had a constructor without parameters (JLS 15.9.3).
    const inference = ofInterface && created.typeArgs?.length === 0
      ? inferApplicability(ctx, notionalConstructor(created.className), "strict", created, [])
      : superTarget.inference;
    return { cls: anonymous.name, created, target: { ...superTarget, owner: anonymous.name, ...inference ? { inference } : {} } };
  });
}

const newExprTargets = new WeakMap<Expr, Untargeted<ReturnType<typeof newExprTarget>>>();

/**
 * The invocation type of class instance creation `expr` in a context of type
 * `type` (JLS 15.9.3). An anonymous class takes from it the parameter types
 * of its constructor, and from a diamond its supertype (JLS 15.9.5).
 */
function newExprInvocation(ctx: CompileContext, expr: Expr & { kind: "newExpr" }, type?: Type): InvocationType {
  const { created, target } = newExprTarget(ctx, expr);
  const anonymous = expr.body;
  // The anonymous class's own type is no target its supertype can be inferred from.
  const context = anonymous && classTypeOf(type ?? "void")?.className === anonymous.name ? undefined : type;
  const inv = invocationOf(ctx, target, context, expr);
  if (!anonymous) return inv;
  const ofInterface = anonymous.superClass === "java/lang/Object" && !!anonymous.interfaces?.length;
  anonymousSuperConstructors.set(anonymous, ofInterface ? notionalConstructor("java/lang/Object") : target.inference!.m);
  if (created.typeArgs?.length === 0) setAnonymousSupertype(ctx, anonymous, inv.resultType as ClassType, context !== undefined);
  return inv;
}

/** The constructor without parameters that an interface is taken to have, for a diamond of an anonymous class that implements it (JLS 15.9.3). */
function notionalConstructor(iface: string): MethodOverload {
  return {
    owner: iface, name: "<init>", paramTypes: [], returnType: "void",
    isStatic: false, isPrivate: false, access: 3, isAbstract: false, isInterface: false, isVarargs: false,
  };
}

/**
 * Whether type argument `t` can be written (JLS 4.1, 15.9.5): no capture
 * variable, intersection type or type variable with a lower bound is in it,
 * in its type arguments or its outer type.
 */
function isDenotable(t: TypeArg): boolean {
  if (isWildcard(t)) return t.bound === undefined || isDenotable(t.bound);
  if (isArrayType(t as Type)) return isDenotable((t as { array: Type }).array);
  const c = classTypeOf(t as Type);
  if (!c) return true;
  if (c.bounds || c.typeVar?.synthetic || c.typeVar?.lower) return false;
  return (c.typeArgs ?? []).every(isDenotable) && (!c.outer || isDenotable(c.outer));
}

/** Anonymous classes whose supertype a diamond has inferred with a target type, which a later inference without one does not change. */
const targetedAnonymousSupertypes = new WeakSet<ClassDecl>();

/**
 * Make `type`, the type arguments a diamond inferred for it, the direct
 * supertype of an anonymous class (JLS 15.9.5): it must be denotable, with
 * no capture variable or intersection type in it (JLS 15.9.3).
 */
function setAnonymousSupertype(ctx: CompileContext, decl: ClassDecl, type: ClassType, targeted: boolean): void {
  if (targetedAnonymousSupertypes.has(decl)) return;
  if (targeted) targetedAnonymousSupertypes.add(decl);
  if (!(type.typeArgs ?? []).every(isDenotable)) {
    throw new Error(`cannot infer type arguments for ${simpleNameOf(type.className)}<>: ${typeText(type)} is not allowed as the supertype of an anonymous class`);
  }
  if (decl.superClass === "java/lang/Object" && decl.interfaces?.length) decl.interfaceTypes = [type];
  else decl.superType = type;
  classesChanged(ctx);
  typingEpoch++;
}

function compileNew(ctx: CompileContext, emitter: BytecodeEmitter, expr: Expr & { kind: "newExpr" }, type?: Type): Type {
  const { cls, target } = newExprTarget(ctx, expr);
  const inv = newExprInvocation(ctx, expr, type);
  const anonymous = expr.body;
  emitter.emit(0xbb); emitter.emitU16(ctx.cp.addClass(cls)); // new
  emitter.emit(0x59); // dup
  const paramTypes = anonymous ? anonymousConstructorType(ctx, anonymous).params : target.paramTypes;
  emitConstructorCall(ctx, emitter, cls, "new", placeOfNode(expr), { paramTypes, varargs: target.varargs }, inv, expr.args, expr.outer);
  return anonymous ? { className: cls } : inv.resultType;
}

/** The constructor `this(...)` or `super(...)` invokes: of this class's type, or of its superclass type as it extends it (JLS 8.8.7.1). */
function explicitConstructorTarget(ctx: CompileContext, call: Expr & { kind: "ctorCall" }): ResolvedMethodCandidate {
  const owner = call.isSuper ? ctx.superClass : ctx.className;
  const created = call.isSuper ? ctx.decl.superType ?? { className: owner } : thisType(ctx);
  return constructorTarget(ctx, owner, call.args, created, { unqualified: true });
}

/**
 * `this(...)` or `super(...)` (JLS 8.8.7.1). After the superclass's
 * constructor returns, the instance variable initializers and instance
 * initializers run in source order (JLS 12.5).
 */
function compileCtorCall(ctx: CompileContext, emitter: BytecodeEmitter, call: Expr & { kind: "ctorCall" }): void {
  if (ctx.method.name !== "<init>") throw new Error("An explicit constructor invocation is allowed only in a constructor");
  const owner = call.isSuper ? ctx.superClass : ctx.className;
  emitter.emitAload(0);
  const target = explicitConstructorTarget(ctx, call);
  emitConstructorCall(ctx, emitter, owner, call.isSuper ? "super" : "this", placeOfNode(call), target, invocationOf(ctx, target), call.args, call.outer);
  ctx.early = false;
  if (call.isSuper) compileInitializers(ctx, emitter, false);
}

/**
 * The object of a lambda expression or method reference (JLS 15.27.4,
 * 15.13.3): a private method of this class with `body` takes the captured
 * variables and then `params`, and LambdaMetafactory makes the functional
 * interface's object from it with the captured values.
 */
function emitFunctionObject(
  ctx: CompileContext,
  emitter: BytecodeEmitter,
  fn: FunctionType,
  sig: FunctionalSig,
  captures: LocalSym[],
  params: ParamDecl[],
  body: Stmt[],
): void {
  // A lambda in a constructor's prologue cannot use the object, which is not yet initialized (JLS 8.8.7.1), but it
  // can the lexically enclosing instances beyond it: it takes the first, as the constructor did (emitInstance).
  const needsThis = !ctx.ownerIsStatic && !ctx.early;
  const outer = ctx.early && ctx.outerSlot !== undefined ? constructorExtras(ctx, ctx.className).outer : undefined;
  // As javac names them: an initializer's lambdas take `new` or `static` for the method name.
  const prefix = `lambda$${{ "<init>": "new", "<clinit>": "static" }[ctx.method.name] ?? ctx.method.name}$`;
  const implName = syntheticName(n => `${prefix}${n}`, ctx.lambdaCounter.value, x => ctx.decl.methods.some(m => m.name === x));
  ctx.lambdaCounter.value = Number(implName.slice(prefix.length)) + 1;
  const captureParams = captures.map((sym): ParamDecl => {
    const decl = { name: sym.name, type: localType(ctx, sym) };
    symOf.set(decl, sym);
    return decl;
  });
  const outerParams: ParamDecl[] = outer ? [{ name: "this$0", type: { className: outer } }] : [];
  const implParams = [...outerParams, ...captureParams, ...params];
  ctx.generatedMethods.push({
    name: implName, returnType: fn.returnType, params: implParams, body, isStatic: !needsThis, isPrivate: true, isSynthetic: true,
    ...(ctx.early ? { isEarly: true } : {}),
    ...(outer ? { takesEnclosingInstance: true } : {}),
    // The body may throw what the function type's method declares (JLS 11.2.3).
    ...(fn.throwsTypes ? { throwsTypes: fn.throwsTypes } : {}),
  });
  if (needsThis) emitter.emitAload(0);
  if (outer) emitter.emitAload(ctx.outerSlot!);
  for (const sym of captures) emitLoadLocal(ctx, emitter, sym);
  const implIsInterface = isInterfaceType(ctx, ctx.className);
  const invokedDescriptor = "(" + [...(needsThis ? [`L${ctx.className};`] : []), ...[...outerParams, ...captureParams].map(p => typeToDescriptor(p.type))].join("") + ")L" + fn.iface + ";";
  ctx.lambdaBootstraps.push({
    samDescriptor: "(" + sig.params.map(typeToDescriptor).join("") + ")" + typeToDescriptor(sig.returnType),
    instantiatedDescriptor: functionDescriptor(fn),
    implOwner: ctx.className,
    implMethodName: implName,
    implDescriptor: methodDescriptor(implParams, fn.returnType),
    invokedName: sig.samMethod,
    invokedDescriptor,
    implIsInterface,
    // The implementation is private: an instance one in an interface is invoked by invokespecial (JVMS 5.4.3.3).
    implRefKind: !needsThis ? 6 : implIsInterface ? 7 : 5,
    ...(fn.markers ? { markers: fn.markers } : {}),
    ...(fn.bridges ? { bridges: fn.bridges } : {}),
  });
  emitter.emitInvoke(0xba, ctx.cp.addInvokeDynamic(ctx.lambdaBootstraps.length - 1, sig.samMethod, invokedDescriptor));
}

/** A variable the compiler introduces, which no name in the source denotes. */
function syntheticSym(ctx: CompileContext, name: string, type: Type): LocalSym {
  return { name, type, isFinal: true, frame: { cls: ctx.decl } };
}

function syntheticIdent(sym: LocalSym): Expr {
  const ident: Expr = { kind: "ident", name: sym.name };
  symOf.set(ident, sym);
  return ident;
}

/**
 * A method reference (JLS 15.13) is the lambda whose body makes the call it
 * names with the function type's parameters: `T::new` creates, `super::m`
 * calls the superclass's method, `T::m` calls a static method or, when none
 * applies, an instance method of the first parameter, and `e::m` calls `m` on
 * the value of `e`, which is evaluated once, here, and must not be null (JLS 15.13.3).
 */
function compileMethodRef(ctx: CompileContext, emitter: BytecodeEmitter, expr: Expr & { kind: "methodRef" }, expectedType: Type): void {
  const { sig, fn } = functionalSigForType(ctx, expectedType);
  const syms = fn.params.map((t, i) => syntheticSym(ctx, `$p${i}`, t));
  const params = syms.map((sym): ParamDecl => {
    const decl = { name: sym.name, type: sym.type! };
    symOf.set(decl, sym);
    return decl;
  });
  const args = syms.map(syntheticIdent);
  const typeArgs = expr.typeArgs ? { typeArgs: expr.typeArgs } : {};
  const target = expr.target;
  const { form, type } = methodRefSearch(ctx, expr);
  let call: Expr;
  const captures: LocalSym[] = [];
  if (form === "new") {
    // The variables the class captures, which the lambda passes on to it.
    captures.push(...capturesOf.get(expr) ?? []);
    call = isArrayType(type)
      ? { kind: "newArray", type, dims: [args[0]] }
      : { kind: "newExpr", className: classTypeOf(type)!.className, args, ...(classTypeOf(type)!.typeArgs ? { typeArgs: [] } : {}) };
  } else if (form === "super") {
    call = { kind: "call", object: target, method: expr.method, args, ...typeArgs };
  } else if (form === "type") {
    const owner = classRefOf(ctx, type);
    const typeRef: Expr = { kind: "typeRef", type };
    if (resolveMethodCandidateByTypes(ctx, owner, expr.method, typedArgs(fn.params), true)) {
      call = { kind: "call", object: typeRef, method: expr.method, args, ...typeArgs };
    } else {
      if (args.length === 0) throw new Error(`Cannot resolve method reference ${owner.replace(/\//g, ".")}::${expr.method}`);
      // A raw type searches the parameterization of it that the first parameter's type has (JLS 15.13.1).
      const first = classTypeOf(fn.params[0]);
      const view = first && !classTypeOf(type)?.typeArgs ? asSuper(genericEnv(ctx), first, owner) : undefined;
      const receiver: Expr = { kind: "cast", type: view ?? type, expr: args[0] };
      call = { kind: "call", object: receiver, method: expr.method, args: args.slice(1), ...typeArgs };
    }
  } else {
    const receiverType = compileExpr(ctx, emitter, target);
    if (!isRefType(receiverType)) throw new Error(`Unexpected type: ${typeToDescriptor(receiverType)} where a reference is required`);
    emitter.emit(0x59); // dup
    emitter.emitInvoke(0xb8, ctx.cp.addMethodref("java/util/Objects", "requireNonNull", "(Ljava/lang/Object;)Ljava/lang/Object;"));
    emitter.emit(0x57); // pop
    const receiver = syntheticSym(ctx, "$receiver", receiverType);
    emitStoreLocalByType(emitter, declareLocal(ctx, receiver, receiverType).slot, receiverType);
    captures.push(receiver);
    call = { kind: "call", object: syntheticIdent(receiver), method: expr.method, args, ...typeArgs };
  }
  // What it calls or creates is where the reference is.
  placeOf.set(call, placeOfNode(expr));
  const body: Stmt[] = [fn.returnType === "void" ? { kind: "exprStmt", expr: call } : { kind: "return", value: call }];
  emitFunctionObject(ctx, emitter, fn, sig, captures, params, body);
}

/** `T.class` (JLS 15.8.2): a class constant, or for a primitive type or void the TYPE field of its wrapper. */
function emitClassLiteral(ctx: CompileContext, emitter: BytecodeEmitter, type: Type): void {
  if (isPrimitiveType(type) || type === "void") {
    const wrapper = type === "void" ? "java/lang/Void" : BOX_INFO[type as string].wrapper;
    emitter.emit(0xb2); // getstatic
    emitter.emitU16(ctx.cp.addFieldref(wrapper, "TYPE", "Ljava/lang/Class;"));
    return;
  }
  emitter.emitLdc(ctx.cp.addClass(classRefOf(ctx, type)));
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
    // A cast to an intersection checks each of its types, its erasure last (JLS 15.16); a checkcast tests the erasures (JLS 4.6).
    const bounds = classTypeOf(to)?.bounds ?? [to];
    for (const b of [...bounds.slice(1), bounds[0]]) {
      if (from !== "null" && !isSubtypeOf(ctx, erasure(b), erasure(from))) emitCheckcast(ctx, emitter, b);
    }
  } else if (isRefType(to) && !unboxedType(ctx, to)) {
    emitAssignmentConversion(ctx, emitter, from, boxedType(from)!);
  } else {
    emitAssignmentConversion(ctx, emitter, from, to);
  }
}

/**
 * An assignment (JLS 15.26), compound assignment, or increment or decrement
 * (JLS 15.14.2, 15.15.1), which is `x += 1` with the old value for postfix.
 * The variable is located once: a field's receiver and an array element's
 * array and index are evaluated once. With `wantValue` the value of the
 * expression is left on the stack, returning its type.
 */
function compileAssign(ctx: CompileContext, emitter: BytecodeEmitter, expr: Expr & { kind: "assign" }, wantValue: boolean): Type {
  const variable = variableAccess(ctx, emitter, expr.target);
  const type = variable.type;
  const keep = () => { if (wantValue) emitter.emit((slotSize(type) === 2 ? 0x5c : 0x59) + variable.under); }; // dup, dup_x1, dup_x2 or dup2…
  if (!expr.op) {
    checkAssignable(ctx, type, expr.value, variable.label);
    variable.locate();
    compileExpr(ctx, emitter, expr.value, type);
    keep();
    variable.store();
    return type;
  }
  const valueType = inferType(ctx, expr.value);
  const resultType = binaryType(ctx, expr.op, type, valueType);
  if (!isCastable(ctx, type, resultType) || (resultType === "String" && !isStringType(ctx, type) && !isSubtypeOf(ctx, type, "String"))) {
    throw new Error(`Type mismatch for ${variable.label}: cannot convert ${typeToDescriptor(resultType)} to ${typeToDescriptor(type)}`);
  }
  const constant = constantValue(ctx, expr.value);
  const local = variable.local;
  if (local && type === "int" && (expr.op === "+" || expr.op === "-") && typeof constant === "number"
    && isIntegral(valueType) && Math.abs(constant) <= 127) {
    if (wantValue && expr.postfix) emitter.emitIload(local.slot);
    emitter.emit(0x84); emitter.emit(local.slot); emitter.emit((expr.op === "+" ? constant : -constant) & 0xff); // iinc
    if (wantValue && !expr.postfix) emitter.emitIload(local.slot);
    return type;
  }
  variable.locate();
  variable.load();
  if (expr.postfix) keep();
  if (resultType === "String") {
    emitStringConversion(ctx, emitter, type);
    emitStringBuilderFromString(ctx, emitter);
    emitAppend(ctx, emitter, expr.value);
    emitter.emitInvoke(0xb6, ctx.cp.addMethodref("java/lang/StringBuilder", "toString", "()Ljava/lang/String;"));
  } else {
    const opType = emitBinaryOperation(ctx, emitter, expr.op, type, expr.value);
    emitCastConversion(ctx, emitter, opType, isPrimitiveType(type) ? type : unboxedType(ctx, type) ?? type);
    if (!isPrimitiveType(type)) emitAssignmentConversion(ctx, emitter, unboxedType(ctx, type)!, type);
  }
  if (!expr.postfix) keep();
  variable.store();
  return type;
}

function isIntegral(t: Type): boolean {
  return t === "int" || t === "short" || t === "byte" || t === "char";
}

function isStringType(ctx: CompileContext, t: Type): boolean {
  return t === "String" || toInternalClassName(ctx, t) === "java/lang/String";
}

const ARITHMETIC_OPCODES: Record<string, number> = {
  "+": 0x60, "-": 0x64, "*": 0x68, "/": 0x6c, "%": 0x70, // iadd … irem; +1 long, +2 float, +3 double
  "<<": 0x78, ">>": 0x7a, ">>>": 0x7c, "&": 0x7e, "|": 0x80, "^": 0x82, // ishl … ixor; +1 long
};
const TYPE_OPCODE_OFFSET: Record<string, number> = { int: 0, boolean: 0, long: 1, float: 2, double: 3 };

/**
 * With the left operand, of type `leftType`, on the stack: convert it to the
 * type the operation computes in, push `right` converted likewise, and apply
 * `op` (JLS 15.17–15.22), returning the type of the result. A shift converts
 * each operand by unary promotion and shifts by an int (JLS 15.19).
 */
function emitBinaryOperation(ctx: CompileContext, emitter: BytecodeEmitter, op: string, leftType: Type, right: Expr): Type {
  const rightType = inferType(ctx, right);
  const shift = op === "<<" || op === ">>" || op === ">>>";
  const opType = shift ? unaryPromotion(ctx, leftType)!
    : isBooleanType(ctx, leftType) && isBooleanType(ctx, rightType) ? "boolean"
    : binaryPromotion(ctx, leftType, rightType)!;
  emitAssignmentConversion(ctx, emitter, leftType, opType);
  if (shift) {
    const count = unaryPromotion(ctx, rightType)!;
    compileExpr(ctx, emitter, right, count);
    emitPrimitiveConversion(emitter, count, "int");
  } else {
    compileExpr(ctx, emitter, right, opType);
  }
  emitter.emit(ARITHMETIC_OPCODES[op] + TYPE_OPCODE_OFFSET[opType as string]);
  return opType;
}


/** A string concatenation (JLS 15.18.1): its operands appended to a StringBuilder, left to right. */
function compileStringConcat(ctx: CompileContext, emitter: BytecodeEmitter, expr: Expr & { kind: "binary" }): void {
  const parts: Expr[] = [];
  const flatten = (e: Expr) => {
    if (e.kind === "binary" && e.op === "+" && inferType(ctx, e) === "String") {
      flatten(e.left);
      flatten(e.right);
    } else {
      parts.push(e);
    }
  };
  flatten(expr);
  emitter.emit(0xbb); emitter.emitU16(ctx.cp.addClass("java/lang/StringBuilder")); // new
  emitter.emit(0x59); // dup
  emitter.emitInvoke(0xb7, ctx.cp.addMethodref("java/lang/StringBuilder", "<init>", "()V"));
  for (const part of parts) emitAppend(ctx, emitter, part);
  emitter.emitInvoke(0xb6, ctx.cp.addMethodref("java/lang/StringBuilder", "toString", "()Ljava/lang/String;"));
}

/** The descriptor of the String.valueOf or StringBuilder.append overload that converts a `t` (JLS 5.1.11). */
function stringConversionDescriptor(ctx: CompileContext, t: Type): string {
  if (t === "boolean" || t === "char" || t === "long" || t === "float" || t === "double") return typeToDescriptor(t);
  if (isIntegral(t)) return "I";
  return isStringType(ctx, t) ? "Ljava/lang/String;" : "Ljava/lang/Object;";
}

/** Append `part` to the StringBuilder on the stack. */
function emitAppend(ctx: CompileContext, emitter: BytecodeEmitter, part: Expr): void {
  const type = compileExpr(ctx, emitter, part);
  if (type === "void") throw new Error("'void' type not allowed here");
  const desc = stringConversionDescriptor(ctx, type);
  emitter.emitInvoke(0xb6, ctx.cp.addMethodref("java/lang/StringBuilder", "append", `(${desc})Ljava/lang/StringBuilder;`));
}

/** Convert the value on the stack, of type `t`, to a String; null becomes "null" (JLS 5.1.11). */
function emitStringConversion(ctx: CompileContext, emitter: BytecodeEmitter, t: Type): void {
  const desc = stringConversionDescriptor(ctx, t);
  const param = desc === "Ljava/lang/String;" ? "Ljava/lang/Object;" : desc;
  emitter.emitInvoke(0xb8, ctx.cp.addMethodref("java/lang/String", "valueOf", `(${param})Ljava/lang/String;`));
}

/** Replace the String on the stack with a StringBuilder holding it. */
function emitStringBuilderFromString(ctx: CompileContext, emitter: BytecodeEmitter): void {
  emitter.emit(0xbb); emitter.emitU16(ctx.cp.addClass("java/lang/StringBuilder")); // new
  emitter.emit(0x5a); // dup_x1
  emitter.emit(0x5f); // swap
  emitter.emitInvoke(0xb7, ctx.cp.addMethodref("java/lang/StringBuilder", "<init>", "(Ljava/lang/String;)V"));
}

/** The method an invocation invokes, how, and on what (JLS 15.12). */
interface CallTarget {
  kind: InvokeKind;
  /** The class the symbolic reference names: the type the method is looked up in (JLS 13.1). */
  owner: string;
  method: ResolvedMethodCandidate;
  /** The receiver, which a static method's invocation evaluates and discards (JLS 15.12.4.1). */
  receiver?: Expr;
  /** The class whose `super` the method is invoked through; see emitMemberInsn. */
  self?: string;
}

/**
 * Grows whenever something that typing an expression reads beyond its scope
 * changes: the type an implicitly typed lambda parameter is tried with, or
 * the supertype an anonymous class is given. What was worked out before then
 * is worked out again.
 */
let typingEpoch = 0;

function setInferredLocalType(sym: LocalSym, type: Type): void {
  const old = inferredLocalTypes.get(sym);
  if (old !== undefined && identicalTypes(old, type)) return;
  inferredLocalTypes.set(sym, type);
  typingEpoch++;
}

/** What `compute` worked out for an expression in a scope, while what it read stays as it was. */
interface Untargeted<T> {
  ctx: CompileContext;
  epoch: number;
  value: T;
}

/**
 * What an invocation chooses without a target type (JLS 15.12.2, 15.9.3),
 * worked out once: a nested invocation is an argument of every candidate
 * and every phase the invocations around it try, and its own arguments again
 * of its candidates.
 */
function untargeted<T>(cache: WeakMap<Expr, Untargeted<T>>, ctx: CompileContext, expr: Expr, compute: () => T): T {
  const known = cache.get(expr);
  if (known && known.ctx === ctx && known.epoch === typingEpoch) return known.value;
  const epoch = typingEpoch;
  const value = compute();
  if (typingEpoch === epoch) cache.set(expr, { ctx, epoch, value });
  return value;
}

const resolvedCalls = new WeakMap<Expr, Untargeted<CallTarget>>();

/**
 * Resolve a method invocation (JLS 15.12.1–3). An unqualified name is
 * looked up in the innermost enclosing class that has a member method of that
 * name, else in the single-static-imports and then on-demand static imports;
 * `super.m` and `I.super.m` invoke the superclass's or interface's method
 * nonvirtually; a type name qualifies a static method.
 */
function resolveCall(ctx: CompileContext, expr: Expr & { kind: "call" }): CallTarget {
  return untargeted(resolvedCalls, ctx, expr, () => resolveCallIn(ctx, expr));
}

function resolveCallIn(ctx: CompileContext, expr: Expr & { kind: "call" }): CallTarget {
  const resolve = (owner: string, receiver: Type | undefined, site?: CallSite) => {
    const method = resolveMethodCandidate(ctx, owner, expr.method, expr.args, undefined, receiver, expr.typeArgs, site);
    if (!method) throw cannotResolveMethod(ctx, owner, expr.method, expr.args);
    return method;
  };
  const object = expr.object;
  if (!object) {
    for (let cls: string | undefined = ctx.className; cls; cls = enclosingClass(ctx, cls)) {
      if (memberMethods(ctx, cls, expr.method).length === 0) continue;
      const method = resolve(cls, thisTypeOf(ctx, cls));
      if (method.isStatic) return { kind: "static", owner: cls, method };
      checkObjectUse(ctx, placeOfNode(expr), cls, { what: `method '${expr.method}'`, name: `${expr.method}()`, isMethod: true });
      return { kind: "virtual", owner: cls, method, receiver: checkedReceiver(ctx, cls) };
    }
    // The methods all the imports of one kind import are the candidates together (JLS 6.4.1, 15.12.2.1), as the binder
    // found them (importedMethodsOf): those of the single-static-imports shadow the others, as javac takes them.
    // A call the compiler makes names a method of a class around it, never one only an import brings in.
    const imported = importedMethodsOf.get(expr) ?? { single: [], onDemand: [] };
    const owners = imported.single.length > 0 ? imported.single : imported.onDemand;
    if (owners.length === 0) throw cannotResolveMethod(ctx, ctx.className, expr.method, expr.args);
    // Every class of the unit is in its package, which is all importability asks of the unit.
    const method = resolveMethodCandidate(ctx, owners, expr.method, expr.args, true, undefined, expr.typeArgs, { importedInto: ctx.className });
    if (!method) throw cannotResolveMethod(ctx, owners[0], expr.method, expr.args);
    return { kind: "static", owner: qualifyingType(ctx, owners, expr.method, method), method };
  }
  if (object.kind === "super") {
    const { self, superType, receiver } = superOf(ctx, object.qualifier, true);
    checkObjectUse(ctx, placeOfNode(object), self, SUPER_USE);
    const method = resolve(superType.className, superType, { unqualified: true });
    return method.isStatic ? { kind: "static", owner: superType.className, method }
      : { kind: "special", owner: superType.className, method, receiver, self };
  }
  const typeName = object.kind === "typeRef" ? classRefOf(ctx, object.type) : staticClassRefOf(ctx, object);
  if (typeName) {
    const method = resolve(typeName, undefined);
    if (!method.isStatic) throw new Error(`Non-static method '${expr.method}' cannot be referenced from a static context`);
    return { kind: "static", owner: typeName, method };
  }
  const type = inferType(ctx, object);
  if (!isRefType(type) || type === "null") throw notDereferenced(type, `method ${expr.method}`);
  const array = arrayView(type);
  if (array && expr.method === "clone" && expr.args.length === 0) {
    // An array's clone is public and returns the array's type (JLS 10.7); a type variable's, whose bound is an
    // array type, returns Object, as javac types it.
    const method: ResolvedMethodCandidate = {
      owner: "java/lang/Object", paramTypes: [], returnType: OBJECT_TYPE, isStatic: false, isInterface: false,
      invocation: { paramTypes: [], resultType: array === type ? array : OBJECT_TYPE, throwsTypes: [] },
    };
    return { kind: "virtual", owner: typeToDescriptor(array), method, receiver: object };
  }
  const ct = classTypeOf(type);
  const owners = ct ? memberTypes(ct).map(b => b.className) : ["java/lang/Object"];
  const method = resolveMethodCandidate(ctx, owners, expr.method, expr.args, undefined, type, expr.typeArgs);
  if (!method) throw cannotResolveMethod(ctx, owners[0], expr.method, expr.args);
  return { kind: method.isStatic ? "static" : "virtual", owner: qualifyingType(ctx, owners, expr.method, method), method, receiver: object };
}

/** Of the types `owners` whose members a method was found among, the one that has it: the qualifying type of the invocation (JLS 13.1). */
function qualifyingType(ctx: CompileContext, owners: string[], name: string, method: ResolvedMethodCandidate): string {
  return owners.find(o => memberMethods(ctx, o, name).some(m => m.owner === method.owner)) ?? method.owner;
}

/**
 * A method invocation. `context` is the type of the cast whose operand it is,
 * or void for an expression statement: a signature polymorphic method declared
 * to return Object returns its erasure instead (JLS 15.12.3). `type` is the
 * type of its assignment or invocation context.
 */
function compileCall(ctx: CompileContext, emitter: BytecodeEmitter, expr: Expr & { kind: "call" }, context?: Type, type?: Type): Type {
  const call = resolveCall(ctx, expr);
  const m = call.method;
  const polymorphicResult = m.isSignaturePolymorphic && context && typeToDescriptor(m.returnType) === "Ljava/lang/Object;" ? erasure(context) : undefined;
  const target = polymorphicResult ? { ...m, returnType: polymorphicResult } : m;
  const inv = polymorphicResult ? { ...invocationOf(ctx, m), resultType: polymorphicResult } : invocationOf(ctx, m, type, expr);
  if (call.receiver) {
    const type = compileExpr(ctx, emitter, call.receiver);
    if (call.kind === "static") emitter.emit(0x57); // pop
    // A member of an intersection's other type is invoked on the value cast to that type, as erasure leaves the first (JLS 4.6).
    const erased = toInternalClassName(ctx, type);
    if (call.kind === "virtual" && erased && !isArrayType(type) && !isClassSupertype(ctx, call.owner, erased)) {
      emitCheckcast(ctx, emitter, { className: call.owner });
    }
  }
  emitInvoke(ctx, emitter, call.kind, call.owner, expr.method, target, inv, expr.args, call.self);
  // Erasure casts the value to the type its context expects, or to its own where the context expects no reference type
  // (JLS 4.6), and a discarded value to none, as javac does.
  if (context === "void" || target.returnType === "void") return target.returnType;
  emitGenericCast(ctx, emitter, target.returnType, type !== undefined && isRefType(type) ? type : inv.resultType);
  return inv.resultType;
}

function compileFieldAccess(ctx: CompileContext, emitter: BytecodeEmitter, expr: Expr & { kind: "fieldAccess" }): void {
  if (expr.field === "length" && !staticClassRefOf(ctx, expr.object) && arrayView(inferType(ctx, expr.object))) {
    compileExpr(ctx, emitter, expr.object);
    emitter.emit(0xbe); // arraylength
    return;
  }
  emitFieldRead(ctx, emitter, resolveFieldAccessTarget(ctx, expr));
}

/** Run `fn`, freeing the locals it allocates when it returns: they are out of scope after it (JLS 6.3). */
function withScopedLocals(ctx: CompileContext, fn: () => void): void {
  const savedNext = ctx.nextSlot;
  fn();
  ctx.nextSlot = savedNext;
}

/**
 * The code a statement's handlers protect: the ranges emitted while its block
 * is open. Code that a jump out of the block runs on its way, such as an
 * enclosing finally block, is not in them (JLS 14.20.2, JVMS 3.13).
 */
class Guard {
  readonly ranges: { startPc: number; endPc: number }[] = [];
  #startPc: number | undefined;
  constructor(pc: number) { this.#startPc = pc; }
  suspend(pc: number): void {
    if (this.#startPc !== undefined && pc > this.#startPc) this.ranges.push({ startPc: this.#startPc, endPc: pc });
    this.#startPc = undefined;
  }
  resume(pc: number): void { this.#startPc = pc; }
}

/**
 * A synchronized or try statement that a jump may leave: the guards of the
 * block the jump is in, and what leaving runs, a monitorexit or the finally
 * block with the jump targets around the try.
 */
type ExitAction = { guards: Guard[] } & ({ kind: "monitor"; slot: number } | { kind: "finally"; body: Stmt[]; jumpDepth: number } | { kind: "try" });

/**
 * Run the exit actions above `minDepth`, innermost first. A finally block
 * runs where its try statement is, so the exits and jump targets inside the
 * try are not its own; a jump out of it replaces the pending one, and the
 * code after it is then unreachable (JLS 14.20.2).
 */
function emitPendingExitActions(ctx: CompileContext, emitter: BytecodeEmitter, minDepth = 0): void {
  const actions = ctx.exitActions;
  const left: Guard[] = [];
  for (let i = actions.length - 1; i >= minDepth; i--) {
    const action = actions[i];
    for (const guard of action.guards) guard.suspend(emitter.pc);
    left.push(...action.guards);
    if (action.kind === "try") continue;
    if (action.kind === "monitor") {
      emitter.emitAload(action.slot);
      emitter.emit(0xc3); // monitorexit
      continue;
    }
    const exits = actions.splice(i);
    const targets = ctx.jumpTargets.splice(action.jumpDepth);
    compileBlock(ctx, emitter, action.body);
    ctx.jumpTargets.push(...targets);
    actions.push(...exits);
  }
  for (const guard of left) guard.resume(emitter.pc);
}

/** Run the exit actions above `depth` keeping the value of `type` on the stack, in a local while they run. */
function emitExitActionsKeeping(ctx: CompileContext, emitter: BytecodeEmitter, depth: number, type: Type): void {
  if (ctx.exitActions.slice(depth).every(a => a.kind === "try")) return;
  if (type === "void") {
    emitPendingExitActions(ctx, emitter, depth);
    return;
  }
  const slot = newTemp(ctx, type);
  emitStoreLocalByType(emitter, slot, type);
  emitPendingExitActions(ctx, emitter, depth);
  emitLoadLocalByType(emitter, slot, type);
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
    throw notFunctional(t);
  }
  return {
    ifaceName: fn.iface,
    sig: { samMethod: fn.sam.name, params: fn.sam.paramTypes, returnType: fn.sam.returnType },
    fn,
  };
}

/** Direct superclass of `cls`: from the source being compiled, else from loaded class files. */
function superClassOf(ctx: CompileContext, cls: string): string | undefined {
  const decl = ctx.classDecls.get(cls);
  return decl ? decl.superClass : getKnownClassInfo(cls)?.superClass;
}


function toInternalClassName(_ctx: CompileContext, t: Type): string | undefined {
  if (t === "String") return "java/lang/String";
  if (typeof t === "object" && "className" in t) return t.className;
  return undefined;
}

/** Whether `maybeSuper` is `maybeSub` or one of its superclasses or superinterfaces (JLS 4.10.2). */
function isClassSupertype(ctx: CompileContext, maybeSuper: string, maybeSub: string): boolean {
  return ownerSearchOrder(ctx, maybeSub).includes(maybeSuper);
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

function enumConstantsOf(ctx: CompileContext, type: Type): string[] | undefined {
  const cls = classTypeOf(type)?.className;
  if (!cls) return undefined;
  const decl = ctx.classDecls.get(cls);
  if (decl) return decl.kind === "enum" ? decl.fields.filter(f => f.isEnumConstant).map(f => f.name) : undefined;
  const info = getKnownClassInfo(cls);
  if (info?.superClass !== "java/lang/Enum") return undefined;
  return [...info.fields].filter(([, f]) => f.isEnumConstant).map(([name]) => name);
}

/** The type a case constant must be assignable to for a switch on `selectorType` (JLS 14.11.1). */
function caseConstantType(ctx: CompileContext, selectorType: Type): Type | undefined {
  if (isStringType(ctx, selectorType)) return "String";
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
  const unguarded: Pattern[] = [];
  const rows: Cell[][] = [];
  let defaults = 0;
  let nulls = 0;
  let patterns = 0;
  for (const c of cases) {
    if (c.guard && !c.labels.some(l => l.kind === "pattern")) throw new Error("A guard requires a pattern case label");
    // A guard that is the constant true does not guard; one that is the constant false is an error (JLS 14.11.1).
    const guardValue = c.guard && constantValue(ctx, c.guard);
    if (guardValue === false) throw new Error("A case label guard must not be the constant false");
    const guarded = c.guard !== undefined && guardValue !== true;
    for (const l of c.labels) {
      if (l.kind === "default") {
        if (++defaults > 1) throw new Error("switch cannot have more than one default label");
      } else if (l.kind === "null") {
        if (!isRefType(selectorType)) throw new Error("null case label requires reference switch selector");
        if (++nulls > 1) throw new Error("duplicate switch label: null");
      } else if (l.kind === "constant") {
        const value = caseConstant(ctx, selectorType, l.expr);
        if (constants.has(value)) throw new Error(`duplicate switch label: ${String(value)}`);
        constants.add(value);
        const type = enumConstantsOf(ctx, selectorType) ? selectorType : boxedType(caseConstantType(ctx, selectorType)!) ?? selectorType;
        if (unguarded.some(p => p.kind === "type" && isCoveredBy(ctx, p.type ?? selectorType, type))) {
          throw new Error("switch label is dominated by a preceding pattern label");
        }
        rows.push([{ kind: "const", value }]);
      } else {
        patterns++;
        if (!isRefType(selectorType)) throw new Error("type pattern case requires reference switch selector");
        if (defaults > 0) throw new Error("switch label is dominated by a preceding default label");
        checkPattern(ctx, l.pattern, selectorType);
        if (unguarded.some(p => dominates(ctx, p, l.pattern, selectorType))) throw new Error("switch label is dominated by a preceding pattern label");
        if (guarded) continue;
        unguarded.push(l.pattern);
        rows.push([l.pattern]);
      }
    }
  }
  if (defaults > 0 && unguarded.some(p => p.kind === "type" && isCoveredBy(ctx, p.type ?? selectorType, selectorType))) {
    throw new Error("switch has both an unconditional pattern and a default label");
  }
  const enhanced = isExpr || nulls > 0 || patterns > 0 || (!enumConstantsOf(ctx, selectorType) && !caseConstantType(ctx, selectorType));
  if (!enhanced || defaults > 0) return false;
  if (!covers(ctx, rows, [selectorType])) {
    throw new Error(`switch ${isExpr ? "expression" : "statement"} is not exhaustive: provide default or exhaustive labels`);
  }
  return true;
}

/** A label, or a nested pattern of one, as exhaustiveness sees it. */
type Cell = Pattern | { kind: "any" } | { kind: "const"; value: Constant };
const ANY_CELL: Cell = { kind: "any" };

/**
 * The kinds of value of type `type`, which a set of labels covers when it
 * covers each (JLS 14.11.1.1): the constants of an enum or boolean type, the
 * permitted subclasses of a sealed abstract class or interface, else the type.
 */
function valueKindsOf(ctx: CompileContext, type: Type): ({ kind: "const"; value: Constant; type: Type } | { kind: "type"; type: Type })[] {
  if ((isPrimitiveType(type) ? type : unboxedType(ctx, type)) === "boolean") {
    return [true, false].map(value => ({ kind: "const", value, type }));
  }
  const enumConstants = enumConstantsOf(ctx, type);
  if (enumConstants) return enumConstants.map(value => ({ kind: "const", value, type }));
  const cls = toInternalClassName(ctx, type);
  const info = cls ? typeInfo(ctx, cls) : undefined;
  if (info?.permits && info.isAbstract) return info.permits.flatMap(sub => valueKindsOf(ctx, { className: sub }));
  return [{ kind: "type", type }];
}

/**
 * Whether the rows of patterns cover every tuple of values of `types`: for each
 * kind of value of the first type, the rows that match all such values, with a
 * record pattern's components in its place, cover the rest.
 */
function covers(ctx: CompileContext, rows: Cell[][], types: Type[]): boolean {
  if (rows.length === 0) return false;
  if (types.length === 0) return true;
  const [type, ...rest] = types;
  return valueKindsOf(ctx, type).every(kind => {
    const record = kind.kind === "type" && rows.some(([cell]) => cell.kind === "record" && cell.type.className === toInternalClassName(ctx, kind.type))
      ? toInternalClassName(ctx, kind.type)! : undefined;
    const components = record ? recordComponentsOf(ctx, record).map(c => memberType(ctx, c.type, record, kind.type)) : [];
    const matching: Cell[][] = [];
    for (const [cell, ...tail] of rows) {
      if (cell.kind === "any" || (cell.kind === "type" && isCoveredBy(ctx, cell.type ?? type, kind.type))) {
        matching.push([...components.map(() => ANY_CELL), ...tail]);
      } else if (cell.kind === "const" ? kind.kind === "const" && kind.value === cell.value : cell.kind === "record" && cell.type.className === record) {
        matching.push([...(cell.kind === "record" ? cell.components : []), ...tail]);
      }
    }
    return covers(ctx, matching, [...components, ...rest]);
  });
}

/**
 * Test whether `label` matches the selector in `slot`, assigning a pattern's
 * variables, and return the branches taken when it does; default matches
 * after every other label, so it has none here.
 */
function emitLabelMatch(ctx: CompileContext, emitter: BytecodeEmitter, slot: number, selectorType: Type, label: SwitchLabel): number[] {
  if (label.kind === "default") return [];
  if (label.kind === "pattern") {
    const misses = emitPatternMatch(ctx, emitter, label.pattern, slot, selectorType, false);
    const hit = emitter.emitBranch(0xa7); // goto
    emitter.patchBranch(misses, emitter.pc);
    return [hit];
  }
  emitLoadLocalByType(emitter, slot, selectorType);
  if (label.kind === "null") return [emitter.emitBranch(0xc6)]; // ifnull
  const value = caseConstant(ctx, selectorType, label.expr);
  const enumClass = enumConstantsOf(ctx, selectorType) && classTypeOf(selectorType)!.className;
  if (enumClass) {
    emitter.emit(0xb2); emitter.emitU16(ctx.cp.addFieldref(enumClass, value as string, `L${enumClass};`)); // getstatic
    return [emitter.emitBranch(0xa5)]; // if_acmpeq
  }
  const type = caseConstantType(ctx, selectorType)!;
  if (isPrimitiveType(selectorType)) {
    emitConstant(ctx, emitter, value, type);
    return [emitter.emitBranch(0x9f)]; // if_icmpeq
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
  return [match];
}

/**
 * A switch statement, or with `result` a switch expression whose value is
 * left on the stack (JLS 14.11, 15.28). The labels are tried in order, default
 * last; a statement group falls through into the next one, which must then
 * declare no pattern variables (JLS 14.11.1).
 */
/**
 * The type an operand of a conditional, or a result of a switch expression,
 * of type `type` is compiled to (JLS 15.25, 15.28.1): that type, but where
 * the expression is standalone and of a reference type, which is their lub
 * and no target for them, they are standalone too, a primitive one boxed.
 */
function operandTarget(ctx: CompileContext, type: Type, standalone: boolean, e: Expr): Type | undefined {
  if (!standalone || !isRefType(type)) return type;
  const t = inferType(ctx, e);
  return isPrimitiveType(t) ? boxedType(t) : undefined;
}

function compileSwitch(ctx: CompileContext, emitter: BytecodeEmitter, selector: Expr, cases: SwitchCase[], label: string | undefined, result?: Type, standalone = false): Type {
  withScopedLocals(ctx, () => {
    const selectorType = inferType(ctx, selector);
    const throwsUnmatched = checkSwitch(ctx, selectorType, cases, result !== undefined);
    const slot = newTemp(ctx, selectorType);
    compileExpr(ctx, emitter, selector, selectorType);
    if (isRefType(selectorType) && !cases.some(c => c.labels.some(l => l.kind === "null"))) {
      emitter.emit(0x59); // dup
      emitter.emitInvoke(0xb8, ctx.cp.addMethodref("java/util/Objects", "requireNonNull", "(Ljava/lang/Object;)Ljava/lang/Object;"));
      emitter.emit(0x57); // pop
    }
    emitStoreLocalByType(emitter, slot, selectorType);
    const reachable = emitter.emitting;
    withJumpTarget(ctx, emitter, label, false, target => {
      // The previous group can complete normally, and the jump to the next group's statements.
      let fallsThrough = false;
      let fallThrough = -1;
      let defaultPc = -1;
      for (const c of cases) {
        withScopedLocals(ctx, () => {
          const matches = c.labels.flatMap(l => emitLabelMatch(ctx, emitter, slot, selectorType, l));
          const next = emitter.emitBranch(0xa7); // goto: the next case's labels
          const isDefault = c.labels.some(l => l.kind === "default");
          const bodyPc = isDefault ? emitter.startTarget(reachable) : emitter.pc;
          if (isDefault) defaultPc = bodyPc;
          emitter.patchBranch(matches, bodyPc);
          const guardFail = c.guard ? emitCondJump(ctx, emitter, c.guard, false) : [];
          if (fallsThrough && c.labels.some(l => l.kind === "pattern" && declaresVariables(l.pattern))) {
            throw new Error("Illegal fall-through to a pattern");
          }
          emitter.patchBranch(fallThrough, emitter.pc);
          fallsThrough = false;
          fallThrough = -1;
          if (c.expr && result) {
            compileExpr(ctx, emitter, c.expr, operandTarget(ctx, result, standalone, c.expr));
          } else {
            if (c.expr) compileForEffect(ctx, emitter, c.expr);
            for (const s of c.stmts ?? []) compileStmt(ctx, emitter, s);
          }
          if (c.isGroup && !c.expr) {
            fallsThrough = emitter.alive;
            if (fallsThrough) fallThrough = emitter.emitBranch(0xa7);
          } else {
            target.breaks.push(emitter.emitBranch(0xa7));
          }
          emitter.patchBranch(guardFail, emitter.pc);
          emitter.patchBranch(next, emitter.pc);
        });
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
      target.breaks.push(fallThrough);
    }, result === undefined, result, standalone);
  });
  return result ?? "void";
}

/** A statement that `break` or `continue` can leave (JLS 14.15, 14.16); `continues` is present for a loop. */
interface JumpTarget {
  label?: string;
  breakable: boolean;
  breaks: number[];
  continues?: number[];
  /** A switch expression's result type, which `yield` converts its value to. */
  result?: Type;
  /** Whether that switch expression is standalone; see operandTarget. */
  standalone?: boolean;
  exitDepth: number;
}

/** The innermost target with `label`, or without one the innermost that `unlabeled` accepts. */
function findJumpTarget(ctx: CompileContext, label: string | undefined, unlabeled: (t: JumpTarget) => boolean, jump: string): JumpTarget | undefined {
  for (let i = ctx.jumpTargets.length - 1; i >= 0; i--) {
    const t: JumpTarget = ctx.jumpTargets[i];
    if (label === undefined ? unlabeled(t) : t.label === label) return t;
    // No jump leaves a switch expression (JLS 15.28.1).
    if (t.result) throw new Error(`attempt to ${jump} out of a switch expression`);
  }
  return undefined;
}

/** Compile `body` as a jump target; a break lands after it. */
function withJumpTarget(ctx: CompileContext, emitter: BytecodeEmitter, label: string | undefined, isLoop: boolean, body: (target: JumpTarget) => void, breakable = true, result?: Type, standalone = false): void {
  const target: JumpTarget = { label, breakable, breaks: [], continues: isLoop ? [] : undefined, result, standalone, exitDepth: ctx.exitActions.length };
  ctx.jumpTargets.push(target);
  body(target);
  ctx.jumpTargets.pop();
  for (const p of target.breaks) emitter.patchBranch(p, emitter.pc);
}

/**
 * A loop that runs `test`, which emits the branch leaving the loop (-1 for
 * none), then `body`, then `update`, where a continue lands.
 */
function compileLoop(ctx: CompileContext, emitter: BytecodeEmitter, label: string | undefined, test: () => number | number[], body: () => void, update = () => {}): void {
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

const CONDITION_OPERATORS = new Set(["==", "!=", "<", ">", "<=", ">=", "&&", "||"]);
const NEGATED: Record<string, string> = { "==": "!=", "!=": "==", "<": ">=", ">=": "<", ">": "<=", "<=": ">" };
/** ifeq … ifle: a jump when the int on the stack compares so with 0; if_icmpeq … are 6 further. */
const IF_ZERO: Record<string, number> = { "==": 0x99, "!=": 0x9a, "<": 0x9b, ">=": 0x9c, ">": 0x9d, "<=": 0x9e };

/**
 * Emit the branches taken when `cond` is `when`, returning them to patch;
 * otherwise the code falls through. `!`, `&&`, `||`, comparisons and
 * instanceof compile to branches (JLS 15.15.6, 15.20–15.24), so that a
 * pattern variable is assigned on each path where it is in scope (JLS 6.3.1).
 * A constant condition emits no test, so `while (true)` has no exit.
 */
function emitCondJump(ctx: CompileContext, emitter: BytecodeEmitter, cond: Expr, when: boolean): number[] {
  const type = inferType(ctx, cond, "boolean");
  if (!isBooleanType(ctx, type)) throw new Error(`Incompatible types: ${typeToDescriptor(type)} cannot be converted to boolean`);
  // A constant decides the branch, as it does for definite assignment (JLS 16), wherever it is in the condition.
  const value = constantValue(ctx, cond);
  if (value === !when) return [];
  if (value === when) return [emitter.emitBranch(0xa7)];
  if (cond.kind === "unary" && cond.op === "!") return emitCondJump(ctx, emitter, cond.operand, !when);
  if (cond.kind === "binary" && (cond.op === "&&" || cond.op === "||")) {
    // `a && b` is false when either is; it is true when a is and then b is. `||` is the dual.
    const decidedBy = cond.op === "&&" ? false : true;
    if (when === decidedBy) {
      return [...emitCondJump(ctx, emitter, cond.left, when), ...emitCondJump(ctx, emitter, cond.right, when)];
    }
    const decided = emitCondJump(ctx, emitter, cond.left, decidedBy);
    const taken = emitCondJump(ctx, emitter, cond.right, when);
    emitter.patchBranch(decided, emitter.pc);
    return taken;
  }
  if (cond.kind === "binary" && CONDITION_OPERATORS.has(cond.op)) return [emitComparison(ctx, emitter, cond, when)];
  if (cond.kind === "instanceof") {
    const sourceType = inferType(ctx, cond.expr);
    checkInstanceof(ctx, sourceType, cond.pattern);
    compileExpr(ctx, emitter, cond.expr);
    if (cond.pattern.kind === "type" && cond.pattern.name === undefined) {
      emitter.emit(0xc1); emitter.emitU16(ctx.cp.addClass(classRefOf(ctx, cond.pattern.type!))); // instanceof
      return [emitter.emitBranch(when ? 0x9a : 0x99)]; // ifne / ifeq
    }
    const source = newTemp(ctx, sourceType);
    emitStoreLocalByType(emitter, source, sourceType);
    const miss = emitPatternMatch(ctx, emitter, cond.pattern, source, sourceType, false);
    if (!when) return miss;
    const hit = emitter.emitBranch(0xa7); // goto
    emitter.patchBranch(miss, emitter.pc);
    return [hit];
  }
  compileExpr(ctx, emitter, cond, "boolean");
  return [emitter.emitBranch(when ? 0x9a : 0x99)]; // ifne / ifeq
}

/**
 * The branch taken when the comparison `cond` is `when` (JLS 15.20.1, 15.21):
 * references by identity, else the operands promoted to a common numeric
 * type, or booleans. A float or double comparison that NaN makes false
 * takes the comparison instruction that gives it the result that fails.
 */
function emitComparison(ctx: CompileContext, emitter: BytecodeEmitter, cond: Expr & { kind: "binary" }, when: boolean): number {
  const left = inferType(ctx, cond.left);
  const right = inferType(ctx, cond.right);
  binaryType(ctx, cond.op, left, right);
  const op = when ? cond.op : NEGATED[cond.op];
  if (isRefType(left) && isRefType(right)) {
    const nullOperand = cond.right.kind === "nullLit" ? cond.left : cond.left.kind === "nullLit" ? cond.right : undefined;
    if (nullOperand) {
      compileExpr(ctx, emitter, nullOperand);
      return emitter.emitBranch(op === "==" ? 0xc6 : 0xc7); // ifnull / ifnonnull
    }
    compileExpr(ctx, emitter, cond.left);
    compileExpr(ctx, emitter, cond.right);
    return emitter.emitBranch(op === "==" ? 0xa5 : 0xa6); // if_acmpeq / if_acmpne
  }
  const type = binaryPromotion(ctx, left, right) ?? "boolean";
  compileExpr(ctx, emitter, cond.left, type);
  if ((type === "int" || type === "boolean") && constantValue(ctx, cond.right) === 0 && cond.right.kind !== "boolLit") {
    return emitter.emitBranch(IF_ZERO[op]);
  }
  compileExpr(ctx, emitter, cond.right, type);
  if (type === "int" || type === "boolean") return emitter.emitBranch(IF_ZERO[op] + 6); // if_icmpeq …
  const lessThan = cond.op === "<" || cond.op === "<=";
  emitter.emit(type === "long" ? 0x94 : type === "float" ? (lessThan ? 0x96 : 0x95) : (lessThan ? 0x98 : 0x97)); // lcmp, fcmpg/l, dcmpg/l
  return emitter.emitBranch(IF_ZERO[op]);
}

/** A local of the method being compiled that no name denotes, for a value the code keeps. */
function newTemp(ctx: CompileContext, type: Type): number {
  const slot = ctx.nextSlot;
  ctx.nextSlot += slotSize(type);
  return slot;
}

/** Allocate the local variable `sym` declares, of type `type`. */
function declareLocal(ctx: CompileContext, sym: LocalSym, type: Type): LocalVar {
  if (type === "void" || type === "null") throw new Error(`Cannot infer type for local variable '${sym.name}'`);
  const local: LocalVar = { type, slot: newTemp(ctx, type) };
  ctx.vars.set(sym, local);
  if (!sym.type) setInferredLocalType(sym, type);
  return local;
}

/** `instanceof` applies to a reference whose type can be cast to the pattern's (JLS 15.20.2). */
function checkInstanceof(ctx: CompileContext, sourceType: Type, pattern: Pattern): void {
  if (!isRefType(sourceType)) throw new Error(`Unexpected type: ${typeToDescriptor(sourceType)} where a reference is required`);
  checkPattern(ctx, pattern, sourceType);
}

/**
 * A pattern applies to a value of type `type` that can be cast to its type
 * (JLS 14.30.3); a record pattern has a pattern for each component of its record.
 */
function checkPattern(ctx: CompileContext, pattern: Pattern, type: Type): void {
  const target = pattern.type;
  if (target && !isCastable(ctx, target, captured(ctx, type))) {
    throw new Error(`Incompatible types: ${typeToDescriptor(type)} cannot be converted to ${typeToDescriptor(target)}`);
  }
  // The test is of the erasure, so it must decide the type arguments too (JLS 14.30.3).
  if (target && !isCheckedCast(ctx, target, type)) {
    throw new Error(`${typeToDescriptor(type)} cannot be safely cast to ${typeToDescriptor(target)} with its type arguments`);
  }
  if (pattern.kind !== "record") return;
  const record = pattern.type.className;
  const components = recordComponentsOf(ctx, record);
  if (components.length !== pattern.components.length) {
    throw new Error(`Incorrect number of nested patterns for record ${record.replace(/\//g, ".")}: expected ${components.length}, found ${pattern.components.length}`);
  }
  components.forEach((c, i) => checkPattern(ctx, pattern.components[i], memberType(ctx, c.type, record, pattern.type)));
}

/** Whether every value of type `type` is one of pattern type `target`, ignoring type arguments. */
function isCoveredBy(ctx: CompileContext, target: Type, type: Type): boolean {
  return isSubtypeOf(ctx, target, type);
}

/** Whether `p` matches every value that `q` does, for values of type `type` (JLS 14.30.3). */
function dominates(ctx: CompileContext, p: Pattern, q: Pattern, type: Type): boolean {
  if (p.kind === "type") return isCoveredBy(ctx, p.type ?? type, q.type ?? type);
  if (q.kind !== "record" || q.type.className !== p.type.className) return false;
  const record = p.type.className;
  return recordComponentsOf(ctx, record).every((c, i) =>
    dominates(ctx, p.components[i], q.components[i], memberType(ctx, c.type, record, q.type)));
}

function declaresVariables(p: Pattern): boolean {
  return p.kind === "type" ? symOf.has(p) : p.components.some(declaresVariables);
}

/**
 * Test whether the value in `slot`, of type `type`, matches `pattern`,
 * assigning the pattern's variables when it does; returns the branches taken
 * when it does not (JLS 14.30.2). A record pattern matches through the
 * record's accessors. A nested type pattern that `type` makes unconditional
 * matches without a test, null included.
 */
function emitPatternMatch(ctx: CompileContext, emitter: BytecodeEmitter, pattern: Pattern, slot: number, type: Type, nested: boolean): number[] {
  const misses: number[] = [];
  const target: Type = pattern.type ?? type;
  if (isPrimitiveType(target) || isPrimitiveType(type)) {
    if (target !== type) throw new Error(`Incompatible types: ${typeToDescriptor(type)} cannot be converted to ${typeToDescriptor(target)}`);
  } else if (!(nested && pattern.kind === "type" && isSubtypeOf(ctx, target, type))) {
    emitLoadLocalByType(emitter, slot, type);
    emitter.emit(0xc1); emitter.emitU16(ctx.cp.addClass(classRefOf(ctx, target))); // instanceof
    misses.push(emitter.emitBranch(0x99)); // ifeq
  }
  if (pattern.kind === "type") {
    const sym = symOf.get(pattern);
    if (sym) {
      const local = declareLocal(ctx, sym, target);
      emitLoadLocalByType(emitter, slot, type);
      emitCastConversion(ctx, emitter, type, target);
      emitStoreLocalByType(emitter, local.slot, target);
    }
    return misses;
  }
  const record = pattern.type.className;
  const components = recordComponentsOf(ctx, record);
  const recordSlot = newTemp(ctx, target);
  emitLoadLocalByType(emitter, slot, type);
  emitCheckcast(ctx, emitter, target);
  emitter.emitAstore(recordSlot);
  const receiver: Type = pattern.type.typeArgs ? pattern.type : classTypeOf(type)?.className === record ? type : target;
  components.forEach((c, i) => {
    const componentType = memberType(ctx, c.type, record, receiver);
    emitter.emitAload(recordSlot);
    emitter.emitInvoke(0xb6, ctx.cp.addMethodref(record, c.name, "()" + typeToDescriptor(c.type)));
    emitGenericCast(ctx, emitter, c.type, componentType);
    const componentSlot = newTemp(ctx, componentType);
    emitStoreLocalByType(emitter, componentSlot, componentType);
    misses.push(...emitPatternMatch(ctx, emitter, pattern.components[i], componentSlot, upperBoundType(componentType), true));
  });
  return misses;
}

/** A type variable or wildcard-free view of `t` that patterns test against. */
function upperBoundType(t: Type): Type {
  return t;
}

/** The components of record class `cls`, declared in the source (JLS 8.10.1). */
function recordComponentsOf(ctx: CompileContext, cls: string): ParamDecl[] {
  const decl = ctx.classDecls.get(cls);
  if (decl?.kind !== "record") throw new Error(`${cls.replace(/\//g, ".")} is not a record class whose components are known`);
  return decl.recordComponents ?? [];
}

/** The value of a condition that compiles to branches: 1 when it holds, 0 when not. */
function emitConditionValue(ctx: CompileContext, emitter: BytecodeEmitter, cond: Expr): void {
  const patchFalse = emitCondJump(ctx, emitter, cond, false);
  emitter.emitIconst(1);
  const patchEnd = emitter.emitBranch(0xa7); // goto
  emitter.patchBranch(patchFalse, emitter.pc);
  emitter.emitIconst(0);
  emitter.patchBranch(patchEnd, emitter.pc);
}

function compileBlock(ctx: CompileContext, emitter: BytecodeEmitter, stmts: Stmt[]): void {
  withScopedLocals(ctx, () => {
    for (const s of stmts) compileStmt(ctx, emitter, s);
  });
}

/** Compile `stmt`; `label` is the label it carries, which a loop or switch takes as its own jump target. */
/** Evaluate `expr` and discard its value, as an expression statement or a for update does (JLS 14.8, 14.14.1). */
function compileForEffect(ctx: CompileContext, emitter: BytecodeEmitter, expr: Expr): void {
  if (expr.kind === "assign") {
    compileAssign(ctx, emitter, expr, false);
  } else if (expr.kind === "ctorCall") {
    compileCtorCall(ctx, emitter, expr);
  } else {
    const type = expr.kind === "call" ? compileCall(ctx, emitter, expr, "void") : compileExpr(ctx, emitter, expr);
    if (type !== "void") emitter.emit(slotSize(type) === 2 ? 0x58 : 0x57); // pop2 / pop
  }
}

function compileStmt(ctx: CompileContext, emitter: BytecodeEmitter, stmt: Stmt, label?: string): void {
  if (label !== undefined && !["while", "for", "doWhile", "forEach", "switch"].includes(stmt.kind)) {
    withJumpTarget(ctx, emitter, label, false, () => compileStmt(ctx, emitter, stmt), false);
    return;
  }
  switch (stmt.kind) {
    case "varDecl": {
      const sym = symOf.get(stmt)!;
      if (!stmt.type && !stmt.init) throw new Error(`Cannot infer type for local variable '${stmt.name}' without an initializer`);
      if (!stmt.type && (stmt.init!.kind === "lambda" || stmt.init!.kind === "methodRef" || stmt.init!.kind === "arrayInit")) {
        throw new Error(`Cannot infer type for local variable '${stmt.name}'`);
      }
      // A `var` local has the upward projection of its initializer's type (JLS 14.4.1).
      const type = stmt.type ?? localVarType(ctx, inferType(ctx, stmt.init!));
      // A `var` initializer is no poly expression; its type is the variable's (JLS 14.4.1).
      if (stmt.init && stmt.type) checkAssignable(ctx, type, stmt.init, `local '${stmt.name}'`);
      if (resourceDecls.has(stmt)) checkResource(ctx, stmt, type);
      // The variable is in scope in its own initializer, where it is not yet assigned (JLS 6.3, 16).
      const local = declareLocal(ctx, sym, type);
      if (stmt.init) {
        compileExpr(ctx, emitter, stmt.init, stmt.type ? type : undefined);
        emitStoreLocalByType(emitter, local.slot, type);
      }
      break;
    }
    case "localClass":
      break;
    case "exprStmt":
      compileForEffect(ctx, emitter, stmt.expr);
      break;
    case "return": {
      if (ctx.jumpTargets.some(t => t.result !== undefined)) throw new Error("return outside of enclosing switch expression");
      const type = ctx.method.returnType;
      if (stmt.value) {
        checkAssignable(ctx, type, stmt.value, `return in ${ctx.method.name}`);
        compileExpr(ctx, emitter, stmt.value, type);
      }
      emitExitActionsKeeping(ctx, emitter, 0, stmt.value ? type : "void");
      emitter.emitReturn(type);
      break;
    }
    case "yield": {
      const target = findJumpTarget(ctx, undefined, t => t.result !== undefined, "yield");
      if (!target) throw new Error("yield outside of switch expression");
      compileExpr(ctx, emitter, stmt.value, operandTarget(ctx, target.result!, !!target.standalone, stmt.value));
      emitExitActionsKeeping(ctx, emitter, target.exitDepth, target.result!);
      target.breaks.push(emitter.emitBranch(0xa7));
      break;
    }
    case "if": {
      const patchElse = emitCondJump(ctx, emitter, stmt.cond, false);
      compileBlock(ctx, emitter, stmt.then);
      if (stmt.else_) {
        const patchEnd = emitter.emitBranch(0xa7); // goto
        emitter.patchBranch(patchElse, emitter.pc);
        compileBlock(ctx, emitter, stmt.else_);
        emitter.patchBranch(patchEnd, emitter.pc);
      } else {
        emitter.patchBranch(patchElse, emitter.pc);
      }
      break;
    }
    case "while": {
      compileLoop(ctx, emitter, label, () => emitCondJump(ctx, emitter, stmt.cond, false), () => compileBlock(ctx, emitter, stmt.body));
      break;
    }
    case "for": {
      let patternSlotsEnd = 0;
      withScopedLocals(ctx, () => {
        for (const s of stmt.init) compileStmt(ctx, emitter, s);
        compileLoop(ctx, emitter, label,
          () => stmt.cond ? emitCondJump(ctx, emitter, stmt.cond, false) : [],
          () => compileBlock(ctx, emitter, stmt.body),
          // The update is not a statement: it is checked, but emits nothing where the body cannot complete normally.
          () => { for (const e of stmt.update) compileForEffect(ctx, emitter, e); });
        patternSlotsEnd = ctx.nextSlot;
      });
      // The pattern variables of the condition stay in scope after the loop (JLS 6.3.2.5).
      if (stmt.cond && containsNode([stmt.cond], n => n.kind === "instanceof")) ctx.nextSlot = Math.max(ctx.nextSlot, patternSlotsEnd);
      break;
    }
    case "switch": {
      compileSwitch(ctx, emitter, stmt.selector, stmt.cases, label);
      break;
    }
    case "doWhile": {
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
        const sym = symOf.get(stmt)!;
        const varType = stmt.varType ?? localVarType(ctx, elementType);
        if (!isInvocationCompatible(ctx, varType, { type: elementType }, true)) {
          throw new Error(`Incompatible types: ${typeToDescriptor(elementType)} cannot be converted to ${typeToDescriptor(varType)}`);
        }
        compileExpr(ctx, emitter, stmt.iterable);
        // The iterable is an array also as a capture variable whose bound is one, as javac takes it (JLS 14.14.2).
        const array = arrayView(iterableType);
        if (array) {
          // for (T x : arr) is int $i = 0; while ($i < arr.length) { T x = arr[$i]; ...; $i++; } (JLS 14.14.2)
          const arrSlot = newTemp(ctx, array);
          emitter.emitAstore(arrSlot);
          const idxSlot = newTemp(ctx, "int");
          emitter.emitIconst(0);
          emitter.emitIstore(idxSlot);
          compileLoop(ctx, emitter, label, () => {
            emitter.emitIload(idxSlot);
            emitter.emitAload(arrSlot);
            emitter.emit(0xbe); // arraylength
            return emitter.emitBranch(0xa2); // if_icmpge
          }, () => withScopedLocals(ctx, () => {
            const elemSlot = declareLocal(ctx, sym, varType).slot;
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
          const itSlot = newTemp(ctx, { className: "java/util/Iterator" });
          emitter.emitAstore(itSlot);
          compileLoop(ctx, emitter, label, () => {
            emitter.emitAload(itSlot);
            emitter.emitInvoke(0xb9, ctx.cp.addInterfaceMethodref("java/util/Iterator", "hasNext", "()Z"));
            return emitter.emitBranch(0x99); // ifeq
          }, () => withScopedLocals(ctx, () => {
            const elemSlot = declareLocal(ctx, sym, varType).slot;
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
      if (!isSubtypeOf(ctx, THROWABLE_TYPE, thrownType)) {
        throw new Error(`Incompatible types: ${typeToDescriptor(thrownType)} cannot be converted to java.lang.Throwable`);
      }
      compileExpr(ctx, emitter, stmt.expr);
      emitter.emitAthrow();
      break;
    }
    case "synchronized": {
      const monitorType = inferType(ctx, stmt.monitor);
      if (!isRefType(monitorType)) throw new Error("synchronized monitor must be a reference type");
      withScopedLocals(ctx, () => {
        compileExpr(ctx, emitter, stmt.monitor);
        const monSlot = newTemp(ctx, monitorType);
        emitter.emitAstore(monSlot);

        emitter.emitAload(monSlot);
        emitter.emit(0xc2); // monitorenter

        const guard = new Guard(emitter.pc);
        const exitActions = ctx.exitActions;
        exitActions.push({ kind: "monitor", slot: monSlot, guards: [guard] });
        withScopedLocals(ctx, () => {
          for (const s of stmt.body) compileStmt(ctx, emitter, s);
        });
        exitActions.pop();
        emitter.emitAload(monSlot);
        emitter.emit(0xc3); // monitorexit
        guard.suspend(emitter.pc);
        const patchEnd = emitter.emitBranch(0xa7); // goto end

        const handlerPc = emitter.startTarget(guard.ranges.length > 0);
        const exSlot = newTemp(ctx, THROWABLE_TYPE);
        emitter.emitAstore(exSlot);
        emitter.emitAload(monSlot);
        emitter.emit(0xc3); // monitorexit
        emitter.emitAload(exSlot);
        emitter.emitAthrow();
        for (const r of guard.ranges) emitter.exceptionTable.push({ ...r, handlerPc, catchType: 0 });
        emitter.patchBranch(patchEnd, emitter.pc);
      });
      break;
    }
    case "tryCatch": {
      // A finally block is emitted after the try block and each catch block, and in a handler for any exception (JVMS 3.13).
      const exitActions = ctx.exitActions;
      const tryGuard = new Guard(emitter.pc);
      const exit: ExitAction = stmt.finallyBody
        ? { kind: "finally", body: stmt.finallyBody, jumpDepth: ctx.jumpTargets.length, guards: [tryGuard] }
        : { kind: "try", guards: [tryGuard] };
      exitActions.push(exit);
      compileBlock(ctx, emitter, stmt.tryBody);
      const tryThrown = thrownBy(ctx, stmt.tryBody, bodyPlace(ctx));
      tryGuard.suspend(emitter.pc);
      if (!stmt.finallyBody) exitActions.pop();
      const ends: number[] = [emitter.emitBranch(0xa7)];
      const exceptionTable: { startPc: number; endPc: number; handlerPc: number; catchType: number }[] = [];
      // A finally block's handler protects the catch blocks too.
      const catchGuards: Guard[] = [];
      for (const c of stmt.catches) {
        const handlerPc = emitter.startTarget(tryGuard.ranges.length > 0);
        const types = c.types.map(t => t.className);
        for (const t of types) {
          const catchType = ctx.cp.addClass(t);
          for (const r of tryGuard.ranges) exceptionTable.push({ ...r, handlerPc, catchType });
        }
        const catchGuard = new Guard(emitter.pc);
        catchGuards.push(catchGuard);
        exit.guards = [catchGuard];
        for (const t of types) {
          if (isCheckedException(ctx, t) && !isClassSupertype(ctx, t, "java/lang/Exception") && ![...tryThrown].some(ex => isClassSupertype(ctx, t, ex) || isClassSupertype(ctx, ex, t))) {
            throw new Error(`exception ${t.replace(/\//g, ".")} is never thrown in body of corresponding try statement`);
          }
        }
        withScopedLocals(ctx, () => {
          const type = catchParameterType(ctx, types);
          emitter.emitAstore(declareLocal(ctx, symOf.get(c)!, type).slot);
          for (const s of c.body) compileStmt(ctx, emitter, s);
        });
        catchGuard.suspend(emitter.pc);
        ends.push(emitter.emitBranch(0xa7));
      }
      if (stmt.finallyBody) {
        exitActions.pop();
        emitter.patchBranch(ends, emitter.pc);
        // Run after the try block or a catch block completes normally, if either can.
        if (emitter.alive) compileBlock(ctx, emitter, stmt.finallyBody);
        const afterFinally = emitter.emitBranch(0xa7);
        const guarded = [tryGuard, ...catchGuards].flatMap(g => g.ranges);
        const handlerPc = emitter.startTarget(guarded.length > 0);
        withScopedLocals(ctx, () => {
          const exSlot = newTemp(ctx, THROWABLE_TYPE);
          emitter.emitAstore(exSlot);
          compileBlock(ctx, emitter, stmt.finallyBody!);
          emitter.emitAload(exSlot);
          emitter.emitAthrow();
        });
        for (const r of guarded) exceptionTable.push({ ...r, handlerPc, catchType: 0 });
        emitter.patchBranch(afterFinally, emitter.pc);
      } else {
        emitter.patchBranch(ends, emitter.pc);
      }
      emitter.exceptionTable.push(...exceptionTable);
      break;
    }
    case "break": {
      const target = findJumpTarget(ctx, stmt.label, t => t.breakable, "break");
      if (!target) throw new Error(stmt.label ? `break label '${stmt.label}' not found` : "break outside of loop/switch");
      emitPendingExitActions(ctx, emitter, target.exitDepth);
      target.breaks.push(emitter.emitBranch(0xa7));
      break;
    }
    case "continue": {
      const target = findJumpTarget(ctx, stmt.label, t => !!t.continues, "continue");
      if (!target?.continues) throw new Error(stmt.label ? `continue label '${stmt.label}' does not name a loop` : "continue outside of loop");
      emitPendingExitActions(ctx, emitter, target.exitDepth);
      target.continues.push(emitter.emitBranch(0xa7));
      break;
    }
    case "labeled": {
      compileStmt(ctx, emitter, stmt.stmt, stmt.label);
      break;
    }
    case "block":
      compileBlock(ctx, emitter, stmt.stmts);
      break;
    default:
      throw new Error(`Unsupported statement: ${(stmt as Stmt).kind}`);
  }
}

const THROWABLE_TYPE: Type = { className: "java/lang/Throwable" };

/**
 * The type of a catch clause's parameter: its one exception class, or for
 * a multi-catch the least upper bound of the alternatives, none of which may
 * be a subclass of another (JLS 14.20).
 */
function catchParameterType(ctx: CompileContext, types: string[]): Type {
  for (const t of types) {
    if (!isClassSupertype(ctx, "java/lang/Throwable", t)) throw new Error(`Incompatible types: ${t.replace(/\//g, ".")} cannot be converted to java.lang.Throwable`);
    if (types.some(u => u !== t && isClassSupertype(ctx, u, t))) {
      throw new Error(`Alternatives in a multi-catch statement cannot be related by subclassing: ${t.replace(/\//g, ".")}`);
    }
  }
  const lub = ownerSearchOrder(ctx, types[0]).find(c => !isInterfaceType(ctx, c) && types.every(t => isClassSupertype(ctx, c, t)));
  return { className: lub ?? "java/lang/Throwable" };
}

/**
 * The exceptions of `thrown` that a catch clause of `types` catches and the
 * earlier clauses of `earlier` do not: an exception class it can catch, or a
 * catchable class narrower than an exception thrown (JLS 11.2.2).
 */
function caughtBy(ctx: CompileContext, thrown: Set<string>, types: string[], earlier: string[]): string[] {
  const out = new Set<string>();
  for (const ex of thrown) {
    if (earlier.some(t => isClassSupertype(ctx, t, ex))) continue;
    for (const t of types) {
      if (isClassSupertype(ctx, t, ex)) out.add(ex);
      else if (isClassSupertype(ctx, ex, t)) out.add(t);
    }
  }
  return [...out];
}

interface CompiledCode {
  code: readonly number[];
  exceptionTable: { startPc: number; endPc: number; handlerPc: number; catchType: number }[];
}

/**
 * The code of `method`. A constructor first stores the enclosing instance
 * and the captured variables its class keeps, and calls `super()` unless its
 * body invokes a constructor (JLS 8.8.7); a class initializer runs the
 * static initializers (JLS 12.4.2).
 */
function compileMethod(classCtx: CompileContext, method: MethodDecl): CompiledCode {
  const emitter = new BytecodeEmitter(classCtx.cp);
  const vars = new Map<LocalSym, LocalVar>();
  let slot = method.isStatic ? 0 : 1;
  const param = (sym: LocalSym | undefined, type: Type) => {
    if (sym) vars.set(sym, { type, slot });
    slot += slotSize(type);
  };
  const isConstructor = method.name === "<init>";
  const extras = isConstructor ? constructorExtras(classCtx, classCtx.className) : { captures: [] };
  // A lambda body that takes the enclosing instance has it as its first parameter.
  const outerSlot = extras.outer ? slot++ : method.takesEnclosingInstance ? slot : undefined;
  if (extras.qualifier) param(anonymousQualifiers.get(classCtx.decl), { className: extras.qualifier });
  for (const p of method.params) param(symOf.get(p), p.type);
  const captureSlots = extras.captures.map(sym => (param(sym, symType(sym)), slot - slotSize(symType(sym))));
  const ctx = methodContext(classCtx, method, vars, slot);
  ctx.outerSlot = outerSlot;
  ctx.early = isConstructor && method.body.some(isConstructorCall) || !!method.isEarly;
  checkConstructorCalls(method);
  if (isConstructor) {
    const store = (name: string, type: Type, load: () => void) => {
      emitter.emitAload(0);
      load();
      emitter.emit(0xb5); // putfield
      emitter.emitU16(ctx.cp.addFieldref(ctx.className, name, typeToDescriptor(type)));
    };
    // Stored before the superclass's constructor runs, which may call a method that uses them.
    if (extras.outer) store(syntheticFieldName(ctx.decl, "this$0"), { className: extras.outer }, () => emitter.emitAload(outerSlot!));
    extras.captures.forEach((sym, i) => store(syntheticFieldName(ctx.decl, `val$${sym.name}`), symType(sym), () => emitLoadLocalByType(emitter, captureSlots[i], symType(sym))));
    if (!method.body.some(isConstructorCall)) {
      const implicit: Expr & { kind: "ctorCall" } = { kind: "ctorCall", isSuper: true, args: [] };
      placeOf.set(implicit, constructorPlace(ctx.decl));
      compileCtorCall(ctx, emitter, implicit);
    }
  } else if (method.name === "<clinit>") {
    compileInitializers(ctx, emitter, true);
  }
  if (method.returnType !== "void" && canCompleteNormally(method.body)) {
    throw new Error(`Missing return statement in ${classCtx.className.replace(/\//g, ".")}.${method.name}`);
  }
  for (const stmt of method.body) compileStmt(ctx, emitter, stmt);
  // What the body throws is known once its expressions are typed, as javac's flow analysis follows its attribution.
  for (const ex of thrownByMethod(ctx, classCtx, method)) {
    if (!(method.throwsTypes ?? []).some(t => isClassSupertype(ctx, t.className, ex))) {
      const where = method.isSynthetic ? "a lambda body" : `${classCtx.className.replace(/\//g, ".")}.${method.name}`;
      throw new Error(`Unhandled checked exception ${ex.replace(/\//g, ".")} in ${where}: it must be caught or declared to be thrown`);
    }
  }
  if (emitter.alive) emitter.emitReturn("void");
  return { code: emitter.code, exceptionTable: emitter.exceptionTable };
}

/** A resource of a try-with-resources statement is AutoCloseable, and a field written as one is final (JLS 14.20.3). */
function checkResource(ctx: CompileContext, decl: VarDecl, type: Type): void {
  if (!isSubtypeOf(ctx, { className: "java/lang/AutoCloseable" }, type)) {
    throw new Error(`Incompatible types: try-with-resources not applicable to variable type ${typeToDescriptor(type)}`);
  }
  const ref = resourceReferences.has(decl) ? decl.init! : undefined;
  if (!ref || symOf.has(ref)) return;
  const field = ref.kind === "ident" ? resolveName(ctx, ref.name, ref) : ref.kind === "fieldAccess" ? resolveFieldAccessTarget(ctx, ref) : undefined;
  if (!field || "slot" in field) return;
  const declared = ctx.classDecls.get(field.field.owner)?.fields.find(f => f.name === field.name);
  if (!(declared ? declared.isFinal : getKnownClassInfo(field.field.owner)?.fields.get(field.name)?.isFinal)) {
    throw new Error(`Field ${field.name} used as a try-with-resources resource must be final`);
  }
}

function isConstructorCall(s: Stmt): boolean {
  return s.kind === "exprStmt" && s.expr.kind === "ctorCall";
}

/** `this(...)` and `super(...)` are statements of a constructor body, at most one (JLS 8.8.7). */
function checkConstructorCalls(method: MethodDecl): void {
  const all = method.body.filter(s => containsNode([s], n => n.kind === "ctorCall")).length;
  if (all === 0) return;
  if (method.name !== "<init>") throw new Error("An explicit constructor invocation is allowed only in a constructor");
  if (method.body.filter(isConstructorCall).length !== all) throw new Error("An explicit constructor invocation must be a statement of the constructor body");
  if (all > 1) throw new Error("A constructor body may invoke a constructor only once");
}

/**
 * The static or the instance variable initializers and initializers of the
 * class, in the order they are written (JLS 12.4.2, 12.5).
 */
function compileInitializers(ctx: CompileContext, emitter: BytecodeEmitter, isStatic: boolean): void {
  for (const init of ctx.decl.initializers) {
    if (init.isStatic !== isStatic) continue;
    if ("body" in init) {
      compileBlock(ctx, emitter, init.body);
      continue;
    }
    if (!init.initializer) continue;
    const fieldCtx = { ...ctx, forwardFields: forwardFields(ctx.decl, init) };
    checkAssignable(fieldCtx, init.type, init.initializer, `field '${init.name}'`);
    if (!isStatic) emitter.emitAload(0);
    compileExpr(fieldCtx, emitter, init.initializer, init.type);
    emitter.emit(isStatic ? 0xb3 : 0xb5); // putstatic / putfield
    emitter.emitU16(ctx.cp.addFieldref(ctx.className, init.name, typeToDescriptor(init.type)));
  }
}

/** The qualifier each anonymous class of `o.new C() {...}` takes, as its constructor reads it (constructorExtras). */
const anonymousQualifiers = new WeakMap<ClassDecl, LocalSym>();

/**
 * The constructor of an anonymous class: it passes its arguments to the
 * superclass constructor the creation chose, and the qualifier of `o.new
 * C() {...}` as its enclosing instance, as `o.super(...)` (JLS 15.9.5.1).
 */
function anonymousConstructor(ctx: CompileContext): MethodDecl {
  const target = anonymousConstructorType(ctx, ctx.decl);
  const qualifier = constructorExtras(ctx, ctx.className).qualifier;
  const outer = qualifier && syntheticSym(ctx, "$q", { className: qualifier });
  if (outer) anonymousQualifiers.set(ctx.decl, outer);
  const syms = target.params.map((type, i) => syntheticSym(ctx, `$p${i}`, type));
  // What it passes on is what it is to the superclass constructor: of an enum constant's body, the name and ordinal.
  const passedOn = anonymousSuperConstructors.get(ctx.decl)?.decl?.params;
  const params = syms.map((sym, i): ParamDecl => {
    const origin = passedOn?.[i]?.origin;
    const p = { name: sym.name, type: sym.type!, ...origin ? { origin } : {} };
    symOf.set(p, sym);
    return p;
  });
  // It throws what the superclass constructor and its initializers throw (JLS 15.9.5.1, 11.2.3).
  const throwsTypes = [...target.throwsTypes, ...[...thrownByInitializers(ctx, false)].map(className => ({ className }))];
  const superCall: Expr = { kind: "ctorCall", isSuper: true, ...outer ? { outer: syntheticIdent(outer) } : {}, args: syms.map(syntheticIdent) };
  placeOf.set(superCall, constructorPlace(ctx.decl));
  return { name: "<init>", returnType: "void", params, isStatic: false, ...target.typeParams.length ? { typeParams: target.typeParams } : {}, ...target.varargs ? { isVarargs: true } : {}, ...(throwsTypes.length ? { throwsTypes } : {}), body: [{ kind: "exprStmt", expr: superCall }] };
}

/** The access flags of a member as declared (JVMS 4.5, 4.6). */
function memberAccess(m: { isPublic?: boolean; isProtected?: boolean; isPrivate?: boolean }): number {
  return m.isPublic ? 0x0001 : m.isProtected ? 0x0004 : m.isPrivate ? 0x0002 : 0;
}

function attribute(cp: ConstantPoolBuilder, name: string, body: number[]): number[] {
  return [...u2(cp.addUtf8(name)), ...u4(body.length), ...body];
}

function counted(items: number[][]): number[] {
  return [...u2(items.length), ...items.flat()];
}

/**
 * The flags of a class (JVMS 4.1), or with `nested` of the class as a
 * member of its InnerClasses entry, which records its declared access and
 * whether it is static (JVMS 4.7.6).
 */
function classFlags(decl: ClassDecl, nested: boolean): number {
  const access = decl.access === "public" ? 0x0001 : decl.access === "protected" ? 0x0004 : decl.access === "private" ? 0x0002 : 0;
  let flags = nested ? access : (access & 0x0005 ? 0x0001 : 0);
  if (nested && decl.isStatic) flags |= 0x0008;
  if (decl.kind === "interface" || decl.kind === "annotation") {
    flags |= 0x0600 | (decl.kind === "annotation" ? 0x2000 : 0); // ACC_INTERFACE | ACC_ABSTRACT, ACC_ANNOTATION
  } else {
    if (!nested) flags |= 0x0020; // ACC_SUPER
    if (decl.kind === "enum") flags |= 0x4000;
    if (isFinalDecl(decl)) flags |= 0x0010;
    // An enum with abstract methods is abstract; its constants have class bodies (JLS 8.9).
    if (decl.isAbstract || decl.kind === "enum" && decl.methods.some(m => m.implementation === "abstract")) flags |= 0x0400;
  }
  return flags;
}

/** What every class of a compilation shares. */
interface UnitClasses {
  decls: ClassDecl[];
  byName: ReadonlyMap<string, ClassDecl>;
  /** The method whose body declares a local or anonymous class; null for an initializer (JVMS 4.7.7). */
  enclosingMethods: Map<ClassDecl, MethodDecl | null>;
  accessors: Map<string, Accessor[]>;
}

/** The local and anonymous classes each method and initializer declares. */
function enclosingMethods(decls: ClassDecl[]): Map<ClassDecl, MethodDecl | null> {
  const out = new Map<ClassDecl, MethodDecl | null>();
  for (const decl of decls) {
    const visit = (node: Node, method: MethodDecl | null) => forEachNode(node, n => {
      if (n.kind === "localClass") out.set(n.decl, method);
      else if (n.kind === "newExpr" && n.body) out.set(n.body, method);
    });
    for (const m of decl.methods) for (const s of m.body) visit(s, m);
    for (const init of decl.initializers) {
      if ("body" in init) for (const s of init.body) visit(s, null);
      else if (init.initializer) visit(init.initializer, null);
    }
  }
  return out;
}

/**
 * The target type typeCreations gave each lambda expression it typed: code
 * generation gives it the same (contextTarget), which it checks, so that
 * the two do not come to differ unseen.
 */
const typedLambdaTargets = new WeakMap<Expr, Type>();

/**
 * Type the code of class `decl` on the way to `targets` (JLS 15.9.1): its
 * qualified class instance creations `o.new C()` not bound yet
 * (pendingCreations), as typing `o` finds the member class C of its type
 * and binds the body of an anonymous class that extends it
 * (bindCreatedBody); and the declarations of the classes in its code whose
 * code is typed next, so that the lambda parameters their code uses have
 * the types their lambdas give them (JLS 15.27.3). Each expression on the
 * way is typed with the target type code generation gives it
 * (contextTarget), as javac attributes a class before it generates its
 * code; nothing else is typed, and nothing is generated.
 */
function typeCreations(decl: ClassDecl, unit: CompilationUnitState, declared: ReadonlySet<ClassDecl>): void {
  const isTarget = (n: Node) => n.kind === "newExpr" && pendingCreations.get(n) === decl
    || n.kind === "localClass" && declared.has(n.decl) || n.kind === "newExpr" && !!n.body && declared.has(n.body);
  const onPath = new Set<Node>();
  const stack: Node[] = [];
  const mark = (n: Node): void => {
    stack.push(n);
    if (isTarget(n)) for (const a of stack) onPath.add(a);
    for (const c of childrenOf(n)) mark(c);
    stack.pop();
  };
  const visit = (ctx: CompileContext, n: Node, target: Type | undefined, where: BodyPlace): void => {
    switch (n.kind) {
      case "lambda": {
        // A lambda has the type of its target, as code generation compiles it, and none without one.
        if (target === undefined) throw new Error("Lambda expression requires target type context");
        typedLambdaTargets.set(n, target);
        const { fn } = functionalSigForType(ctx, target);
        const lctx = lambdaBodyContext(ctx, n, fn.params);
        const inner: BodyPlace = { result: fn.returnType };
        if (n.bodyExpr) visit(lctx, n.bodyExpr, fn.returnType === "void" ? undefined : fn.returnType, inner);
        else for (const st of n.bodyStmts ?? []) if (onPath.has(st)) visit(lctx, st, undefined, inner);
        return;
      }
      case "newExpr": if (n.outer && pendingCreations.get(n) === decl) newExprType(ctx, n); break;
      case "switchExpr": where = { ...where, yields: { result: target ?? inferType(ctx, n), standalone: target === undefined } }; break;
    }
    for (const child of childrenOf(n)) if (onPath.has(child)) visit(ctx, child, contextTarget(ctx, n, child, target, where), where);
  };
  const classCtx = classContext(decl, unit);
  const body = (ctx: CompileContext, nodes: Node[], where: BodyPlace) => {
    for (const n of nodes) mark(n);
    for (const n of nodes) if (onPath.has(n)) visit(ctx, n, undefined, where);
  };
  for (const m of decl.methods) body(methodContext(classCtx, m, new Map(), m.isStatic ? 0 : 1), m.body, { result: m.returnType });
  for (const isStatic of [true, false]) {
    const init: MethodDecl = isStatic ? CLASS_INIT : { name: "<init>", returnType: "void", params: [], body: [], isStatic: false };
    // A variable initializer is assigned to its field (JLS 8.3.2).
    const nodes = decl.initializers.flatMap((d): Node[] => d.isStatic !== isStatic ? [] : "body" in d ? d.body
      : d.initializer ? [{ kind: "varDecl", name: d.name, type: d.type, init: d.initializer }] : []);
    body(methodContext(classCtx, init, new Map(), isStatic ? 0 : 1), nodes, {});
  }
}

/**
 * Bind every qualified class instance creation of the unit before any code
 * is generated (typeCreations), then end binding (closeBinding): the class
 * a creation creates decides the variables the code that has it captures,
 * and a body it binds declares classes and uses variables, which may have
 * qualified creations of their own. The code of a class that has one is
 * typed after the code of each class around it on the way to its
 * declaration, outer classes first. The classes are the binder's, which
 * binding a body adds to.
 */
function bindQualifiedCreations(bound: BoundUnit): void {
  const unit: CompilationUnitState = {
    cp: new ConstantPoolBuilder(), classDecls: bound.classes, lambdaCounter: { value: 0 }, generatedMethods: [], lambdaBootstraps: [], accessors: new Map(),
  };
  while (pendingCreations.size > 0) {
    const before = new Set(pendingCreations.keys());
    // Of each class to type, the classes declared in its code, whose code is typed after it.
    const declared = new Map<ClassDecl, Set<ClassDecl>>();
    for (const creator of new Set(pendingCreations.values())) {
      declared.set(creator, declared.get(creator) ?? new Set());
      for (let c = creator; c.outer; ) {
        const outer = bound.classes.get(c.outer)!;
        const inner = declared.get(outer) ?? new Set();
        declared.set(outer, inner);
        if (c.isLocal || c.simpleName === "") inner.add(c);
        c = outer;
      }
    }
    for (const decl of bound.decls) {
      const inner = declared.get(decl);
      if (inner) typeCreations(decl, unit, inner);
    }
    if ([...before].every(e => pendingCreations.has(e))) break;
  }
  closeBinding();
}

/** Compile a compilation unit to the class files of its classes, outer classes first. */
export function compileToClassFiles(source: string, implicitClassName?: string): { name: string; bytes: Uint8Array }[] {
  const tops = parseAll(lex(source), implicitClassName);
  lowerUnit(tops);
  const bound = bindUnit(tops);
  bindQualifiedCreations(bound);
  const decls = [...bound.decls];
  checkFlow(decls);
  const unit: UnitClasses = { decls, byName: bound.classes, enclosingMethods: enclosingMethods(decls), accessors: new Map() };
  // A class's methods may ask the classes enclosing it for accessors (see emitMemberInsn): every class's are compiled first.
  const finish = decls.map(decl => generateClassFile(decl, unit));
  return decls.map((decl, i) => ({ name: decl.name, bytes: finish[i]() }));
}

/** Compile a compilation unit: one class file, or for several a bundle of length-prefixed class files. */
export function compile(source: string, implicitClassName?: string): Uint8Array {
  const classFiles = compileToClassFiles(source, implicitClassName);
  if (classFiles.length === 1) return classFiles[0].bytes;
  const bundle = new Uint8Array(classFiles.reduce((n, cf) => n + 4 + cf.bytes.length, 0));
  let off = 0;
  for (const { bytes } of classFiles) {
    bundle.set(u4(bytes.length), off);
    bundle.set(bytes, off + 4);
    off += 4 + bytes.length;
  }
  return bundle;
}

/**
 * The class file of `decl` (JVMS 4), at the version of Java SE 25: this
 * compiles its methods, and what it returns makes the class file, with the
 * accessors that the other classes' methods ask it for.
 */
function generateClassFile(decl: ClassDecl, unit: UnitClasses): () => Uint8Array {
  const cp = new ConstantPoolBuilder();
  const generatedMethods: MethodDecl[] = [];
  const lambdaBootstraps: LambdaBootstrap[] = [];
  const ctx = classContext(decl, {
    cp, classDecls: unit.byName,
    lambdaCounter: { value: 0 }, generatedMethods, lambdaBootstraps, accessors: unit.accessors,
  });
  const thisClass = cp.addClass(decl.name);
  const superClass = cp.addClass(decl.superClass);
  const interfaces = (decl.interfaces ?? []).map(i => u2(cp.addClass(i)));

  // A class file has one field and one method of each name and descriptor (JVMS 4.5, 4.6). Two the source
  // declares are rejected before; where one the compiler adds meets one, the error is javac's.
  const members = new Set<string>();
  const unique = (kind: string, name: string, descriptor: string) => {
    const key = `${kind} ${name} ${descriptor}`;
    if (members.has(key)) throw new Error(`the symbol ${name} conflicts with a compiler-synthesized symbol in ${simpleNameOf(decl.name)}`);
    members.add(key);
  };
  // A declaration has a Signature attribute where its signature says more than what the class file records without
  // one, its erased types (JVMS 4.7.9): the descriptor, of a class its superclass and superinterfaces. What the
  // compiler adds, synthetic, has none, as javac writes none for it.
  const isInterface = (cls: string) => isInterfaceType(ctx, cls);
  const signature = (sig: string, erased: string) => sig === erased ? [] : [attribute(cp, "Signature", u2(cp.addUtf8(sig)))];
  // The MethodParameters attribute (JVMS 4.7.24), as javac writes it (ClassWriter.requiresParamFlags): of a method
  // that has a parameter flagged synthetic or mandated before the captured variables, so that reflection tells the
  // parameters of its type from the others, and with names for a record's canonical constructor.
  const methodParameters = (m: MethodDecl, parameters: JvmParameter[]) => {
    if (!m.isCanonical && !parameters.some(p => p.kind !== "captured" && p.flags & (ACC_SYNTHETIC | ACC_MANDATED))) return [];
    const methodFlags = m.isSynthetic ? ACC_SYNTHETIC : 0;
    return [attribute(cp, "MethodParameters", [parameters.length, ...parameters.flatMap(p =>
      [...u2(m.isCanonical && p.name ? cp.addUtf8(p.name) : 0), ...u2(p.flags | methodFlags)])])];
  };
  const fields: number[][] = [];
  const field = (flags: number, name: string, type: Type, attributes: number[][] = []) => {
    unique("field", name, typeToDescriptor(type));
    fields.push([...u2(flags), ...u2(cp.addUtf8(name)), ...u2(cp.addUtf8(typeToDescriptor(type))), ...counted(attributes)]);
  };
  for (const f of decl.fields) {
    const flags = memberAccess(f) | (f.isStatic ? 0x0008 : 0) | (f.isFinal ? 0x0010 : 0) | (f.isVolatile ? 0x0040 : 0)
      | (f.isTransient ? 0x0080 : 0) | (f.isSynthetic ? 0x1000 : 0) | (f.isEnumConstant ? 0x4000 : 0);
    field(flags, f.name, f.type, f.isSynthetic ? [] : signature(writeFieldSignature(f.type), typeToDescriptor(f.type)));
  }
  checkDeclaration(ctx, decl);
  const extras = constructorExtras(ctx, decl.name);
  if (extras.outer) field(0x1010, syntheticFieldName(decl, "this$0"), { className: extras.outer }); // ACC_FINAL | ACC_SYNTHETIC
  for (const sym of extras.captures) field(0x1012, syntheticFieldName(decl, `val$${sym.name}`), symType(sym)); // ACC_PRIVATE | ACC_FINAL | ACC_SYNTHETIC

  const methods: number[][] = [];
  const method = (flags: number, name: string, descriptor: string, attributes: number[][]) => {
    unique("method", name, descriptor);
    methods.push([...u2(flags), ...u2(cp.addUtf8(name)), ...u2(cp.addUtf8(descriptor)), ...counted(attributes)]);
  };
  const codeAttribute = (descriptor: string, isStatic: boolean, { code, exceptionTable }: CompiledCode) => {
    const entries = exceptionTable.map(e => [...u2(e.startPc), ...u2(e.endPc), ...u2(e.handlerPc), ...u2(e.catchType)]);
    const { maxStack, maxLocals } = computeCodeLimits(code, exceptionTable, i => cp.descriptorOf(i),
      methodDescriptorSlots(descriptor).args + (isStatic ? 0 : 1));
    return attribute(cp, "Code", [...u2(maxStack), ...u2(maxLocals), ...u4(code.length), ...code, ...counted(entries), ...u2(0)]);
  };
  const queue = [...decl.methods];
  // The constructor of an anonymous class takes the types its superclass constructor is invoked with, which may not be denotable.
  const anonymous = decl.simpleName === "" && decl.outer ? anonymousConstructor(ctx) : undefined;
  if (anonymous) queue.unshift(anonymous);
  if (decl.initializers.some(i => i.isStatic && ("body" in i || i.initializer))) {
    queue.push({ name: "<clinit>", returnType: "void", params: [], body: [], isStatic: true });
  }
  for (let i = 0; i < queue.length; i++) {
    const m = queue[i];
    const parameters = jvmParameters(ctx, decl.name, m.name, m.params);
    const returnType = m.name === "<init>" ? "void" : m.returnType;
    const descriptor = methodTypeDescriptor(parameters.map(p => p.type), returnType);
    const isAbstract = m.implementation === "abstract";
    const flags = (m.name === "<clinit>" ? 0 : memberAccess(m)) | (m.isStatic ? 0x0008 : 0)
      | (m.isFinal ? 0x0010 : 0) | (m.isSynchronized ? 0x0020 : 0) | (m.implementation === "native" ? 0x0100 : 0)
      | (m.isVarargs ? 0x0080 : 0) | (isAbstract ? 0x0400 : 0) | (m.isSynthetic ? 0x1000 : 0);
    const attributes: number[][] = [];
    // Only a method with a body has code (JVMS 4.7.3).
    if (!m.implementation) attributes.push(codeAttribute(descriptor, m.isStatic, compileMethod(ctx, m)));
    if (m.throwsTypes?.length) attributes.push(attribute(cp, "Exceptions", counted(m.throwsTypes.map(t => u2(cp.addClass(t.className))))));
    if (!m.isSynthetic && m !== anonymous) {
      // The signature has the parameters of the method's type. What it is compared with is javac's erasure of the
      // method, which has the parameters the compiler adds but the enclosing instance: an enum constructor or the
      // constructor of a class that captures variables has a Signature attribute even when its type is erased.
      const declared = { typeParams: m.typeParams ?? [], params: parameters.filter(p => p.kind === "declared").map(p => p.type), returnType };
      const erased = methodTypeDescriptor(parameters.filter(p => p.kind !== "outer").map(p => p.type), returnType);
      attributes.push(...signature(writeMethodSignature({ ...declared, ...m.throwsTypes ? { throwsTypes: m.throwsTypes } : {} }, isInterface), erased));
    }
    attributes.push(...methodParameters(m, parameters));
    method(flags, m.name, descriptor, attributes);
    queue.push(...generatedMethods.splice(0));
  }
  for (const bridge of bridgeMethods(ctx, decl)) {
    const b = emitBridge(ctx, cp, bridge);
    method(b.accessFlags, bridge.name, b.descriptor, [codeAttribute(b.descriptor, false, { code: b.code, exceptionTable: [] })]);
  }
  return () => {
    for (const accessor of unit.accessors.get(decl.name) ?? []) {
      const descriptor = accessorDescriptor(accessor);
      method(0x1008, accessor.name, descriptor, [codeAttribute(descriptor, true, accessorCode(ctx, accessor, descriptor))]); // ACC_STATIC | ACC_SYNTHETIC
    }

    // After every class's code is compiled, which gives an anonymous class created with a diamond its supertype.
    const attributes: number[][] = signature(writeClassSignature(genericClassOfDecl(decl, n => unit.byName.get(n)), isInterface),
      [decl.superClass, ...decl.interfaces ?? []].map(c => typeToDescriptor({ className: c })).join(""));
    if (lambdaBootstraps.length > 0) {
      const altMetafactory = () => cp.addMethodHandle(6, cp.addMethodref("java/lang/invoke/LambdaMetafactory", "altMetafactory",
        "(Ljava/lang/invoke/MethodHandles$Lookup;Ljava/lang/String;Ljava/lang/invoke/MethodType;[Ljava/lang/Object;)Ljava/lang/invoke/CallSite;"));
      const metafactory = cp.addMethodHandle(6, cp.addMethodref("java/lang/invoke/LambdaMetafactory", "metafactory",
        "(Ljava/lang/invoke/MethodHandles$Lookup;Ljava/lang/String;Ljava/lang/invoke/MethodType;Ljava/lang/invoke/MethodType;Ljava/lang/invoke/MethodHandle;Ljava/lang/invoke/MethodType;)Ljava/lang/invoke/CallSite;"));
      attributes.push(attribute(cp, "BootstrapMethods", counted(lambdaBootstraps.map(lb => {
        const impl = lb.implIsInterface
          ? cp.addInterfaceMethodref(lb.implOwner, lb.implMethodName, lb.implDescriptor)
          : cp.addMethodref(lb.implOwner, lb.implMethodName, lb.implDescriptor);
        const args = [cp.addMethodType(lb.samDescriptor), cp.addMethodHandle(lb.implRefKind, impl), cp.addMethodType(lb.instantiatedDescriptor ?? lb.samDescriptor)];
        if (!lb.markers && !lb.bridges) return [...u2(metafactory), ...counted(args.map(u2))];
        // FLAG_MARKERS and FLAG_BRIDGES, then the marker interfaces and the bridges.
        const markers = lb.markers ? [cp.addInteger(lb.markers.length), ...lb.markers.map(m => cp.addClass(m))] : [];
        const bridges = lb.bridges ? [cp.addInteger(lb.bridges.length), ...lb.bridges.map(d => cp.addMethodType(d))] : [];
        const flags = cp.addInteger((lb.markers ? 2 : 0) | (lb.bridges ? 4 : 0));
        return [...u2(altMetafactory()), ...counted([...args, flags, ...markers, ...bridges].map(u2))];
      }))));
    }
    if (decl.kind === "record") {
      attributes.push(attribute(cp, "Record", counted((decl.recordComponents ?? []).map(c =>
        [...u2(cp.addUtf8(c.name)), ...u2(cp.addUtf8(typeToDescriptor(c.type))), ...counted(signature(writeFieldSignature(c.type), typeToDescriptor(c.type)))]))));
    }
    if (decl.isSealed) attributes.push(attribute(cp, "PermittedSubclasses", counted(decl.permittedSubclasses!.map(s => u2(cp.addClass(s))))));
    // The nest of a top-level class is it and every class it contains (JVMS 4.7.28–29).
    const hostOf = (d: ClassDecl): ClassDecl => d.outer ? hostOf(unit.byName.get(d.outer)!) : d;
    const host = hostOf(decl);
    if (host !== decl) {
      attributes.push(attribute(cp, "NestHost", u2(cp.addClass(host.name))));
    } else {
      const members = unit.decls.filter(d => d !== decl && hostOf(d) === decl);
      if (members.length > 0) attributes.push(attribute(cp, "NestMembers", counted(members.map(m => u2(cp.addClass(m.name))))));
    }
    if (unit.enclosingMethods.has(decl)) {
      const m = unit.enclosingMethods.get(decl);
      const nameAndType = m ? cp.addNameAndType(m.name, methodTypeDescriptor(jvmParameters(ctx, decl.outer!, m.name, m.params).map(p => p.type), m.name === "<init>" ? "void" : m.returnType)) : 0;
      attributes.push(attribute(cp, "EnclosingMethod", [...u2(cp.addClass(decl.outer!)), ...u2(nameAndType)]));
    }
    // Every nested class the constant pool names, and every member class of this one (JVMS 4.7.6).
    for (const d of decl.nestedClasses) if (!d.isLocal && d.simpleName !== "") cp.addClass(d.name);
    const inner: number[][] = [];
    for (let i = 0; i < cp.classNames.length; i++) {
      const d = unit.byName.get(cp.classNames[i]);
      if (!d?.outer) continue;
      const member = !d.isLocal && d.simpleName !== "";
      inner.push([...u2(cp.addClass(d.name)), ...u2(member ? cp.addClass(d.outer) : 0), ...u2(d.simpleName ? cp.addUtf8(d.simpleName) : 0), ...u2(classFlags(d, true))]);
    }
    if (inner.length > 0) attributes.push(attribute(cp, "InnerClasses", counted(inner)));

    return new Uint8Array([
      0xca, 0xfe, 0xba, 0xbe, ...u2(0), ...u2(69),
      ...cp.serialize(),
      ...u2(classFlags(decl, false)), ...u2(thisClass), ...u2(superClass),
      ...counted(interfaces), ...counted(fields), ...counted(methods), ...counted(attributes),
    ]);
  };
}

/**
 * A bridge method (JLS 15.12.4.5): it has the descriptor of a method that
 * `target` overrides with a different erasure, such as `compareTo(Object)`
 * for `compareTo(T)` of `Comparable<T>`, or a method whose return type is
 * covariant, and calls `target`.
 */
interface Bridge {
  name: string;
  params: Type[];
  returnType: Type;
  target: MethodOverload;
}

/**
 * The bridges a class or interface needs: for each method of a supertype
 * that its implementation, a concrete or default method, overrides from it
 * (JLS 8.4.8.1, 9.4.1.1, as `overridesFrom` decides for the inheritance
 * checks) with another descriptor, unless it declares that descriptor or
 * the implementation's class or interface already bridges it.
 */
function bridgeMethods(ctx: CompileContext, classDecl: ClassDecl): Bridge[] {
  const self = thisType(ctx) as ClassType;
  const fromClass = isClassLike(ctx, self);
  const descriptor = (m: MethodOverload) => m.name + methodTypeDescriptor(m.paramTypes, m.returnType);
  const declared = new Set(declaredMethods(ctx, classDecl.name).map(descriptor));
  const bridges = new Map<string, Bridge>();
  for (const g of inheritedMethods(ctx, self, [classDecl.name])) {
    const impl = notOverridden(ctx, fromClass, g).find(x => !x.m.isAbstract && !x.m.isStatic && !x.m.isPrivate);
    if (!impl) continue;
    for (const x of g) {
      const key = descriptor(x.m);
      if (x === impl || x.m.isStatic || declared.has(key) || bridges.has(key) || key === descriptor(impl.m)) continue;
      if (!overridesFrom(ctx, fromClass, impl, x)) continue;
      if (impl.m.owner !== classDecl.name && isClassSupertype(ctx, x.m.owner, impl.m.owner)) continue;
      bridges.set(key, { name: x.m.name, params: x.m.paramTypes, returnType: x.m.returnType, target: impl.m });
    }
  }
  return [...bridges.values()];
}

function emitBridge(ctx: CompileContext, cp: ConstantPoolBuilder, bridge: Bridge) {
  const emitter = new BytecodeEmitter(cp);
  emitter.emitAload(0);
  const targetParams = bridge.target.paramTypes;
  let slot = 1;
  bridge.params.forEach((type, i) => {
    emitLoadLocalByType(emitter, slot, type);
    emitGenericCast(ctx, emitter, type, targetParams[i]);
    slot += slotSize(type);
  });
  const targetDescriptor = methodTypeDescriptor(bridge.target.paramTypes, bridge.target.returnType);
  if (isInterfaceType(ctx, ctx.className)) emitter.emitInvoke(0xb9, cp.addInterfaceMethodref(ctx.className, bridge.target.name, targetDescriptor));
  else emitter.emitInvoke(0xb6, cp.addMethodref(ctx.className, bridge.target.name, targetDescriptor));
  emitGenericCast(ctx, emitter, bridge.target.returnType, bridge.returnType);
  emitter.emitReturn(bridge.returnType);
  const access = [0x0002, 0, 0x0004, 0x0001][bridge.target.access];
  const descriptor = "(" + bridge.params.map(typeToDescriptor).join("") + ")" + typeToDescriptor(bridge.returnType);
  return {
    nameIdx: cp.addUtf8(bridge.name),
    descIdx: cp.addUtf8(descriptor),
    descriptor,
    accessFlags: access | 0x0040 | 0x1000, // ACC_BRIDGE | ACC_SYNTHETIC
    code: emitter.code,
  };
}
