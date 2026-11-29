// SPDX-License-Identifier: AGPL-3.0-or-later

import { DaeBuilder, ExprKind, BinOp, UnaryOp, BuiltinMathFunc } from "./builder";
import { ExprAccessor, EqAccessor } from "./accessors";
import {
  UnmanagedFloat64Array,
  UnmanagedInt32Array,
  UnmanagedUint32Array,
  atomicChunkAlloc,
  atomicChunkFree,
} from "../core/array";
import { solveBlockAlgebraicConstraints } from "../solvers/integrators";
import { luFactor, luSolve } from "../solvers/matrix";
import { getBdfAlpha0, getBdfErrorConst } from "../solvers/bdf";
import {
  radau5_factor_decoupled,
  radau5_stage_residual,
  radau5_newton_solve_and_update,
  radau5_error_estimate,
} from "../solvers/radau_iia";
import { EventDetector } from "../simulation/events";
import { stl_eval_rpn_tree } from "../formal/stl_tree";
import { sim_scoreB2BMetrics, sim_scoreStepResponse, sim_scorePassivity } from "../simulation/metrics";
import {
  EXEC_BLOCK_STRIDE,
  EXEC_KIND,
  EXEC_TARGET,
  EXEC_EXPR,
  EXEC_OP_SINGLE,
  EXEC_OP_DIRECT_COPY,
  EXEC_OP_NEG_COPY,
  BC_OP_NAME,
  BC_OP_NEG_NAME,
  BC_OP_LIT,
  BC_OP_ADD_NAMES,
  BC_OP_SUB_NAMES,
  BC_OP_MUL_NAMES,
  BC_OP_DIV_NAMES,
  BC_OP_EXPR,
  BC_OP_SYSTEM,
} from "./types";

/** Inline algebraic system bytecode opcode: `[BC_OP_SOLVE_SYSTEM, n, eq0..eq_{n-1}, var0..var_{n-1}]`. */
export const BC_OP_SOLVE_SYSTEM: i32 = 10;

/**
 * Generic expression tree evaluation supporting either varIdx-indexed or StringId-indexed env buffers.
 */
export function evalExprGeneric(exprId: u32, dae: DaeBuilder, varValuesPtr: usize, isStringIdEnv: bool): f64 {
  if (exprId == 0xffffffff || exprId >= dae.exprCount) return 0.0;

  let e = ExprAccessor.at(dae.getExprData(), exprId);
  let kind = e.kind;

  if (kind == ExprKind.RealLiteral) {
    return e.realValue;
  }

  if (kind == ExprKind.IntLiteral || kind == ExprKind.BoolLiteral || kind == ExprKind.EnumLiteral) {
    return e.intValue as f64;
  }

  if (kind == ExprKind.Name) {
    if (isStringIdEnv) {
      return changetype<UnmanagedFloat64Array>(varValuesPtr)[e.data1u as i32];
    } else {
      let resolved = dae.resolveExprVarId(e.varId);
      if (resolved < 0) return 0.0;
      return changetype<UnmanagedFloat64Array>(varValuesPtr)[resolved as i32];
    }
  }

  if (kind == ExprKind.Unary || kind == ExprKind.Negate) {
    let isNot = kind == ExprKind.Unary && e.unaryOp == UnaryOp.Not;
    let left = e.left;
    let val = evalExprGeneric(left, dae, varValuesPtr, isStringIdEnv);
    if (isNot) {
      return val == 0.0 ? 1.0 : 0.0;
    }
    return -val;
  }

  if (kind == ExprKind.Binary) {
    let op = e.binOp;
    let left = e.left;
    let right = e.right;
    let lVal = evalExprGeneric(left, dae, varValuesPtr, isStringIdEnv);
    let rVal = evalExprGeneric(right, dae, varValuesPtr, isStringIdEnv);

    if (op == BinOp.Add || op == BinOp.ElemAdd) return lVal + rVal;
    if (op == BinOp.Sub || op == BinOp.ElemSub) return lVal - rVal;
    if (op == BinOp.Mul || op == BinOp.ElemMul) return lVal * rVal;
    if (op == BinOp.Div || op == BinOp.ElemDiv) return rVal != 0.0 ? lVal / rVal : 0.0;
    if (op == BinOp.Pow || op == BinOp.ElemPow) return Math.pow(lVal, rVal);
    if (op == BinOp.Eq)  return lVal == rVal ? 1.0 : 0.0;
    if (op == BinOp.Neq) return lVal != rVal ? 1.0 : 0.0;
    if (op == BinOp.Lt)  return lVal <  rVal ? 1.0 : 0.0;
    if (op == BinOp.Lte) return lVal <= rVal ? 1.0 : 0.0;
    if (op == BinOp.Gt)  return lVal >  rVal ? 1.0 : 0.0;
    if (op == BinOp.Gte) return lVal >= rVal ? 1.0 : 0.0;
    if (op == BinOp.And) return lVal != 0.0 && rVal != 0.0 ? 1.0 : 0.0;
    if (op == BinOp.Or)  return lVal != 0.0 || rVal != 0.0 ? 1.0 : 0.0;
  }

  if (kind == ExprKind.IfElse) {
    let cond = e.data1u;
    let left = e.left;
    let right = e.right;
    let condVal = evalExprGeneric(cond, dae, varValuesPtr, isStringIdEnv);
    return condVal != 0.0
      ? evalExprGeneric(left,  dae, varValuesPtr, isStringIdEnv)
      : evalExprGeneric(right, dae, varValuesPtr, isStringIdEnv);
  }

  if (kind == ExprKind.Call) {
    let left = e.left;
    let funcId = dae.resolveBuiltinMathFunc(e.funcId as i32);
    let v1 = evalExprGeneric(left, dae, varValuesPtr, isStringIdEnv);

    if (funcId == BuiltinMathFunc.Sin)     return Math.sin(v1);
    if (funcId == BuiltinMathFunc.Cos)     return Math.cos(v1);
    if (funcId == BuiltinMathFunc.Tan)     return Math.tan(v1);
    if (funcId == BuiltinMathFunc.Asin)    return Math.asin(v1);
    if (funcId == BuiltinMathFunc.Acos)    return Math.acos(v1);
    if (funcId == BuiltinMathFunc.Atan)    return Math.atan(v1);
    if (funcId == BuiltinMathFunc.Sinh)    return Math.sinh(v1);
    if (funcId == BuiltinMathFunc.Cosh)    return Math.cosh(v1);
    if (funcId == BuiltinMathFunc.Tanh)    return Math.tanh(v1);
    if (funcId == BuiltinMathFunc.Exp)     return Math.exp(v1);
    if (funcId == BuiltinMathFunc.Log)     return Math.log(v1);
    if (funcId == BuiltinMathFunc.Log10)   return Math.log10(v1);
    if (funcId == BuiltinMathFunc.Sqrt)    return Math.sqrt(v1);
    if (funcId == BuiltinMathFunc.Abs)     return Math.abs(v1);
    if (funcId == BuiltinMathFunc.Sign)    return v1 > 0.0 ? 1.0 : v1 < 0.0 ? -1.0 : 0.0;
    if (funcId == BuiltinMathFunc.Floor)   return Math.floor(v1);
    if (funcId == BuiltinMathFunc.Ceil)    return Math.ceil(v1);
    if (funcId == BuiltinMathFunc.NoEvent || funcId == BuiltinMathFunc.Homotopy) return v1;

    if (
      funcId == BuiltinMathFunc.Atan2 ||
      funcId == BuiltinMathFunc.Min ||
      funcId == BuiltinMathFunc.Max ||
      funcId == BuiltinMathFunc.Fmod ||
      funcId == BuiltinMathFunc.Pow ||
      funcId == BuiltinMathFunc.Smooth ||
      funcId == BuiltinMathFunc.SemiLinear
    ) {
      let secondArgId = dae.getCallArgExprId(exprId, 1);
      let v2 = evalExprGeneric(secondArgId, dae, varValuesPtr, isStringIdEnv);
      if (funcId == BuiltinMathFunc.Atan2)  return Math.atan2(v1, v2);
      if (funcId == BuiltinMathFunc.Min)    return Math.min(v1, v2);
      if (funcId == BuiltinMathFunc.Max)    return Math.max(v1, v2);
      if (funcId == BuiltinMathFunc.Fmod)   return v2 != 0.0 ? v1 % v2 : 0.0;
      if (funcId == BuiltinMathFunc.Pow)    return Math.pow(v1, v2);
      if (funcId == BuiltinMathFunc.Smooth) return v2;
      if (funcId == BuiltinMathFunc.SemiLinear) {
        let thirdArgId = dae.getCallArgExprId(exprId, 2);
        let v3 = thirdArgId < dae.exprCount ? evalExprGeneric(thirdArgId, dae, varValuesPtr, isStringIdEnv) : 0.0;
        return v1 >= 0.0 ? v2 * v1 : v3 * v1;
      }
    }
  }

  if (kind == ExprKind.Delay) {
    let ch = e.data1 as u32;
    if (g_activeDelayValsPtr != 0 && ch < g_activeDelayCount) {
      return load<f64>(g_activeDelayValsPtr + ((ch as usize) << 3));
    }
    return evalExprGeneric(e.left, dae, varValuesPtr, isStringIdEnv);
  }

  return 0.0;
}

let g_activeDelayValsPtr: usize = 0;
let g_activeDelayCount: u32 = 0;

export function dae_setActiveDelayValues(ptr: usize, count: u32): void {
  g_activeDelayValsPtr = ptr;
  g_activeDelayCount = count;
}

/**
 * Evaluates an expression tree in the DaeBuilder given a buffer of variable values (varIdx-indexed).
 * Returns f64 result.
 */
export function evalExpr(exprId: u32, dae: DaeBuilder, varValuesPtr: usize): f64 {
  return evalExprGeneric(exprId, dae, varValuesPtr, false);
}

/**
 * Evaluates an expression tree in the DaeBuilder given a buffer of variable values indexed by StringId.
 * Returns f64 result.
 */
export function evalExprByStringId(exprId: u32, dae: DaeBuilder, envPtr: usize): f64 {
  return evalExprGeneric(exprId, dae, envPtr, true);
}

/**
 * Computes equation residual: F(x) = RHS - LHS
 */
@inline
export function evalEquationResidual(eqId: u32, dae: DaeBuilder, varValuesPtr: usize): f64 {
  if (eqId >= dae.eqCount) return 0.0;
  let eq = EqAccessor.at(dae.getEqData(), eqId);
  let lhs = eq.lhs;
  let rhs = eq.rhs;
  let lhsVal = evalExpr(lhs, dae, varValuesPtr);
  let rhsVal = evalExpr(rhs, dae, varValuesPtr);
  return rhsVal - lhsVal;
}

export function dae_evalExpr(daePtr: u32, exprId: u32, varValuesPtr: usize): f64 {
  return evalExpr(exprId, changetype<DaeBuilder>(daePtr as usize), varValuesPtr);
}

export function dae_evalExprByStringId(daePtr: u32, exprId: u32, envPtr: usize): f64 {
  return evalExprByStringId(exprId, changetype<DaeBuilder>(daePtr as usize), envPtr);
}

export function dae_evalEquationResidual(daePtr: u32, eqId: u32, varValuesPtr: usize): f64 {
  return evalEquationResidual(eqId, changetype<DaeBuilder>(daePtr as usize), varValuesPtr);
}

/**
 * Evaluates linear execution blocks directly in WebAssembly linear memory.
 * Each block has EXEC_BLOCK_STRIDE = 3 words: [kind, targetId, exprId]
 */
export function sim_evalExecutionBlocks(
  daePtr: u32,
  blocksPtr: usize,
  blockCount: i32,
  envPtr: usize,
  isStringIdEnv: bool
): void {
  if (daePtr == 0 || blocksPtr == 0 || envPtr == 0 || blockCount <= 0) return;
  let dae = changetype<DaeBuilder>(daePtr as usize);
  let blocks = changetype<UnmanagedInt32Array>(blocksPtr);
  let env = changetype<UnmanagedFloat64Array>(envPtr);

  for (let i: i32 = 0; i < blockCount; ++i) {
    let offset = i * (EXEC_BLOCK_STRIDE as i32);
    let kind = blocks[offset + (EXEC_KIND as i32)];
    let target = blocks[offset + (EXEC_TARGET as i32)];
    let exprId = blocks[offset + (EXEC_EXPR as i32)] as u32;

    if (kind == EXEC_OP_SINGLE) {
      env[target] = evalExprGeneric(exprId, dae, envPtr, isStringIdEnv);
    } else if (kind == EXEC_OP_DIRECT_COPY) {
      env[target] = env[exprId as i32];
    } else if (kind == EXEC_OP_NEG_COPY) {
      env[target] = -env[exprId as i32];
    }
  }
}

/**
 * Computes required scratch bytes for inline algebraic system solving.
 */
@inline
function computeSystemScratchBytes(maxSysN: u32, varCount: u32): u32 {
  let n = maxSysN > 0 ? maxSysN : 1;
  let varBytes = (varCount > 0 ? varCount : 1) * 8;
  let pivSize = (n * 4 + 7) & ~7;
  let newtonBytes = (n * 5 + n * n) * 8 + pivSize + 64;
  return varBytes + newtonBytes;
}

/**
 * Scans bytecode and optional system side table for maximum coupled algebraic block dimension.
 */
function scanMaxSystemDimension(bytecodePtr: usize, bytecodeLen: i32, sysTablePtr: usize): u32 {
  let maxN: u32 = 0;
  if (sysTablePtr != 0) {
    let numSys = load<u32>(sysTablePtr);
    for (let i: u32 = 0; i < numSys; i++) {
      let n = load<u32>(sysTablePtr + 4 + ((i as usize) * 12));
      if (n > maxN) maxN = n;
    }
  }
  if (bytecodePtr != 0 && bytecodeLen > 0) {
    let bc = changetype<UnmanagedInt32Array>(bytecodePtr);
    let pc: i32 = 0;
    while (pc < bytecodeLen) {
      let op = bc[pc++];
      if (op == BC_OP_NAME || op == BC_OP_NEG_NAME || op == BC_OP_LIT || op == BC_OP_EXPR) {
        pc += 2;
      } else if (
        op == BC_OP_ADD_NAMES ||
        op == BC_OP_SUB_NAMES ||
        op == BC_OP_MUL_NAMES ||
        op == BC_OP_DIV_NAMES
      ) {
        pc += 3;
      } else if (op == BC_OP_SYSTEM) {
        pc += 1;
      } else if (op == BC_OP_SOLVE_SYSTEM) {
        let n = bc[pc++] as u32;
        if (n > maxN) maxN = n;
        pc += (n as i32) * 2;
      } else {
        break;
      }
    }
  }
  return maxN;
}

/**
 * Copies StringId-indexed `envPtr` values into varIdx-indexed `varValuesPtr`.
 */
@inline
function syncEnvToVarValues(dae: DaeBuilder, envPtr: usize, varValuesPtr: usize): void {
  let env = changetype<UnmanagedFloat64Array>(envPtr);
  let varVals = changetype<UnmanagedFloat64Array>(varValuesPtr);
  let count = dae.varCount;
  for (let v: u32 = 0; v < count; v++) {
    let nameId = dae.getVarNameId(v);
    varVals[v] = env[nameId as i32];
  }
}

/**
 * Copies solved unknown variables from varIdx-indexed `varValuesPtr` back into StringId-indexed `envPtr`.
 */
@inline
function syncSolvedVarsToEnv(
  dae: DaeBuilder,
  varValuesPtr: usize,
  envPtr: usize,
  varIndicesPtr: u32,
  n: u32
): void {
  let env = changetype<UnmanagedFloat64Array>(envPtr);
  let varVals = changetype<UnmanagedFloat64Array>(varValuesPtr);
  let varIndices = changetype<UnmanagedUint32Array>(varIndicesPtr as usize);
  for (let i: u32 = 0; i < n; i++) {
    let vIdx = varIndices[i];
    if (vIdx < dae.varCount) {
      let nameId = dae.getVarNameId(vIdx);
      env[nameId as i32] = varVals[vIdx];
    }
  }
}

/**
 * Solves an inline N x N coupled algebraic system block using `solveBlockAlgebraicConstraints`.
 */
function solveInlineAlgebraicSystem(
  daePtr: u32,
  envPtr: usize,
  isStringIdEnv: bool,
  n: u32,
  eqIndicesPtr: u32,
  varIndicesPtr: u32,
  sysScratchPtr: usize
): void {
  if (daePtr == 0 || n == 0 || eqIndicesPtr == 0 || varIndicesPtr == 0) return;
  let dae = changetype<DaeBuilder>(daePtr as usize);
  let varCount = dae.varCount;

  let ownAlloc = false;
  let workPtr = sysScratchPtr;
  if (workPtr == 0) {
    workPtr = atomicChunkAlloc(computeSystemScratchBytes(n, varCount)) as usize;
    if (workPtr == 0) return;
    ownAlloc = true;
  }

  let varBytes = ((varCount > 0 ? varCount : 1) as usize) * 8;
  let newtonScratchPtr = (workPtr + varBytes) as u32;

  if (isStringIdEnv) {
    syncEnvToVarValues(dae, envPtr, workPtr);
    solveBlockAlgebraicConstraints(dae, workPtr as u32, eqIndicesPtr, varIndicesPtr, n, newtonScratchPtr);
    syncSolvedVarsToEnv(dae, workPtr, envPtr, varIndicesPtr, n);
  } else {
    solveBlockAlgebraicConstraints(dae, envPtr as u32, eqIndicesPtr, varIndicesPtr, n, newtonScratchPtr);
  }

  if (ownAlloc) {
    atomicChunkFree(workPtr);
  }
}

/**
 * Evaluates flat linear bytecode instructions directly in WebAssembly linear memory.
 */
export function sim_evalFlatBytecode(
  daePtr: u32,
  bytecodePtr: usize,
  bytecodeLen: i32,
  litPtr: usize,
  envPtr: usize,
  isStringIdEnv: bool,
  sysTablePtr: usize = 0,
  sysScratchPtr: usize = 0
): void {
  if (bytecodePtr == 0 || envPtr == 0 || bytecodeLen <= 0) return;
  let dae = changetype<DaeBuilder>(daePtr as usize);
  let bc = changetype<UnmanagedInt32Array>(bytecodePtr);
  let lits = changetype<UnmanagedFloat64Array>(litPtr);
  let env = changetype<UnmanagedFloat64Array>(envPtr);

  let pc: i32 = 0;
  while (pc < bytecodeLen) {
    let op = bc[pc++];
    switch (op) {
      case BC_OP_NAME: {
        let target = bc[pc++];
        let src = bc[pc++];
        env[target] = env[src];
        break;
      }
      case BC_OP_NEG_NAME: {
        let target = bc[pc++];
        let src = bc[pc++];
        env[target] = -env[src];
        break;
      }
      case BC_OP_LIT: {
        let target = bc[pc++];
        let litIdx = bc[pc++];
        env[target] = lits[litIdx];
        break;
      }
      case BC_OP_ADD_NAMES: {
        let target = bc[pc++];
        let left = bc[pc++];
        let right = bc[pc++];
        env[target] = env[left] + env[right];
        break;
      }
      case BC_OP_SUB_NAMES: {
        let target = bc[pc++];
        let left = bc[pc++];
        let right = bc[pc++];
        env[target] = env[left] - env[right];
        break;
      }
      case BC_OP_MUL_NAMES: {
        let target = bc[pc++];
        let left = bc[pc++];
        let right = bc[pc++];
        env[target] = env[left] * env[right];
        break;
      }
      case BC_OP_DIV_NAMES: {
        let target = bc[pc++];
        let left = bc[pc++];
        let right = bc[pc++];
        let rVal = env[right];
        env[target] = rVal != 0.0 ? env[left] / rVal : 0.0;
        break;
      }
      case BC_OP_EXPR: {
        let target = bc[pc++];
        let exprId = bc[pc++] as u32;
        env[target] = evalExprGeneric(exprId, dae, envPtr, isStringIdEnv);
        break;
      }
      case BC_OP_SYSTEM: {
        let sysIdx = bc[pc++] as u32;
        if (sysTablePtr != 0) {
          let numSys = load<u32>(sysTablePtr);
          if (sysIdx < numSys) {
            let entryOff = sysTablePtr + 4 + ((sysIdx as usize) * 12);
            let n = load<u32>(entryOff);
            let eqPtr = load<u32>(entryOff + 4);
            let varPtr = load<u32>(entryOff + 8);
            solveInlineAlgebraicSystem(daePtr, envPtr, isStringIdEnv, n, eqPtr, varPtr, sysScratchPtr);
          }
        }
        break;
      }
      case BC_OP_SOLVE_SYSTEM: {
        let n = bc[pc++] as u32;
        let eqPtr = (bytecodePtr + ((pc as usize) << 2)) as u32;
        let varPtr = (bytecodePtr + (((pc + (n as i32)) as usize) << 2)) as u32;
        pc += (n as i32) * 2;
        solveInlineAlgebraicSystem(daePtr, envPtr, isStringIdEnv, n, eqPtr, varPtr, sysScratchPtr);
        break;
      }
      default:
        break;
    }
  }
}

@inline
function recordTrajRow(
  traj: UnmanagedFloat64Array,
  trajOutPtr: usize,
  rowIdx: i32,
  outIds: UnmanagedInt32Array,
  numOuts: i32,
  env: UnmanagedFloat64Array
): void {
  if (trajOutPtr == 0 || numOuts <= 0) return;
  let rowOffset = rowIdx * numOuts;
  for (let i: i32 = 0; i < numOuts; ++i) {
    let oId = outIds[i];
    traj[rowOffset + i] = oId >= 0 ? env[oId] : 0.0;
  }
}

/**
 * Linear-memory zero-crossing event context wrapping `EventDetector` and direct `StringId` ZCF descriptors.
 *
 * `eventDescPtr` layout (`i32` array):
 *   `[0]`: numEvents
 *   `[1]`: outLogPtr (optional `f64` buffer `[count, t0, idx0, t1, idx1, ...]`, or 0)
 *   `[2]`: maxLoggedEvents
 *   `[3 + k*3 .. +2]`: `[kind (0=DAE exprId, 1=StringId), id, direction (0=any, 1=rising, -1=falling)]`
 */
@unmanaged
class BytecodeEventContext {
  daePtr: u32;
  detectorPtr: u32;
  ownsDetector: u8;
  varCount: u32;
  varStartPtr: usize;
  varEndPtr: usize;
  varInterpPtr: usize;
  strCount: i32;
  strMetaPtr: usize;
  strSignsPtr: usize;
  strStartValsPtr: usize;
  outLogPtr: usize;
  maxLogged: i32;
  loggedCount: i32;
  zenoHit: u8;
}

function createEventContext(
  daePtr: u32,
  envPtr: usize,
  eventDescPtr: usize,
  eventDetectorPtr: u32
): usize {
  if (eventDescPtr == 0 && eventDetectorPtr == 0) return 0;

  let ctxPtr = atomicChunkAlloc(offsetof<BytecodeEventContext>() as u32) as usize;
  if (ctxPtr == 0) return 0;
  let ctx = changetype<BytecodeEventContext>(ctxPtr);
  ctx.daePtr = daePtr;
  ctx.detectorPtr = eventDetectorPtr;
  ctx.ownsDetector = 0;
  ctx.zenoHit = 0;
  ctx.loggedCount = 0;

  let dae = changetype<DaeBuilder>(daePtr as usize);
  let varCount: u32 = daePtr != 0 ? dae.varCount : 0;
  ctx.varCount = varCount;

  let env = changetype<UnmanagedFloat64Array>(envPtr);

  if (eventDescPtr != 0) {
    let numEvents = load<i32>(eventDescPtr);
    ctx.outLogPtr = load<i32>(eventDescPtr + 4) as usize;
    ctx.maxLogged = load<i32>(eventDescPtr + 8);
    if (ctx.outLogPtr != 0) {
      store<f64>(ctx.outLogPtr, 0.0);
    }

    let strCount: i32 = 0;
    let exprCount: i32 = 0;
    for (let k: i32 = 0; k < numEvents; k++) {
      let base = eventDescPtr + 12 + ((k as usize) * 12);
      let kind = load<i32>(base);
      if (kind == 1) strCount++;
      else if (kind == 0) exprCount++;
    }

    if (exprCount > 0 && ctx.detectorPtr == 0 && daePtr != 0) {
      let detPtr = atomicChunkAlloc(offsetof<EventDetector>() as u32);
      let det = changetype<EventDetector>(detPtr);
      det.init(dae);
      let tmpVarBuf = atomicChunkAlloc((varCount > 0 ? varCount : 1) * 8) as usize;
      syncEnvToVarValues(dae, envPtr, tmpVarBuf);
      for (let k: i32 = 0; k < numEvents; k++) {
        let base = eventDescPtr + 12 + ((k as usize) * 12);
        let kind = load<i32>(base);
        if (kind == 0) {
          let exprId = load<u32>(base + 4);
          let dir = load<i32>(base + 8);
          let initVal = evalExpr(exprId, dae, tmpVarBuf);
          det.addZeroCrossingFunction(exprId, initVal, dir);
        }
      }
      atomicChunkFree(tmpVarBuf);
      ctx.detectorPtr = detPtr;
      ctx.ownsDetector = 1;
    }

    if (strCount > 0) {
      ctx.strCount = strCount;
      ctx.strMetaPtr = atomicChunkAlloc((strCount as u32) * 8) as usize;
      ctx.strSignsPtr = atomicChunkAlloc(strCount as u32) as usize;
      ctx.strStartValsPtr = atomicChunkAlloc((strCount as u32) * 8) as usize;
      let idx: i32 = 0;
      for (let k: i32 = 0; k < numEvents; k++) {
        let base = eventDescPtr + 12 + ((k as usize) * 12);
        if (load<i32>(base) == 1) {
          let sId = load<i32>(base + 4);
          let dir = load<i32>(base + 8);
          store<i32>(ctx.strMetaPtr + ((idx as usize) * 8), sId);
          store<i32>(ctx.strMetaPtr + ((idx as usize) * 8) + 4, dir);
          let v = sId >= 0 ? env[sId] : 0.0;
          store<u8>(ctx.strSignsPtr + (idx as usize), v >= 0.0 ? 1 : 0);
          store<f64>(ctx.strStartValsPtr + ((idx as usize) << 3), v);
          idx++;
        }
      }
    }
  }

  if (ctx.detectorPtr != 0 && daePtr != 0) {
    let bufBytes = (varCount > 0 ? varCount : 1) * 8;
    ctx.varStartPtr = atomicChunkAlloc(bufBytes) as usize;
    ctx.varEndPtr = atomicChunkAlloc(bufBytes) as usize;
    ctx.varInterpPtr = atomicChunkAlloc(bufBytes) as usize;
    syncEnvToVarValues(dae, envPtr, ctx.varStartPtr);
    let det = changetype<EventDetector>(ctx.detectorPtr);
    det.updateZcfSigns(ctx.varStartPtr as u32);
  }

  return ctxPtr;
}

@inline
function logEventRecord(ctx: BytecodeEventContext, tEvent: f64, zcfIdx: i32): void {
  if (ctx.outLogPtr == 0 || ctx.loggedCount >= ctx.maxLogged) return;
  let slotOff = 8 + ((ctx.loggedCount as usize) * 16);
  store<f64>(ctx.outLogPtr + slotOff, tEvent);
  store<f64>(ctx.outLogPtr + slotOff + 8, zcfIdx as f64);
  ctx.loggedCount++;
  store<f64>(ctx.outLogPtr, ctx.loggedCount as f64);
}

function processStepEvents(
  ctxPtr: usize,
  daePtr: u32,
  bytecodePtr: usize,
  bytecodeLen: i32,
  litPtr: usize,
  envPtr: usize,
  timeId: i32,
  sysTablePtr: usize,
  sysScratchPtr: usize,
  tPrev: f64,
  tCurr: f64
): bool {
  if (ctxPtr == 0) return false;
  let ctx = changetype<BytecodeEventContext>(ctxPtr);
  let env = changetype<UnmanagedFloat64Array>(envPtr);

  // 1. DAE EventDetector zero-crossing functions
  if (ctx.detectorPtr != 0 && daePtr != 0) {
    let dae = changetype<DaeBuilder>(daePtr as usize);
    let det = changetype<EventDetector>(ctx.detectorPtr);
    syncEnvToVarValues(dae, envPtr, ctx.varEndPtr);
    let zcfIdx = det.checkZeroCrossings(ctx.varEndPtr as u32);
    if (zcfIdx >= 0) {
      let tEvent = det.localizeEventBrent(
        zcfIdx as u32,
        ctx.varStartPtr as u32,
        ctx.varEndPtr as u32,
        ctx.varInterpPtr as u32,
        tPrev,
        tCurr,
        1e-10
      );
      logEventRecord(ctx, tEvent, zcfIdx);
      if (det.checkZenoLimit(tEvent)) {
        ctx.zenoHit = 1;
      }
      if (timeId >= 0) {
        env[timeId] = tEvent;
      }
      sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
      syncEnvToVarValues(dae, envPtr, ctx.varInterpPtr);
      det.updateZcfSigns(ctx.varInterpPtr as u32);
      if (timeId >= 0) {
        env[timeId] = tCurr;
      }
      sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
      syncEnvToVarValues(dae, envPtr, ctx.varEndPtr);
      det.updateZcfSigns(ctx.varEndPtr as u32);
    }
    memory.copy(ctx.varStartPtr, ctx.varEndPtr, ((ctx.varCount > 0 ? ctx.varCount : 1) as usize) * 8);
  }

  // 2. Direct StringId ZCF descriptors
  if (ctx.strCount > 0) {
    for (let k: i32 = 0; k < ctx.strCount; k++) {
      let sId = load<i32>(ctx.strMetaPtr + ((k as usize) * 8));
      let dir = load<i32>(ctx.strMetaPtr + ((k as usize) * 8) + 4);
      let vEnd = sId >= 0 ? env[sId] : 0.0;
      let vStart = load<f64>(ctx.strStartValsPtr + ((k as usize) << 3));
      let prevSign = load<u8>(ctx.strSignsPtr + (k as usize));
      let currSign: u8 = vEnd >= 0.0 ? 1 : 0;

      if (currSign != prevSign) {
        let rising = prevSign == 0 && currSign == 1;
        let falling = prevSign == 1 && currSign == 0;
        if (dir == 0 || (dir == 1 && rising) || (dir == -1 && falling)) {
          let dv = vEnd - vStart;
          let alpha = Math.abs(dv) > 1e-15 ? -vStart / dv : 0.5;
          if (alpha < 0.0) alpha = 0.0;
          if (alpha > 1.0) alpha = 1.0;
          let tEvent = tPrev + alpha * (tCurr - tPrev);
          logEventRecord(ctx, tEvent, k);
        }
        store<u8>(ctx.strSignsPtr + (k as usize), currSign);
      }
      store<f64>(ctx.strStartValsPtr + ((k as usize) << 3), vEnd);
    }
  }

  return ctx.zenoHit != 0;
}

function destroyEventContext(ctxPtr: usize): void {
  if (ctxPtr == 0) return;
  let ctx = changetype<BytecodeEventContext>(ctxPtr);
  if (ctx.ownsDetector != 0 && ctx.detectorPtr != 0) {
    atomicChunkFree(ctx.detectorPtr as usize);
  }
  if (ctx.varStartPtr != 0) atomicChunkFree(ctx.varStartPtr);
  if (ctx.varEndPtr != 0) atomicChunkFree(ctx.varEndPtr);
  if (ctx.varInterpPtr != 0) atomicChunkFree(ctx.varInterpPtr);
  if (ctx.strMetaPtr != 0) atomicChunkFree(ctx.strMetaPtr);
  if (ctx.strSignsPtr != 0) atomicChunkFree(ctx.strSignsPtr);
  if (ctx.strStartValsPtr != 0) atomicChunkFree(ctx.strStartValsPtr);
  atomicChunkFree(ctxPtr);
}

/**
 * Executes a full continuous/hybrid ODE/DAE integration loop directly in WebAssembly linear memory
 * without host context-switching or intermediate array allocations.
 *
 * Solver modes (`solverKind`):
 *   - `0`: Forward Euler
 *   - `1`: Classic RK4
 *   - `2`: Tsitouras 5(4) Adaptive RK (Tsit5) with Hermite dense output
 *   - `3`: Adaptive Variable-Order (1..5) BDF Stiff Solver with Nordsieck dense output
 *   - `4`: Adaptive 3-Stage Order-5 Radau IIA Stiff Solver with collocation dense output
 */
export function sim_runBytecodeSimulationLoop(
  daePtr: u32,
  bytecodePtr: usize,
  bytecodeLen: i32,
  litPtr: usize,
  envPtr: usize,
  stateIdsPtr: usize,
  derivIdsPtr: usize,
  numStates: i32,
  outIdsPtr: usize,
  numOuts: i32,
  timeId: i32,
  startTime: f64,
  dt: f64,
  steps: i32,
  solverKind: i32,
  trajOutPtr: usize,
  rk4ScratchPtr: usize,
  atol: f64,
  rtol: f64,
  sysTablePtr: usize = 0,
  eventDescPtr: usize = 0,
  eventDetectorPtr: u32 = 0
): void {
  if (atol <= 0.0) atol = 1e-7;
  if (rtol <= 0.0) rtol = 1e-7;
  if (bytecodePtr == 0 || envPtr == 0 || bytecodeLen <= 0 || steps < 0) return;

  let env = changetype<UnmanagedFloat64Array>(envPtr);
  let traj = changetype<UnmanagedFloat64Array>(trajOutPtr);
  let stateIds = changetype<UnmanagedInt32Array>(stateIdsPtr);
  let derivIds = changetype<UnmanagedInt32Array>(derivIdsPtr);
  let outIds = changetype<UnmanagedInt32Array>(outIdsPtr);

  let dae = changetype<DaeBuilder>(daePtr as usize);
  let maxSysN = scanMaxSystemDimension(bytecodePtr, bytecodeLen, sysTablePtr);
  let sysScratchPtr: usize = 0;
  if (maxSysN > 0) {
    let varCount: u32 = daePtr != 0 ? dae.varCount : 1;
    sysScratchPtr = atomicChunkAlloc(computeSystemScratchBytes(maxSysN, varCount)) as usize;
  }

  // Initialize time and evaluate blocks at t = startTime
  if (timeId >= 0) {
    env[timeId] = startTime;
  }
  sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);

  // Record initial step 0
  recordTrajRow(traj, trajOutPtr, 0, outIds, numOuts, env);

  let eventCtxPtr = createEventContext(daePtr, envPtr, eventDescPtr, eventDetectorPtr);

  if (solverKind == 2) {
    // ── Tsitouras 5(4) Adaptive Runge-Kutta (Tsit5) ──
    sim_runTsit5AdaptiveLoop(
      daePtr,
      bytecodePtr,
      bytecodeLen,
      litPtr,
      envPtr,
      stateIdsPtr,
      derivIdsPtr,
      numStates,
      outIdsPtr,
      numOuts,
      timeId,
      startTime,
      dt,
      steps,
      trajOutPtr,
      rk4ScratchPtr,
      atol,
      rtol,
      sysTablePtr,
      sysScratchPtr,
      eventCtxPtr
    );
    destroyEventContext(eventCtxPtr);
    if (sysScratchPtr != 0) atomicChunkFree(sysScratchPtr);
    return;
  }

  if (solverKind == 3) {
    // ── Adaptive Variable-Order (1..5) BDF Stiff Solver ──
    sim_runBdfAdaptiveLoop(
      daePtr,
      bytecodePtr,
      bytecodeLen,
      litPtr,
      envPtr,
      stateIdsPtr,
      derivIdsPtr,
      numStates,
      outIdsPtr,
      numOuts,
      timeId,
      startTime,
      dt,
      steps,
      trajOutPtr,
      atol,
      rtol,
      sysTablePtr,
      sysScratchPtr,
      eventCtxPtr
    );
    destroyEventContext(eventCtxPtr);
    if (sysScratchPtr != 0) atomicChunkFree(sysScratchPtr);
    return;
  }

  if (solverKind == 4) {
    // ── Adaptive 3-Stage Order-5 Radau IIA Stiff Solver ──
    sim_runRadau5AdaptiveLoop(
      daePtr,
      bytecodePtr,
      bytecodeLen,
      litPtr,
      envPtr,
      stateIdsPtr,
      derivIdsPtr,
      numStates,
      outIdsPtr,
      numOuts,
      timeId,
      startTime,
      dt,
      steps,
      trajOutPtr,
      atol,
      rtol,
      sysTablePtr,
      sysScratchPtr,
      eventCtxPtr
    );
    destroyEventContext(eventCtxPtr);
    if (sysScratchPtr != 0) atomicChunkFree(sysScratchPtr);
    return;
  }

  // Pre-calculate RK4 scratch pointers if RK4
  let ownRk4Alloc = false;
  let rk4WorkPtr = rk4ScratchPtr;
  if (solverKind != 0 && rk4WorkPtr == 0 && numStates > 0) {
    rk4WorkPtr = atomicChunkAlloc((5 * (numStates as u32)) * 8) as usize;
    ownRk4Alloc = true;
  }
  let y0 = changetype<UnmanagedFloat64Array>(rk4WorkPtr);
  let k1 = changetype<UnmanagedFloat64Array>(rk4WorkPtr + (numStates as usize) * 8);
  let k2 = changetype<UnmanagedFloat64Array>(rk4WorkPtr + (2 * numStates as usize) * 8);
  let k3 = changetype<UnmanagedFloat64Array>(rk4WorkPtr + (3 * numStates as usize) * 8);
  let k4 = changetype<UnmanagedFloat64Array>(rk4WorkPtr + (4 * numStates as usize) * 8);
  let halfDt = 0.5 * dt;
  let dt6 = dt / 6.0;

  for (let s: i32 = 0; s < steps; ++s) {
    let t_s = startTime + (s as f64) * dt;
    let nextTime = startTime + ((s + 1) as f64) * dt;

    if (solverKind == 0) {
      // ── Forward Euler ──
      for (let i: i32 = 0; i < numStates; ++i) {
        let sId = stateIds[i];
        let dId = derivIds[i];
        if (sId >= 0 && dId >= 0) {
          env[sId] += dt * env[dId];
        }
      }

      if (timeId >= 0) {
        env[timeId] = nextTime;
      }
      sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
    } else {
      // ── Runge-Kutta 4 (RK4) ──
      for (let i: i32 = 0; i < numStates; ++i) {
        let sId = stateIds[i];
        let dId = derivIds[i];
        y0[i] = sId >= 0 ? env[sId] : 0.0;
        k1[i] = dId >= 0 ? env[dId] : 0.0;
      }

      for (let i: i32 = 0; i < numStates; ++i) {
        let sId = stateIds[i];
        if (sId >= 0) env[sId] = y0[i] + halfDt * k1[i];
      }
      if (timeId >= 0) env[timeId] = t_s + halfDt;
      sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
      for (let i: i32 = 0; i < numStates; ++i) {
        let dId = derivIds[i];
        k2[i] = dId >= 0 ? env[dId] : 0.0;
      }

      for (let i: i32 = 0; i < numStates; ++i) {
        let sId = stateIds[i];
        if (sId >= 0) env[sId] = y0[i] + halfDt * k2[i];
      }
      sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
      for (let i: i32 = 0; i < numStates; ++i) {
        let dId = derivIds[i];
        k3[i] = dId >= 0 ? env[dId] : 0.0;
      }

      for (let i: i32 = 0; i < numStates; ++i) {
        let sId = stateIds[i];
        if (sId >= 0) env[sId] = y0[i] + dt * k3[i];
      }
      if (timeId >= 0) env[timeId] = nextTime;
      sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
      for (let i: i32 = 0; i < numStates; ++i) {
        let dId = derivIds[i];
        k4[i] = dId >= 0 ? env[dId] : 0.0;
      }

      for (let i: i32 = 0; i < numStates; ++i) {
        let sId = stateIds[i];
        if (sId >= 0) env[sId] = y0[i] + dt6 * (k1[i] + 2.0 * k2[i] + 2.0 * k3[i] + k4[i]);
      }
      sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
    }

    if (eventCtxPtr != 0) {
      let stopZeno = processStepEvents(
        eventCtxPtr,
        daePtr,
        bytecodePtr,
        bytecodeLen,
        litPtr,
        envPtr,
        timeId,
        sysTablePtr,
        sysScratchPtr,
        t_s,
        nextTime
      );
      recordTrajRow(traj, trajOutPtr, s + 1, outIds, numOuts, env);
      if (stopZeno) break;
    } else {
      recordTrajRow(traj, trajOutPtr, s + 1, outIds, numOuts, env);
    }
  }

  if (ownRk4Alloc && rk4WorkPtr != 0) atomicChunkFree(rk4WorkPtr);
  destroyEventContext(eventCtxPtr);
  if (sysScratchPtr != 0) atomicChunkFree(sysScratchPtr);
}

/**
 * Adaptive Tsitouras 5(4) stepping kernel executing entirely inside linear memory.
 */
function sim_runTsit5AdaptiveLoop(
  daePtr: u32,
  bytecodePtr: usize,
  bytecodeLen: i32,
  litPtr: usize,
  envPtr: usize,
  stateIdsPtr: usize,
  derivIdsPtr: usize,
  numStates: i32,
  outIdsPtr: usize,
  numOuts: i32,
  timeId: i32,
  startTime: f64,
  dt: f64,
  steps: i32,
  trajOutPtr: usize,
  scratchPtr: usize,
  atolIn: f64,
  rtolIn: f64,
  sysTablePtr: usize = 0,
  sysScratchPtr: usize = 0,
  eventCtxPtr: usize = 0
): void {
  let atol: f64 = atolIn > 0.0 ? atolIn : 1e-7;
  let rtol: f64 = rtolIn > 0.0 ? rtolIn : 1e-7;

  let env = changetype<UnmanagedFloat64Array>(envPtr);
  let traj = changetype<UnmanagedFloat64Array>(trajOutPtr);
  let stateIds = changetype<UnmanagedInt32Array>(stateIdsPtr);
  let derivIds = changetype<UnmanagedInt32Array>(derivIdsPtr);
  let outIds = changetype<UnmanagedInt32Array>(outIdsPtr);

  if (numStates <= 0) {
    for (let s: i32 = 0; s < steps; ++s) {
      let t_s = startTime + (s as f64) * dt;
      let nextTime = startTime + ((s + 1) as f64) * dt;
      if (timeId >= 0) env[timeId] = nextTime;
      sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
      let stopZeno = eventCtxPtr != 0
        ? processStepEvents(eventCtxPtr, daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, timeId, sysTablePtr, sysScratchPtr, t_s, nextTime)
        : false;
      recordTrajRow(traj, trajOutPtr, s + 1, outIds, numOuts, env);
      if (stopZeno) break;
    }
    return;
  }

  let nU = numStates as usize;
  let ownAlloc = false;
  let workPtr = scratchPtr;
  if (workPtr == 0) {
    workPtr = atomicChunkAlloc((10 * nU * 8) as u32) as usize;
    ownAlloc = true;
  }
  let y0 = changetype<UnmanagedFloat64Array>(workPtr);
  let yNew = changetype<UnmanagedFloat64Array>(workPtr + 2 * nU * 8);
  let k0 = changetype<UnmanagedFloat64Array>(workPtr + 3 * nU * 8);
  let k1 = changetype<UnmanagedFloat64Array>(workPtr + 4 * nU * 8);
  let k2 = changetype<UnmanagedFloat64Array>(workPtr + 5 * nU * 8);
  let k3 = changetype<UnmanagedFloat64Array>(workPtr + 6 * nU * 8);
  let k4 = changetype<UnmanagedFloat64Array>(workPtr + 7 * nU * 8);
  let k5 = changetype<UnmanagedFloat64Array>(workPtr + 8 * nU * 8);
  let k6 = changetype<UnmanagedFloat64Array>(workPtr + 9 * nU * 8);

  for (let i: i32 = 0; i < numStates; ++i) {
    let sId = stateIds[i];
    let dId = derivIds[i];
    y0[i] = sId >= 0 ? env[sId] : 0.0;
    k0[i] = dId >= 0 ? env[dId] : 0.0;
  }

  let t_sim: f64 = startTime;
  let h: f64 = dt > 0.0 ? dt : 1e-3;
  let minStep: f64 = 1e-14 * (1.0 + Math.abs(startTime));
  let totalStop: f64 = startTime + (steps as f64) * dt;
  let maxStep: f64 = Math.abs(totalStop - startTime);
  if (maxStep <= 0.0) maxStep = 1e6;
  let prevErrNorm: f64 = 1.0;
  let s: i32 = 0;
  let maxIters: i32 = steps * 1000 + 50000;
  let iterCount: i32 = 0;

  while (s < steps && iterCount < maxIters) {
    iterCount++;

    if (t_sim >= totalStop - 1e-14) {
      while (s < steps) {
        recordTrajRow(traj, trajOutPtr, s + 1, outIds, numOuts, env);
        s++;
      }
      break;
    }

    if (t_sim + h > totalStop) {
      h = totalStop - t_sim;
    }
    if (h < minStep) {
      h = minStep;
    }

    // Stage 1 (c1 = 0.161)
    for (let i: i32 = 0; i < numStates; ++i) {
      let sId = stateIds[i];
      if (sId >= 0) env[sId] = y0[i] + h * (0.161 * k0[i]);
    }
    if (timeId >= 0) env[timeId] = t_sim + 0.161 * h;
    sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
    for (let i: i32 = 0; i < numStates; ++i) {
      let dId = derivIds[i];
      k1[i] = dId >= 0 ? env[dId] : 0.0;
    }

    // Stage 2 (c2 = 0.327)
    for (let i: i32 = 0; i < numStates; ++i) {
      let sId = stateIds[i];
      if (sId >= 0) env[sId] = y0[i] + h * (-0.008480655492356989 * k0[i] + 0.335480655492357 * k1[i]);
    }
    if (timeId >= 0) env[timeId] = t_sim + 0.327 * h;
    sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
    for (let i: i32 = 0; i < numStates; ++i) {
      let dId = derivIds[i];
      k2[i] = dId >= 0 ? env[dId] : 0.0;
    }

    // Stage 3 (c3 = 0.9)
    for (let i: i32 = 0; i < numStates; ++i) {
      let sId = stateIds[i];
      if (sId >= 0) env[sId] = y0[i] + h * (2.8971530571054935 * k0[i] - 6.359448489975075 * k1[i] + 4.3622954328695815 * k2[i]);
    }
    if (timeId >= 0) env[timeId] = t_sim + 0.9 * h;
    sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
    for (let i: i32 = 0; i < numStates; ++i) {
      let dId = derivIds[i];
      k3[i] = dId >= 0 ? env[dId] : 0.0;
    }

    // Stage 4 (c4 = 0.9800255409045097)
    for (let i: i32 = 0; i < numStates; ++i) {
      let sId = stateIds[i];
      if (sId >= 0) env[sId] = y0[i] + h * (5.325864828439257 * k0[i] - 11.748883564062828 * k1[i] + 7.495539342889836 * k2[i] - 0.09249506636175525 * k3[i]);
    }
    if (timeId >= 0) env[timeId] = t_sim + 0.9800255409045097 * h;
    sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
    for (let i: i32 = 0; i < numStates; ++i) {
      let dId = derivIds[i];
      k4[i] = dId >= 0 ? env[dId] : 0.0;
    }

    // Stage 5 (c5 = 1.0)
    for (let i: i32 = 0; i < numStates; ++i) {
      let sId = stateIds[i];
      if (sId >= 0) env[sId] = y0[i] + h * (5.86145544294642 * k0[i] - 12.92096931784711 * k1[i] + 8.159367898576159 * k2[i] - 0.071584973281401 * k3[i] - 0.028269050394068383 * k4[i]);
    }
    if (timeId >= 0) env[timeId] = t_sim + 1.0 * h;
    sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
    for (let i: i32 = 0; i < numStates; ++i) {
      let dId = derivIds[i];
      k5[i] = dId >= 0 ? env[dId] : 0.0;
    }

    // Candidate new state yNew (5th-order solution)
    for (let i: i32 = 0; i < numStates; ++i) {
      yNew[i] = y0[i] + h * (
        0.09646076681806523 * k0[i] +
        0.01 * k1[i] +
        0.4798896504144996 * k2[i] +
        1.379008574103742 * k3[i] -
        3.290069515436081 * k4[i] +
        2.324710524099774 * k5[i]
      );
      let sId = stateIds[i];
      if (sId >= 0) env[sId] = yNew[i];
    }
    if (timeId >= 0) env[timeId] = t_sim + h;
    sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
    for (let i: i32 = 0; i < numStates; ++i) {
      let dId = derivIds[i];
      k6[i] = dId >= 0 ? env[dId] : 0.0;
    }

    // Compute normalized embedded error norm
    let errSqSum: f64 = 0.0;
    for (let i: i32 = 0; i < numStates; ++i) {
      let err_i = h * (
        (0.09646076681806523 - 0.09468075576583947) * k0[i] +
        (0.01 - 0.009183565540343252) * k1[i] +
        (0.4798896504144996 - 0.4877705284247616) * k2[i] +
        (1.379008574103742 - 1.234297566930479) * k3[i] +
        (-3.290069515436081 - -2.7077123499835256) * k4[i] +
        (2.324710524099774 - 1.866628418170587) * k5[i] +
        (-1.0 / 66.0) * k6[i]
      );
      let sc_i = atol + rtol * Math.max(Math.abs(y0[i]), Math.abs(yNew[i]));
      let ratio = Math.abs(err_i) / sc_i;
      errSqSum += ratio * ratio;
    }
    let errNorm = Math.sqrt(errSqSum / (numStates as f64));

    if (errNorm <= 1.0) {
      let t_next = t_sim + h;

      // Continuous Hermite dense output for all communication points falling in (t_sim, t_next]
      while (s < steps) {
        let t_out = startTime + ((s + 1) as f64) * dt;
        if (t_out > t_next + 1e-14) {
          break;
        }
        let theta: f64 = h > 1e-15 ? (t_out - t_sim) / h : 1.0;
        if (theta < 0.0) theta = 0.0;
        if (theta > 1.0) theta = 1.0;

        let theta2 = theta * theta;
        let theta3 = theta2 * theta;
        let h00 = 2.0 * theta3 - 3.0 * theta2 + 1.0;
        let h10 = theta3 - 2.0 * theta2 + theta;
        let h01 = -2.0 * theta3 + 3.0 * theta2;
        let h11 = theta3 - theta2;

        for (let i: i32 = 0; i < numStates; ++i) {
          let sId = stateIds[i];
          if (sId >= 0) {
            env[sId] = h00 * y0[i] + h10 * h * k0[i] + h01 * yNew[i] + h11 * h * k6[i];
          }
        }
        if (timeId >= 0) {
          env[timeId] = t_out;
        }
        sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
        recordTrajRow(traj, trajOutPtr, s + 1, outIds, numOuts, env);
        s++;
      }

      // Advance state to t_next and check zero-crossing events
      t_sim = t_next;
      for (let i: i32 = 0; i < numStates; ++i) {
        y0[i] = yNew[i];
        k0[i] = k6[i]; // FSAL reuse
        let sId = stateIds[i];
        if (sId >= 0) env[sId] = yNew[i];
      }
      if (timeId >= 0) {
        env[timeId] = t_sim;
      }

      if (eventCtxPtr != 0) {
        sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
        let stopZeno = processStepEvents(
          eventCtxPtr,
          daePtr,
          bytecodePtr,
          bytecodeLen,
          litPtr,
          envPtr,
          timeId,
          sysTablePtr,
          sysScratchPtr,
          t_next - h,
          t_next
        );
        if (stopZeno) break;
      }

      // Gustafsson Predictive PI Step Size Controller:
      let safeErr = Math.max(errNorm, 1e-4);
      let factor: f64 = 0.9 * Math.pow(safeErr, -0.14) * Math.pow(prevErrNorm, 0.08);
      if (factor > 4.0) factor = 4.0;
      if (factor < 0.2) factor = 0.2;
      h = Math.min(maxStep, Math.max(minStep, h * factor));
      prevErrNorm = safeErr;
    } else {
      // Step rejected
      let safeErr = Math.max(errNorm, 1e-4);
      let factor: f64 = 0.9 * Math.pow(safeErr, -0.25);
      if (factor > 0.5) factor = 0.5;
      if (factor < 0.1) factor = 0.1;
      h = Math.max(minStep, h * factor);

      for (let i: i32 = 0; i < numStates; ++i) {
        let sId = stateIds[i];
        if (sId >= 0) env[sId] = y0[i];
      }
      if (timeId >= 0) {
        env[timeId] = t_sim;
      }
    }
  }

  sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
  if (ownAlloc && workPtr != 0) atomicChunkFree(workPtr);
}

/**
 * Evaluates flat bytecode RHS and fills `fOut[i] = env[derivIds[i]]`.
 */
@inline
function evalBytecodeRhs(
  daePtr: u32,
  bytecodePtr: usize,
  bytecodeLen: i32,
  litPtr: usize,
  envPtr: usize,
  env: UnmanagedFloat64Array,
  stateIds: UnmanagedInt32Array,
  derivIds: UnmanagedInt32Array,
  numStates: i32,
  timeId: i32,
  tEval: f64,
  yPtr: usize,
  fOutPtr: usize,
  sysTablePtr: usize,
  sysScratchPtr: usize
): void {
  let yArr = changetype<UnmanagedFloat64Array>(yPtr);
  let fArr = changetype<UnmanagedFloat64Array>(fOutPtr);
  for (let i: i32 = 0; i < numStates; i++) {
    let sId = stateIds[i];
    if (sId >= 0) env[sId] = yArr[i];
  }
  if (timeId >= 0) env[timeId] = tEval;
  sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
  for (let i: i32 = 0; i < numStates; i++) {
    let dId = derivIds[i];
    fArr[i] = dId >= 0 ? env[dId] : 0.0;
  }
}

/**
 * Computes dense numerical Jacobian J[row, col] = df_row / dy_col via finite differences of `sim_evalFlatBytecode`.
 */
function computeBytecodeJacobian(
  daePtr: u32,
  bytecodePtr: usize,
  bytecodeLen: i32,
  litPtr: usize,
  envPtr: usize,
  env: UnmanagedFloat64Array,
  stateIds: UnmanagedInt32Array,
  derivIds: UnmanagedInt32Array,
  numStates: i32,
  timeId: i32,
  tEval: f64,
  yPtr: usize,
  fBasePtr: usize,
  fPertPtr: usize,
  jPtr: usize,
  sysTablePtr: usize,
  sysScratchPtr: usize
): void {
  let yArr = changetype<UnmanagedFloat64Array>(yPtr);
  let fBase = changetype<UnmanagedFloat64Array>(fBasePtr);
  let fPert = changetype<UnmanagedFloat64Array>(fPertPtr);
  let jArr = changetype<UnmanagedFloat64Array>(jPtr);

  for (let c: i32 = 0; c < numStates; c++) {
    let orig = yArr[c];
    let eps = 1.4901161193847656e-8 * Math.max(1.0, Math.abs(orig));
    yArr[c] = orig + eps;
    evalBytecodeRhs(
      daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, env, stateIds, derivIds,
      numStates, timeId, tEval, yPtr, fPertPtr, sysTablePtr, sysScratchPtr
    );
    yArr[c] = orig;

    for (let r: i32 = 0; r < numStates; r++) {
      jArr[r * numStates + c] = (fPert[r] - fBase[r]) / eps;
    }
  }
}

/**
 * Adaptive Variable-Order (1..5) BDF Stiff ODE/DAE Solver executing directly over `sim_evalFlatBytecode`
 * in WebAssembly linear memory with Nordsieck history extrapolation and polynomial dense output.
 */
function sim_runBdfAdaptiveLoop(
  daePtr: u32,
  bytecodePtr: usize,
  bytecodeLen: i32,
  litPtr: usize,
  envPtr: usize,
  stateIdsPtr: usize,
  derivIdsPtr: usize,
  numStates: i32,
  outIdsPtr: usize,
  numOuts: i32,
  timeId: i32,
  startTime: f64,
  dt: f64,
  steps: i32,
  trajOutPtr: usize,
  atolIn: f64,
  rtolIn: f64,
  sysTablePtr: usize,
  sysScratchPtr: usize,
  eventCtxPtr: usize
): void {
  let atol = atolIn > 0.0 ? atolIn : 1e-7;
  let rtol = rtolIn > 0.0 ? rtolIn : 1e-7;

  let env = changetype<UnmanagedFloat64Array>(envPtr);
  let traj = changetype<UnmanagedFloat64Array>(trajOutPtr);
  let stateIds = changetype<UnmanagedInt32Array>(stateIdsPtr);
  let derivIds = changetype<UnmanagedInt32Array>(derivIdsPtr);
  let outIds = changetype<UnmanagedInt32Array>(outIdsPtr);

  if (numStates <= 0) {
    for (let s: i32 = 0; s < steps; ++s) {
      let t_s = startTime + (s as f64) * dt;
      let nextTime = startTime + ((s + 1) as f64) * dt;
      if (timeId >= 0) env[timeId] = nextTime;
      sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
      let stopZeno = eventCtxPtr != 0
        ? processStepEvents(eventCtxPtr, daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, timeId, sysTablePtr, sysScratchPtr, t_s, nextTime)
        : false;
      recordTrajRow(traj, trajOutPtr, s + 1, outIds, numOuts, env);
      if (stopZeno) break;
    }
    return;
  }

  let n = numStates;
  let nU = n as usize;
  let pivSize = ((nU * 4 + 7) & ~7);
  // Layout: hist[6*n] + histWork[6*n] + yCand[n] + fVal[n] + fBase[n] + fPert[n] + res[n] + dy[n] + scale[n] + luScratch[n] + J[n*n] + M[n*n] + piv[n]
  let vecCount: usize = 20;
  let totalBytes = (vecCount * nU + 2 * nU * nU) * 8 + pivSize + 64;
  let workPtr = atomicChunkAlloc(totalBytes as u32) as usize;
  if (workPtr == 0) return;

  let histPtr = workPtr;
  let histWorkPtr = histPtr + 6 * nU * 8;
  let yCandPtr = histWorkPtr + 6 * nU * 8;
  let fValPtr = yCandPtr + nU * 8;
  let fBasePtr = fValPtr + nU * 8;
  let fPertPtr = fBasePtr + nU * 8;
  let resPtr = fPertPtr + nU * 8;
  let dyPtr = resPtr + nU * 8;
  let scalePtr = dyPtr + nU * 8;
  let luScratchPtr = scalePtr + nU * 8;
  let jPtr = luScratchPtr + nU * 8;
  let mPtr = jPtr + nU * nU * 8;
  let pivPtr = mPtr + nU * nU * 8;

  let hist = changetype<UnmanagedFloat64Array>(histPtr);
  let histWork = changetype<UnmanagedFloat64Array>(histWorkPtr);
  let yCand = changetype<UnmanagedFloat64Array>(yCandPtr);
  let fVal = changetype<UnmanagedFloat64Array>(fValPtr);
  let fBase = changetype<UnmanagedFloat64Array>(fBasePtr);
  let res = changetype<UnmanagedFloat64Array>(resPtr);
  let jArr = changetype<UnmanagedFloat64Array>(jPtr);
  let mArr = changetype<UnmanagedFloat64Array>(mPtr);

  let h: f64 = dt > 0.0 ? Math.min(dt, 1e-2) : 1e-3;
  if (dt > 0.0 && h < dt * 0.1) h = dt;
  let minStep: f64 = 1e-13 * (1.0 + Math.abs(startTime));
  let totalStop: f64 = startTime + (steps as f64) * dt;
  let maxStep: f64 = Math.abs(totalStop - startTime);
  if (maxStep <= 0.0) maxStep = 1e6;

  // Initialize Nordsieck history row 0 and row 1 at t = startTime
  for (let i: i32 = 0; i < n; i++) {
    let sId = stateIds[i];
    let dId = derivIds[i];
    hist[i] = sId >= 0 ? env[sId] : 0.0;
    hist[n + i] = h * (dId >= 0 ? env[dId] : 0.0);
  }

  let order: u32 = 1;
  let maxOrder: u32 = 5;
  let acceptedCount: u32 = 0;
  let t_sim: f64 = startTime;
  let s: i32 = 0;
  let maxIters: i32 = steps * 2000 + 50000;
  let iterCount: i32 = 0;
  let hPrev: f64 = h;

  while (s < steps && iterCount < maxIters) {
    iterCount++;

    if (t_sim >= totalStop - 1e-14) {
      while (s < steps) {
        recordTrajRow(traj, trajOutPtr, s + 1, outIds, numOuts, env);
        s++;
      }
      break;
    }

    if (t_sim + h > totalStop) h = totalStop - t_sim;
    if (h < minStep) h = minStep;

    // Rescale Nordsieck history if step size changed
    if (Math.abs(h - hPrev) > 1e-15 * hPrev && hPrev > 0.0) {
      let r = h / hPrev;
      let rPow = r;
      for (let k: u32 = 1; k <= order; k++) {
        let rowOff = (k as i32) * n;
        for (let i: i32 = 0; i < n; i++) {
          hist[rowOff + i] *= rPow;
        }
        rPow *= r;
      }
      hPrev = h;
    }

    // Copy hist -> histWork and Pascal-triangle predict
    memory.copy(histWorkPtr, histPtr, 6 * nU * 8);
    for (let k: i32 = order as i32; k >= 1; k--) {
      for (let j: i32 = k; j <= (order as i32); j++) {
        let srcRow = j * n;
        let dstRow = (j - 1) * n;
        for (let i: i32 = 0; i < n; i++) {
          histWork[dstRow + i] += histWork[srcRow + i];
        }
      }
    }

    for (let i: i32 = 0; i < n; i++) {
      yCand[i] = histWork[i];
    }

    let t_next = t_sim + h;
    let alpha0 = getBdfAlpha0(order);
    let h_alpha0 = h / alpha0;

    let newtonConverged = false;
    let jacFactored = false;
    let maxNewtonIter: i32 = 15;

    for (let nIter: i32 = 0; nIter < maxNewtonIter; nIter++) {
      evalBytecodeRhs(
        daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, env, stateIds, derivIds,
        n, timeId, t_next, yCandPtr, fValPtr, sysTablePtr, sysScratchPtr
      );

      let maxScaledRes: f64 = 0.0;
      for (let i: i32 = 0; i < n; i++) {
        let gVal = (yCand[i] - histWork[i]) - (h * fVal[i] - histWork[n + i]) / alpha0;
        res[i] = -gVal;
        let sc = atol + rtol * Math.abs(yCand[i]);
        let ratio = Math.abs(gVal) / sc;
        if (!isFinite(ratio)) {
          maxScaledRes = 1e30;
          break;
        }
        if (ratio > maxScaledRes) maxScaledRes = ratio;
      }

      if (maxScaledRes < 1e-2) {
        newtonConverged = true;
        break;
      }

      if (!jacFactored || nIter == 3 || nIter == 8) {
        memory.copy(fBasePtr, fValPtr, nU * 8);
        computeBytecodeJacobian(
          daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, env, stateIds, derivIds,
          n, timeId, t_next, yCandPtr, fBasePtr, fPertPtr, jPtr, sysTablePtr, sysScratchPtr
        );
        for (let r: i32 = 0; r < n; r++) {
          for (let c: i32 = 0; c < n; c++) {
            let idx = r * n + c;
            mArr[idx] = (r == c ? 1.0 : 0.0) - h_alpha0 * jArr[idx];
          }
        }
        if (!luFactor(mPtr as u32, pivPtr as u32, scalePtr as u32, n as u32)) {
          jacFactored = false;
          break;
        }
        jacFactored = true;
      }

      luSolve(mPtr as u32, pivPtr as u32, scalePtr as u32, resPtr as u32, luScratchPtr as u32, n as u32);
      let maxDelta: f64 = 0.0;
      for (let i: i32 = 0; i < n; i++) {
        let d = res[i];
        if (!isFinite(d)) {
          maxDelta = 1e30;
          break;
        }
        yCand[i] += d;
        let sc = atol + rtol * Math.abs(yCand[i]);
        let ratio = Math.abs(d) / sc;
        if (ratio > maxDelta) maxDelta = ratio;
      }
      if (maxDelta < 1e-2) {
        newtonConverged = true;
        break;
      }
    }

    if (!newtonConverged) {
      h = Math.max(minStep, h * 0.25);
      order = 1;
      continue;
    }

    // Evaluate final f at yCand
    evalBytecodeRhs(
      daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, env, stateIds, derivIds,
      n, timeId, t_next, yCandPtr, fValPtr, sysTablePtr, sysScratchPtr
    );

    // Local truncation error estimate
    let errConst = getBdfErrorConst(order);
    let errSqSum: f64 = 0.0;
    for (let i: i32 = 0; i < n; i++) {
      let delta = yCand[i] - histWork[i];
      let sc = atol + rtol * Math.abs(yCand[i]);
      let ratio = (errConst * Math.abs(delta)) / sc;
      errSqSum += ratio * ratio;
    }
    let errNorm = Math.sqrt(errSqSum / (n as f64));

    if (errNorm <= 1.0) {
      // Update Nordsieck history
      for (let i: i32 = 0; i < n; i++) {
        let yFinal = yCand[i];
        let delta = yFinal - histWork[i];
        hist[i] = yFinal;
        hist[n + i] = h * fVal[i];
        if (order == 2) {
          hist[2 * n + i] = histWork[2 * n + i] + delta * (1.0 / 3.0);
        } else if (order == 3) {
          hist[2 * n + i] = histWork[2 * n + i] + delta * (6.0 / 11.0);
          hist[3 * n + i] = histWork[3 * n + i] + delta * (1.0 / 11.0);
        } else if (order == 4) {
          hist[2 * n + i] = histWork[2 * n + i] + delta * (7.0 / 10.0);
          hist[3 * n + i] = histWork[3 * n + i] + delta * (1.0 / 5.0);
          hist[4 * n + i] = histWork[4 * n + i] + delta * (1.0 / 50.0);
        } else if (order >= 5) {
          hist[2 * n + i] = histWork[2 * n + i] + delta * (225.0 / 274.0);
          hist[3 * n + i] = histWork[3 * n + i] + delta * (85.0 / 274.0);
          hist[4 * n + i] = histWork[4 * n + i] + delta * (15.0 / 274.0);
          hist[5 * n + i] = histWork[5 * n + i] + delta * (1.0 / 274.0);
        }
      }

      // Nordsieck polynomial dense output for communication points in (t_sim, t_next]
      while (s < steps) {
        let t_out = startTime + ((s + 1) as f64) * dt;
        if (t_out > t_next + 1e-14) break;
        let theta = h > 1e-15 ? (t_out - t_next) / h : 0.0; // in [-1, 0]
        if (theta < -1.0) theta = -1.0;
        if (theta > 0.0) theta = 0.0;

        for (let i: i32 = 0; i < n; i++) {
          let val = hist[i];
          let tPow = theta;
          for (let k: u32 = 1; k <= order; k++) {
            val += hist[(k as i32) * n + i] * tPow;
            tPow *= theta;
          }
          let sId = stateIds[i];
          if (sId >= 0) env[sId] = val;
        }
        if (timeId >= 0) env[timeId] = t_out;
        sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
        recordTrajRow(traj, trajOutPtr, s + 1, outIds, numOuts, env);
        s++;
      }

      // Sync env to accepted state at t_next
      for (let i: i32 = 0; i < n; i++) {
        let sId = stateIds[i];
        if (sId >= 0) env[sId] = hist[i];
      }
      if (timeId >= 0) env[timeId] = t_next;
      sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);

      if (eventCtxPtr != 0) {
        let stopZeno = processStepEvents(
          eventCtxPtr, daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, timeId,
          sysTablePtr, sysScratchPtr, t_sim, t_next
        );
        if (stopZeno) break;
      }

      t_sim = t_next;
      acceptedCount++;

      // Order & step-size adaptation
      if (acceptedCount > 3 && order < maxOrder && errNorm < 0.2) {
        order++;
      } else if (order > 1 && errNorm > 0.8) {
        order--;
      }

      let safeErr = Math.max(errNorm, 1e-4);
      let exp = -1.0 / ((order + 1) as f64);
      let factor = 0.9 * Math.pow(safeErr, exp);
      if (factor > 2.0) factor = 2.0;
      if (factor < 0.2) factor = 0.2;
      h = Math.min(maxStep, Math.max(minStep, h * factor));
    } else {
      // Step rejected: restore env to hist[0] and shrink step
      for (let i: i32 = 0; i < n; i++) {
        let sId = stateIds[i];
        if (sId >= 0) env[sId] = hist[i];
      }
      if (timeId >= 0) env[timeId] = t_sim;
      let safeErr = Math.max(errNorm, 1e-4);
      let exp = -1.0 / ((order + 1) as f64);
      let factor = 0.9 * Math.pow(safeErr, exp);
      if (factor > 0.5) factor = 0.5;
      if (factor < 0.1) factor = 0.1;
      h = Math.max(minStep, h * factor);
    }
  }

  sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
  atomicChunkFree(workPtr);
}

/**
 * Adaptive 3-Stage Order-5 Radau IIA Stiff ODE/DAE Solver executing directly over `sim_evalFlatBytecode`
 * and `radau_iia.ts` linear-memory kernels with cubic collocation dense output.
 */
function sim_runRadau5AdaptiveLoop(
  daePtr: u32,
  bytecodePtr: usize,
  bytecodeLen: i32,
  litPtr: usize,
  envPtr: usize,
  stateIdsPtr: usize,
  derivIdsPtr: usize,
  numStates: i32,
  outIdsPtr: usize,
  numOuts: i32,
  timeId: i32,
  startTime: f64,
  dt: f64,
  steps: i32,
  trajOutPtr: usize,
  atolIn: f64,
  rtolIn: f64,
  sysTablePtr: usize,
  sysScratchPtr: usize,
  eventCtxPtr: usize
): void {
  let atol = atolIn > 0.0 ? atolIn : 1e-7;
  let rtol = rtolIn > 0.0 ? rtolIn : 1e-7;

  let env = changetype<UnmanagedFloat64Array>(envPtr);
  let traj = changetype<UnmanagedFloat64Array>(trajOutPtr);
  let stateIds = changetype<UnmanagedInt32Array>(stateIdsPtr);
  let derivIds = changetype<UnmanagedInt32Array>(derivIdsPtr);
  let outIds = changetype<UnmanagedInt32Array>(outIdsPtr);

  if (numStates <= 0) {
    for (let s: i32 = 0; s < steps; ++s) {
      let t_s = startTime + (s as f64) * dt;
      let nextTime = startTime + ((s + 1) as f64) * dt;
      if (timeId >= 0) env[timeId] = nextTime;
      sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
      let stopZeno = eventCtxPtr != 0
        ? processStepEvents(eventCtxPtr, daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, timeId, sysTablePtr, sysScratchPtr, t_s, nextTime)
        : false;
      recordTrajRow(traj, trajOutPtr, s + 1, outIds, numOuts, env);
      if (stopZeno) break;
    }
    return;
  }

  let n = numStates;
  let nU = n as usize;
  let pivSize = ((nU * 4 + 7) & ~7);
  // Radau5 stage points: c0 = (4 - sqrt(6))/10, c1 = (4 + sqrt(6))/10, c2 = 1.0
  const C0: f64 = 0.1550510257216822;
  const C1: f64 = 0.6449489742783178;
  const C2: f64 = 1.0;

  // Scratch allocation:
  // Matrices (each n*n*8): M, J, MatReal, Ar, Ai => 5 * n * n * 8
  // Vectors (each n*8): y0, f0, fPert, yStage, z(3*n), fAll(3*n), r(3*n), scaleReal, solveScratch(5*n), errScratch(3*n), outNorms(2 doubles) => 20 * n * 8 + 16
  // Int/Byte: pivReal(pivSize), pivComplex(pivSize), errFlags(n)
  let totalBytes = (5 * nU * nU + 20 * nU) * 8 + 2 * pivSize + nU + 128;
  let workPtr = atomicChunkAlloc(totalBytes as u32) as usize;
  if (workPtr == 0) return;

  let mPtr = workPtr;
  let jPtr = mPtr + nU * nU * 8;
  let matRealPtr = jPtr + nU * nU * 8;
  let arPtr = matRealPtr + nU * nU * 8;
  let aiPtr = arPtr + nU * nU * 8;

  let y0Ptr = aiPtr + nU * nU * 8;
  let f0Ptr = y0Ptr + nU * 8;
  let fPertPtr = f0Ptr + nU * 8;
  let yStagePtr = fPertPtr + nU * 8;
  let zPtr = yStagePtr + nU * 8;
  let fAllPtr = zPtr + 3 * nU * 8;
  let rPtr = fAllPtr + 3 * nU * 8;
  let scaleRealPtr = rPtr + 3 * nU * 8;
  let solveScratchPtr = scaleRealPtr + nU * 8; // 5*n*8 (also usable as errScratch 3*n*8 + n)
  let outNormsPtr = solveScratchPtr + 5 * nU * 8;
  let pivRealPtr = outNormsPtr + 16;
  let pivComplexPtr = pivRealPtr + pivSize;

  // Initialize identity mass matrix M = I
  let mArr = changetype<UnmanagedFloat64Array>(mPtr);
  for (let i: i32 = 0; i < n; i++) {
    mArr[i * n + i] = 1.0;
  }

  let y0 = changetype<UnmanagedFloat64Array>(y0Ptr);
  let yStage = changetype<UnmanagedFloat64Array>(yStagePtr);
  let zArr = changetype<UnmanagedFloat64Array>(zPtr);
  for (let i: i32 = 0; i < n; i++) {
    let sId = stateIds[i];
    y0[i] = sId >= 0 ? env[sId] : 0.0;
  }

  let t_sim: f64 = startTime;
  let h: f64 = dt > 0.0 ? dt : 1e-3;
  let minStep: f64 = 1e-13 * (1.0 + Math.abs(startTime));
  let totalStop: f64 = startTime + (steps as f64) * dt;
  let maxStep: f64 = Math.abs(totalStop - startTime);
  if (maxStep <= 0.0) maxStep = 1e6;

  let s: i32 = 0;
  let maxIters: i32 = steps * 2000 + 50000;
  let iterCount: i32 = 0;

  while (s < steps && iterCount < maxIters) {
    iterCount++;

    if (t_sim >= totalStop - 1e-14) {
      while (s < steps) {
        recordTrajRow(traj, trajOutPtr, s + 1, outIds, numOuts, env);
        s++;
      }
      break;
    }

    if (t_sim + h > totalStop) h = totalStop - t_sim;
    if (h < minStep) h = minStep;

    evalBytecodeRhs(
      daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, env, stateIds, derivIds,
      n, timeId, t_sim, y0Ptr, f0Ptr, sysTablePtr, sysScratchPtr
    );
    computeBytecodeJacobian(
      daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, env, stateIds, derivIds,
      n, timeId, t_sim, y0Ptr, f0Ptr, fPertPtr, jPtr, sysTablePtr, sysScratchPtr
    );

    if (radau5_factor_decoupled(n, h, mPtr, jPtr, matRealPtr, pivRealPtr, scaleRealPtr, arPtr, aiPtr, pivComplexPtr) == 0) {
      h = Math.max(minStep, h * 0.25);
      continue;
    }

    // Zero-initialize stage increments Z = [z0, z1, z2]
    memory.fill(zPtr, 0, 3 * nU * 8);

    let newtonOk = false;
    for (let kIter: i32 = 0; kIter < 10; kIter++) {
      // Evaluate 3 stage RHS values
      for (let i: i32 = 0; i < n; i++) yStage[i] = y0[i] + zArr[i];
      evalBytecodeRhs(
        daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, env, stateIds, derivIds,
        n, timeId, t_sim + C0 * h, yStagePtr, fAllPtr, sysTablePtr, sysScratchPtr
      );

      for (let i: i32 = 0; i < n; i++) yStage[i] = y0[i] + zArr[n + i];
      evalBytecodeRhs(
        daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, env, stateIds, derivIds,
        n, timeId, t_sim + C1 * h, yStagePtr, fAllPtr + nU * 8, sysTablePtr, sysScratchPtr
      );

      for (let i: i32 = 0; i < n; i++) yStage[i] = y0[i] + zArr[2 * n + i];
      evalBytecodeRhs(
        daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, env, stateIds, derivIds,
        n, timeId, t_sim + C2 * h, yStagePtr, fAllPtr + 2 * nU * 8, sysTablePtr, sysScratchPtr
      );

      radau5_stage_residual(n, h, mPtr, zPtr, fAllPtr, rPtr);
      radau5_newton_solve_and_update(
        n, matRealPtr, pivRealPtr, scaleRealPtr, arPtr, aiPtr, pivComplexPtr,
        rPtr, y0Ptr, zPtr, solveScratchPtr, outNormsPtr
      );

      let maxDelta = load<f64>(outNormsPtr);
      let maxState = load<f64>(outNormsPtr + 8);
      if (!isFinite(maxDelta)) {
        newtonOk = false;
        break;
      }
      if (maxDelta <= 1e-2 * (atol + rtol * maxState)) {
        newtonOk = true;
        break;
      }
    }

    if (!newtonOk) {
      h = Math.max(minStep, h * 0.25);
      continue;
    }

    let errNorm = radau5_error_estimate(
      n, h, mPtr, zPtr, f0Ptr, y0Ptr, matRealPtr, pivRealPtr, scaleRealPtr,
      atol, rtol, solveScratchPtr
    );

    if (errNorm <= 1.0) {
      let t_next = t_sim + h;

      // Degree-3 Lagrange collocation dense output through (0, 0), (C0, z0), (C1, z1), (1, z2)
      const D0 = C0 * (C0 - C1) * (C0 - 1.0);
      const D1 = C1 * (C1 - C0) * (C1 - 1.0);
      const D2 = (1.0 - C0) * (1.0 - C1);

      while (s < steps) {
        let t_out = startTime + ((s + 1) as f64) * dt;
        if (t_out > t_next + 1e-14) break;
        let theta = h > 1e-15 ? (t_out - t_sim) / h : 1.0;
        if (theta < 0.0) theta = 0.0;
        if (theta > 1.0) theta = 1.0;

        let l0 = (theta * (theta - C1) * (theta - 1.0)) / D0;
        let l1 = (theta * (theta - C0) * (theta - 1.0)) / D1;
        let l2 = (theta * (theta - C0) * (theta - C1)) / D2;

        for (let i: i32 = 0; i < n; i++) {
          let val = y0[i] + l0 * zArr[i] + l1 * zArr[n + i] + l2 * zArr[2 * n + i];
          let sId = stateIds[i];
          if (sId >= 0) env[sId] = val;
        }
        if (timeId >= 0) env[timeId] = t_out;
        sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
        recordTrajRow(traj, trajOutPtr, s + 1, outIds, numOuts, env);
        s++;
      }

      // Advance state (c2 = 1.0 => y_next = y0 + z2)
      for (let i: i32 = 0; i < n; i++) {
        y0[i] = y0[i] + zArr[2 * n + i];
        let sId = stateIds[i];
        if (sId >= 0) env[sId] = y0[i];
      }
      if (timeId >= 0) env[timeId] = t_next;
      sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);

      if (eventCtxPtr != 0) {
        let stopZeno = processStepEvents(
          eventCtxPtr, daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, timeId,
          sysTablePtr, sysScratchPtr, t_sim, t_next
        );
        if (stopZeno) break;
      }

      t_sim = t_next;
      let safeErr = Math.max(errNorm, 1e-4);
      let factor = 0.9 * Math.pow(safeErr, -0.2);
      if (factor > 4.0) factor = 4.0;
      if (factor < 0.2) factor = 0.2;
      h = Math.min(maxStep, Math.max(minStep, h * factor));
    } else {
      for (let i: i32 = 0; i < n; i++) {
        let sId = stateIds[i];
        if (sId >= 0) env[sId] = y0[i];
      }
      if (timeId >= 0) env[timeId] = t_sim;
      let safeErr = Math.max(errNorm, 1e-4);
      let factor = 0.9 * Math.pow(safeErr, -0.25);
      if (factor > 0.5) factor = 0.5;
      if (factor < 0.1) factor = 0.1;
      h = Math.max(minStep, h * factor);
    }
  }

  sim_evalFlatBytecode(daePtr, bytecodePtr, bytecodeLen, litPtr, envPtr, true, sysTablePtr, sysScratchPtr);
  atomicChunkFree(workPtr);
}

/**
 * Fused linear-memory bytecode simulation + STL formula evaluation + trajectory scoring kernel.
 *
 * When `trajOutPtr == 0`, uses an internal WASM scratch buffer (or skips materialization when no
 * temporal/trajectory scoring is needed) so RL rollouts pay zero JS copy overhead.
 *
 * Writes a compact 16-double summary struct to `summaryOutPtr` (if non-zero):
 *   `[0]`: stlRho0
 *   `[1]`: stlMinRho
 *   `[2]`: stlFirstViolationTime (`-1.0` if satisfied)
 *   `[3]`: b2bRmse
 *   `[4]`: b2bNmse
 *   `[5]`: b2bMaxRelErr
 *   `[6]`: b2bMaxAbsErr
 *   `[7]`: b2bDiscrepancies
 *   `[8]`: stepRiseTime
 *   `[9]`: stepSettlingTime
 *   `[10]`: stepPercentOvershoot
 *   `[11]`: stepSteadyStateError
 *   `[12]`: stepPeakValue
 *   `[13]`: passivityGrowthRatio
 *   `[14]`: passivitySatisfied (`1.0` or `0.0`)
 *   `[15]`: numStepsRecorded (`steps + 1`)
 */
export function sim_runBytecodeAndScore(
  daePtr: u32,
  bytecodePtr: usize,
  bytecodeLen: i32,
  litPtr: usize,
  envPtr: usize,
  stateIdsPtr: usize,
  derivIdsPtr: usize,
  numStates: i32,
  outIdsPtr: usize,
  numOuts: i32,
  timeId: i32,
  startTime: f64,
  dt: f64,
  steps: i32,
  solverKind: i32,
  trajOutPtr: usize,
  timeOutPtr: usize,
  scratchPtr: usize,
  atol: f64,
  rtol: f64,
  sysTablePtr: usize = 0,
  eventDescPtr: usize = 0,
  eventDetectorPtr: u32 = 0,
  stlOpsPtr: usize = 0,
  stlOpsLen: i32 = 0,
  stlConstsPtr: usize = 0,
  refTimePtr: usize = 0,
  refTrajPtr: usize = 0,
  refSteps: i32 = 0,
  refOuts: i32 = 0,
  b2bAbsTol: f64 = 1e-4,
  b2bRelTol: f64 = 1e-3,
  stepSigIdx: i32 = -1,
  hasTarget: i32 = 0,
  targetVal: f64 = 0.0,
  settlingBand: f64 = 0.02,
  energySigIdx: i32 = -2,
  maxEnergyGrowthRatio: f64 = 1.05,
  summaryOutPtr: usize = 0
): f64 {
  if (steps < 0) return 0.0;
  let totalRows = steps + 1;
  let needStl = stlOpsPtr != 0 && stlOpsLen > 0;
  let needB2b = refTimePtr != 0 && refTrajPtr != 0 && refSteps > 0 && refOuts > 0;
  let needStep = stepSigIdx >= 0 && stepSigIdx < numOuts;
  let needPassivity = energySigIdx >= -1 && numOuts > 0;
  let needTrajectory = trajOutPtr != 0 || needStl || needB2b || needStep || needPassivity;

  let ownTraj = false;
  let activeTrajPtr = trajOutPtr;
  if (activeTrajPtr == 0 && needTrajectory && numOuts > 0) {
    activeTrajPtr = atomicChunkAlloc(((totalRows as usize) * (numOuts as usize) * 8) as u32) as usize;
    ownTraj = true;
  }

  let ownTime = false;
  let activeTimePtr = timeOutPtr;
  if (activeTimePtr == 0 && (needStl || needB2b || needStep)) {
    activeTimePtr = atomicChunkAlloc(((totalRows as usize) * 8) as u32) as usize;
    ownTime = true;
  }
  if (activeTimePtr != 0) {
    for (let k: i32 = 0; k < totalRows; k++) {
      store<f64>(activeTimePtr + ((k as usize) << 3), startTime + (k as f64) * dt);
    }
  }

  sim_runBytecodeSimulationLoop(
    daePtr,
    bytecodePtr,
    bytecodeLen,
    litPtr,
    envPtr,
    stateIdsPtr,
    derivIdsPtr,
    numStates,
    outIdsPtr,
    numOuts,
    timeId,
    startTime,
    dt,
    steps,
    solverKind,
    activeTrajPtr,
    scratchPtr,
    atol,
    rtol,
    sysTablePtr,
    eventDescPtr,
    eventDetectorPtr
  );

  // Scratch space for metric summary sub-buffers: 4 + 7 + 6 + 5 = 22 doubles = 176 bytes
  let metricBufPtr = atomicChunkAlloc(176) as usize;
  let stlSummaryPtr = metricBufPtr;
  let b2bMetricsPtr = metricBufPtr + 32;
  let stepMetricsPtr = b2bMetricsPtr + 56;
  let passMetricsPtr = stepMetricsPtr + 48;

  let stlRho0: f64 = 0.0;
  let stlMinRho: f64 = 0.0;
  let stlFirstViol: f64 = -1.0;
  if (needStl && activeTrajPtr != 0 && activeTimePtr != 0) {
    stlRho0 = stl_eval_rpn_tree(
      activeTimePtr,
      activeTrajPtr,
      totalRows,
      numOuts,
      stlOpsPtr,
      stlOpsLen,
      stlConstsPtr,
      0,
      0,
      stlSummaryPtr
    );
    stlMinRho = load<f64>(stlSummaryPtr + 8);
    stlFirstViol = load<f64>(stlSummaryPtr + 16);
  }

  let b2bRmse: f64 = 0.0;
  let b2bNmse: f64 = 0.0;
  let b2bMaxRel: f64 = 0.0;
  let b2bMaxAbs: f64 = 0.0;
  let b2bDisc: f64 = 0.0;
  if (needB2b && activeTrajPtr != 0 && activeTimePtr != 0) {
    b2bRmse = sim_scoreB2BMetrics(
      activeTimePtr,
      activeTrajPtr,
      totalRows,
      numOuts,
      refTimePtr,
      refTrajPtr,
      refSteps,
      refOuts,
      0,
      0,
      b2bAbsTol,
      b2bRelTol,
      b2bMetricsPtr
    );
    b2bNmse = load<f64>(b2bMetricsPtr + 8);
    b2bMaxRel = load<f64>(b2bMetricsPtr + 16);
    b2bMaxAbs = load<f64>(b2bMetricsPtr + 24);
    b2bDisc = load<f64>(b2bMetricsPtr + 48);
  }

  let stepRise: f64 = 0.0;
  let stepSettle: f64 = 0.0;
  let stepOvershoot: f64 = 0.0;
  let stepSse: f64 = 0.0;
  let stepPeak: f64 = 0.0;
  if (needStep && activeTrajPtr != 0 && activeTimePtr != 0) {
    stepSettle = sim_scoreStepResponse(
      activeTimePtr,
      activeTrajPtr,
      totalRows,
      numOuts,
      stepSigIdx,
      hasTarget,
      targetVal,
      settlingBand,
      0.1,
      stepMetricsPtr
    );
    stepRise = load<f64>(stepMetricsPtr);
    stepOvershoot = load<f64>(stepMetricsPtr + 16);
    stepSse = load<f64>(stepMetricsPtr + 24);
    stepPeak = load<f64>(stepMetricsPtr + 32);
  }

  let passRatio: f64 = 1.0;
  let passOk: f64 = 1.0;
  if (needPassivity && activeTrajPtr != 0) {
    passRatio = sim_scorePassivity(
      activeTrajPtr,
      totalRows,
      numOuts,
      energySigIdx,
      maxEnergyGrowthRatio,
      passMetricsPtr
    );
    passOk = load<f64>(passMetricsPtr + 32);
  }

  if (summaryOutPtr != 0) {
    store<f64>(summaryOutPtr, stlRho0);
    store<f64>(summaryOutPtr + 8, stlMinRho);
    store<f64>(summaryOutPtr + 16, stlFirstViol);
    store<f64>(summaryOutPtr + 24, b2bRmse);
    store<f64>(summaryOutPtr + 32, b2bNmse);
    store<f64>(summaryOutPtr + 40, b2bMaxRel);
    store<f64>(summaryOutPtr + 48, b2bMaxAbs);
    store<f64>(summaryOutPtr + 56, b2bDisc);
    store<f64>(summaryOutPtr + 64, stepRise);
    store<f64>(summaryOutPtr + 72, stepSettle);
    store<f64>(summaryOutPtr + 80, stepOvershoot);
    store<f64>(summaryOutPtr + 88, stepSse);
    store<f64>(summaryOutPtr + 96, stepPeak);
    store<f64>(summaryOutPtr + 104, passRatio);
    store<f64>(summaryOutPtr + 112, passOk);
    store<f64>(summaryOutPtr + 120, totalRows as f64);
  }

  if (metricBufPtr != 0) atomicChunkFree(metricBufPtr);
  if (ownTraj && activeTrajPtr != 0) atomicChunkFree(activeTrajPtr);
  if (ownTime && activeTimePtr != 0) atomicChunkFree(activeTimePtr);

  if (needStl) return stlRho0;
  if (needB2b) return -b2bRmse;
  if (needStep) return stepSettle;
  return passRatio;
}



