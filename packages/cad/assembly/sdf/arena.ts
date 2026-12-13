// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Struct-of-Arrays (SoA) Expression Tape Arena for Differentiable & Interval SDFs.
 *
 * All topology/expression nodes and parameter vectors live in flat StaticArrays in
 * WebAssembly linear memory with zero heap allocations on hot evaluation paths.
 */

export const MAX_NODES: i32 = 65536;
export const MAX_PARAMS: i32 = 4096;

// Leaf opcodes
export const OP_CONST: u8 = 0;
export const OP_PARAM: u8 = 1;
export const OP_X: u8 = 2;
export const OP_Y: u8 = 3;
export const OP_Z: u8 = 4;

// Unary opcodes
export const OP_NEG: u8 = 10;
export const OP_ABS: u8 = 11;
export const OP_SQRT: u8 = 12;
export const OP_SQUARE: u8 = 13;
export const OP_SIN: u8 = 14;
export const OP_COS: u8 = 15;

// Binary opcodes
export const OP_ADD: u8 = 20;
export const OP_SUB: u8 = 21;
export const OP_MUL: u8 = 22;
export const OP_DIV: u8 = 23;
export const OP_MIN: u8 = 24;
export const OP_MAX: u8 = 25;

// Ternary opcodes
export const OP_SMIN: u8 = 30;
export const OP_SMAX: u8 = 31;

// SoA Tape Tables
export const opCode = new StaticArray<u8>(MAX_NODES);
export const argA = new StaticArray<u32>(MAX_NODES);
export const argB = new StaticArray<u32>(MAX_NODES);
export const argC = new StaticArray<u32>(MAX_NODES);
export const constVal = new StaticArray<f64>(MAX_NODES);
export const provId = new StaticArray<u32>(MAX_NODES);

// Evaluation & Provenance Buffers
export const val = new StaticArray<f64>(MAX_NODES);
export const activeProv = new StaticArray<u32>(MAX_NODES);
export const adj = new StaticArray<f64>(MAX_NODES);

// Interval Arithmetic Buffers
export const ivMin = new StaticArray<f64>(MAX_NODES);
export const ivMax = new StaticArray<f64>(MAX_NODES);

// Symbolic Parameters & Adjoints
export const params = new StaticArray<f64>(MAX_PARAMS);
export const paramGrads = new StaticArray<f64>(MAX_PARAMS);

// Tape Lengths
export let nodeCount: u32 = 0;
export let paramCount: u32 = 0;

// Scalar Output Registers (avoiding allocations across WASM boundary)
export let outGradX: f64 = 0.0;
export let outGradY: f64 = 0.0;
export let outGradZ: f64 = 0.0;
export let outProv: u32 = 0;
export let outIvMin: f64 = 0.0;
export let outIvMax: f64 = 0.0;

export function setOutGrad(gx: f64, gy: f64, gz: f64): void {
  outGradX = gx;
  outGradY = gy;
  outGradZ = gz;
}

export function setOutProv(p: u32): void {
  outProv = p;
}

export function setOutIv(lo: f64, hi: f64): void {
  outIvMin = lo;
  outIvMax = hi;
}

export function resetTape(): void {
  nodeCount = 0;
  paramCount = 0;
  outGradX = 0.0;
  outGradY = 0.0;
  outGradZ = 0.0;
  outProv = 0;
  outIvMin = 0.0;
  outIvMax = 0.0;
}

export function allocParam(initialValue: f64): u32 {
  if (paramCount >= <u32>MAX_PARAMS) return 0xffffffff;
  const idx = paramCount;
  paramCount = idx + 1;
  unchecked((params[idx] = initialValue));
  unchecked((paramGrads[idx] = 0.0));
  return idx;
}

export function setParam(paramIdx: u32, v: f64): void {
  if (paramIdx < paramCount) {
    unchecked((params[paramIdx] = v));
  }
}

export function getParam(paramIdx: u32): f64 {
  if (paramIdx >= paramCount) return 0.0;
  return unchecked(params[paramIdx]);
}

export function getParamGrad(paramIdx: u32): f64 {
  if (paramIdx >= paramCount) return 0.0;
  return unchecked(paramGrads[paramIdx]);
}

export function addConst(v: f64, prov: u32): u32 {
  if (nodeCount >= <u32>MAX_NODES) return 0xffffffff;
  const id = nodeCount;
  nodeCount = id + 1;
  unchecked((opCode[id] = OP_CONST));
  unchecked((constVal[id] = v));
  unchecked((argA[id] = 0));
  unchecked((argB[id] = 0));
  unchecked((argC[id] = 0));
  unchecked((provId[id] = prov));
  return id;
}

export function addParam(paramIdx: u32, prov: u32): u32 {
  if (nodeCount >= <u32>MAX_NODES) return 0xffffffff;
  const id = nodeCount;
  nodeCount = id + 1;
  unchecked((opCode[id] = OP_PARAM));
  unchecked((argA[id] = paramIdx));
  unchecked((argB[id] = 0));
  unchecked((argC[id] = 0));
  unchecked((constVal[id] = 0.0));
  unchecked((provId[id] = prov));
  return id;
}

export function addCoord(axis: u32, prov: u32): u32 {
  if (nodeCount >= <u32>MAX_NODES) return 0xffffffff;
  const id = nodeCount;
  nodeCount = id + 1;
  let op: u8 = OP_X;
  if (axis == 1) op = OP_Y;
  else if (axis == 2) op = OP_Z;
  unchecked((opCode[id] = op));
  unchecked((argA[id] = 0));
  unchecked((argB[id] = 0));
  unchecked((argC[id] = 0));
  unchecked((constVal[id] = 0.0));
  unchecked((provId[id] = prov));
  return id;
}

export function addUnary(op: u8, a: u32, prov: u32): u32 {
  if (nodeCount >= <u32>MAX_NODES) return 0xffffffff;
  const id = nodeCount;
  nodeCount = id + 1;
  unchecked((opCode[id] = op));
  unchecked((argA[id] = a));
  unchecked((argB[id] = 0));
  unchecked((argC[id] = 0));
  unchecked((constVal[id] = 0.0));
  unchecked((provId[id] = prov));
  return id;
}

export function addBinary(op: u8, a: u32, b: u32, prov: u32): u32 {
  if (nodeCount >= <u32>MAX_NODES) return 0xffffffff;
  const id = nodeCount;
  nodeCount = id + 1;
  unchecked((opCode[id] = op));
  unchecked((argA[id] = a));
  unchecked((argB[id] = b));
  unchecked((argC[id] = 0));
  unchecked((constVal[id] = 0.0));
  unchecked((provId[id] = prov));
  return id;
}

export function addTernary(op: u8, a: u32, b: u32, c: u32, prov: u32): u32 {
  if (nodeCount >= <u32>MAX_NODES) return 0xffffffff;
  const id = nodeCount;
  nodeCount = id + 1;
  unchecked((opCode[id] = op));
  unchecked((argA[id] = a));
  unchecked((argB[id] = b));
  unchecked((argC[id] = c));
  unchecked((constVal[id] = 0.0));
  unchecked((provId[id] = prov));
  return id;
}

export function setProvenance(nodeId: u32, prov: u32): void {
  if (nodeId < nodeCount) {
    unchecked((provId[nodeId] = prov));
  }
}

export function getOutGradX(): f64 {
  return outGradX;
}

export function getOutGradY(): f64 {
  return outGradY;
}

export function getOutGradZ(): f64 {
  return outGradZ;
}

export function getOutProv(): u32 {
  return outProv;
}

export function getOutIvMin(): f64 {
  return outIvMin;
}

export function getOutIvMax(): f64 {
  return outIvMax;
}

export function getNodeCount(): u32 {
  return nodeCount;
}

export function getParamCount(): u32 {
  return paramCount;
}

export function getParamsPtr(): usize {
  return changetype<usize>(params);
}

export function getParamGradsPtr(): usize {
  return changetype<usize>(paramGrads);
}

export function getOpCode(id: u32): u8 {
  if (id >= nodeCount) return 0;
  return unchecked(opCode[id]);
}

export function getArgA(id: u32): u32 {
  if (id >= nodeCount) return 0;
  return unchecked(argA[id]);
}

export function getArgB(id: u32): u32 {
  if (id >= nodeCount) return 0;
  return unchecked(argB[id]);
}

export function getArgC(id: u32): u32 {
  if (id >= nodeCount) return 0;
  return unchecked(argC[id]);
}

export function getConstVal(id: u32): f64 {
  if (id >= nodeCount) return 0.0;
  return unchecked(constVal[id]);
}

export function getProvId(id: u32): u32 {
  if (id >= nodeCount) return 0;
  return unchecked(provId[id]);
}
