// SPDX-License-Identifier: AGPL-3.0-or-later
// Real Alive2-Style Translation Validation on Canonical SoA MIR (`mir-verify-opt.ms`).
// Snapshots each function's canonical SHA-256 hash and extracted pure linear return
// polynomial BEFORE `optimizeMir`, then validates post-opt equivalence via:
//   1. Exact canonical SHA-256 hash equality -> MIR_VAL_PROVED
//   2. Bidirectional `LraTableau` refutation of `before < after` and `before > after` -> MIR_VAL_PROVED
//   3. Non-linear / unsupported / multi-block / effectful functions -> MIR_VAL_UNVALIDATED
//      (NEVER falsely reported as proved!)
//   4. Disproved linear equivalence -> MIR_VAL_MISMATCH
import { alloc } from "@modelscript/std/mem/arena";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { MirFunc, MirModule } from "../../ir/mir";
import { computeFuncCanonicalHash } from "../../ir/mir-builder";
import {
  MIR_OP_ADD,
  MIR_OP_CONST_INT,
  MIR_OP_COPY,
  MIR_OP_MUL,
  MIR_OP_NEG,
  MIR_OP_NOP,
  MIR_OP_STACK_LOAD,
  MIR_OP_STACK_SLOT,
  MIR_OP_STACK_STORE,
  MIR_OP_SUB,
  TERM_RET,
} from "../../ir/mir-types";
import { LRA_MAX_USER_VARS, LRA_OP_GT, LRA_OP_LT, LRA_UNSAT, LraTableau } from "../../verify/lra";

export const MIR_VAL_PROVED: i32 = 1;
export const MIR_VAL_UNVALIDATED: i32 = 0;
export const MIR_VAL_MISMATCH: i32 = -1;

class LinearPoly {
  valid: bool;
  paramCount: i32;
  coeffs: f64*;
  constTerm: f64;

  constructor(valid: bool, paramCount: i32, coeffs: f64*, constTerm: f64) {
    this.valid = valid;
    this.paramCount = paramCount;
    this.coeffs = coeffs;
    this.constTerm = constTerm;
  }
}

function makeZeroPoly(paramCount: i32): LinearPoly {
  let cs = alloc((paramCount as usize if paramCount > 0 else 1) * 8) as f64*;
  for (let i = 0; i < paramCount; i += 1) cs[i] = 0.0;
  return new LinearPoly(true, paramCount, cs, 0.0);
}

function makeInvalidPoly(): LinearPoly {
  return new LinearPoly(false, 0, 0 as f64*, 0.0);
}

function isConstPoly(p: LinearPoly): bool {
  for (let i = 0; i < p.paramCount; i += 1) {
    let c = p.coeffs[i];
    if (c < -1.0e-12 || c > 1.0e-12) return false;
  }
  return true;
}

function extractLinearVal(
  fn: MirFunc,
  valId: i32,
  defInst: i32*,
  slotStoreCount: i32*,
  slotStoreVal: i32*,
  depth: i32
): LinearPoly {
  if (valId < 0 || valId >= fn.valCount || depth > 32) return makeInvalidPoly();
  let pCount = fn.paramCount;
  if (pCount > LRA_MAX_USER_VARS) return makeInvalidPoly();

  // Function parameter?
  if (valId >= fn.paramValStart && valId < fn.paramValStart + pCount) {
    let pi = valId - fn.paramValStart;
    let p = makeZeroPoly(pCount);
    p.coeffs[pi] = 1.0;
    return p;
  }

  let ii = defInst[valId];
  if (ii < 0) return makeInvalidPoly();
  let op = fn.instOp[ii] as i32;
  let ac = fn.instArgCount[ii] as i32;
  let as0 = fn.instArgStart[ii];

  if (op == MIR_OP_CONST_INT) {
    let p = makeZeroPoly(pCount);
    p.constTerm = fn.instImm64[ii] as f64;
    return p;
  }
  if (op == MIR_OP_COPY && ac >= 1) {
    return extractLinearVal(fn, fn.argPool[as0], defInst, slotStoreCount, slotStoreVal, depth + 1);
  }
  if (op == MIR_OP_STACK_LOAD && ac >= 1) {
    let slotV = fn.argPool[as0];
    if (slotV >= 0 && slotV < fn.valCount && slotStoreCount[slotV] == 1) {
      return extractLinearVal(fn, slotStoreVal[slotV], defInst, slotStoreCount, slotStoreVal, depth + 1);
    }
    return makeInvalidPoly();
  }
  if (op == MIR_OP_NEG && ac >= 1) {
    let a = extractLinearVal(fn, fn.argPool[as0], defInst, slotStoreCount, slotStoreVal, depth + 1);
    if (!a.valid) return a;
    for (let i = 0; i < pCount; i += 1) a.coeffs[i] = -a.coeffs[i];
    a.constTerm = -a.constTerm;
    return a;
  }
  if ((op == MIR_OP_ADD || op == MIR_OP_SUB) && ac >= 2) {
    let a = extractLinearVal(fn, fn.argPool[as0], defInst, slotStoreCount, slotStoreVal, depth + 1);
    let b = extractLinearVal(fn, fn.argPool[as0 + 1], defInst, slotStoreCount, slotStoreVal, depth + 1);
    if (!a.valid || !b.valid) return makeInvalidPoly();
    let sgn: f64 = 1.0 if op == MIR_OP_ADD else -1.0;
    for (let i = 0; i < pCount; i += 1) a.coeffs[i] = a.coeffs[i] + sgn * b.coeffs[i];
    a.constTerm = a.constTerm + sgn * b.constTerm;
    return a;
  }
  if (op == MIR_OP_MUL && ac >= 2) {
    let a = extractLinearVal(fn, fn.argPool[as0], defInst, slotStoreCount, slotStoreVal, depth + 1);
    let b = extractLinearVal(fn, fn.argPool[as0 + 1], defInst, slotStoreCount, slotStoreVal, depth + 1);
    if (!a.valid || !b.valid) return makeInvalidPoly();
    if (isConstPoly(a)) {
      let k = a.constTerm;
      for (let i = 0; i < pCount; i += 1) b.coeffs[i] = b.coeffs[i] * k;
      b.constTerm = b.constTerm * k;
      return b;
    }
    if (isConstPoly(b)) {
      let k = b.constTerm;
      for (let i = 0; i < pCount; i += 1) a.coeffs[i] = a.coeffs[i] * k;
      a.constTerm = a.constTerm * k;
      return a;
    }
    return makeInvalidPoly();
  }
  return makeInvalidPoly();
}

function extractLinearReturn(fn: MirFunc): LinearPoly {
  if (fn.blkCount != 1 || fn.blkTermOp[0] != TERM_RET) return makeInvalidPoly();
  let rv = fn.blkRetVal[0];
  if (rv < 0 || rv >= fn.valCount) return makeInvalidPoly();
  if (fn.paramCount > LRA_MAX_USER_VARS) return makeInvalidPoly();

  let vc = fn.valCount;
  let defInst = alloc(((vc + 1) as usize) * 4) as i32*;
  let slotStoreCount = alloc(((vc + 1) as usize) * 4) as i32*;
  let slotStoreVal = alloc(((vc + 1) as usize) * 4) as i32*;
  for (let v = 0; v <= vc; v += 1) {
    defInst[v] = -1;
    slotStoreCount[v] = 0;
    slotStoreVal[v] = -1;
  }

  let ii = fn.blkFirstInst[0];
  while (ii >= 0) {
    let op = fn.instOp[ii] as i32;
    let dst = fn.instDstVal[ii];
    if (dst >= 0 && dst < vc) defInst[dst] = ii;
    if (op == MIR_OP_STACK_STORE && (fn.instArgCount[ii] as i32) >= 2) {
      let as0 = fn.instArgStart[ii];
      let slotV = fn.argPool[as0];
      let valV = fn.argPool[as0 + 1];
      if (slotV >= 0 && slotV < vc) {
        slotStoreCount[slotV] = slotStoreCount[slotV] + 1;
        slotStoreVal[slotV] = valV;
      }
    } else if (
      op != MIR_OP_NOP && op != MIR_OP_STACK_SLOT && op != MIR_OP_STACK_LOAD &&
      op != MIR_OP_CONST_INT && op != MIR_OP_COPY &&
      op != MIR_OP_ADD && op != MIR_OP_SUB && op != MIR_OP_MUL && op != MIR_OP_NEG
    ) {
      return makeInvalidPoly();
    }
    ii = fn.instNext[ii];
  }
  return extractLinearVal(fn, rv, defInst, slotStoreCount, slotStoreVal, 0);
}

function proveLinearPolyEquiv(before: LinearPoly, after: LinearPoly): i32 {
  if (!before.valid || !after.valid || before.paramCount != after.paramCount) {
    return MIR_VAL_UNVALIDATED;
  }
  let np = before.paramCount;
  if (np == 0) {
    let diff = before.constTerm - after.constTerm;
    if (diff < 0.0) diff = -diff;
    return MIR_VAL_PROVED if diff < 1.0e-12 else MIR_VAL_MISMATCH;
  }
  let diffC = alloc((np as usize) * 8) as f64*;
  let allZero = true;
  for (let i = 0; i < np; i += 1) {
    let d = before.coeffs[i] - after.coeffs[i];
    diffC[i] = d;
    if (d < -1.0e-12 || d > 1.0e-12) allZero = false;
  }
  let diffConst = before.constTerm - after.constTerm;
  if (allZero) {
    let absConst = diffConst if diffConst >= 0.0 else -diffConst;
    return MIR_VAL_PROVED if absConst < 1.0e-12 else MIR_VAL_MISMATCH;
  }

  let ops: i32 = 0;
  while (ops < 2) {
    let tab = new LraTableau();
    for (let i = 0; i < np; i += 1) {
      let nm = new ByteBuffer(8);
      nm.writeByte('p' as u8);
      nm.writeDecimalI32(i);
      tab.internVar(nm.toView());
    }
    let op = LRA_OP_LT if ops == 0 else LRA_OP_GT;
    if (!tab.addConstraint(diffC, np, op, -diffConst)) {
      if (tab.verifyUnsatCert()) {
        ops += 1;
        continue;
      }
      return MIR_VAL_UNVALIDATED;
    }
    if (tab.check(64) != LRA_UNSAT) return MIR_VAL_MISMATCH;
    ops += 1;
  }
  return MIR_VAL_PROVED;
}

function hashEqual64(a: u8*, b: u8*): bool {
  for (let i = 0; i < 64; i += 1) {
    if (a[i] != b[i]) return false;
  }
  return true;
}

export class MirOptSnapshot {
  fnCount: i32;
  hashes: u8*;
  polyValid: u8*;
  polyParamCount: i32*;
  polyCoeffs: usize*;
  polyConst: f64*;
  provedCount: i32;
  unvalidatedCount: i32;
  mismatchCount: i32;

  constructor(fnCount: i32) {
    this.fnCount = fnCount;
    let sz = fnCount if fnCount > 0 else 1;
    this.hashes = alloc((sz as usize) * 64) as u8*;
    this.polyValid = alloc(sz as usize) as u8*;
    this.polyParamCount = alloc((sz as usize) * 4) as i32*;
    this.polyCoeffs = alloc((sz as usize) * 8) as usize*;
    this.polyConst = alloc((sz as usize) * 8) as f64*;
    this.provedCount = 0;
    this.unvalidatedCount = 0;
    this.mismatchCount = 0;
  }
}

export function snapshotMirBeforeOpt(mod: MirModule): MirOptSnapshot {
  let n = mod.fnCount;
  let snap = new MirOptSnapshot(n);
  for (let i = 0; i < n; i += 1) {
    let fn = mod.getFunc(i);
    if (fn.blkCount <= 0) {
      snap.polyValid[i] = 0 as u8;
      continue;
    }
    let hex = computeFuncCanonicalHash(mod, fn);
    let hOff = i * 64;
    for (let k = 0; k < 64; k += 1) {
      snap.hashes[hOff + k] = hex.data[k] if k < hex.len else (0 as u8);
    }
    let p = extractLinearReturn(fn);
    if (p.valid) {
      snap.polyValid[i] = 1 as u8;
      snap.polyParamCount[i] = p.paramCount;
      snap.polyCoeffs[i] = p.coeffs as usize;
      snap.polyConst[i] = p.constTerm;
    } else {
      snap.polyValid[i] = 0 as u8;
      snap.polyParamCount[i] = 0;
      snap.polyCoeffs[i] = 0;
      snap.polyConst[i] = 0.0;
    }
  }
  return snap;
}

export function verifyMirAfterOpt(mod: MirModule, snap: MirOptSnapshot, errOut: ByteBuffer?): i32 {
  snap.provedCount = 0;
  snap.unvalidatedCount = 0;
  snap.mismatchCount = 0;
  let n = mod.fnCount if mod.fnCount < snap.fnCount else snap.fnCount;
  for (let i = 0; i < n; i += 1) {
    let fn = mod.getFunc(i);
    if (fn.blkCount <= 0) continue;
    let hex = computeFuncCanonicalHash(mod, fn);
    if (hex.len == 64 && hashEqual64(snap.hashes + i * 64, hex.data)) {
      snap.provedCount += 1;
      continue;
    }
    let bp = new LinearPoly(
      snap.polyValid[i] != (0 as u8),
      snap.polyParamCount[i],
      snap.polyCoeffs[i] as f64*,
      snap.polyConst[i]
    );
    let ap = extractLinearReturn(fn);
    let res = proveLinearPolyEquiv(bp, ap);
    if (res == MIR_VAL_PROVED) {
      snap.provedCount += 1;
    } else if (res == MIR_VAL_MISMATCH) {
      snap.mismatchCount += 1;
      if (errOut != null) {
        let eo = errOut;
        eo.writeString("[mir-verify-opt] semantics changed in fn @" as u8*);
        eo.writeBytes(fn.namePtr as u8*, fn.nameLen);
        eo.writeByte(10);
      }
    } else {
      snap.unvalidatedCount += 1;
    }
  }
  return snap.mismatchCount;
}
