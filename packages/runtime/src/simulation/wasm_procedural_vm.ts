// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * TypeScript Bridge, Bytecode Builder & Fallback Interpreter for the Shared
 * AssemblyScript Procedural Bytecode VM (`procedural_vm.ts`).
 */

import { getDefaultWasmExports, type WasmRuntimeExports } from "../dae/wasm_loader.js";

export enum PvmOp {
  NOP = 0,
  HALT = 1,
  PUSH_CONST = 2,
  POP = 3,
  DUP = 4,

  LOAD_TIME = 5,
  LOAD_DT = 6,
  LOAD_FIRST_STEP = 7,
  LOAD_LAST_STEP = 8,

  LOAD_SLOT = 10,
  STORE_SLOT = 11,
  LOAD_INPUT = 12,
  STORE_OUTPUT = 13,
  LOAD_STATE_REAL = 14,
  STORE_STATE_REAL = 15,
  LOAD_STATE_INT = 16,
  STORE_STATE_INT = 17,
  FORTRAN_STATE_IDX = 18,
  LOAD_ARR = 19,
  STORE_ARR = 20,

  ADD = 21,
  SUB = 22,
  MUL = 23,
  DIV = 24,
  MOD = 25,
  POW = 26,
  NEG = 27,
  NOT = 28,
  BIT_NOT = 29,

  EQ = 30,
  NE = 31,
  LT = 32,
  LE = 33,
  GT = 34,
  GE = 35,
  AND = 36,
  OR = 37,

  BIT_AND = 40,
  BIT_OR = 41,
  BIT_XOR = 42,
  SHL = 43,
  SHR = 44,

  CAST_I32 = 45,
  CAST_U32 = 46,
  CAST_U16 = 47,
  CAST_U8 = 48,
  CAST_F32 = 49,
  CAST_BOOL = 50,

  MATH_1 = 55,
  MATH_2 = 56,

  JMP = 60,
  JMP_IF_FALSE = 61,
  JMP_IF_TRUE = 62,
  LOAD_LOCAL = 64,
  STORE_LOCAL = 65,
  CALL = 66,
  RET = 67,

  EMT_REALPOLE = 70,
  EMT_INTGRL = 71,
  EMT_LIMITER = 72,
  EMT_DELAY1 = 73,
  EMT_LEADLAG = 74,
  EMT_DIFF = 75,
}

export enum PvmMath1 {
  SIN = 0,
  COS = 1,
  TAN = 2,
  ASIN = 3,
  ACOS = 4,
  ATAN = 5,
  EXP = 6,
  LOG = 7,
  LOG10 = 8,
  SQRT = 9,
  ABS = 10,
  FLOOR = 11,
  CEIL = 12,
  ROUND = 13,
  SINH = 14,
  COSH = 15,
  TANH = 16,
  SIGN = 17,
}

export enum PvmMath2 {
  ATAN2 = 0,
  POW = 1,
  MIN = 2,
  MAX = 3,
  MOD = 4,
  COPYSIGN = 5,
}

export enum PvmTrackedKind {
  SLOT = 0,
  OUTPUT_PORT = 1,
  INPUT_PORT = 2,
  STATE_REAL = 3,
  EMT_NODE = 4,
  DAE_VAR = 5,
}

export interface PvmArrayDescriptor {
  name: string;
  baseOffset: number;
  len: number;
}

export interface CompiledProceduralBytecode {
  code: Uint32Array;
  constants: Float64Array;
  numSlots: number;
  slotNames: string[];
  initialSlots?: Record<number, number> | undefined;
  inputPorts: string[];
  outputPorts: string[];
  numStatesReal: number;
  numStatesInt: number;
  arrHeapLen: number;
  arrayDescriptors?: PvmArrayDescriptor[] | undefined;
}

export interface PvmTrackedSignal {
  kind: PvmTrackedKind;
  index: number;
  name: string;
}

export interface PvmSimulateOptions {
  startTime: number;
  stopTime: number;
  dt: number;
  inputTable?: Float64Array | undefined;
  inputSlotMap?: Int32Array | undefined;
  tracked: PvmTrackedSignal[];
  maxInstructionsPerStep?: number | undefined;
  backend?: "auto" | "wasm" | "ts" | undefined;
}

export interface PvmSimulateResult {
  t: number[];
  states: string[];
  y: number[][];
  finalSlots: Record<string, number>;
  finalArrays: Record<string, Float64Array>;
  backendUsed: "wasm" | "ts";
}

export interface PvmStepOptions {
  time: number;
  dt: number;
  firstStep: boolean;
  lastStep?: boolean | undefined;
  maxInstructions?: number | undefined;
  backend?: "auto" | "wasm" | "ts" | undefined;
  persistent?: boolean | undefined;
}

export interface PvmCoupledEmtOptions {
  solverPtr: number;
  numSteps: number;
  sensorNodes: number[];
  inputSlotMap?: Int32Array | undefined;
  actuatorPorts: number[];
  tracked: PvmTrackedSignal[];
  maxInstructionsPerStep?: number | undefined;
}

export interface PvmCoupledEmtResult {
  t: number[];
  states: string[];
  y: number[][];
  finalSlots: Record<string, number>;
  finalArrays: Record<string, Float64Array>;
}

export interface PvmCoupledDaeOptions {
  daePtr?: number | undefined;
  daeBytecode: Int32Array | number[];
  daeLiterals?: Float64Array | number[] | undefined;
  env: Float64Array;
  stateIds: Int32Array | number[];
  derivIds: Int32Array | number[];
  timeId?: number | undefined;
  startTime: number;
  dt: number;
  numSteps: number;
  sampleRatio?: number | undefined;
  daeReadIds?: Int32Array | number[] | undefined;
  inputSlotMap?: Int32Array | number[] | undefined;
  daeWriteIds?: Int32Array | number[] | undefined;
  tracked: PvmTrackedSignal[];
  maxInstructionsPerStep?: number | undefined;
}

export interface PvmCoupledDaeResult {
  t: number[];
  states: string[];
  y: number[][];
  finalEnv: Float64Array;
  finalSlots: Record<string, number>;
  finalArrays: Record<string, Float64Array>;
}

interface ProceduralVmWasmExports extends WasmRuntimeExports {
  atomicChunkAlloc?: (size: number) => number;
  atomicChunkFree?: (ptr: number) => void;
  pvm_step?: (
    codePtr: number,
    codeLen: number,
    constPtr: number,
    slotsPtr: number,
    inputsPtr: number,
    outputsPtr: number,
    statesRealPtr: number,
    numStatesReal: number,
    statesIntPtr: number,
    numStatesInt: number,
    arrHeapPtr: number,
    arrHeapLen: number,
    time: number,
    dt: number,
    firstStep: number,
    lastStep: number,
    maxInstructions: number,
  ) => number;
  pvm_simulate?: (
    codePtr: number,
    codeLen: number,
    constPtr: number,
    slotsPtr: number,
    inputsPtr: number,
    outputsPtr: number,
    statesRealPtr: number,
    numStatesReal: number,
    statesIntPtr: number,
    numStatesInt: number,
    arrHeapPtr: number,
    arrHeapLen: number,
    startTime: number,
    dt: number,
    numSteps: number,
    inputTablePtr: number,
    numInputTableCols: number,
    inputSlotMapPtr: number,
    trackedKindPtr: number,
    trackedIdxPtr: number,
    numTracked: number,
    tOutPtr: number,
    yOutPtr: number,
    maxInstructionsPerStep: number,
  ) => number;
  pvm_simulate_coupled_emt?: (
    solverPtr: number,
    codePtr: number,
    codeLen: number,
    constPtr: number,
    slotsPtr: number,
    inputsPtr: number,
    outputsPtr: number,
    statesRealPtr: number,
    numStatesReal: number,
    statesIntPtr: number,
    numStatesInt: number,
    arrHeapPtr: number,
    arrHeapLen: number,
    numSteps: number,
    sensorNodesPtr: number,
    numSensors: number,
    inputSlotMapPtr: number,
    actuatorPortsPtr: number,
    numActuators: number,
    trackedKindPtr: number,
    trackedIdxPtr: number,
    numTracked: number,
    tOutPtr: number,
    yOutPtr: number,
    maxInstructionsPerStep: number,
  ) => number;
  pvm_simulate_coupled_dae?: (
    daePtr: number,
    daeCodePtr: number,
    daeCodeLen: number,
    daeLitPtr: number,
    envPtr: number,
    stateIdsPtr: number,
    derivIdsPtr: number,
    numStates: number,
    timeId: number,
    codePtr: number,
    codeLen: number,
    constPtr: number,
    slotsPtr: number,
    inputsPtr: number,
    outputsPtr: number,
    statesRealPtr: number,
    numStatesReal: number,
    statesIntPtr: number,
    numStatesInt: number,
    arrHeapPtr: number,
    arrHeapLen: number,
    startTime: number,
    dt: number,
    numSteps: number,
    sampleRatio: number,
    daeReadIdsPtr: number,
    numDaeReads: number,
    inputSlotMapPtr: number,
    daeWriteIdsPtr: number,
    numDaeWrites: number,
    trackedKindPtr: number,
    trackedIdxPtr: number,
    numTracked: number,
    tOutPtr: number,
    yOutPtr: number,
    maxInstructionsPerStep: number,
  ) => number;
}

/**
 * Ergonomic builder for producing `CompiledProceduralBytecode` payloads.
 */
export class ProceduralBytecodeBuilder {
  private readonly code: number[] = [];
  private readonly constants: number[] = [];
  private readonly constMap = new Map<number, number>();
  private readonly slotNames: string[] = [];
  private readonly slotMap = new Map<string, number>();
  private readonly initialSlots: Record<number, number> = {};
  private readonly inputPorts: string[] = [];
  private readonly inputPortMap = new Map<string, number>();
  private readonly outputPorts: string[] = [];
  private readonly outputPortMap = new Map<string, number>();
  private readonly arrayDescriptors: PvmArrayDescriptor[] = [];
  private readonly arrayMap = new Map<string, PvmArrayDescriptor>();
  private arrHeapLen = 0;
  public numStatesReal = 8;
  public numStatesInt = 8;

  get pc(): number {
    return this.code.length;
  }

  emit(op: PvmOp): number {
    const pos = this.code.length;
    this.code.push(op >>> 0);
    return pos;
  }

  emit1(op: PvmOp, arg0: number): number {
    const pos = this.code.length;
    this.code.push(op >>> 0, arg0 >>> 0);
    return pos;
  }

  emit2(op: PvmOp, arg0: number, arg1: number): number {
    const pos = this.code.length;
    this.code.push(op >>> 0, arg0 >>> 0, arg1 >>> 0);
    return pos;
  }

  emit3(op: PvmOp, arg0: number, arg1: number, arg2: number): number {
    const pos = this.code.length;
    this.code.push(op >>> 0, arg0 >>> 0, arg1 >>> 0, arg2 >>> 0);
    return pos;
  }

  emitJump(op: PvmOp.JMP | PvmOp.JMP_IF_FALSE | PvmOp.JMP_IF_TRUE): number {
    this.code.push(op >>> 0);
    const patchPos = this.code.length;
    this.code.push(0);
    return patchPos;
  }

  patchJump(patchPos: number, targetPc: number = this.code.length): void {
    this.code[patchPos] = targetPc >>> 0;
  }

  addConst(value: number): number {
    const key = Object.is(value, -0) ? 0 : value;
    const existing = this.constMap.get(key);
    if (existing !== undefined) return existing;
    const idx = this.constants.length;
    this.constants.push(key);
    this.constMap.set(key, idx);
    return idx;
  }

  emitConst(value: number): number {
    const idx = this.addConst(value);
    return this.emit1(PvmOp.PUSH_CONST, idx);
  }

  allocSlot(name: string, initialValue?: number): number {
    let idx = this.slotMap.get(name);
    if (idx === undefined) {
      idx = this.slotNames.length;
      this.slotNames.push(name);
      this.slotMap.set(name, idx);
    }
    if (initialValue !== undefined) {
      this.initialSlots[idx] = initialValue;
    }
    return idx;
  }

  getSlot(name: string): number | undefined {
    return this.slotMap.get(name);
  }

  allocInputPort(name: string): number {
    const existing = this.inputPortMap.get(name);
    if (existing !== undefined) return existing;
    const idx = this.inputPorts.length;
    this.inputPorts.push(name);
    this.inputPortMap.set(name, idx);
    return idx;
  }

  getInputPort(name: string): number | undefined {
    return this.inputPortMap.get(name);
  }

  allocOutputPort(name: string): number {
    const existing = this.outputPortMap.get(name);
    if (existing !== undefined) return existing;
    const idx = this.outputPorts.length;
    this.outputPorts.push(name);
    this.outputPortMap.set(name, idx);
    return idx;
  }

  getOutputPort(name: string): number | undefined {
    return this.outputPortMap.get(name);
  }

  allocArray(name: string, len: number): PvmArrayDescriptor {
    const existing = this.arrayMap.get(name);
    if (existing) return existing;
    const clampedLen = Math.max(0, Math.min(Math.trunc(len), 1_000_000));
    const desc: PvmArrayDescriptor = {
      name,
      baseOffset: this.arrHeapLen,
      len: clampedLen,
    };
    this.arrHeapLen += clampedLen;
    this.arrayDescriptors.push(desc);
    this.arrayMap.set(name, desc);
    return desc;
  }

  getArray(name: string): PvmArrayDescriptor | undefined {
    return this.arrayMap.get(name);
  }

  build(): CompiledProceduralBytecode {
    return {
      code: Uint32Array.from(this.code),
      constants: Float64Array.from(this.constants),
      numSlots: this.slotNames.length,
      slotNames: this.slotNames.slice(),
      initialSlots: { ...this.initialSlots },
      inputPorts: this.inputPorts.slice(),
      outputPorts: this.outputPorts.slice(),
      numStatesReal: this.numStatesReal,
      numStatesInt: this.numStatesInt,
      arrHeapLen: this.arrHeapLen,
      arrayDescriptors: this.arrayDescriptors.map((d) => ({ ...d })),
    };
  }
}

function getPvmWasmExports(): ProceduralVmWasmExports | null {
  try {
    return (getDefaultWasmExports() as ProceduralVmWasmExports | null) ?? null;
  } catch {
    return null;
  }
}

function getPvmAllocator(
  wasm: ProceduralVmWasmExports,
): { alloc: (bytes: number) => number; free: (ptr: number) => void } | null {
  if (typeof wasm.atomicChunkAlloc === "function" && typeof wasm.atomicChunkFree === "function") {
    return { alloc: wasm.atomicChunkAlloc, free: wasm.atomicChunkFree };
  }
  if (typeof wasm.alloc === "function" && typeof wasm.free === "function") {
    return { alloc: wasm.alloc, free: wasm.free };
  }
  return null;
}

/**
 * Returns `true` when the loaded `@modelscript/runtime` WASM binary exports
 * `pvm_step`, `pvm_simulate`, and an allocator.
 */
export function isWasmProceduralVmAvailable(): boolean {
  const w = getPvmWasmExports();
  if (!w) return false;
  if (typeof w.pvm_step !== "function" || typeof w.pvm_simulate !== "function") return false;
  return getPvmAllocator(w) !== null;
}

function evalMath1Ts(fnId: number, x: number): number {
  switch (fnId) {
    case PvmMath1.SIN:
      return Math.sin(x);
    case PvmMath1.COS:
      return Math.cos(x);
    case PvmMath1.TAN:
      return Math.tan(x);
    case PvmMath1.ASIN:
      return Math.asin(x);
    case PvmMath1.ACOS:
      return Math.acos(x);
    case PvmMath1.ATAN:
      return Math.atan(x);
    case PvmMath1.EXP:
      return Math.exp(x);
    case PvmMath1.LOG:
      return Math.log(x);
    case PvmMath1.LOG10:
      return Math.log10(x);
    case PvmMath1.SQRT:
      return Math.sqrt(x > 0 ? x : 0);
    case PvmMath1.ABS:
      return Math.abs(x);
    case PvmMath1.FLOOR:
      return Math.floor(x);
    case PvmMath1.CEIL:
      return Math.ceil(x);
    case PvmMath1.ROUND:
      return Math.round(x);
    case PvmMath1.SINH:
      return Math.sinh(x);
    case PvmMath1.COSH:
      return Math.cosh(x);
    case PvmMath1.TANH:
      return Math.tanh(x);
    case PvmMath1.SIGN:
      return x > 0 ? 1 : x < 0 ? -1 : 0;
    default:
      return 0;
  }
}

function evalMath2Ts(fnId: number, a0: number, a1: number): number {
  switch (fnId) {
    case PvmMath2.ATAN2:
      return Math.atan2(a0, a1);
    case PvmMath2.POW:
      return Math.pow(a0, a1);
    case PvmMath2.MIN:
      return Math.min(a0, a1);
    case PvmMath2.MAX:
      return Math.max(a0, a1);
    case PvmMath2.MOD:
      return a1 !== 0 ? a0 % a1 : 0;
    case PvmMath2.COPYSIGN:
      return a1 >= 0 ? Math.abs(a0) : -Math.abs(a0);
    default:
      return 0;
  }
}

export interface ExecuteProceduralBytecodeTsArgs {
  code: Uint32Array;
  constants: Float64Array;
  slots: Float64Array;
  inputs: Float64Array;
  outputs: Float64Array;
  statesReal: Float64Array;
  statesInt: Int32Array;
  arrHeap: Float64Array;
  time: number;
  dt: number;
  firstStep: boolean;
  lastStep?: boolean | undefined;
  maxInstructions?: number | undefined;
}

/**
 * Exact TypeScript fallback interpreter for `CompiledProceduralBytecode`.
 */
export function executeProceduralBytecodeTs(args: ExecuteProceduralBytecodeTsArgs): number {
  const { code, constants, slots, inputs, outputs, statesReal, statesInt, arrHeap, time, dt } = args;
  const firstStep = args.firstStep ? 1 : 0;
  const lastStep = args.lastStep ? 1 : 0;
  const codeLen = code.length;
  const numStatesReal = statesReal.length;
  const numStatesInt = statesInt.length;
  const arrHeapLen = arrHeap.length;
  const budget = args.maxInstructions && args.maxInstructions > 0 ? args.maxInstructions : 2_000_000;

  const stack = new Float64Array(512);
  const locals = new Float64Array(2048);
  const callFrames = new Uint32Array(64 * 3);

  let pc = 0;
  let sp = 0;
  let callDepth = 0;
  let frameBase = 0;
  let frameSize = 0;
  let instrCount = 0;

  while (pc < codeLen) {
    if (instrCount >= budget) return -4;
    instrCount++;

    const op = code[pc++]!;
    switch (op) {
      case PvmOp.NOP:
        break;
      case PvmOp.HALT:
        return instrCount;
      case PvmOp.PUSH_CONST: {
        if (pc >= codeLen || sp >= 512) return -1;
        stack[sp++] = constants[code[pc++]!] ?? 0;
        break;
      }
      case PvmOp.POP: {
        if (sp <= 0) return -1;
        sp--;
        break;
      }
      case PvmOp.DUP: {
        if (sp <= 0 || sp >= 512) return -1;
        stack[sp] = stack[sp - 1]!;
        sp++;
        break;
      }
      case PvmOp.LOAD_TIME: {
        if (sp >= 512) return -1;
        stack[sp++] = time;
        break;
      }
      case PvmOp.LOAD_DT: {
        if (sp >= 512) return -1;
        stack[sp++] = dt;
        break;
      }
      case PvmOp.LOAD_FIRST_STEP: {
        if (sp >= 512) return -1;
        stack[sp++] = firstStep !== 0 ? 1.0 : 0.0;
        break;
      }
      case PvmOp.LOAD_LAST_STEP: {
        if (sp >= 512) return -1;
        stack[sp++] = lastStep !== 0 ? 1.0 : 0.0;
        break;
      }
      case PvmOp.LOAD_SLOT: {
        if (pc >= codeLen || sp >= 512) return -1;
        stack[sp++] = slots[code[pc++]!] ?? 0;
        break;
      }
      case PvmOp.STORE_SLOT: {
        if (pc >= codeLen || sp <= 0) return -1;
        const idx = code[pc++]!;
        sp--;
        slots[idx] = stack[sp]!;
        break;
      }
      case PvmOp.LOAD_INPUT: {
        if (pc >= codeLen || sp >= 512) return -1;
        stack[sp++] = inputs[code[pc++]!] ?? 0;
        break;
      }
      case PvmOp.STORE_OUTPUT: {
        if (pc >= codeLen || sp <= 0) return -1;
        const idx = code[pc++]!;
        sp--;
        outputs[idx] = stack[sp]!;
        break;
      }
      case PvmOp.LOAD_STATE_REAL: {
        if (sp <= 0) return -1;
        const idx = Math.trunc(stack[sp - 1]!);
        stack[sp - 1] = idx >= 0 && idx < numStatesReal ? statesReal[idx]! : 0;
        break;
      }
      case PvmOp.STORE_STATE_REAL: {
        if (sp < 2) return -1;
        const val = stack[--sp]!;
        const idx = Math.trunc(stack[--sp]!);
        if (idx >= 0 && idx < numStatesReal) statesReal[idx] = val;
        break;
      }
      case PvmOp.LOAD_STATE_INT: {
        if (sp <= 0) return -1;
        const idx = Math.trunc(stack[sp - 1]!);
        stack[sp - 1] = idx >= 0 && idx < numStatesInt ? statesInt[idx]! : 0;
        break;
      }
      case PvmOp.STORE_STATE_INT: {
        if (sp < 2) return -1;
        const val = stack[--sp]!;
        const idx = Math.trunc(stack[--sp]!);
        if (idx >= 0 && idx < numStatesInt) statesInt[idx] = Math.trunc(val) | 0;
        break;
      }
      case PvmOp.FORTRAN_STATE_IDX: {
        if (sp <= 0) return -1;
        const raw = stack[sp - 1]!;
        stack[sp - 1] = raw >= 1.0 ? Math.trunc(raw) - 1.0 : 0.0;
        break;
      }
      case PvmOp.LOAD_ARR: {
        if (pc + 1 >= codeLen || sp <= 0) return -1;
        const baseOffset = code[pc++]!;
        const len = code[pc++]!;
        const relIdx = Math.trunc(stack[sp - 1]!);
        if (relIdx >= 0 && relIdx < len && baseOffset + relIdx < arrHeapLen) {
          stack[sp - 1] = arrHeap[baseOffset + relIdx]!;
        } else {
          stack[sp - 1] = 0;
        }
        break;
      }
      case PvmOp.STORE_ARR: {
        if (pc + 1 >= codeLen || sp < 2) return -1;
        const baseOffset = code[pc++]!;
        const len = code[pc++]!;
        const val = stack[--sp]!;
        const relIdx = Math.trunc(stack[--sp]!);
        if (relIdx >= 0 && relIdx < len && baseOffset + relIdx < arrHeapLen) {
          arrHeap[baseOffset + relIdx] = val;
        }
        break;
      }
      case PvmOp.ADD: {
        if (sp < 2) return -1;
        const r = stack[--sp]!;
        stack[sp - 1] = stack[sp - 1]! + r;
        break;
      }
      case PvmOp.SUB: {
        if (sp < 2) return -1;
        const r = stack[--sp]!;
        stack[sp - 1] = stack[sp - 1]! - r;
        break;
      }
      case PvmOp.MUL: {
        if (sp < 2) return -1;
        const r = stack[--sp]!;
        stack[sp - 1] = stack[sp - 1]! * r;
        break;
      }
      case PvmOp.DIV: {
        if (sp < 2) return -1;
        const r = stack[--sp]!;
        const l = stack[sp - 1]!;
        stack[sp - 1] = r !== 0 ? l / r : 0;
        break;
      }
      case PvmOp.MOD: {
        if (sp < 2) return -1;
        const r = stack[--sp]!;
        const l = stack[sp - 1]!;
        stack[sp - 1] = r !== 0 ? l % r : 0;
        break;
      }
      case PvmOp.POW: {
        if (sp < 2) return -1;
        const r = stack[--sp]!;
        stack[sp - 1] = Math.pow(stack[sp - 1]!, r);
        break;
      }
      case PvmOp.NEG: {
        if (sp <= 0) return -1;
        stack[sp - 1] = -stack[sp - 1]!;
        break;
      }
      case PvmOp.NOT: {
        if (sp <= 0) return -1;
        const x = stack[sp - 1]!;
        stack[sp - 1] = x === 0 ? 1 : 0;
        break;
      }
      case PvmOp.BIT_NOT: {
        if (sp <= 0) return -1;
        stack[sp - 1] = ~Math.trunc(stack[sp - 1]!);
        break;
      }
      case PvmOp.EQ: {
        if (sp < 2) return -1;
        const r = stack[--sp]!;
        const l = stack[sp - 1]!;
        stack[sp - 1] = l === r ? 1 : 0;
        break;
      }
      case PvmOp.NE: {
        if (sp < 2) return -1;
        const r = stack[--sp]!;
        stack[sp - 1] = stack[sp - 1]! !== r ? 1 : 0;
        break;
      }
      case PvmOp.LT: {
        if (sp < 2) return -1;
        const r = stack[--sp]!;
        stack[sp - 1] = stack[sp - 1]! < r ? 1 : 0;
        break;
      }
      case PvmOp.LE: {
        if (sp < 2) return -1;
        const r = stack[--sp]!;
        stack[sp - 1] = stack[sp - 1]! <= r ? 1 : 0;
        break;
      }
      case PvmOp.GT: {
        if (sp < 2) return -1;
        const r = stack[--sp]!;
        stack[sp - 1] = stack[sp - 1]! > r ? 1 : 0;
        break;
      }
      case PvmOp.GE: {
        if (sp < 2) return -1;
        const r = stack[--sp]!;
        stack[sp - 1] = stack[sp - 1]! >= r ? 1 : 0;
        break;
      }
      case PvmOp.AND: {
        if (sp < 2) return -1;
        const r = stack[--sp]!;
        stack[sp - 1] = stack[sp - 1]! !== 0 && r !== 0 ? 1 : 0;
        break;
      }
      case PvmOp.OR: {
        if (sp < 2) return -1;
        const r = stack[--sp]!;
        stack[sp - 1] = stack[sp - 1]! !== 0 || r !== 0 ? 1 : 0;
        break;
      }
      case PvmOp.BIT_AND: {
        if (sp < 2) return -1;
        const r = Math.trunc(stack[--sp]!) | 0;
        const l = Math.trunc(stack[sp - 1]!) | 0;
        stack[sp - 1] = l & r;
        break;
      }
      case PvmOp.BIT_OR: {
        if (sp < 2) return -1;
        const r = Math.trunc(stack[--sp]!) | 0;
        const l = Math.trunc(stack[sp - 1]!) | 0;
        stack[sp - 1] = l | r;
        break;
      }
      case PvmOp.BIT_XOR: {
        if (sp < 2) return -1;
        const r = Math.trunc(stack[--sp]!) | 0;
        const l = Math.trunc(stack[sp - 1]!) | 0;
        stack[sp - 1] = l ^ r;
        break;
      }
      case PvmOp.SHL: {
        if (sp < 2) return -1;
        const r = Math.trunc(stack[--sp]!) | 0;
        const l = Math.trunc(stack[sp - 1]!) | 0;
        stack[sp - 1] = l << r;
        break;
      }
      case PvmOp.SHR: {
        if (sp < 2) return -1;
        const r = Math.trunc(stack[--sp]!) | 0;
        const l = Math.trunc(stack[sp - 1]!) | 0;
        stack[sp - 1] = l >> r;
        break;
      }
      case PvmOp.CAST_I32: {
        if (sp <= 0) return -1;
        const x = stack[sp - 1]!;
        stack[sp - 1] = Number.isNaN(x) ? 0 : Math.trunc(x) | 0;
        break;
      }
      case PvmOp.CAST_U32: {
        if (sp <= 0) return -1;
        const x = stack[sp - 1]!;
        stack[sp - 1] = Number.isNaN(x) ? 0 : Math.trunc(x) >>> 0;
        break;
      }
      case PvmOp.CAST_U16: {
        if (sp <= 0) return -1;
        const x = stack[sp - 1]!;
        stack[sp - 1] = Number.isNaN(x) ? 0 : Math.trunc(x) & 0xffff;
        break;
      }
      case PvmOp.CAST_U8: {
        if (sp <= 0) return -1;
        const x = stack[sp - 1]!;
        stack[sp - 1] = Number.isNaN(x) ? 0 : Math.trunc(x) & 0xff;
        break;
      }
      case PvmOp.CAST_F32: {
        if (sp <= 0) return -1;
        const x = stack[sp - 1]!;
        stack[sp - 1] = Number.isNaN(x) ? 0 : Math.fround(x);
        break;
      }
      case PvmOp.CAST_BOOL: {
        if (sp <= 0) return -1;
        const x = stack[sp - 1]!;
        stack[sp - 1] = x !== 0 && !Number.isNaN(x) ? 1 : 0;
        break;
      }
      case PvmOp.MATH_1: {
        if (pc >= codeLen || sp <= 0) return -1;
        const fnId = code[pc++]!;
        stack[sp - 1] = evalMath1Ts(fnId, stack[sp - 1]!);
        break;
      }
      case PvmOp.MATH_2: {
        if (pc >= codeLen || sp < 2) return -1;
        const fnId = code[pc++]!;
        const a1 = stack[--sp]!;
        const a0 = stack[sp - 1]!;
        stack[sp - 1] = evalMath2Ts(fnId, a0, a1);
        break;
      }
      case PvmOp.JMP: {
        if (pc >= codeLen) return -2;
        const target = code[pc]!;
        if (target >= codeLen) return -2;
        pc = target;
        break;
      }
      case PvmOp.JMP_IF_FALSE: {
        if (pc >= codeLen || sp <= 0) return -1;
        const target = code[pc++]!;
        const cond = stack[--sp]!;
        if (cond === 0 || Number.isNaN(cond)) {
          if (target >= codeLen) return -2;
          pc = target;
        }
        break;
      }
      case PvmOp.JMP_IF_TRUE: {
        if (pc >= codeLen || sp <= 0) return -1;
        const target = code[pc++]!;
        const cond = stack[--sp]!;
        if (cond !== 0 && !Number.isNaN(cond)) {
          if (target >= codeLen) return -2;
          pc = target;
        }
        break;
      }
      case PvmOp.LOAD_LOCAL: {
        if (pc >= codeLen || sp >= 512) return -1;
        const localIdx = code[pc++]!;
        const absIdx = frameBase + localIdx;
        if (absIdx >= 2048) return -3;
        stack[sp++] = locals[absIdx]!;
        break;
      }
      case PvmOp.STORE_LOCAL: {
        if (pc >= codeLen || sp <= 0) return -1;
        const localIdx = code[pc++]!;
        const absIdx = frameBase + localIdx;
        if (absIdx >= 2048) return -3;
        sp--;
        locals[absIdx] = stack[sp]!;
        break;
      }
      case PvmOp.CALL: {
        if (pc + 2 >= codeLen) return -2;
        const targetPc = code[pc++]!;
        const argCount = code[pc++]!;
        const nextFrameSize = code[pc++]!;
        if (targetPc >= codeLen) return -2;
        if (sp < argCount) return -1;
        if (callDepth >= 64) return -3;
        const nextBase = frameBase + frameSize;
        const effSize = Math.max(nextFrameSize, argCount);
        if (nextBase + effSize > 2048) return -3;

        for (let k = argCount - 1; k >= 0; k--) {
          sp--;
          locals[nextBase + k] = stack[sp]!;
        }
        for (let k = argCount; k < effSize; k++) {
          locals[nextBase + k] = 0;
        }
        const cfBase = callDepth * 3;
        callFrames[cfBase] = pc;
        callFrames[cfBase + 1] = frameBase;
        callFrames[cfBase + 2] = frameSize;
        callDepth++;
        frameBase = nextBase;
        frameSize = effSize;
        pc = targetPc;
        break;
      }
      case PvmOp.RET: {
        if (callDepth <= 0) return instrCount;
        callDepth--;
        const cfBase = callDepth * 3;
        pc = callFrames[cfBase]!;
        frameBase = callFrames[cfBase + 1]!;
        frameSize = callFrames[cfBase + 2]!;
        break;
      }
      case PvmOp.EMT_REALPOLE: {
        if (sp < 4) return -1;
        const sIdx = Math.trunc(stack[--sp]!);
        const u = stack[--sp]!;
        const T = Math.max(1e-9, stack[--sp]!);
        const K = stack[--sp]!;
        let y = 0;
        if (firstStep !== 0) {
          y = K * u;
        } else {
          const yPrev = sIdx >= 0 && sIdx < numStatesReal ? statesReal[sIdx]! : 0;
          const uPrev = sIdx >= 0 && sIdx + 1 < numStatesReal ? statesReal[sIdx + 1]! : 0;
          const D = 2 * T + dt;
          y = ((2 * T - dt) / D) * yPrev + ((K * dt) / D) * (u + uPrev);
        }
        if (sIdx >= 0 && sIdx + 1 < numStatesReal) {
          statesReal[sIdx] = y;
          statesReal[sIdx + 1] = u;
        }
        stack[sp++] = y;
        break;
      }
      case PvmOp.EMT_INTGRL: {
        if (sp < 3) return -1;
        const sIdx = Math.trunc(stack[--sp]!);
        const u = stack[--sp]!;
        const K = stack[--sp]!;
        let y = 0;
        if (firstStep === 0) {
          const yPrev = sIdx >= 0 && sIdx < numStatesReal ? statesReal[sIdx]! : 0;
          const uPrev = sIdx >= 0 && sIdx + 1 < numStatesReal ? statesReal[sIdx + 1]! : 0;
          y = yPrev + 0.5 * K * dt * (u + uPrev);
        }
        if (sIdx >= 0 && sIdx + 1 < numStatesReal) {
          statesReal[sIdx] = y;
          statesReal[sIdx + 1] = u;
        }
        stack[sp++] = y;
        break;
      }
      case PvmOp.EMT_LIMITER: {
        if (sp < 3) return -1;
        const hi = stack[--sp]!;
        const lo = stack[--sp]!;
        const u = stack[sp - 1]!;
        stack[sp - 1] = Math.min(hi, Math.max(lo, u));
        break;
      }
      case PvmOp.EMT_DELAY1: {
        if (sp < 2) return -1;
        const sIdx = Math.trunc(stack[--sp]!);
        const u = stack[--sp]!;
        let y = u;
        if (firstStep === 0 && sIdx >= 0 && sIdx < numStatesReal) {
          y = statesReal[sIdx]!;
        }
        if (sIdx >= 0 && sIdx < numStatesReal) {
          statesReal[sIdx] = u;
        }
        stack[sp++] = y;
        break;
      }
      case PvmOp.EMT_LEADLAG: {
        if (sp < 5) return -1;
        const sIdx = Math.trunc(stack[--sp]!);
        const u = stack[--sp]!;
        const T2 = Math.max(1e-9, stack[--sp]!);
        const T1 = stack[--sp]!;
        const K = stack[--sp]!;
        let y = 0;
        if (firstStep !== 0) {
          y = K * u;
        } else {
          const yPrev = sIdx >= 0 && sIdx < numStatesReal ? statesReal[sIdx]! : 0;
          const uPrev = sIdx >= 0 && sIdx + 1 < numStatesReal ? statesReal[sIdx + 1]! : 0;
          const D = 2 * T2 + dt;
          const a = (2 * T2 - dt) / D;
          const b0 = (K * (2 * T1 + dt)) / D;
          const b1 = (-K * (2 * T1 - dt)) / D;
          y = a * yPrev + b0 * u + b1 * uPrev;
        }
        if (sIdx >= 0 && sIdx + 1 < numStatesReal) {
          statesReal[sIdx] = y;
          statesReal[sIdx + 1] = u;
        }
        stack[sp++] = y;
        break;
      }
      case PvmOp.EMT_DIFF: {
        if (sp < 4) return -1;
        const sIdx = Math.trunc(stack[--sp]!);
        const u = stack[--sp]!;
        const T = Math.max(1e-9, stack[--sp]!);
        const K = stack[--sp]!;
        let y = 0;
        if (firstStep === 0) {
          const yPrev = sIdx >= 0 && sIdx < numStatesReal ? statesReal[sIdx]! : 0;
          const uPrev = sIdx >= 0 && sIdx + 1 < numStatesReal ? statesReal[sIdx + 1]! : 0;
          const D = 2 * T + dt;
          const a = (2 * T - dt) / D;
          const b = (2 * K) / D;
          y = a * yPrev + b * (u - uPrev);
        }
        if (sIdx >= 0 && sIdx + 1 < numStatesReal) {
          statesReal[sIdx] = y;
          statesReal[sIdx + 1] = u;
        }
        stack[sp++] = y;
        break;
      }
      default:
        return -2;
    }
  }
  return instrCount;
}

interface MountedPvmBuffers {
  wasm: ProceduralVmWasmExports;
  free: (ptr: number) => void;
  codePtr: number;
  constPtr: number;
  slotsPtr: number;
  inputsPtr: number;
  outputsPtr: number;
  statesRealPtr: number;
  statesIntPtr: number;
  arrHeapPtr: number;
}

const pvmMountFinalizer =
  typeof FinalizationRegistry !== "undefined"
    ? new FinalizationRegistry<MountedPvmBuffers>((m) => {
        try {
          m.free(m.codePtr);
          m.free(m.constPtr);
          m.free(m.slotsPtr);
          m.free(m.inputsPtr);
          m.free(m.outputsPtr);
          m.free(m.statesRealPtr);
          m.free(m.statesIntPtr);
          m.free(m.arrHeapPtr);
        } catch {
          // ignore cleanup failures after runtime teardown
        }
      })
    : null;

/**
 * Execution instance for compiled procedural bytecode, backed by `@modelscript/runtime`'s
 * WASM linear-memory VM with automatic TypeScript fallback when WASM is unavailable.
 */
export class WasmProceduralVmInstance {
  public readonly bytecode: CompiledProceduralBytecode;
  public readonly slots: Float64Array;
  public readonly inputs: Float64Array;
  public readonly outputs: Float64Array;
  public readonly statesReal: Float64Array;
  public readonly statesInt: Int32Array;
  public readonly arrHeap: Float64Array;
  private mounted: MountedPvmBuffers | null = null;

  constructor(bytecode: CompiledProceduralBytecode) {
    this.bytecode = bytecode;
    this.slots = new Float64Array(Math.max(1, bytecode.numSlots));
    if (bytecode.initialSlots) {
      for (const [idxStr, val] of Object.entries(bytecode.initialSlots)) {
        const idx = Number(idxStr);
        if (idx >= 0 && idx < this.slots.length) {
          this.slots[idx] = val;
        }
      }
    }
    this.inputs = new Float64Array(Math.max(1, bytecode.inputPorts.length));
    this.outputs = new Float64Array(Math.max(1, bytecode.outputPorts.length));
    this.statesReal = new Float64Array(Math.max(1, bytecode.numStatesReal));
    this.statesInt = new Int32Array(Math.max(1, bytecode.numStatesInt));
    this.arrHeap = new Float64Array(Math.max(1, bytecode.arrHeapLen));
  }

  /**
   * Pin bytecode and state buffers in WASM linear memory across `step()` calls
   * so repeated single-step execution avoids per-step `alloc`/`free`.
   */
  public mount(): boolean {
    if (this.mounted) return true;
    const w = getPvmWasmExports();
    const allocator = w ? getPvmAllocator(w) : null;
    if (!w || typeof w.pvm_step !== "function" || !allocator) {
      return false;
    }

    const codePtr = allocator.alloc(Math.max(4, this.bytecode.code.byteLength));
    const constPtr = allocator.alloc(Math.max(8, this.bytecode.constants.byteLength));
    const slotsPtr = allocator.alloc(Math.max(8, this.slots.byteLength));
    const inputsPtr = allocator.alloc(Math.max(8, this.inputs.byteLength));
    const outputsPtr = allocator.alloc(Math.max(8, this.outputs.byteLength));
    const statesRealPtr = allocator.alloc(Math.max(8, this.statesReal.byteLength));
    const statesIntPtr = allocator.alloc(Math.max(4, this.statesInt.byteLength));
    const arrHeapPtr = allocator.alloc(Math.max(8, this.arrHeap.byteLength));

    const buf = w.memory.buffer;
    new Uint32Array(buf, codePtr, this.bytecode.code.length).set(this.bytecode.code);
    new Float64Array(buf, constPtr, this.bytecode.constants.length).set(this.bytecode.constants);
    new Float64Array(buf, slotsPtr, this.slots.length).set(this.slots);
    new Float64Array(buf, inputsPtr, this.inputs.length).set(this.inputs);
    new Float64Array(buf, outputsPtr, this.outputs.length).set(this.outputs);
    new Float64Array(buf, statesRealPtr, this.statesReal.length).set(this.statesReal);
    new Int32Array(buf, statesIntPtr, this.statesInt.length).set(this.statesInt);
    new Float64Array(buf, arrHeapPtr, this.arrHeap.length).set(this.arrHeap);

    this.mounted = {
      wasm: w,
      free: allocator.free,
      codePtr,
      constPtr,
      slotsPtr,
      inputsPtr,
      outputsPtr,
      statesRealPtr,
      statesIntPtr,
      arrHeapPtr,
    };
    pvmMountFinalizer?.register(this, this.mounted, this);
    return true;
  }

  public dispose(): void {
    const m = this.mounted;
    if (!m) return;
    this.mounted = null;
    pvmMountFinalizer?.unregister(this);
    m.free(m.codePtr);
    m.free(m.constPtr);
    m.free(m.slotsPtr);
    m.free(m.inputsPtr);
    m.free(m.outputsPtr);
    m.free(m.statesRealPtr);
    m.free(m.statesIntPtr);
    m.free(m.arrHeapPtr);
  }

  private syncFromWasmBuffers(
    outBuf: ArrayBuffer,
    slotsPtr: number,
    outputsPtr: number,
    statesRealPtr: number,
    statesIntPtr: number,
    arrHeapPtr: number,
  ): void {
    this.slots.set(new Float64Array(outBuf, slotsPtr, this.slots.length));
    this.outputs.set(new Float64Array(outBuf, outputsPtr, this.outputs.length));
    this.statesReal.set(new Float64Array(outBuf, statesRealPtr, this.statesReal.length));
    this.statesInt.set(new Int32Array(outBuf, statesIntPtr, this.statesInt.length));
    this.arrHeap.set(new Float64Array(outBuf, arrHeapPtr, this.arrHeap.length));
  }

  private extractWasmTrajectory(
    outBuf: ArrayBuffer,
    tOutPtr: number,
    yOutPtr: number,
    totalRows: number,
    numTracked: number,
  ): { t: number[]; y: number[][] } {
    const tView = new Float64Array(outBuf, tOutPtr, totalRows);
    const yView = new Float64Array(outBuf, yOutPtr, totalRows * numTracked);
    const t = new Array<number>(totalRows);
    const y = new Array<number[]>(totalRows);
    for (let s = 0; s < totalRows; s++) {
      t[s] = tView[s]!;
      const row = new Array<number>(numTracked);
      const base = s * numTracked;
      for (let k = 0; k < numTracked; k++) {
        row[k] = yView[base + k]!;
      }
      y[s] = row;
    }
    return { t, y };
  }

  private buildFinalOutputs(): {
    finalSlots: Record<string, number>;
    finalArrays: Record<string, Float64Array>;
  } {
    const finalSlots: Record<string, number> = {};
    for (let i = 0; i < this.bytecode.slotNames.length; i++) {
      finalSlots[this.bytecode.slotNames[i]!] = this.slots[i] ?? 0;
    }
    const finalArrays: Record<string, Float64Array> = {};
    if (this.bytecode.arrayDescriptors) {
      for (const desc of this.bytecode.arrayDescriptors) {
        finalArrays[desc.name] = this.arrHeap.slice(desc.baseOffset, desc.baseOffset + desc.len);
      }
    }
    return { finalSlots, finalArrays };
  }

  public step(options: PvmStepOptions): { instructions: number; backendUsed: "wasm" | "ts" } {
    const backendPref = options.backend ?? "auto";
    if (options.persistent && backendPref !== "ts" && !this.mounted) {
      this.mount();
    }

    if (this.mounted && backendPref !== "ts") {
      const m = this.mounted;
      const pvmStepFn = m.wasm.pvm_step;
      if (typeof pvmStepFn === "function") {
        const inBuf = m.wasm.memory.buffer;
        new Float64Array(inBuf, m.inputsPtr, this.inputs.length).set(this.inputs);
        const rc = pvmStepFn(
          m.codePtr,
          this.bytecode.code.length,
          m.constPtr,
          m.slotsPtr,
          m.inputsPtr,
          m.outputsPtr,
          m.statesRealPtr,
          this.statesReal.length,
          m.statesIntPtr,
          this.statesInt.length,
          m.arrHeapPtr,
          this.bytecode.arrHeapLen,
          options.time,
          options.dt,
          options.firstStep ? 1 : 0,
          options.lastStep ? 1 : 0,
          options.maxInstructions ?? 2_000_000,
        );
        if (rc < 0) {
          throw new Error(`WASM procedural VM pvm_step failed with error code ${rc}.`);
        }
        const outBuf = m.wasm.memory.buffer;
        this.syncFromWasmBuffers(outBuf, m.slotsPtr, m.outputsPtr, m.statesRealPtr, m.statesIntPtr, m.arrHeapPtr);
        return { instructions: rc, backendUsed: "wasm" };
      }
    }

    const w = backendPref === "ts" ? null : getPvmWasmExports();
    const allocator = w ? getPvmAllocator(w) : null;

    if (backendPref === "wasm" && (!w || typeof w.pvm_step !== "function" || !allocator)) {
      throw new Error("WASM procedural VM (pvm_step) is not available in the loaded runtime.");
    }

    if (w && typeof w.pvm_step === "function" && allocator) {
      const codeBytes = Math.max(4, this.bytecode.code.byteLength);
      const constBytes = Math.max(8, this.bytecode.constants.byteLength);
      const slotsBytes = Math.max(8, this.slots.byteLength);
      const inputsBytes = Math.max(8, this.inputs.byteLength);
      const outputsBytes = Math.max(8, this.outputs.byteLength);
      const statesRealBytes = Math.max(8, this.statesReal.byteLength);
      const statesIntBytes = Math.max(4, this.statesInt.byteLength);
      const arrHeapBytes = Math.max(8, this.arrHeap.byteLength);

      const codePtr = allocator.alloc(codeBytes);
      const constPtr = allocator.alloc(constBytes);
      const slotsPtr = allocator.alloc(slotsBytes);
      const inputsPtr = allocator.alloc(inputsBytes);
      const outputsPtr = allocator.alloc(outputsBytes);
      const statesRealPtr = allocator.alloc(statesRealBytes);
      const statesIntPtr = allocator.alloc(statesIntBytes);
      const arrHeapPtr = allocator.alloc(arrHeapBytes);

      try {
        // Create views only after all allocations finish to survive memory.grow()
        const buf = w.memory.buffer;
        new Uint32Array(buf, codePtr, this.bytecode.code.length).set(this.bytecode.code);
        new Float64Array(buf, constPtr, this.bytecode.constants.length).set(this.bytecode.constants);
        new Float64Array(buf, slotsPtr, this.slots.length).set(this.slots);
        new Float64Array(buf, inputsPtr, this.inputs.length).set(this.inputs);
        new Float64Array(buf, outputsPtr, this.outputs.length).set(this.outputs);
        new Float64Array(buf, statesRealPtr, this.statesReal.length).set(this.statesReal);
        new Int32Array(buf, statesIntPtr, this.statesInt.length).set(this.statesInt);
        new Float64Array(buf, arrHeapPtr, this.arrHeap.length).set(this.arrHeap);

        const rc = w.pvm_step(
          codePtr,
          this.bytecode.code.length,
          constPtr,
          slotsPtr,
          inputsPtr,
          outputsPtr,
          statesRealPtr,
          this.statesReal.length,
          statesIntPtr,
          this.statesInt.length,
          arrHeapPtr,
          this.bytecode.arrHeapLen,
          options.time,
          options.dt,
          options.firstStep ? 1 : 0,
          options.lastStep ? 1 : 0,
          options.maxInstructions ?? 2_000_000,
        );
        if (rc < 0) {
          throw new Error(`WASM procedural VM pvm_step failed with error code ${rc}.`);
        }

        // Re-read memory.buffer after WASM call
        const outBuf = w.memory.buffer;
        this.syncFromWasmBuffers(outBuf, slotsPtr, outputsPtr, statesRealPtr, statesIntPtr, arrHeapPtr);

        return { instructions: rc, backendUsed: "wasm" };
      } finally {
        allocator.free(codePtr);
        allocator.free(constPtr);
        allocator.free(slotsPtr);
        allocator.free(inputsPtr);
        allocator.free(outputsPtr);
        allocator.free(statesRealPtr);
        allocator.free(statesIntPtr);
        allocator.free(arrHeapPtr);
      }
    }

    const rc = executeProceduralBytecodeTs({
      code: this.bytecode.code,
      constants: this.bytecode.constants,
      slots: this.slots,
      inputs: this.inputs,
      outputs: this.outputs,
      statesReal: this.statesReal,
      statesInt: this.statesInt,
      arrHeap: this.arrHeap,
      time: options.time,
      dt: options.dt,
      firstStep: options.firstStep,
      lastStep: options.lastStep,
      maxInstructions: options.maxInstructions,
    });
    if (rc < 0) {
      throw new Error(`TS procedural VM execution failed with error code ${rc}.`);
    }
    return { instructions: rc, backendUsed: "ts" };
  }

  public simulate(options: PvmSimulateOptions): PvmSimulateResult {
    const startTime = options.startTime;
    const stopTime = options.stopTime;
    const dt = options.dt;
    const numSteps = Math.max(1, Math.min(2000, Math.round((stopTime - startTime) / dt)));
    const totalRows = numSteps + 1;
    const numTracked = options.tracked.length;
    const numInputCols = this.bytecode.inputPorts.length;
    const backendPref = options.backend ?? "auto";
    const maxInstr = options.maxInstructionsPerStep ?? 2_000_000;

    const w = backendPref === "ts" ? null : getPvmWasmExports();
    const allocator = w ? getPvmAllocator(w) : null;

    if (backendPref === "wasm" && (!w || typeof w.pvm_simulate !== "function" || !allocator)) {
      throw new Error("WASM procedural VM (pvm_simulate) is not available in the loaded runtime.");
    }

    if (w && typeof w.pvm_simulate === "function" && allocator) {
      const codeBytes = Math.max(4, this.bytecode.code.byteLength);
      const constBytes = Math.max(8, this.bytecode.constants.byteLength);
      const slotsBytes = Math.max(8, this.slots.byteLength);
      const inputsBytes = Math.max(8, this.inputs.byteLength);
      const outputsBytes = Math.max(8, this.outputs.byteLength);
      const statesRealBytes = Math.max(8, this.statesReal.byteLength);
      const statesIntBytes = Math.max(4, this.statesInt.byteLength);
      const arrHeapBytes = Math.max(8, this.arrHeap.byteLength);
      const inputTableBytes = options.inputTable ? Math.max(8, options.inputTable.byteLength) : 0;
      const inputSlotMapBytes = options.inputSlotMap ? Math.max(4, options.inputSlotMap.byteLength) : 0;
      const trackedBytes = Math.max(4, numTracked * 4);
      const tOutBytes = Math.max(8, totalRows * 8);
      const yOutBytes = Math.max(8, totalRows * Math.max(1, numTracked) * 8);

      const codePtr = allocator.alloc(codeBytes);
      const constPtr = allocator.alloc(constBytes);
      const slotsPtr = allocator.alloc(slotsBytes);
      const inputsPtr = allocator.alloc(inputsBytes);
      const outputsPtr = allocator.alloc(outputsBytes);
      const statesRealPtr = allocator.alloc(statesRealBytes);
      const statesIntPtr = allocator.alloc(statesIntBytes);
      const arrHeapPtr = allocator.alloc(arrHeapBytes);
      const inputTablePtr = inputTableBytes > 0 ? allocator.alloc(inputTableBytes) : 0;
      const inputSlotMapPtr = inputSlotMapBytes > 0 ? allocator.alloc(inputSlotMapBytes) : 0;
      const trackedKindPtr = allocator.alloc(trackedBytes);
      const trackedIdxPtr = allocator.alloc(trackedBytes);
      const tOutPtr = allocator.alloc(tOutBytes);
      const yOutPtr = allocator.alloc(yOutBytes);

      try {
        const buf = w.memory.buffer;
        new Uint32Array(buf, codePtr, this.bytecode.code.length).set(this.bytecode.code);
        new Float64Array(buf, constPtr, this.bytecode.constants.length).set(this.bytecode.constants);
        new Float64Array(buf, slotsPtr, this.slots.length).set(this.slots);
        new Float64Array(buf, inputsPtr, this.inputs.length).set(this.inputs);
        new Float64Array(buf, outputsPtr, this.outputs.length).set(this.outputs);
        new Float64Array(buf, statesRealPtr, this.statesReal.length).set(this.statesReal);
        new Int32Array(buf, statesIntPtr, this.statesInt.length).set(this.statesInt);
        new Float64Array(buf, arrHeapPtr, this.arrHeap.length).set(this.arrHeap);
        if (inputTablePtr !== 0 && options.inputTable) {
          new Float64Array(buf, inputTablePtr, options.inputTable.length).set(options.inputTable);
        }
        if (inputSlotMapPtr !== 0 && options.inputSlotMap) {
          new Int32Array(buf, inputSlotMapPtr, options.inputSlotMap.length).set(options.inputSlotMap);
        }
        const tKinds = new Int32Array(buf, trackedKindPtr, numTracked);
        const tIdxs = new Uint32Array(buf, trackedIdxPtr, numTracked);
        for (let k = 0; k < numTracked; k++) {
          tKinds[k] = options.tracked[k]!.kind;
          tIdxs[k] = options.tracked[k]!.index >>> 0;
        }

        const rc = w.pvm_simulate(
          codePtr,
          this.bytecode.code.length,
          constPtr,
          slotsPtr,
          inputsPtr,
          outputsPtr,
          statesRealPtr,
          this.statesReal.length,
          statesIntPtr,
          this.statesInt.length,
          arrHeapPtr,
          this.bytecode.arrHeapLen,
          startTime,
          dt,
          numSteps,
          inputTablePtr,
          numInputCols,
          inputSlotMapPtr,
          trackedKindPtr,
          trackedIdxPtr,
          numTracked,
          tOutPtr,
          yOutPtr,
          maxInstr,
        );
        if (rc < 0) {
          throw new Error(`WASM procedural VM pvm_simulate failed with error code ${rc}.`);
        }

        const outBuf = w.memory.buffer;
        this.syncFromWasmBuffers(outBuf, slotsPtr, outputsPtr, statesRealPtr, statesIntPtr, arrHeapPtr);
        const { t, y } = this.extractWasmTrajectory(outBuf, tOutPtr, yOutPtr, totalRows, numTracked);

        const { finalSlots, finalArrays } = this.buildFinalOutputs();
        return {
          t,
          states: options.tracked.map((tr) => tr.name),
          y,
          finalSlots,
          finalArrays,
          backendUsed: "wasm",
        };
      } finally {
        allocator.free(codePtr);
        allocator.free(constPtr);
        allocator.free(slotsPtr);
        allocator.free(inputsPtr);
        allocator.free(outputsPtr);
        allocator.free(statesRealPtr);
        allocator.free(statesIntPtr);
        allocator.free(arrHeapPtr);
        if (inputTablePtr !== 0) allocator.free(inputTablePtr);
        if (inputSlotMapPtr !== 0) allocator.free(inputSlotMapPtr);
        allocator.free(trackedKindPtr);
        allocator.free(trackedIdxPtr);
        allocator.free(tOutPtr);
        allocator.free(yOutPtr);
      }
    }

    // TypeScript fallback loop
    const t: number[] = new Array<number>(totalRows);
    const y: number[][] = new Array<number[]>(totalRows);

    for (let stepIdx = 0; stepIdx <= numSteps; stepIdx++) {
      const time = startTime + stepIdx * dt;
      if (options.inputTable && numInputCols > 0) {
        const rowBase = stepIdx * numInputCols;
        for (let c = 0; c < numInputCols; c++) {
          const val = options.inputTable[rowBase + c] ?? 0;
          this.inputs[c] = val;
          if (options.inputSlotMap) {
            const slotIdx = options.inputSlotMap[c]!;
            if (slotIdx >= 0 && slotIdx < this.slots.length) {
              this.slots[slotIdx] = val;
            }
          }
        }
      }

      const rc = executeProceduralBytecodeTs({
        code: this.bytecode.code,
        constants: this.bytecode.constants,
        slots: this.slots,
        inputs: this.inputs,
        outputs: this.outputs,
        statesReal: this.statesReal,
        statesInt: this.statesInt,
        arrHeap: this.arrHeap,
        time,
        dt,
        firstStep: stepIdx === 0,
        lastStep: stepIdx === numSteps,
        maxInstructions: maxInstr,
      });
      if (rc < 0) {
        throw new Error(`TS procedural VM simulation failed at step ${stepIdx} with error code ${rc}.`);
      }

      t[stepIdx] = time;
      const row = new Array<number>(numTracked);
      for (let k = 0; k < numTracked; k++) {
        const tr = options.tracked[k]!;
        if (tr.kind === PvmTrackedKind.SLOT) {
          row[k] = this.slots[tr.index] ?? 0;
        } else if (tr.kind === PvmTrackedKind.OUTPUT_PORT) {
          row[k] = this.outputs[tr.index] ?? 0;
        } else if (tr.kind === PvmTrackedKind.INPUT_PORT) {
          row[k] = this.inputs[tr.index] ?? 0;
        } else if (tr.kind === PvmTrackedKind.STATE_REAL) {
          row[k] = this.statesReal[tr.index] ?? 0;
        } else {
          row[k] = 0;
        }
      }
      y[stepIdx] = row;
    }

    const { finalSlots, finalArrays } = this.buildFinalOutputs();
    return {
      t,
      states: options.tracked.map((tr) => tr.name),
      y,
      finalSlots,
      finalArrays,
      backendUsed: "ts",
    };
  }

  /**
   * Executes a zero-crossing WASM-to-WASM coupled simulation between this procedural
   * bytecode VM and an initialized `WasmEmtSolver` instance in shared linear memory.
   */
  public simulateCoupledEmt(options: PvmCoupledEmtOptions): PvmCoupledEmtResult {
    const w = getPvmWasmExports();
    const allocator = w ? getPvmAllocator(w) : null;
    if (!w || typeof w.pvm_simulate_coupled_emt !== "function" || !allocator) {
      throw new Error("WASM procedural VM (pvm_simulate_coupled_emt) is not available in the loaded runtime.");
    }

    const numSteps = Math.max(0, Math.trunc(options.numSteps));
    const totalRows = numSteps + 1;
    const numSensors = options.sensorNodes.length;
    const numActuators = options.actuatorPorts.length;
    const numTracked = options.tracked.length;
    const maxInstr = options.maxInstructionsPerStep ?? 2_000_000;

    const codePtr = allocator.alloc(Math.max(4, this.bytecode.code.byteLength));
    const constPtr = allocator.alloc(Math.max(8, this.bytecode.constants.byteLength));
    const slotsPtr = allocator.alloc(Math.max(8, this.slots.byteLength));
    const inputsPtr = allocator.alloc(Math.max(8, this.inputs.byteLength));
    const outputsPtr = allocator.alloc(Math.max(8, this.outputs.byteLength));
    const statesRealPtr = allocator.alloc(Math.max(8, this.statesReal.byteLength));
    const statesIntPtr = allocator.alloc(Math.max(4, this.statesInt.byteLength));
    const arrHeapPtr = allocator.alloc(Math.max(8, this.arrHeap.byteLength));
    const sensorNodesPtr = numSensors > 0 ? allocator.alloc(numSensors * 4) : 0;
    const inputSlotMapPtr = options.inputSlotMap ? allocator.alloc(Math.max(4, options.inputSlotMap.byteLength)) : 0;
    const actuatorPortsPtr = numActuators > 0 ? allocator.alloc(numActuators * 4) : 0;
    const trackedKindPtr = allocator.alloc(Math.max(4, numTracked * 4));
    const trackedIdxPtr = allocator.alloc(Math.max(4, numTracked * 4));
    const tOutPtr = allocator.alloc(Math.max(8, totalRows * 8));
    const yOutPtr = allocator.alloc(Math.max(8, totalRows * Math.max(1, numTracked) * 8));

    try {
      const buf = w.memory.buffer;
      new Uint32Array(buf, codePtr, this.bytecode.code.length).set(this.bytecode.code);
      new Float64Array(buf, constPtr, this.bytecode.constants.length).set(this.bytecode.constants);
      new Float64Array(buf, slotsPtr, this.slots.length).set(this.slots);
      new Float64Array(buf, inputsPtr, this.inputs.length).set(this.inputs);
      new Float64Array(buf, outputsPtr, this.outputs.length).set(this.outputs);
      new Float64Array(buf, statesRealPtr, this.statesReal.length).set(this.statesReal);
      new Int32Array(buf, statesIntPtr, this.statesInt.length).set(this.statesInt);
      new Float64Array(buf, arrHeapPtr, this.arrHeap.length).set(this.arrHeap);
      if (sensorNodesPtr !== 0) {
        new Int32Array(buf, sensorNodesPtr, numSensors).set(options.sensorNodes);
      }
      if (inputSlotMapPtr !== 0 && options.inputSlotMap) {
        new Int32Array(buf, inputSlotMapPtr, options.inputSlotMap.length).set(options.inputSlotMap);
      }
      if (actuatorPortsPtr !== 0) {
        new Int32Array(buf, actuatorPortsPtr, numActuators).set(options.actuatorPorts);
      }
      const tKinds = new Int32Array(buf, trackedKindPtr, numTracked);
      const tIdxs = new Uint32Array(buf, trackedIdxPtr, numTracked);
      for (let k = 0; k < numTracked; k++) {
        tKinds[k] = options.tracked[k]!.kind;
        tIdxs[k] = options.tracked[k]!.index >>> 0;
      }

      const rc = w.pvm_simulate_coupled_emt(
        options.solverPtr,
        codePtr,
        this.bytecode.code.length,
        constPtr,
        slotsPtr,
        inputsPtr,
        outputsPtr,
        statesRealPtr,
        this.statesReal.length,
        statesIntPtr,
        this.statesInt.length,
        arrHeapPtr,
        this.bytecode.arrHeapLen,
        numSteps,
        sensorNodesPtr,
        numSensors,
        inputSlotMapPtr,
        actuatorPortsPtr,
        numActuators,
        trackedKindPtr,
        trackedIdxPtr,
        numTracked,
        tOutPtr,
        yOutPtr,
        maxInstr,
      );
      if (rc < 0) {
        throw new Error(`WASM procedural VM pvm_simulate_coupled_emt failed with error code ${rc}.`);
      }

      const outBuf = w.memory.buffer;
      this.syncFromWasmBuffers(outBuf, slotsPtr, outputsPtr, statesRealPtr, statesIntPtr, arrHeapPtr);
      const { t, y } = this.extractWasmTrajectory(outBuf, tOutPtr, yOutPtr, totalRows, numTracked);

      const { finalSlots, finalArrays } = this.buildFinalOutputs();
      return {
        t,
        states: options.tracked.map((tr) => tr.name),
        y,
        finalSlots,
        finalArrays,
      };
    } finally {
      allocator.free(codePtr);
      allocator.free(constPtr);
      allocator.free(slotsPtr);
      allocator.free(inputsPtr);
      allocator.free(outputsPtr);
      allocator.free(statesRealPtr);
      allocator.free(statesIntPtr);
      allocator.free(arrHeapPtr);
      if (sensorNodesPtr !== 0) allocator.free(sensorNodesPtr);
      if (inputSlotMapPtr !== 0) allocator.free(inputSlotMapPtr);
      if (actuatorPortsPtr !== 0) allocator.free(actuatorPortsPtr);
      allocator.free(trackedKindPtr);
      allocator.free(trackedIdxPtr);
      allocator.free(tOutPtr);
      allocator.free(yOutPtr);
    }
  }

  /**
   * Executes a zero-crossing WASM-to-WASM coupled simulation between this procedural
   * bytecode VM and a continuous DAE system evaluated via `sim_evalFlatBytecode`.
   */
  public simulateCoupledDae(options: PvmCoupledDaeOptions): PvmCoupledDaeResult {
    const w = getPvmWasmExports();
    const allocator = w ? getPvmAllocator(w) : null;
    if (!w || typeof w.pvm_simulate_coupled_dae !== "function" || !allocator) {
      throw new Error("WASM procedural VM (pvm_simulate_coupled_dae) is not available in the loaded runtime.");
    }

    const numSteps = Math.max(0, Math.trunc(options.numSteps));
    const totalRows = numSteps + 1;
    const sampleRatio = options.sampleRatio !== undefined ? Math.max(1, Math.trunc(options.sampleRatio)) : 1;
    const timeId = options.timeId ?? -1;
    const maxInstr = options.maxInstructionsPerStep ?? 2_000_000;
    const daePtr = (options.daePtr ?? 0) >>> 0;

    // Copy inputs before allocator.alloc() because memory.grow() detaches prior WASM buffer views.
    const daeCodeCopy =
      options.daeBytecode instanceof Int32Array
        ? new Int32Array(options.daeBytecode)
        : Int32Array.from(options.daeBytecode);
    const daeLitCopy = options.daeLiterals
      ? options.daeLiterals instanceof Float64Array
        ? new Float64Array(options.daeLiterals)
        : Float64Array.from(options.daeLiterals)
      : new Float64Array(0);
    const envCopy = new Float64Array(options.env);
    const stateIdsCopy =
      options.stateIds instanceof Int32Array ? new Int32Array(options.stateIds) : Int32Array.from(options.stateIds);
    const derivIdsCopy =
      options.derivIds instanceof Int32Array ? new Int32Array(options.derivIds) : Int32Array.from(options.derivIds);
    if (stateIdsCopy.length !== derivIdsCopy.length) {
      throw new Error(
        `simulateCoupledDae requires stateIds (${stateIdsCopy.length}) and derivIds (${derivIdsCopy.length}) to have equal length.`,
      );
    }
    const numStates = stateIdsCopy.length;
    const daeReadIdsCopy = options.daeReadIds
      ? options.daeReadIds instanceof Int32Array
        ? new Int32Array(options.daeReadIds)
        : Int32Array.from(options.daeReadIds)
      : new Int32Array(0);
    const inputSlotMapCopy = options.inputSlotMap
      ? options.inputSlotMap instanceof Int32Array
        ? new Int32Array(options.inputSlotMap)
        : Int32Array.from(options.inputSlotMap)
      : null;
    const daeWriteIdsCopy = options.daeWriteIds
      ? options.daeWriteIds instanceof Int32Array
        ? new Int32Array(options.daeWriteIds)
        : Int32Array.from(options.daeWriteIds)
      : new Int32Array(0);

    const numDaeReads = daeReadIdsCopy.length;
    const numDaeWrites = daeWriteIdsCopy.length;
    const numTracked = options.tracked.length;

    let minEnvLen = envCopy.length;
    if (timeId >= minEnvLen) minEnvLen = timeId + 1;
    for (let i = 0; i < numStates; i++) {
      if (stateIdsCopy[i]! >= minEnvLen) minEnvLen = stateIdsCopy[i]! + 1;
      if (derivIdsCopy[i]! >= minEnvLen) minEnvLen = derivIdsCopy[i]! + 1;
    }
    for (let i = 0; i < numDaeReads; i++) {
      if (daeReadIdsCopy[i]! >= minEnvLen) minEnvLen = daeReadIdsCopy[i]! + 1;
    }
    for (let i = 0; i < numDaeWrites; i++) {
      if (daeWriteIdsCopy[i]! >= minEnvLen) minEnvLen = daeWriteIdsCopy[i]! + 1;
    }
    for (let k = 0; k < numTracked; k++) {
      const tr = options.tracked[k]!;
      if (tr.kind === PvmTrackedKind.DAE_VAR && tr.index >= minEnvLen) {
        minEnvLen = tr.index + 1;
      }
    }

    let codePtr = 0;
    let constPtr = 0;
    let slotsPtr = 0;
    let inputsPtr = 0;
    let outputsPtr = 0;
    let statesRealPtr = 0;
    let statesIntPtr = 0;
    let arrHeapPtr = 0;
    let daeCodePtr = 0;
    let daeLitPtr = 0;
    let envPtr = 0;
    let stateIdsPtr = 0;
    let derivIdsPtr = 0;
    let daeReadIdsPtr = 0;
    let inputSlotMapPtr = 0;
    let daeWriteIdsPtr = 0;
    let trackedKindPtr = 0;
    let trackedIdxPtr = 0;
    let tOutPtr = 0;
    let yOutPtr = 0;

    try {
      codePtr = allocator.alloc(Math.max(4, this.bytecode.code.byteLength));
      constPtr = allocator.alloc(Math.max(8, this.bytecode.constants.byteLength));
      slotsPtr = allocator.alloc(Math.max(8, this.slots.byteLength));
      inputsPtr = allocator.alloc(Math.max(8, this.inputs.byteLength, numDaeReads * 8));
      outputsPtr = allocator.alloc(Math.max(8, this.outputs.byteLength, numDaeWrites * 8));
      statesRealPtr = allocator.alloc(Math.max(8, this.statesReal.byteLength));
      statesIntPtr = allocator.alloc(Math.max(4, this.statesInt.byteLength));
      arrHeapPtr = allocator.alloc(Math.max(8, this.arrHeap.byteLength));

      daeCodePtr = allocator.alloc(Math.max(8, daeCodeCopy.byteLength));
      daeLitPtr = daeLitCopy.length > 0 ? allocator.alloc(Math.max(8, daeLitCopy.byteLength)) : 0;
      envPtr = allocator.alloc(Math.max(8, minEnvLen * 8));
      stateIdsPtr = numStates > 0 ? allocator.alloc(numStates * 4) : 0;
      derivIdsPtr = numStates > 0 ? allocator.alloc(numStates * 4) : 0;
      daeReadIdsPtr = numDaeReads > 0 ? allocator.alloc(numDaeReads * 4) : 0;
      inputSlotMapPtr =
        inputSlotMapCopy && numDaeReads > 0 ? allocator.alloc(Math.max(numDaeReads, inputSlotMapCopy.length) * 4) : 0;
      daeWriteIdsPtr = numDaeWrites > 0 ? allocator.alloc(numDaeWrites * 4) : 0;

      trackedKindPtr = allocator.alloc(Math.max(4, numTracked * 4));
      trackedIdxPtr = allocator.alloc(Math.max(4, numTracked * 4));
      tOutPtr = allocator.alloc(Math.max(8, totalRows * 8));
      yOutPtr = allocator.alloc(Math.max(8, totalRows * Math.max(1, numTracked) * 8));

      // Create views only after all allocations finish to survive memory.grow()
      const buf = w.memory.buffer;
      new Uint32Array(buf, codePtr, this.bytecode.code.length).set(this.bytecode.code);
      new Float64Array(buf, constPtr, this.bytecode.constants.length).set(this.bytecode.constants);
      new Float64Array(buf, slotsPtr, this.slots.length).set(this.slots);
      new Float64Array(buf, inputsPtr, this.inputs.length).set(this.inputs);
      new Float64Array(buf, outputsPtr, this.outputs.length).set(this.outputs);
      new Float64Array(buf, statesRealPtr, this.statesReal.length).set(this.statesReal);
      new Int32Array(buf, statesIntPtr, this.statesInt.length).set(this.statesInt);
      new Float64Array(buf, arrHeapPtr, this.arrHeap.length).set(this.arrHeap);

      if (daeCodeCopy.length > 0) {
        new Int32Array(buf, daeCodePtr, daeCodeCopy.length).set(daeCodeCopy);
      }
      if (daeLitPtr !== 0 && daeLitCopy.length > 0) {
        new Float64Array(buf, daeLitPtr, daeLitCopy.length).set(daeLitCopy);
      }
      if (envCopy.length > 0) {
        new Float64Array(buf, envPtr, envCopy.length).set(envCopy);
      }
      if (stateIdsPtr !== 0) {
        new Int32Array(buf, stateIdsPtr, numStates).set(stateIdsCopy);
        new Int32Array(buf, derivIdsPtr, numStates).set(derivIdsCopy);
      }
      if (daeReadIdsPtr !== 0) {
        new Int32Array(buf, daeReadIdsPtr, numDaeReads).set(daeReadIdsCopy);
      }
      if (inputSlotMapPtr !== 0 && inputSlotMapCopy) {
        const slotMapCount = Math.max(numDaeReads, inputSlotMapCopy.length);
        const slotMapView = new Int32Array(buf, inputSlotMapPtr, slotMapCount);
        slotMapView.fill(-1);
        slotMapView.set(inputSlotMapCopy);
      }
      if (daeWriteIdsPtr !== 0) {
        new Int32Array(buf, daeWriteIdsPtr, numDaeWrites).set(daeWriteIdsCopy);
      }

      const tKinds = new Int32Array(buf, trackedKindPtr, numTracked);
      const tIdxs = new Uint32Array(buf, trackedIdxPtr, numTracked);
      for (let k = 0; k < numTracked; k++) {
        tKinds[k] = options.tracked[k]!.kind;
        tIdxs[k] = options.tracked[k]!.index >>> 0;
      }

      const rc = w.pvm_simulate_coupled_dae(
        daePtr,
        daeCodePtr,
        daeCodeCopy.length,
        daeLitPtr,
        envPtr,
        stateIdsPtr,
        derivIdsPtr,
        numStates,
        timeId,
        codePtr,
        this.bytecode.code.length,
        constPtr,
        slotsPtr,
        inputsPtr,
        outputsPtr,
        statesRealPtr,
        this.statesReal.length,
        statesIntPtr,
        this.statesInt.length,
        arrHeapPtr,
        this.bytecode.arrHeapLen,
        options.startTime,
        options.dt,
        numSteps,
        sampleRatio,
        daeReadIdsPtr,
        numDaeReads,
        inputSlotMapPtr,
        daeWriteIdsPtr,
        numDaeWrites,
        trackedKindPtr,
        trackedIdxPtr,
        numTracked,
        tOutPtr,
        yOutPtr,
        maxInstr,
      );
      if (rc < 0) {
        throw new Error(`WASM procedural VM pvm_simulate_coupled_dae failed with error code ${rc}.`);
      }

      const outBuf = w.memory.buffer;
      this.syncFromWasmBuffers(outBuf, slotsPtr, outputsPtr, statesRealPtr, statesIntPtr, arrHeapPtr);

      const finalEnv = new Float64Array(envCopy.length);
      if (envCopy.length > 0) {
        finalEnv.set(new Float64Array(outBuf, envPtr, envCopy.length));
      }

      const { t, y } = this.extractWasmTrajectory(outBuf, tOutPtr, yOutPtr, totalRows, numTracked);

      const { finalSlots, finalArrays } = this.buildFinalOutputs();
      return {
        t,
        states: options.tracked.map((tr) => tr.name),
        y,
        finalEnv,
        finalSlots,
        finalArrays,
      };
    } finally {
      if (codePtr !== 0) allocator.free(codePtr);
      if (constPtr !== 0) allocator.free(constPtr);
      if (slotsPtr !== 0) allocator.free(slotsPtr);
      if (inputsPtr !== 0) allocator.free(inputsPtr);
      if (outputsPtr !== 0) allocator.free(outputsPtr);
      if (statesRealPtr !== 0) allocator.free(statesRealPtr);
      if (statesIntPtr !== 0) allocator.free(statesIntPtr);
      if (arrHeapPtr !== 0) allocator.free(arrHeapPtr);
      if (daeCodePtr !== 0) allocator.free(daeCodePtr);
      if (daeLitPtr !== 0) allocator.free(daeLitPtr);
      if (envPtr !== 0) allocator.free(envPtr);
      if (stateIdsPtr !== 0) allocator.free(stateIdsPtr);
      if (derivIdsPtr !== 0) allocator.free(derivIdsPtr);
      if (daeReadIdsPtr !== 0) allocator.free(daeReadIdsPtr);
      if (inputSlotMapPtr !== 0) allocator.free(inputSlotMapPtr);
      if (daeWriteIdsPtr !== 0) allocator.free(daeWriteIdsPtr);
      if (trackedKindPtr !== 0) allocator.free(trackedKindPtr);
      if (trackedIdxPtr !== 0) allocator.free(trackedIdxPtr);
      if (tOutPtr !== 0) allocator.free(tOutPtr);
      if (yOutPtr !== 0) allocator.free(yOutPtr);
    }
  }
}
