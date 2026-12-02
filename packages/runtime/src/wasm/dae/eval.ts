// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  DaeBuilder,
  ExprKind,
  BinOp,
  UnaryOp,
  BuiltinMathFunc,
} from "./builder";
import { ExprAccessor, EqAccessor } from "./accessors";
import {
  UnmanagedFloat64Array,
  UnmanagedInt32Array,
  UnmanagedUint32Array,
  atomicChunkAlloc,
  atomicChunkFree,
} from "../core/array";
import { solveBlockAlgebraicConstraints } from "../solvers/integrators";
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
export function computeSystemScratchBytes(maxSysN: u32, varCount: u32): u32 {
  let n = maxSysN > 0 ? maxSysN : 1;
  let varBytes = (varCount > 0 ? varCount : 1) * 8;
  let pivSize = (n * 4 + 7) & ~7;
  let newtonBytes = (n * 5 + n * n) * 8 + pivSize + 64;
  return varBytes + newtonBytes;
}

/**
 * Scans bytecode and optional system side table for maximum coupled algebraic block dimension.
 */
export function scanMaxSystemDimension(bytecodePtr: usize, bytecodeLen: i32, sysTablePtr: usize): u32 {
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
export function syncEnvToVarValues(dae: DaeBuilder, envPtr: usize, varValuesPtr: usize): void {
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


export { sim_runBytecodeSimulationLoop } from "./eval_sim_loop";
