// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Shared Linear-Memory Procedural Bytecode VM (AssemblyScript / WebAssembly).
 *
 * Provides a single zero-allocation stack-based bytecode virtual machine inside
 * `@modelscript/runtime`'s WebAssembly linear memory, shared by procedural
 * Fortran and C simulation kernels.
 */

import { sim_evalFlatBytecode } from "../dae/eval";
import { emtSetExternalNortonCurrent } from "../solvers/emt/emt_branches";
import { WasmEmtSolver } from "../solvers/emt/emt_solver";

export const PVM_OP_NOP: u32 = 0;
export const PVM_OP_HALT: u32 = 1;
export const PVM_OP_PUSH_CONST: u32 = 2;
export const PVM_OP_POP: u32 = 3;
export const PVM_OP_DUP: u32 = 4;

export const PVM_OP_LOAD_TIME: u32 = 5;
export const PVM_OP_LOAD_DT: u32 = 6;
export const PVM_OP_LOAD_FIRST_STEP: u32 = 7;
export const PVM_OP_LOAD_LAST_STEP: u32 = 8;

export const PVM_OP_LOAD_SLOT: u32 = 10;
export const PVM_OP_STORE_SLOT: u32 = 11;
export const PVM_OP_LOAD_INPUT: u32 = 12;
export const PVM_OP_STORE_OUTPUT: u32 = 13;
export const PVM_OP_LOAD_STATE_REAL: u32 = 14;
export const PVM_OP_STORE_STATE_REAL: u32 = 15;
export const PVM_OP_LOAD_STATE_INT: u32 = 16;
export const PVM_OP_STORE_STATE_INT: u32 = 17;
export const PVM_OP_FORTRAN_STATE_IDX: u32 = 18;
export const PVM_OP_LOAD_ARR: u32 = 19;
export const PVM_OP_STORE_ARR: u32 = 20;

export const PVM_OP_ADD: u32 = 21;
export const PVM_OP_SUB: u32 = 22;
export const PVM_OP_MUL: u32 = 23;
export const PVM_OP_DIV: u32 = 24;
export const PVM_OP_MOD: u32 = 25;
export const PVM_OP_POW: u32 = 26;
export const PVM_OP_NEG: u32 = 27;
export const PVM_OP_NOT: u32 = 28;
export const PVM_OP_BIT_NOT: u32 = 29;

export const PVM_OP_EQ: u32 = 30;
export const PVM_OP_NE: u32 = 31;
export const PVM_OP_LT: u32 = 32;
export const PVM_OP_LE: u32 = 33;
export const PVM_OP_GT: u32 = 34;
export const PVM_OP_GE: u32 = 35;
export const PVM_OP_AND: u32 = 36;
export const PVM_OP_OR: u32 = 37;

export const PVM_OP_BIT_AND: u32 = 40;
export const PVM_OP_BIT_OR: u32 = 41;
export const PVM_OP_BIT_XOR: u32 = 42;
export const PVM_OP_SHL: u32 = 43;
export const PVM_OP_SHR: u32 = 44;

export const PVM_OP_CAST_I32: u32 = 45;
export const PVM_OP_CAST_U32: u32 = 46;
export const PVM_OP_CAST_U16: u32 = 47;
export const PVM_OP_CAST_U8: u32 = 48;
export const PVM_OP_CAST_F32: u32 = 49;
export const PVM_OP_CAST_BOOL: u32 = 50;

export const PVM_OP_MATH_1: u32 = 55;
export const PVM_OP_MATH_2: u32 = 56;

export const PVM_OP_JMP: u32 = 60;
export const PVM_OP_JMP_IF_FALSE: u32 = 61;
export const PVM_OP_JMP_IF_TRUE: u32 = 62;
export const PVM_OP_LOAD_LOCAL: u32 = 64;
export const PVM_OP_STORE_LOCAL: u32 = 65;
export const PVM_OP_CALL: u32 = 66;
export const PVM_OP_RET: u32 = 67;

export const PVM_OP_EMT_REALPOLE: u32 = 70;
export const PVM_OP_EMT_INTGRL: u32 = 71;
export const PVM_OP_EMT_LIMITER: u32 = 72;
export const PVM_OP_EMT_DELAY1: u32 = 73;
export const PVM_OP_EMT_LEADLAG: u32 = 74;
export const PVM_OP_EMT_DIFF: u32 = 75;

// Math 1-arg IDs
export const PVM_MATH1_SIN: u32 = 0;
export const PVM_MATH1_COS: u32 = 1;
export const PVM_MATH1_TAN: u32 = 2;
export const PVM_MATH1_ASIN: u32 = 3;
export const PVM_MATH1_ACOS: u32 = 4;
export const PVM_MATH1_ATAN: u32 = 5;
export const PVM_MATH1_EXP: u32 = 6;
export const PVM_MATH1_LOG: u32 = 7;
export const PVM_MATH1_LOG10: u32 = 8;
export const PVM_MATH1_SQRT: u32 = 9;
export const PVM_MATH1_ABS: u32 = 10;
export const PVM_MATH1_FLOOR: u32 = 11;
export const PVM_MATH1_CEIL: u32 = 12;
export const PVM_MATH1_ROUND: u32 = 13;
export const PVM_MATH1_SINH: u32 = 14;
export const PVM_MATH1_COSH: u32 = 15;
export const PVM_MATH1_TANH: u32 = 16;
export const PVM_MATH1_SIGN: u32 = 17;

// Math 2-arg IDs
export const PVM_MATH2_ATAN2: u32 = 0;
export const PVM_MATH2_POW: u32 = 1;
export const PVM_MATH2_MIN: u32 = 2;
export const PVM_MATH2_MAX: u32 = 3;
export const PVM_MATH2_MOD: u32 = 4;
export const PVM_MATH2_COPYSIGN: u32 = 5;

// Tracked signal kinds for pvm_simulate
export const PVM_TRACK_SLOT: i32 = 0;
export const PVM_TRACK_OUTPUT_PORT: i32 = 1;
export const PVM_TRACK_INPUT_PORT: i32 = 2;
export const PVM_TRACK_STATE_REAL: i32 = 3;
export const PVM_TRACK_EMT_NODE: i32 = 4;
export const PVM_TRACK_DAE_VAR: i32 = 5;

@inline
function readTrackedPvmSignal(
  kind: i32,
  idx: u32,
  slotsPtr: usize,
  outputsPtr: usize,
  inputsPtr: usize,
  statesRealPtr: usize,
  numStatesReal: u32,
): f64 {
  if (kind == PVM_TRACK_SLOT) {
    return load<f64>(slotsPtr + ((idx as usize) << 3));
  } else if (kind == PVM_TRACK_OUTPUT_PORT) {
    return load<f64>(outputsPtr + ((idx as usize) << 3));
  } else if (kind == PVM_TRACK_INPUT_PORT) {
    return load<f64>(inputsPtr + ((idx as usize) << 3));
  } else if (kind == PVM_TRACK_STATE_REAL && idx < numStatesReal) {
    return load<f64>(statesRealPtr + ((idx as usize) << 3));
  }
  return 0.0;
}

const PVM_STACK_CAP: i32 = 512;
const PVM_LOCALS_CAP: i32 = 2048;
const PVM_MAX_CALL_DEPTH: i32 = 64;

const pvmStack = new StaticArray<f64>(PVM_STACK_CAP);
const pvmLocals = new StaticArray<f64>(PVM_LOCALS_CAP);
// Each call frame stores 3 u32s: [retPc, prevFrameBase, prevFrameSize]
const pvmCallFrames = new StaticArray<u32>(PVM_MAX_CALL_DEPTH * 3);

@inline
function evalMath1(fnId: u32, x: f64): f64 {
  switch (fnId) {
    case PVM_MATH1_SIN:
      return Math.sin(x);
    case PVM_MATH1_COS:
      return Math.cos(x);
    case PVM_MATH1_TAN:
      return Math.tan(x);
    case PVM_MATH1_ASIN:
      return Math.asin(x);
    case PVM_MATH1_ACOS:
      return Math.acos(x);
    case PVM_MATH1_ATAN:
      return Math.atan(x);
    case PVM_MATH1_EXP:
      return Math.exp(x);
    case PVM_MATH1_LOG:
      return Math.log(x);
    case PVM_MATH1_LOG10:
      return Math.log10(x);
    case PVM_MATH1_SQRT:
      return Math.sqrt(x > 0.0 ? x : 0.0);
    case PVM_MATH1_ABS:
      return Math.abs(x);
    case PVM_MATH1_FLOOR:
      return Math.floor(x);
    case PVM_MATH1_CEIL:
      return Math.ceil(x);
    case PVM_MATH1_ROUND:
      return Math.round(x);
    case PVM_MATH1_SINH:
      return Math.sinh(x);
    case PVM_MATH1_COSH:
      return Math.cosh(x);
    case PVM_MATH1_TANH:
      return Math.tanh(x);
    case PVM_MATH1_SIGN:
      return x > 0.0 ? 1.0 : x < 0.0 ? -1.0 : 0.0;
    default:
      return 0.0;
  }
}

@inline
function evalMath2(fnId: u32, a0: f64, a1: f64): f64 {
  switch (fnId) {
    case PVM_MATH2_ATAN2:
      return Math.atan2(a0, a1);
    case PVM_MATH2_POW:
      return Math.pow(a0, a1);
    case PVM_MATH2_MIN:
      return Math.min(a0, a1);
    case PVM_MATH2_MAX:
      return Math.max(a0, a1);
    case PVM_MATH2_MOD:
      return a1 != 0.0 ? a0 % a1 : 0.0;
    case PVM_MATH2_COPYSIGN:
      return a1 >= 0.0 ? Math.abs(a0) : -Math.abs(a0);
    default:
      return 0.0;
  }
}

/**
 * Executes one procedural simulation step on bytecode in linear memory.
 * Returns >= 0 (instructions executed) on success, or negative error code:
 *   -1: stack overflow / underflow
 *   -2: invalid jump or call target
 *   -3: call stack overflow / local frame overflow
 *   -4: instruction budget exceeded
 */
export function pvm_step(
  codePtr: usize,
  codeLen: u32,
  constPtr: usize,
  slotsPtr: usize,
  inputsPtr: usize,
  outputsPtr: usize,
  statesRealPtr: usize,
  numStatesReal: u32,
  statesIntPtr: usize,
  numStatesInt: u32,
  arrHeapPtr: usize,
  arrHeapLen: u32,
  time: f64,
  dt: f64,
  firstStep: i32,
  lastStep: i32,
  maxInstructions: u32,
): i32 {
  let pc: u32 = 0;
  let sp: i32 = 0;
  let callDepth: i32 = 0;
  let frameBase: u32 = 0;
  let frameSize: u32 = 0;
  let instrCount: u32 = 0;
  const budget: u32 = maxInstructions > 0 ? maxInstructions : 2000000;

  while (pc < codeLen) {
    if (instrCount >= budget) return -4;
    instrCount++;

    const op = load<u32>(codePtr + ((pc as usize) << 2));
    pc++;

    switch (op) {
      case PVM_OP_NOP:
        break;

      case PVM_OP_HALT:
        return instrCount as i32;

      case PVM_OP_PUSH_CONST: {
        if (pc >= codeLen || sp >= PVM_STACK_CAP) return -1;
        const cIdx = load<u32>(codePtr + ((pc as usize) << 2));
        pc++;
        unchecked((pvmStack[sp++] = load<f64>(constPtr + ((cIdx as usize) << 3))));
        break;
      }

      case PVM_OP_POP: {
        if (sp <= 0) return -1;
        sp--;
        break;
      }

      case PVM_OP_DUP: {
        if (sp <= 0 || sp >= PVM_STACK_CAP) return -1;
        unchecked((pvmStack[sp] = pvmStack[sp - 1]));
        sp++;
        break;
      }

      case PVM_OP_LOAD_TIME: {
        if (sp >= PVM_STACK_CAP) return -1;
        unchecked((pvmStack[sp++] = time));
        break;
      }

      case PVM_OP_LOAD_DT: {
        if (sp >= PVM_STACK_CAP) return -1;
        unchecked((pvmStack[sp++] = dt));
        break;
      }

      case PVM_OP_LOAD_FIRST_STEP: {
        if (sp >= PVM_STACK_CAP) return -1;
        unchecked((pvmStack[sp++] = firstStep != 0 ? 1.0 : 0.0));
        break;
      }

      case PVM_OP_LOAD_LAST_STEP: {
        if (sp >= PVM_STACK_CAP) return -1;
        unchecked((pvmStack[sp++] = lastStep != 0 ? 1.0 : 0.0));
        break;
      }

      case PVM_OP_LOAD_SLOT: {
        if (pc >= codeLen || sp >= PVM_STACK_CAP) return -1;
        const slotIdx = load<u32>(codePtr + ((pc as usize) << 2));
        pc++;
        unchecked((pvmStack[sp++] = load<f64>(slotsPtr + ((slotIdx as usize) << 3))));
        break;
      }

      case PVM_OP_STORE_SLOT: {
        if (pc >= codeLen || sp <= 0) return -1;
        const slotIdx = load<u32>(codePtr + ((pc as usize) << 2));
        pc++;
        sp--;
        store<f64>(slotsPtr + ((slotIdx as usize) << 3), unchecked(pvmStack[sp]));
        break;
      }

      case PVM_OP_LOAD_INPUT: {
        if (pc >= codeLen || sp >= PVM_STACK_CAP) return -1;
        const portIdx = load<u32>(codePtr + ((pc as usize) << 2));
        pc++;
        unchecked((pvmStack[sp++] = load<f64>(inputsPtr + ((portIdx as usize) << 3))));
        break;
      }

      case PVM_OP_STORE_OUTPUT: {
        if (pc >= codeLen || sp <= 0) return -1;
        const portIdx = load<u32>(codePtr + ((pc as usize) << 2));
        pc++;
        sp--;
        store<f64>(outputsPtr + ((portIdx as usize) << 3), unchecked(pvmStack[sp]));
        break;
      }

      case PVM_OP_LOAD_STATE_REAL: {
        if (sp <= 0) return -1;
        const idx = Math.trunc(unchecked(pvmStack[sp - 1])) as i32;
        if (idx >= 0 && (idx as u32) < numStatesReal) {
          unchecked((pvmStack[sp - 1] = load<f64>(statesRealPtr + ((idx as usize) << 3))));
        } else {
          unchecked((pvmStack[sp - 1] = 0.0));
        }
        break;
      }

      case PVM_OP_STORE_STATE_REAL: {
        if (sp < 2) return -1;
        const val = unchecked(pvmStack[--sp]);
        const idx = Math.trunc(unchecked(pvmStack[--sp])) as i32;
        if (idx >= 0 && (idx as u32) < numStatesReal) {
          store<f64>(statesRealPtr + ((idx as usize) << 3), val);
        }
        break;
      }

      case PVM_OP_LOAD_STATE_INT: {
        if (sp <= 0) return -1;
        const idx = Math.trunc(unchecked(pvmStack[sp - 1])) as i32;
        if (idx >= 0 && (idx as u32) < numStatesInt) {
          unchecked((pvmStack[sp - 1] = load<i32>(statesIntPtr + ((idx as usize) << 2)) as f64));
        } else {
          unchecked((pvmStack[sp - 1] = 0.0));
        }
        break;
      }

      case PVM_OP_STORE_STATE_INT: {
        if (sp < 2) return -1;
        const val = unchecked(pvmStack[--sp]);
        const idx = Math.trunc(unchecked(pvmStack[--sp])) as i32;
        if (idx >= 0 && (idx as u32) < numStatesInt) {
          store<i32>(statesIntPtr + ((idx as usize) << 2), Math.trunc(val) as i32);
        }
        break;
      }

      case PVM_OP_FORTRAN_STATE_IDX: {
        if (sp <= 0) return -1;
        const raw = unchecked(pvmStack[sp - 1]);
        unchecked((pvmStack[sp - 1] = raw >= 1.0 ? Math.trunc(raw) - 1.0 : 0.0));
        break;
      }

      case PVM_OP_LOAD_ARR: {
        if (pc + 1 >= codeLen || sp <= 0) return -1;
        const baseOffset = load<u32>(codePtr + ((pc as usize) << 2));
        const len = load<u32>(codePtr + (((pc + 1) as usize) << 2));
        pc += 2;
        const relIdx = Math.trunc(unchecked(pvmStack[sp - 1])) as i32;
        if (relIdx >= 0 && (relIdx as u32) < len) {
          const absIdx = baseOffset + (relIdx as u32);
          if (absIdx < arrHeapLen) {
            unchecked((pvmStack[sp - 1] = load<f64>(arrHeapPtr + ((absIdx as usize) << 3))));
          } else {
            unchecked((pvmStack[sp - 1] = 0.0));
          }
        } else {
          unchecked((pvmStack[sp - 1] = 0.0));
        }
        break;
      }

      case PVM_OP_STORE_ARR: {
        if (pc + 1 >= codeLen || sp < 2) return -1;
        const baseOffset = load<u32>(codePtr + ((pc as usize) << 2));
        const len = load<u32>(codePtr + (((pc + 1) as usize) << 2));
        pc += 2;
        const val = unchecked(pvmStack[--sp]);
        const relIdx = Math.trunc(unchecked(pvmStack[--sp])) as i32;
        if (relIdx >= 0 && (relIdx as u32) < len) {
          const absIdx = baseOffset + (relIdx as u32);
          if (absIdx < arrHeapLen) {
            store<f64>(arrHeapPtr + ((absIdx as usize) << 3), val);
          }
        }
        break;
      }

      case PVM_OP_ADD: {
        if (sp < 2) return -1;
        const r = unchecked(pvmStack[--sp]);
        unchecked((pvmStack[sp - 1] = pvmStack[sp - 1] + r));
        break;
      }

      case PVM_OP_SUB: {
        if (sp < 2) return -1;
        const r = unchecked(pvmStack[--sp]);
        unchecked((pvmStack[sp - 1] = pvmStack[sp - 1] - r));
        break;
      }

      case PVM_OP_MUL: {
        if (sp < 2) return -1;
        const r = unchecked(pvmStack[--sp]);
        unchecked((pvmStack[sp - 1] = pvmStack[sp - 1] * r));
        break;
      }

      case PVM_OP_DIV: {
        if (sp < 2) return -1;
        const r = unchecked(pvmStack[--sp]);
        const l = unchecked(pvmStack[sp - 1]);
        unchecked((pvmStack[sp - 1] = r != 0.0 ? l / r : 0.0));
        break;
      }

      case PVM_OP_MOD: {
        if (sp < 2) return -1;
        const r = unchecked(pvmStack[--sp]);
        const l = unchecked(pvmStack[sp - 1]);
        unchecked((pvmStack[sp - 1] = r != 0.0 ? l % r : 0.0));
        break;
      }

      case PVM_OP_POW: {
        if (sp < 2) return -1;
        const r = unchecked(pvmStack[--sp]);
        const l = unchecked(pvmStack[sp - 1]);
        unchecked((pvmStack[sp - 1] = Math.pow(l, r)));
        break;
      }

      case PVM_OP_NEG: {
        if (sp <= 0) return -1;
        unchecked((pvmStack[sp - 1] = -pvmStack[sp - 1]));
        break;
      }

      case PVM_OP_NOT: {
        if (sp <= 0) return -1;
        const x = unchecked(pvmStack[sp - 1]);
        unchecked((pvmStack[sp - 1] = x == 0.0 ? 1.0 : 0.0));
        break;
      }

      case PVM_OP_BIT_NOT: {
        if (sp <= 0) return -1;
        const x = Math.trunc(unchecked(pvmStack[sp - 1])) as i32;
        unchecked((pvmStack[sp - 1] = (~x) as f64));
        break;
      }

      case PVM_OP_EQ: {
        if (sp < 2) return -1;
        const r = unchecked(pvmStack[--sp]);
        const l = unchecked(pvmStack[sp - 1]);
        unchecked((pvmStack[sp - 1] = l == r ? 1.0 : 0.0));
        break;
      }

      case PVM_OP_NE: {
        if (sp < 2) return -1;
        const r = unchecked(pvmStack[--sp]);
        const l = unchecked(pvmStack[sp - 1]);
        unchecked((pvmStack[sp - 1] = l != r ? 1.0 : 0.0));
        break;
      }

      case PVM_OP_LT: {
        if (sp < 2) return -1;
        const r = unchecked(pvmStack[--sp]);
        const l = unchecked(pvmStack[sp - 1]);
        unchecked((pvmStack[sp - 1] = l < r ? 1.0 : 0.0));
        break;
      }

      case PVM_OP_LE: {
        if (sp < 2) return -1;
        const r = unchecked(pvmStack[--sp]);
        const l = unchecked(pvmStack[sp - 1]);
        unchecked((pvmStack[sp - 1] = l <= r ? 1.0 : 0.0));
        break;
      }

      case PVM_OP_GT: {
        if (sp < 2) return -1;
        const r = unchecked(pvmStack[--sp]);
        const l = unchecked(pvmStack[sp - 1]);
        unchecked((pvmStack[sp - 1] = l > r ? 1.0 : 0.0));
        break;
      }

      case PVM_OP_GE: {
        if (sp < 2) return -1;
        const r = unchecked(pvmStack[--sp]);
        const l = unchecked(pvmStack[sp - 1]);
        unchecked((pvmStack[sp - 1] = l >= r ? 1.0 : 0.0));
        break;
      }

      case PVM_OP_AND: {
        if (sp < 2) return -1;
        const r = unchecked(pvmStack[--sp]);
        const l = unchecked(pvmStack[sp - 1]);
        unchecked((pvmStack[sp - 1] = l != 0.0 && r != 0.0 ? 1.0 : 0.0));
        break;
      }

      case PVM_OP_OR: {
        if (sp < 2) return -1;
        const r = unchecked(pvmStack[--sp]);
        const l = unchecked(pvmStack[sp - 1]);
        unchecked((pvmStack[sp - 1] = l != 0.0 || r != 0.0 ? 1.0 : 0.0));
        break;
      }

      case PVM_OP_BIT_AND: {
        if (sp < 2) return -1;
        const r = Math.trunc(unchecked(pvmStack[--sp])) as i32;
        const l = Math.trunc(unchecked(pvmStack[sp - 1])) as i32;
        unchecked((pvmStack[sp - 1] = (l & r) as f64));
        break;
      }

      case PVM_OP_BIT_OR: {
        if (sp < 2) return -1;
        const r = Math.trunc(unchecked(pvmStack[--sp])) as i32;
        const l = Math.trunc(unchecked(pvmStack[sp - 1])) as i32;
        unchecked((pvmStack[sp - 1] = (l | r) as f64));
        break;
      }

      case PVM_OP_BIT_XOR: {
        if (sp < 2) return -1;
        const r = Math.trunc(unchecked(pvmStack[--sp])) as i32;
        const l = Math.trunc(unchecked(pvmStack[sp - 1])) as i32;
        unchecked((pvmStack[sp - 1] = (l ^ r) as f64));
        break;
      }

      case PVM_OP_SHL: {
        if (sp < 2) return -1;
        const r = Math.trunc(unchecked(pvmStack[--sp])) as i32;
        const l = Math.trunc(unchecked(pvmStack[sp - 1])) as i32;
        unchecked((pvmStack[sp - 1] = (l << r) as f64));
        break;
      }

      case PVM_OP_SHR: {
        if (sp < 2) return -1;
        const r = Math.trunc(unchecked(pvmStack[--sp])) as i32;
        const l = Math.trunc(unchecked(pvmStack[sp - 1])) as i32;
        unchecked((pvmStack[sp - 1] = (l >> r) as f64));
        break;
      }

      case PVM_OP_CAST_I32: {
        if (sp <= 0) return -1;
        const x = unchecked(pvmStack[sp - 1]);
        unchecked((pvmStack[sp - 1] = isNaN(x) ? 0.0 : (Math.trunc(x) as i32) as f64));
        break;
      }

      case PVM_OP_CAST_U32: {
        if (sp <= 0) return -1;
        const x = unchecked(pvmStack[sp - 1]);
        unchecked((pvmStack[sp - 1] = isNaN(x) ? 0.0 : ((Math.trunc(x) as i32) as u32) as f64));
        break;
      }

      case PVM_OP_CAST_U16: {
        if (sp <= 0) return -1;
        const x = unchecked(pvmStack[sp - 1]);
        unchecked((pvmStack[sp - 1] = isNaN(x) ? 0.0 : ((Math.trunc(x) as i32) & 0xffff) as f64));
        break;
      }

      case PVM_OP_CAST_U8: {
        if (sp <= 0) return -1;
        const x = unchecked(pvmStack[sp - 1]);
        unchecked((pvmStack[sp - 1] = isNaN(x) ? 0.0 : ((Math.trunc(x) as i32) & 0xff) as f64));
        break;
      }

      case PVM_OP_CAST_F32: {
        if (sp <= 0) return -1;
        const x = unchecked(pvmStack[sp - 1]);
        unchecked((pvmStack[sp - 1] = isNaN(x) ? 0.0 : (x as f32) as f64));
        break;
      }

      case PVM_OP_CAST_BOOL: {
        if (sp <= 0) return -1;
        const x = unchecked(pvmStack[sp - 1]);
        unchecked((pvmStack[sp - 1] = x != 0.0 && !isNaN(x) ? 1.0 : 0.0));
        break;
      }

      case PVM_OP_MATH_1: {
        if (pc >= codeLen || sp <= 0) return -1;
        const fnId = load<u32>(codePtr + ((pc as usize) << 2));
        pc++;
        unchecked((pvmStack[sp - 1] = evalMath1(fnId, pvmStack[sp - 1])));
        break;
      }

      case PVM_OP_MATH_2: {
        if (pc >= codeLen || sp < 2) return -1;
        const fnId = load<u32>(codePtr + ((pc as usize) << 2));
        pc++;
        const a1 = unchecked(pvmStack[--sp]);
        const a0 = unchecked(pvmStack[sp - 1]);
        unchecked((pvmStack[sp - 1] = evalMath2(fnId, a0, a1)));
        break;
      }

      case PVM_OP_JMP: {
        if (pc >= codeLen) return -2;
        const target = load<u32>(codePtr + ((pc as usize) << 2));
        if (target >= codeLen) return -2;
        pc = target;
        break;
      }

      case PVM_OP_JMP_IF_FALSE: {
        if (pc >= codeLen || sp <= 0) return -1;
        const target = load<u32>(codePtr + ((pc as usize) << 2));
        pc++;
        const cond = unchecked(pvmStack[--sp]);
        if (cond == 0.0 || isNaN(cond)) {
          if (target >= codeLen) return -2;
          pc = target;
        }
        break;
      }

      case PVM_OP_JMP_IF_TRUE: {
        if (pc >= codeLen || sp <= 0) return -1;
        const target = load<u32>(codePtr + ((pc as usize) << 2));
        pc++;
        const cond = unchecked(pvmStack[--sp]);
        if (cond != 0.0 && !isNaN(cond)) {
          if (target >= codeLen) return -2;
          pc = target;
        }
        break;
      }

      case PVM_OP_LOAD_LOCAL: {
        if (pc >= codeLen || sp >= PVM_STACK_CAP) return -1;
        const localIdx = load<u32>(codePtr + ((pc as usize) << 2));
        pc++;
        const absIdx = frameBase + localIdx;
        if (absIdx >= (PVM_LOCALS_CAP as u32)) return -3;
        unchecked((pvmStack[sp++] = pvmLocals[absIdx]));
        break;
      }

      case PVM_OP_STORE_LOCAL: {
        if (pc >= codeLen || sp <= 0) return -1;
        const localIdx = load<u32>(codePtr + ((pc as usize) << 2));
        pc++;
        const absIdx = frameBase + localIdx;
        if (absIdx >= (PVM_LOCALS_CAP as u32)) return -3;
        sp--;
        unchecked((pvmLocals[absIdx] = pvmStack[sp]));
        break;
      }

      case PVM_OP_CALL: {
        if (pc + 2 >= codeLen) return -2;
        const targetPc = load<u32>(codePtr + ((pc as usize) << 2));
        const argCount = load<u32>(codePtr + (((pc + 1) as usize) << 2));
        const nextFrameSize = load<u32>(codePtr + (((pc + 2) as usize) << 2));
        pc += 3;

        if (targetPc >= codeLen) return -2;
        if (sp < (argCount as i32)) return -1;
        if (callDepth >= PVM_MAX_CALL_DEPTH) return -3;
        const nextBase = frameBase + frameSize;
        const effSize = nextFrameSize > argCount ? nextFrameSize : argCount;
        if (nextBase + effSize > (PVM_LOCALS_CAP as u32)) return -3;

        // Pop args in reverse order into callee local frame [0 .. argCount - 1]
        for (let k: i32 = (argCount as i32) - 1; k >= 0; k--) {
          sp--;
          unchecked((pvmLocals[nextBase + (k as u32)] = pvmStack[sp]));
        }
        for (let k: u32 = argCount; k < effSize; k++) {
          unchecked((pvmLocals[nextBase + k] = 0.0));
        }

        const cfBase = callDepth * 3;
        unchecked((pvmCallFrames[cfBase] = pc));
        unchecked((pvmCallFrames[cfBase + 1] = frameBase));
        unchecked((pvmCallFrames[cfBase + 2] = frameSize));
        callDepth++;
        frameBase = nextBase;
        frameSize = effSize;
        pc = targetPc;
        break;
      }

      case PVM_OP_RET: {
        if (callDepth <= 0) {
          return instrCount as i32;
        }
        callDepth--;
        const cfBase = callDepth * 3;
        pc = unchecked(pvmCallFrames[cfBase]);
        frameBase = unchecked(pvmCallFrames[cfBase + 1]);
        frameSize = unchecked(pvmCallFrames[cfBase + 2]);
        break;
      }

      case PVM_OP_EMT_REALPOLE: {
        // Stack: [..., K, T, u, sIdx]
        if (sp < 4) return -1;
        const sIdx = Math.trunc(unchecked(pvmStack[--sp])) as i32;
        const u = unchecked(pvmStack[--sp]);
        const rawT = unchecked(pvmStack[--sp]);
        const T = rawT > 1e-9 ? rawT : 1e-9;
        const K = unchecked(pvmStack[--sp]);

        let y: f64 = 0.0;
        if (firstStep != 0) {
          y = K * u;
        } else {
          const yPrev: f64 =
            sIdx >= 0 && (sIdx as u32) < numStatesReal
              ? load<f64>(statesRealPtr + ((sIdx as usize) << 3))
              : 0.0;
          const uPrev: f64 =
            sIdx >= 0 && ((sIdx + 1) as u32) < numStatesReal
              ? load<f64>(statesRealPtr + (((sIdx + 1) as usize) << 3))
              : 0.0;
          const D = 2.0 * T + dt;
          y = ((2.0 * T - dt) / D) * yPrev + ((K * dt) / D) * (u + uPrev);
        }
        if (sIdx >= 0 && ((sIdx + 1) as u32) < numStatesReal) {
          store<f64>(statesRealPtr + ((sIdx as usize) << 3), y);
          store<f64>(statesRealPtr + (((sIdx + 1) as usize) << 3), u);
        }
        unchecked((pvmStack[sp++] = y));
        break;
      }

      case PVM_OP_EMT_INTGRL: {
        // Stack: [..., K, u, sIdx]
        if (sp < 3) return -1;
        const sIdx = Math.trunc(unchecked(pvmStack[--sp])) as i32;
        const u = unchecked(pvmStack[--sp]);
        const K = unchecked(pvmStack[--sp]);

        let y: f64 = 0.0;
        if (firstStep == 0) {
          const yPrev: f64 =
            sIdx >= 0 && (sIdx as u32) < numStatesReal
              ? load<f64>(statesRealPtr + ((sIdx as usize) << 3))
              : 0.0;
          const uPrev: f64 =
            sIdx >= 0 && ((sIdx + 1) as u32) < numStatesReal
              ? load<f64>(statesRealPtr + (((sIdx + 1) as usize) << 3))
              : 0.0;
          y = yPrev + 0.5 * K * dt * (u + uPrev);
        }
        if (sIdx >= 0 && ((sIdx + 1) as u32) < numStatesReal) {
          store<f64>(statesRealPtr + ((sIdx as usize) << 3), y);
          store<f64>(statesRealPtr + (((sIdx + 1) as usize) << 3), u);
        }
        unchecked((pvmStack[sp++] = y));
        break;
      }

      case PVM_OP_EMT_LIMITER: {
        // Stack: [..., u, lo, hi]
        if (sp < 3) return -1;
        const hi = unchecked(pvmStack[--sp]);
        const lo = unchecked(pvmStack[--sp]);
        const u = unchecked(pvmStack[sp - 1]);
        const clamped = u < lo ? lo : u > hi ? hi : u;
        unchecked((pvmStack[sp - 1] = clamped));
        break;
      }

      case PVM_OP_EMT_DELAY1: {
        // Stack: [..., u, sIdx]
        if (sp < 2) return -1;
        const sIdx = Math.trunc(unchecked(pvmStack[--sp])) as i32;
        const u = unchecked(pvmStack[--sp]);

        let y: f64 = u;
        if (firstStep == 0 && sIdx >= 0 && (sIdx as u32) < numStatesReal) {
          y = load<f64>(statesRealPtr + ((sIdx as usize) << 3));
        }
        if (sIdx >= 0 && (sIdx as u32) < numStatesReal) {
          store<f64>(statesRealPtr + ((sIdx as usize) << 3), u);
        }
        unchecked((pvmStack[sp++] = y));
        break;
      }

      case PVM_OP_EMT_LEADLAG: {
        // Stack: [..., K, T1, T2, u, sIdx]
        if (sp < 5) return -1;
        const sIdx = Math.trunc(unchecked(pvmStack[--sp])) as i32;
        const u = unchecked(pvmStack[--sp]);
        const rawT2 = unchecked(pvmStack[--sp]);
        const T2 = rawT2 > 1e-9 ? rawT2 : 1e-9;
        const T1 = unchecked(pvmStack[--sp]);
        const K = unchecked(pvmStack[--sp]);

        let y: f64 = 0.0;
        if (firstStep != 0) {
          y = K * u;
        } else {
          const yPrev: f64 =
            sIdx >= 0 && (sIdx as u32) < numStatesReal
              ? load<f64>(statesRealPtr + ((sIdx as usize) << 3))
              : 0.0;
          const uPrev: f64 =
            sIdx >= 0 && ((sIdx + 1) as u32) < numStatesReal
              ? load<f64>(statesRealPtr + (((sIdx + 1) as usize) << 3))
              : 0.0;
          const D = 2.0 * T2 + dt;
          const a = (2.0 * T2 - dt) / D;
          const b0 = (K * (2.0 * T1 + dt)) / D;
          const b1 = (-K * (2.0 * T1 - dt)) / D;
          y = a * yPrev + b0 * u + b1 * uPrev;
        }
        if (sIdx >= 0 && ((sIdx + 1) as u32) < numStatesReal) {
          store<f64>(statesRealPtr + ((sIdx as usize) << 3), y);
          store<f64>(statesRealPtr + (((sIdx + 1) as usize) << 3), u);
        }
        unchecked((pvmStack[sp++] = y));
        break;
      }

      case PVM_OP_EMT_DIFF: {
        // Stack: [..., K, T, u, sIdx]
        if (sp < 4) return -1;
        const sIdx = Math.trunc(unchecked(pvmStack[--sp])) as i32;
        const u = unchecked(pvmStack[--sp]);
        const rawT = unchecked(pvmStack[--sp]);
        const T = rawT > 1e-9 ? rawT : 1e-9;
        const K = unchecked(pvmStack[--sp]);

        let y: f64 = 0.0;
        if (firstStep == 0) {
          const yPrev: f64 =
            sIdx >= 0 && (sIdx as u32) < numStatesReal
              ? load<f64>(statesRealPtr + ((sIdx as usize) << 3))
              : 0.0;
          const uPrev: f64 =
            sIdx >= 0 && ((sIdx + 1) as u32) < numStatesReal
              ? load<f64>(statesRealPtr + (((sIdx + 1) as usize) << 3))
              : 0.0;
          const D = 2.0 * T + dt;
          const a = (2.0 * T - dt) / D;
          const b = (2.0 * K) / D;
          y = a * yPrev + b * (u - uPrev);
        }
        if (sIdx >= 0 && ((sIdx + 1) as u32) < numStatesReal) {
          store<f64>(statesRealPtr + ((sIdx as usize) << 3), y);
          store<f64>(statesRealPtr + (((sIdx + 1) as usize) << 3), u);
        }
        unchecked((pvmStack[sp++] = y));
        break;
      }

      default:
        return -2;
    }
  }

  return instrCount as i32;
}

/**
 * Runs a complete multi-step time simulation inside WASM linear memory with
 * zero JS<->WASM crossings per step.
 * Returns total steps executed (`numSteps + 1`) or negative error code from `pvm_step`.
 */
export function pvm_simulate(
  codePtr: usize,
  codeLen: u32,
  constPtr: usize,
  slotsPtr: usize,
  inputsPtr: usize,
  outputsPtr: usize,
  statesRealPtr: usize,
  numStatesReal: u32,
  statesIntPtr: usize,
  numStatesInt: u32,
  arrHeapPtr: usize,
  arrHeapLen: u32,
  startTime: f64,
  dt: f64,
  numSteps: u32,
  inputTablePtr: usize,
  numInputTableCols: u32,
  inputSlotMapPtr: usize,
  trackedKindPtr: usize,
  trackedIdxPtr: usize,
  numTracked: u32,
  tOutPtr: usize,
  yOutPtr: usize,
  maxInstructionsPerStep: u32,
): i32 {
  for (let stepIdx: u32 = 0; stepIdx <= numSteps; stepIdx++) {
    const t = startTime + (stepIdx as f64) * dt;
    const firstStep: i32 = stepIdx == 0 ? 1 : 0;
    const lastStep: i32 = stepIdx == numSteps ? 1 : 0;

    if (inputTablePtr != 0 && numInputTableCols > 0) {
      const rowBase = ((stepIdx * numInputTableCols) as usize) << 3;
      for (let c: u32 = 0; c < numInputTableCols; c++) {
        const val = load<f64>(inputTablePtr + rowBase + ((c as usize) << 3));
        store<f64>(inputsPtr + ((c as usize) << 3), val);
        if (inputSlotMapPtr != 0) {
          const slotIdx = load<i32>(inputSlotMapPtr + ((c as usize) << 2));
          if (slotIdx >= 0) {
            store<f64>(slotsPtr + ((slotIdx as usize) << 3), val);
          }
        }
      }
    }

    const rc = pvm_step(
      codePtr,
      codeLen,
      constPtr,
      slotsPtr,
      inputsPtr,
      outputsPtr,
      statesRealPtr,
      numStatesReal,
      statesIntPtr,
      numStatesInt,
      arrHeapPtr,
      arrHeapLen,
      t,
      dt,
      firstStep,
      lastStep,
      maxInstructionsPerStep,
    );
    if (rc < 0) return rc;

    store<f64>(tOutPtr + ((stepIdx as usize) << 3), t);

    const outRowBase = ((stepIdx * numTracked) as usize) << 3;
    for (let k: u32 = 0; k < numTracked; k++) {
      const kind = load<i32>(trackedKindPtr + ((k as usize) << 2));
      const idx = load<u32>(trackedIdxPtr + ((k as usize) << 2));
      const val = readTrackedPvmSignal(kind, idx, slotsPtr, outputsPtr, inputsPtr, statesRealPtr, numStatesReal);
      store<f64>(yOutPtr + outRowBase + ((k as usize) << 3), val);
    }
  }

  return (numSteps + 1) as i32;
}

/**
 * Executes a coupled EMT companion-circuit + procedural Fortran/C control loop
 * entirely inside WASM linear memory with zero JS<->WASM crossings per step.
 * Sensor nodes are read from `WasmEmtSolver.vVecPtr` before `pvm_step`, and
 * bytecode output ports are injected into `emtSetExternalNortonCurrent` before `solver.step()`.
 */
export function pvm_simulate_coupled_emt(
  solverPtr: usize,
  codePtr: usize,
  codeLen: u32,
  constPtr: usize,
  slotsPtr: usize,
  inputsPtr: usize,
  outputsPtr: usize,
  statesRealPtr: usize,
  numStatesReal: u32,
  statesIntPtr: usize,
  numStatesInt: u32,
  arrHeapPtr: usize,
  arrHeapLen: u32,
  numSteps: u32,
  sensorNodesPtr: usize,
  numSensors: u32,
  inputSlotMapPtr: usize,
  actuatorPortsPtr: usize,
  numActuators: u32,
  trackedKindPtr: usize,
  trackedIdxPtr: usize,
  numTracked: u32,
  tOutPtr: usize,
  yOutPtr: usize,
  maxInstructionsPerStep: u32,
): i32 {
  if (solverPtr == 0) return -2;
  const solver = changetype<WasmEmtSolver>(solverPtr);
  const nNodes = solver.nNodes;

  for (let stepIdx: u32 = 0; stepIdx <= numSteps; stepIdx++) {
    const t = solver.t;
    const dt = solver.dt;
    const firstStep: i32 = stepIdx == 0 ? 1 : 0;
    const lastStep: i32 = stepIdx == numSteps ? 1 : 0;

    if (sensorNodesPtr != 0 && numSensors > 0) {
      for (let i: u32 = 0; i < numSensors; i++) {
        const node = load<i32>(sensorNodesPtr + ((i as usize) << 2));
        const v: f64 =
          node >= 0 && (node as u32) < nNodes
            ? load<f64>(solver.vVecPtr + ((node as usize) << 3))
            : 0.0;
        store<f64>(inputsPtr + ((i as usize) << 3), v);
        if (inputSlotMapPtr != 0) {
          const slotIdx = load<i32>(inputSlotMapPtr + ((i as usize) << 2));
          if (slotIdx >= 0) {
            store<f64>(slotsPtr + ((slotIdx as usize) << 3), v);
          }
        }
      }
    }

    const rc = pvm_step(
      codePtr,
      codeLen,
      constPtr,
      slotsPtr,
      inputsPtr,
      outputsPtr,
      statesRealPtr,
      numStatesReal,
      statesIntPtr,
      numStatesInt,
      arrHeapPtr,
      arrHeapLen,
      t,
      dt,
      firstStep,
      lastStep,
      maxInstructionsPerStep,
    );
    if (rc < 0) return rc;

    if (actuatorPortsPtr != 0 && numActuators > 0) {
      for (let j: u32 = 0; j < numActuators; j++) {
        const portIdx = load<i32>(actuatorPortsPtr + ((j as usize) << 2));
        if (portIdx >= 0) {
          const iInj = load<f64>(outputsPtr + ((j as usize) << 3));
          emtSetExternalNortonCurrent(solver, portIdx as u32, iInj);
        }
      }
    }

    solver.step();

    store<f64>(tOutPtr + ((stepIdx as usize) << 3), t);
    const outRowBase = ((stepIdx * numTracked) as usize) << 3;
    for (let k: u32 = 0; k < numTracked; k++) {
      const kind = load<i32>(trackedKindPtr + ((k as usize) << 2));
      const idx = load<u32>(trackedIdxPtr + ((k as usize) << 2));
      let val: f64 = 0.0;
      if (kind == PVM_TRACK_EMT_NODE && idx < nNodes) {
        val = load<f64>(solver.vVecPtr + ((idx as usize) << 3));
      } else {
        val = readTrackedPvmSignal(kind, idx, slotsPtr, outputsPtr, inputsPtr, statesRealPtr, numStatesReal);
      }
      store<f64>(yOutPtr + outRowBase + ((k as usize) << 3), val);
    }
  }

  return (numSteps + 1) as i32;
}

/**
 * Executes a coupled continuous DAE + discrete procedural bytecode VM simulation
 * inside WASM linear memory with zero JS<->WASM crossings per step.
 * DAE variables are read into PVM input ports (and mapped slots) on sample ticks,
 * PVM output ports are written back into the DAE `env` buffer, `sim_evalFlatBytecode`
 * evaluates DAE equations/derivatives, and continuous states advance by Forward Euler.
 */
export function pvm_simulate_coupled_dae(
  daePtr: u32,
  daeCodePtr: usize,
  daeCodeLen: i32,
  daeLitPtr: usize,
  envPtr: usize,
  stateIdsPtr: usize,
  derivIdsPtr: usize,
  numStates: i32,
  timeId: i32,
  codePtr: usize,
  codeLen: u32,
  constPtr: usize,
  slotsPtr: usize,
  inputsPtr: usize,
  outputsPtr: usize,
  statesRealPtr: usize,
  numStatesReal: u32,
  statesIntPtr: usize,
  numStatesInt: u32,
  arrHeapPtr: usize,
  arrHeapLen: u32,
  startTime: f64,
  dt: f64,
  numSteps: u32,
  sampleRatio: u32,
  daeReadIdsPtr: usize,
  numDaeReads: u32,
  inputSlotMapPtr: usize,
  daeWriteIdsPtr: usize,
  numDaeWrites: u32,
  trackedKindPtr: usize,
  trackedIdxPtr: usize,
  numTracked: u32,
  tOutPtr: usize,
  yOutPtr: usize,
  maxInstructionsPerStep: u32,
): i32 {
  if (envPtr == 0) return -2;

  for (let stepIdx: u32 = 0; stepIdx <= numSteps; stepIdx++) {
    const t = startTime + (stepIdx as f64) * dt;
    if (timeId >= 0) {
      store<f64>(envPtr + ((timeId as usize) << 3), t);
    }

    if (sampleRatio <= 1 || (stepIdx % sampleRatio) == 0) {
      if (daeReadIdsPtr != 0 && numDaeReads > 0) {
        for (let i: u32 = 0; i < numDaeReads; i++) {
          const varId = load<i32>(daeReadIdsPtr + ((i as usize) << 2));
          const val: f64 = varId >= 0 ? load<f64>(envPtr + ((varId as usize) << 3)) : 0.0;
          store<f64>(inputsPtr + ((i as usize) << 3), val);
          if (inputSlotMapPtr != 0) {
            const slotIdx = load<i32>(inputSlotMapPtr + ((i as usize) << 2));
            if (slotIdx >= 0) {
              store<f64>(slotsPtr + ((slotIdx as usize) << 3), val);
            }
          }
        }
      }

      const firstStep: i32 = stepIdx == 0 ? 1 : 0;
      const lastStep: i32 = stepIdx == numSteps ? 1 : 0;
      const rc = pvm_step(
        codePtr,
        codeLen,
        constPtr,
        slotsPtr,
        inputsPtr,
        outputsPtr,
        statesRealPtr,
        numStatesReal,
        statesIntPtr,
        numStatesInt,
        arrHeapPtr,
        arrHeapLen,
        t,
        dt,
        firstStep,
        lastStep,
        maxInstructionsPerStep,
      );
      if (rc < 0) return rc;

      if (daeWriteIdsPtr != 0 && numDaeWrites > 0) {
        for (let j: u32 = 0; j < numDaeWrites; j++) {
          const varId = load<i32>(daeWriteIdsPtr + ((j as usize) << 2));
          if (varId >= 0) {
            const val = load<f64>(outputsPtr + ((j as usize) << 3));
            store<f64>(envPtr + ((varId as usize) << 3), val);
          }
        }
      }
    }

    sim_evalFlatBytecode(daePtr, daeCodePtr, daeCodeLen, daeLitPtr, envPtr, true, 0, 0);

    if (tOutPtr != 0) {
      store<f64>(tOutPtr + ((stepIdx as usize) << 3), t);
    }

    if (yOutPtr != 0 && trackedKindPtr != 0 && trackedIdxPtr != 0 && numTracked > 0) {
      const outRowBase = ((stepIdx * numTracked) as usize) << 3;
      for (let k: u32 = 0; k < numTracked; k++) {
        const kind = load<i32>(trackedKindPtr + ((k as usize) << 2));
        const idx = load<u32>(trackedIdxPtr + ((k as usize) << 2));
        const val =
          kind == PVM_TRACK_DAE_VAR
            ? load<f64>(envPtr + ((idx as usize) << 3))
            : readTrackedPvmSignal(kind, idx, slotsPtr, outputsPtr, inputsPtr, statesRealPtr, numStatesReal);
        store<f64>(yOutPtr + outRowBase + ((k as usize) << 3), val);
      }
    }

    if (stepIdx < numSteps && stateIdsPtr != 0 && derivIdsPtr != 0 && numStates > 0) {
      for (let s: i32 = 0; s < numStates; s++) {
        const sId = load<i32>(stateIdsPtr + ((s as usize) << 2));
        const dId = load<i32>(derivIdsPtr + ((s as usize) << 2));
        if (sId >= 0 && dId >= 0) {
          const sOff = (sId as usize) << 3;
          const dOff = (dId as usize) << 3;
          store<f64>(envPtr + sOff, load<f64>(envPtr + sOff) + dt * load<f64>(envPtr + dOff));
        }
      }
    }
  }

  return (numSteps + 1) as i32;
}
