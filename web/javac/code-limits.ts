/**
 * max_stack and max_locals of a Code attribute (JVMS 4.7.3), computed from the
 * finished bytecode by following every path through it, in slots: a long or
 * a double takes two.
 */

export interface ExceptionHandler { startPc: number; endPc: number; handlerPc: number }

/** Slots a value of the field descriptor `d` takes: 0 for `V`, 2 for `J` and `D`. */
function descriptorSlots(d: string): number {
  return d === "V" ? 0 : d === "J" || d === "D" ? 2 : 1;
}

/** Slots taken by the parameters and by the return value of a method descriptor. */
export function methodDescriptorSlots(desc: string): { args: number; ret: number } {
  let args = 0;
  let i = 1;
  while (desc[i] !== ")") {
    const start = i;
    while (desc[i] === "[") i++;
    if (desc[i] === "L") i = desc.indexOf(";", i);
    i++;
    args += i - start === 1 ? descriptorSlots(desc[start]) : 1;
  }
  return { args, ret: descriptorSlots(desc.slice(i + 1)) };
}

// Net stack effect in slots of the instructions whose effect does not depend on an operand.
const FIXED_EFFECT: Record<number, number> = {
  0x00: 0, 0x01: 1, 0x02: 1, 0x03: 1, 0x04: 1, 0x05: 1, 0x06: 1, 0x07: 1, 0x08: 1,
  0x09: 2, 0x0a: 2, 0x0b: 1, 0x0c: 1, 0x0d: 1, 0x0e: 2, 0x0f: 2, 0x10: 1, 0x11: 1,
  0x12: 1, 0x13: 1, 0x14: 2,
  0x15: 1, 0x16: 2, 0x17: 1, 0x18: 2, 0x19: 1,
  0x2e: -1, 0x2f: 0, 0x30: -1, 0x31: 0, 0x32: -1, 0x33: -1, 0x34: -1, 0x35: -1,
  0x36: -1, 0x37: -2, 0x38: -1, 0x39: -2, 0x3a: -1,
  0x4f: -3, 0x50: -4, 0x51: -3, 0x52: -4, 0x53: -3, 0x54: -3, 0x55: -3, 0x56: -3,
  0x57: -1, 0x58: -2, 0x59: 1, 0x5a: 1, 0x5b: 1, 0x5c: 2, 0x5d: 2, 0x5e: 2, 0x5f: 0,
  0x74: 0, 0x75: 0, 0x76: 0, 0x77: 0,
  0x78: -1, 0x79: -1, 0x7a: -1, 0x7b: -1, 0x7c: -1, 0x7d: -1,
  0x7e: -1, 0x7f: -2, 0x80: -1, 0x81: -2, 0x82: -1, 0x83: -2, 0x84: 0,
  0x85: 1, 0x86: 0, 0x87: 1, 0x88: -1, 0x89: -1, 0x8a: 0, 0x8b: 0, 0x8c: 1, 0x8d: 1,
  0x8e: -1, 0x8f: 0, 0x90: -1, 0x91: 0, 0x92: 0, 0x93: 0,
  0x94: -3, 0x95: -1, 0x96: -1, 0x97: -3, 0x98: -3,
  0x99: -1, 0x9a: -1, 0x9b: -1, 0x9c: -1, 0x9d: -1, 0x9e: -1,
  0x9f: -2, 0xa0: -2, 0xa1: -2, 0xa2: -2, 0xa3: -2, 0xa4: -2, 0xa5: -2, 0xa6: -2, 0xa7: 0,
  0xaa: -1, 0xab: -1,
  0xac: -1, 0xad: -2, 0xae: -1, 0xaf: -2, 0xb0: -1, 0xb1: 0,
  0xbb: 1, 0xbc: 0, 0xbd: 0, 0xbe: 0, 0xbf: -1, 0xc0: 0, 0xc1: 0, 0xc2: -1, 0xc3: -1,
  0xc6: -1, 0xc7: -1, 0xc8: 0,
};

/** Operand bytes after the opcode; switches and `wide` are measured where they are. */
const OPERAND_BYTES: Record<number, number> = {
  0x10: 1, 0x11: 2, 0x12: 1, 0x13: 2, 0x14: 2, 0x15: 1, 0x16: 1, 0x17: 1, 0x18: 1, 0x19: 1,
  0x36: 1, 0x37: 1, 0x38: 1, 0x39: 1, 0x3a: 1, 0x84: 2,
  0x99: 2, 0x9a: 2, 0x9b: 2, 0x9c: 2, 0x9d: 2, 0x9e: 2, 0x9f: 2, 0xa0: 2, 0xa1: 2, 0xa2: 2,
  0xa3: 2, 0xa4: 2, 0xa5: 2, 0xa6: 2, 0xa7: 2,
  0xb2: 2, 0xb3: 2, 0xb4: 2, 0xb5: 2, 0xb6: 2, 0xb7: 2, 0xb8: 2, 0xb9: 4, 0xba: 4,
  0xbb: 2, 0xbc: 1, 0xbd: 2, 0xc0: 2, 0xc1: 2, 0xc5: 3, 0xc6: 2, 0xc7: 2, 0xc8: 4,
};

const ENDS_FLOW = new Set([0xa7, 0xaa, 0xab, 0xac, 0xad, 0xae, 0xaf, 0xb0, 0xb1, 0xbf, 0xc8]);

/**
 * Compute max_stack and max_locals. `descriptorOf` gives the descriptor of a
 * field, method or invokedynamic constant; `paramSlots` counts `this` too.
 */
export function computeCodeLimits(
  code: readonly number[],
  handlers: ExceptionHandler[],
  descriptorOf: (cpIndex: number) => string,
  paramSlots: number,
): { maxStack: number; maxLocals: number } {
  const u16 = (p: number) => (code[p] << 8) | code[p + 1];
  const s16 = (p: number) => (u16(p) << 16) >> 16;
  const s32 = (p: number) => (code[p] << 24) | (code[p + 1] << 16) | (code[p + 2] << 8) | code[p + 3];

  let maxLocals = paramSlots;
  let maxStack = 0;
  const depthAt = new Map<number, number>();
  const work: [number, number][] = [[0, 0], ...handlers.map(h => [h.handlerPc, 1] as [number, number])];

  while (work.length > 0) {
    let [pc, depth] = work.pop()!;
    while (pc < code.length) {
      const seen = depthAt.get(pc);
      if (seen !== undefined) {
        // Every path into an instruction must bring the same stack depth (JVMS 4.10.2.2).
        if (seen !== depth) throw new Error(`Stack depth ${depth} differs from ${seen} at ${pc}`);
        break;
      }
      depthAt.set(pc, depth);
      maxStack = Math.max(maxStack, depth);
      const op = code[pc];
      let length = 1 + (OPERAND_BYTES[op] ?? 0);
      let effect = FIXED_EFFECT[op];
      const targets: number[] = [];

      if (op >= 0x15 && op <= 0x19) useLocal(code[pc + 1], op === 0x16 || op === 0x18);
      else if (op >= 0x36 && op <= 0x3a) useLocal(code[pc + 1], op === 0x37 || op === 0x39);
      else if (op === 0x84) useLocal(code[pc + 1], false);
      else if (op >= 0x1a && op <= 0x2d) useLocal((op - 0x1a) % 4, op >= 0x1e && op <= 0x29 && (op <= 0x21 || op >= 0x26));
      else if (op >= 0x3b && op <= 0x4e) useLocal((op - 0x3b) % 4, op >= 0x3f && op <= 0x4a && (op <= 0x42 || op >= 0x47));

      if (op >= 0x1a && op <= 0x2d) effect = op >= 0x1e && op <= 0x21 || op >= 0x26 && op <= 0x29 ? 2 : 1;
      else if (op >= 0x3b && op <= 0x4e) effect = op >= 0x3f && op <= 0x42 || op >= 0x47 && op <= 0x4a ? -2 : -1;
      else if (op >= 0x60 && op <= 0x73) effect = (op - 0x60) % 2 === 0 ? -1 : -2; // i,l,f,d binary arithmetic
      else if (op >= 0xb2 && op <= 0xb5) {
        const size = descriptorSlots(descriptorOf(u16(pc + 1)));
        effect = op === 0xb2 ? size : op === 0xb3 ? -size : op === 0xb4 ? size - 1 : -size - 1;
      } else if (op >= 0xb6 && op <= 0xba) {
        const { args, ret } = methodDescriptorSlots(descriptorOf(u16(pc + 1)));
        effect = ret - args - (op === 0xb8 || op === 0xba ? 0 : 1);
      } else if (op === 0xc5) {
        effect = 1 - code[pc + 3];
      } else if (op === 0xc4) { // wide
        const wideOp = code[pc + 1];
        useLocal(u16(pc + 2), wideOp === 0x16 || wideOp === 0x18 || wideOp === 0x37 || wideOp === 0x39);
        length = wideOp === 0x84 ? 6 : 4;
        effect = FIXED_EFFECT[wideOp];
      } else if (op === 0xaa || op === 0xab) {
        const base = (pc + 4) & ~3;
        targets.push(pc + s32(base));
        if (op === 0xaa) {
          const count = s32(base + 8) - s32(base + 4) + 1;
          for (let i = 0; i < count; i++) targets.push(pc + s32(base + 12 + i * 4));
          length = base + 12 + count * 4 - pc;
        } else {
          const count = s32(base + 4);
          for (let i = 0; i < count; i++) targets.push(pc + s32(base + 12 + i * 8));
          length = base + 8 + count * 8 - pc;
        }
      }
      if (effect === undefined) throw new Error(`Unknown opcode 0x${op.toString(16)} at ${pc}`);
      if ((op >= 0x99 && op <= 0xa7) || op === 0xc6 || op === 0xc7) targets.push(pc + s16(pc + 1));
      if (op === 0xc8) targets.push(pc + s32(pc + 1));

      depth += effect;
      if (depth < 0) throw new Error(`Operand stack underflow at ${pc}`);
      maxStack = Math.max(maxStack, depth);
      for (const t of targets) work.push([t, depth]);
      if (ENDS_FLOW.has(op)) break;
      pc += length;
    }
  }
  return { maxStack, maxLocals };

  function useLocal(index: number, wide: boolean): void {
    maxLocals = Math.max(maxLocals, index + (wide ? 2 : 1));
  }
}
