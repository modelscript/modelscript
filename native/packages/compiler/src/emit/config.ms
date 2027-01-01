// SPDX-License-Identifier: AGPL-3.0-or-later
// Shared WASM/MIR emitter configuration flags and constant expression evaluators.
import { AstNode, NodeKind } from "../ir/ast";
import {
  isPtrType,
  TY_I16,
  TY_I32,
  TY_I64,
  TY_I8,
  TY_U16,
  TY_U32,
  TY_U64,
  TY_U8,
  TY_USIZE,
} from "../ir/types";
import {
  TK_AMP,
  TK_BANG,
  TK_CARET,
  TK_MINUS,
  TK_PERCENT,
  TK_PIPE,
  TK_PLUS,
  TK_SHL,
  TK_SHR,
  TK_SLASH,
  TK_STAR,
  TK_TILDE,
} from "../parse/tokens";

let emitWasmNames: bool = false;
let emitSharedMemory: i32 = 0;
let wasmTailCall: bool = false;
let gEmitBoundsCheck: i32 = 1;
let gSanitizeOverflow: i32 = 0;

// x86-64 target CPU microarchitecture feature levels (`--cpu=baseline|v2|v3|native`)
export const X64_CPU_V1: i32 = 0; // baseline x86-64: SSE2, SWAR popcnt, bsf/bsr + cmov
export const X64_CPU_V2: i32 = 1; // x86-64-v2: SSE4.2 + POPCNT
export const X64_CPU_V3: i32 = 2; // x86-64-v3: AVX2 + FMA + BMI1/BMI2 + POPCNT + TZCNT/LZCNT

let gX64CpuLevel: i32 = X64_CPU_V1;
let gX64CpuExplicit: bool = false;

// Pointer/address model (`--addr-model=linear32|flat64`)
export const ADDR_MODEL_LINEAR32: i32 = 0;
export const ADDR_MODEL_FLAT64: i32 = 1;

let gAddrModel: i32 = ADDR_MODEL_LINEAR32;

export function setAddrModel(m: i32): void {
  if (m == ADDR_MODEL_LINEAR32 || m == ADDR_MODEL_FLAT64) gAddrModel = m;
}

export function getAddrModel(): i32 {
  return gAddrModel;
}

export function isFlat64(): bool {
  return gAddrModel == ADDR_MODEL_FLAT64;
}

export function targetPtrSize(): i32 {
  return 8 if gAddrModel == ADDR_MODEL_FLAT64 else 4;
}

export function setX64CpuLevel(lvl: i32): void {
  if (lvl >= X64_CPU_V1 && lvl <= X64_CPU_V3) gX64CpuLevel = lvl;
}

export function getX64CpuLevel(): i32 {
  return gX64CpuLevel;
}

export function setX64CpuExplicit(v: bool): void {
  gX64CpuExplicit = v;
}

export function isX64CpuExplicit(): bool {
  return gX64CpuExplicit;
}

export function x64HasPopcnt(): bool {
  return gX64CpuLevel >= X64_CPU_V2;
}

export function x64HasBmi1(): bool {
  return gX64CpuLevel >= X64_CPU_V3;
}

export function setEmitWasmNames(enabled: bool): void {
  emitWasmNames = enabled;
}

export function getEmitWasmNames(): bool {
  return emitWasmNames;
}

export function setEmitSharedMemory(v: i32): void {
  emitSharedMemory = v;
}

export function getEmitSharedMemory(): i32 {
  return emitSharedMemory;
}

export function setWasmTailCall(enabled: bool): void {
  wasmTailCall = enabled;
}

export function getWasmTailCall(): bool {
  return wasmTailCall;
}

export function setEmitBoundsCheck(enabled: i32): void {
  gEmitBoundsCheck = enabled;
}

export function getEmitBoundsCheck(): i32 {
  return gEmitBoundsCheck;
}

export function setSanitizeOverflow(enabled: i32): void {
  gSanitizeOverflow = enabled;
}

export function getSanitizeOverflow(): i32 {
  return gSanitizeOverflow;
}

function nodeInt64Val(node: AstNode): i64 {
  if (node.kind != NodeKind.Int) return node.intVal as i64;
  if ((node.intVal64 as i32) != node.intVal) return node.intVal as i64;
  return node.intVal64;
}

function isUnsignedTypeId(ty: i32): bool {
  return ty == TY_U8 || ty == TY_U16 || ty == TY_U32 || ty == TY_U64 || ty == TY_USIZE || isPtrType(ty);
}

function castConstI32Value(val: i32, dstTy: i32): i32 {
  if (dstTy == TY_U8) return val & 0xff;
  if (dstTy == TY_I8) return (val << 24) >> 24;
  if (dstTy == TY_U16) return val & 0xffff;
  if (dstTy == TY_I16) return (val << 16) >> 16;
  return val;
}

function castConstI64Value(val: i64, dstTy: i32): i64 {
  if (dstTy == TY_U8) return val & (0xff as i64);
  if (dstTy == TY_I8) return (((val as i32) << 24) >> 24) as i64;
  if (dstTy == TY_U16) return val & (0xffff as i64);
  if (dstTy == TY_I16) return (((val as i32) << 16) >> 16) as i64;
  if (dstTy == TY_U32 || dstTy == TY_USIZE || isPtrType(dstTy)) return ((val as u32) as u64) as i64;
  if (dstTy == TY_I32) return (val as i32) as i64;
  return val;
}

export function evalConstI32(node: AstNode?, depth: i32): i32 {
  if (node == null || depth > 32) return 0;
  let k = node.kind;
  if (k == NodeKind.Int || k == NodeKind.Bool) return node.intVal;
  if (k == NodeKind.Str) return node.resolvedIdx;
  if (k == NodeKind.Cast) {
    let inner = node.left;
    if (inner == null) return 0;
    let srcTy = inner.resolvedType;
    if (srcTy == TY_I64 || srcTy == TY_U64) {
      return castConstI32Value(evalConstI64(inner, depth + 1) as i32, node.resolvedType);
    }
    return castConstI32Value(evalConstI32(inner, depth + 1), node.resolvedType);
  }
  if (k == NodeKind.Unary) {
    let v = evalConstI32(node.left, depth + 1);
    if (node.op == TK_MINUS) return 0 - v;
    if (node.op == TK_TILDE) return ~v;
    if (node.op == TK_BANG) return 1 if v == 0 else 0;
    return v;
  }
  if (k == NodeKind.Binary) {
    let opTy = node.intVal;
    if (opTy == TY_I64 || opTy == TY_U64) {
      return evalConstI64(node, depth) as i32;
    }
    let lNode = node.left;
    let rNode = node.right;
    let l = evalConstI32(lNode, depth + 1);
    let r = evalConstI32(rNode, depth + 1);
    let lTy = lNode.resolvedType if lNode != null else TY_I32;
    let rTy = rNode.resolvedType if rNode != null else TY_I32;
    let lU = isUnsignedTypeId(lTy);
    let isU = lU || isUnsignedTypeId(rTy) || isUnsignedTypeId(opTy);
    let op = node.op;
    if (op == TK_PLUS) return l + r;
    if (op == TK_MINUS) return l - r;
    if (op == TK_STAR) return l * r;
    if (op == TK_SLASH) {
      if (r == 0) return 0;
      if (isU) return ((l as u32) / (r as u32)) as i32;
      if (l == (-2147483647 - 1) && r == -1) return 0;
      return l / r;
    }
    if (op == TK_PERCENT) {
      if (r == 0) return 0;
      if (isU) return ((l as u32) % (r as u32)) as i32;
      if (l == (-2147483647 - 1) && r == -1) return 0;
      return l % r;
    }
    if (op == TK_AMP) return l & r;
    if (op == TK_PIPE) return l | r;
    if (op == TK_CARET) return l ^ r;
    if (op == TK_SHL) return l << (r & 31);
    if (op == TK_SHR) {
      let sh = r & 31;
      if (lU) return ((l as u32) >> (sh as u32)) as i32;
      return l >> sh;
    }
  }
  return 0;
}

export function evalConstI64(node: AstNode?, depth: i32): i64 {
  if (node == null || depth > 32) return 0 as i64;
  let k = node.kind;
  if (k == NodeKind.Int) {
    let ty = node.resolvedType;
    if (ty == TY_I64 || ty == TY_U64) return nodeInt64Val(node);
    if (isUnsignedTypeId(ty)) return ((node.intVal as u32) as u64) as i64;
    return node.intVal as i64;
  }
  if (k == NodeKind.Bool) return node.intVal as i64;
  if (k == NodeKind.Str) return ((node.resolvedIdx as u32) as u64) as i64;
  if (k == NodeKind.Cast) {
    let inner = node.left;
    if (inner == null) return 0 as i64;
    let srcTy = inner.resolvedType;
    let val64 = 0 as i64;
    if (srcTy == TY_I64 || srcTy == TY_U64) {
      val64 = evalConstI64(inner, depth + 1);
    } else {
      let v32 = evalConstI32(inner, depth + 1);
      val64 = (((v32 as u32) as u64) as i64) if isUnsignedTypeId(srcTy) else (v32 as i64);
    }
    return castConstI64Value(val64, node.resolvedType);
  }
  if (k == NodeKind.Unary) {
    let uTy = node.resolvedType;
    if (uTy != TY_I64 && uTy != TY_U64) {
      let v32 = evalConstI32(node, depth);
      return (((v32 as u32) as u64) as i64) if isUnsignedTypeId(uTy) else (v32 as i64);
    }
    let v = evalConstI64(node.left, depth + 1);
    if (node.op == TK_MINUS) return (0 as i64) - v;
    if (node.op == TK_TILDE) return ~v;
    if (node.op == TK_BANG) return (1 as i64) if v == (0 as i64) else (0 as i64);
    return v;
  }
  if (k == NodeKind.Binary) {
    let lNode = node.left;
    let rNode = node.right;
    let lTy = lNode.resolvedType if lNode != null else TY_I32;
    let rTy = rNode.resolvedType if rNode != null else TY_I32;
    let opTy = node.intVal;
    if (opTy != TY_I64 && opTy != TY_U64 && lTy != TY_I64 && lTy != TY_U64 && rTy != TY_I64 && rTy != TY_U64) {
      let v32 = evalConstI32(node, depth);
      return (((v32 as u32) as u64) as i64) if isUnsignedTypeId(node.resolvedType) else (v32 as i64);
    }
    let l = evalConstI64(lNode, depth + 1);
    let r = evalConstI64(rNode, depth + 1);
    let lU = isUnsignedTypeId(lTy);
    let isU = opTy == TY_U64 || lTy == TY_U64 || rTy == TY_U64;
    let op = node.op;
    if (op == TK_PLUS) return l + r;
    if (op == TK_MINUS) return l - r;
    if (op == TK_STAR) return l * r;
    if (op == TK_SLASH) {
      if (r == (0 as i64)) return 0 as i64;
      if (isU) return ((l as u64) / (r as u64)) as i64;
      let i64Min = (-9223372036854775807 as i64) - (1 as i64);
      if (l == i64Min && r == (-1 as i64)) return 0 as i64;
      return l / r;
    }
    if (op == TK_PERCENT) {
      if (r == (0 as i64)) return 0 as i64;
      if (isU) return ((l as u64) % (r as u64)) as i64;
      let i64Min = (-9223372036854775807 as i64) - (1 as i64);
      if (l == i64Min && r == (-1 as i64)) return 0 as i64;
      return l % r;
    }
    if (op == TK_AMP) return l & r;
    if (op == TK_PIPE) return l | r;
    if (op == TK_CARET) return l ^ r;
    if (op == TK_SHL) return l << (r & (63 as i64));
    if (op == TK_SHR) {
      let sh = r & (63 as i64);
      if (lU) return ((l as u64) >> (sh as u64)) as i64;
      return l >> sh;
    }
  }
  return 0 as i64;
}
