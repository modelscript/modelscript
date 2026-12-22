// SPDX-License-Identifier: AGPL-3.0-or-later
// Polyglot Assume/Guarantee Contract Core Types, Port Signatures, Unit/Dimension Tags,
// and Refinement Predicates.
// Stage-0 compatible: flat SoA arena classes, zero generics, strict unsafe blocks.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";

// ─── Source Language Tags ────────────────────────────────────────────────────

export const AG_LANG_MODELSCRIPT: i32 = 0;
export const AG_LANG_C23: i32 = 1;
export const AG_LANG_FORTRAN: i32 = 2;
export const AG_LANG_MODELICA: i32 = 3;
export const AG_LANG_SYSMLV2: i32 = 4;
export const AG_LANG_HDL: i32 = 5;
export const AG_LANG_AMPL: i32 = 6;
export const AG_LANG_PSCAD: i32 = 7;
export const AG_LANG_PSSE: i32 = 8;
export const AG_LANG_OTHER: i32 = 9;

// ─── Proof Status & Rigor ────────────────────────────────────────────────────

export const AG_STATUS_UNCHECKED: i32 = 0;
export const AG_STATUS_CERTIFIED_SAFE: i32 = 1;
export const AG_STATUS_FALSIFIED: i32 = 2;
export const AG_STATUS_UNKNOWN: i32 = 3;

export const AG_RIGOR_RIGOROUS: i32 = 0;
export const AG_RIGOR_FLOAT_SOUND: i32 = 1;
export const AG_RIGOR_HEURISTIC: i32 = 2;

// ─── Port Directions & Primitive Types ───────────────────────────────────────

export const AG_PORT_IN: i32 = 0;
export const AG_PORT_OUT: i32 = 1;
export const AG_PORT_INOUT: i32 = 2;

export const AG_TY_UNKNOWN: i32 = 0;
export const AG_TY_BOOL: i32 = 1;
export const AG_TY_I32: i32 = 2;
export const AG_TY_I64: i32 = 3;
export const AG_TY_F32: i32 = 4;
export const AG_TY_F64: i32 = 5;
export const AG_TY_PTR: i32 = 6;
export const AG_TY_SIGNAL: i32 = 7;
export const AG_TY_STRUCT: i32 = 8;

// ─── Predicate Operators ─────────────────────────────────────────────────────

export const AG_PRED_LE: i32 = 0;
export const AG_PRED_LT: i32 = 1;
export const AG_PRED_GE: i32 = 2;
export const AG_PRED_GT: i32 = 3;
export const AG_PRED_EQ: i32 = 4;
export const AG_PRED_RANGE: i32 = 5;
export const AG_PRED_REL_DIFF_LE: i32 = 6; // portA - portB <= rhs
export const AG_PRED_REL_DIFF_GE: i32 = 7; // portA - portB >= rhs

// ─── FNV-1a 64-bit Hashing Helpers ───────────────────────────────────────────

export function auditFnv1aBytes(p: usize, len: i32, seed: u64): u64 {
  let h: u64 = seed;
  if (p == 0 || len <= 0) return h;
  let prime: u64 = 1099511628211 as u64;
  unsafe {
    let bp = p as u8*;
    for (let i: i32 = 0; i < len; i += 1) {
      h = (h ^ (bp[i] as u64)) * prime;
    }
  }
  return h;
}

export function auditFnv1aMixU64(h: u64, val: u64): u64 {
  let prime: u64 = 1099511628211 as u64;
  return (h ^ val) * prime;
}

export function auditFnv1aMixI32(h: u64, val: i32): u64 {
  return auditFnv1aMixU64(h, (val as i64) as u64);
}

export function auditFnv1aMixF64(h: u64, val: f64): u64 {
  let scaled: i64 = (val * 1000000.0) as i64;
  return auditFnv1aMixU64(h, scaled as u64);
}

export function auditFnv1aStr(h: u64, s: String): u64 {
  let sLen = s.len as i32;
  if (sLen <= 0) return auditFnv1aMixI32(h, 0);
  let next = auditFnv1aMixI32(h, sLen);
  return auditFnv1aBytes(s.data as usize, sLen, next);
}

export function auditFnv1aInit(): u64 {
  return 14695981039346656037 as u64;
}

export function auditAbsF64(x: f64): f64 {
  if (x < 0.0) return -x;
  return x;
}

export function auditIsFinite(x: f64): bool {
  return x == x && x <= 1.7976931348623157e308 && x >= -1.7976931348623157e308;
}

export function auditStrEq(a: String, b: String): bool {
  let aLen = a.len if a.len > 0 else 0;
  let bLen = b.len if b.len > 0 else 0;
  return bytesSliceEqual(a.data as usize, aLen as usize, b.data as usize, bLen as usize);
}

// ─── SI Unit / Dimension Tag ─────────────────────────────────────────────────

export class DimTag {
  m: i32;
  kg: i32;
  s: i32;
  a: i32;
  k: i32;
  mol: i32;
  cd: i32;
  hasUnit: bool;

  constructor(
    m: i32,
    kg: i32,
    s: i32,
    a: i32,
    k: i32,
    mol: i32,
    cd: i32,
    hasUnit: bool
  ) {
    this.m = m;
    this.kg = kg;
    this.s = s;
    this.a = a;
    this.k = k;
    this.mol = mol;
    this.cd = cd;
    this.hasUnit = hasUnit;
  }

  equals(other: DimTag): bool {
    if (!this.hasUnit && !other.hasUnit) return true;
    if (this.hasUnit != other.hasUnit) return false;
    return (
      this.m == other.m &&
      this.kg == other.kg &&
      this.s == other.s &&
      this.a == other.a &&
      this.k == other.k &&
      this.mol == other.mol &&
      this.cd == other.cd
    );
  }

  isDimensionless(): bool {
    return (
      this.m == 0 &&
      this.kg == 0 &&
      this.s == 0 &&
      this.a == 0 &&
      this.k == 0 &&
      this.mol == 0 &&
      this.cd == 0
    );
  }

  mixHash(hIn: u64): u64 {
    let h = auditFnv1aMixI32(hIn, 1 if this.hasUnit else 0);
    h = auditFnv1aMixI32(h, this.m);
    h = auditFnv1aMixI32(h, this.kg);
    h = auditFnv1aMixI32(h, this.s);
    h = auditFnv1aMixI32(h, this.a);
    h = auditFnv1aMixI32(h, this.k);
    h = auditFnv1aMixI32(h, this.mol);
    h = auditFnv1aMixI32(h, this.cd);
    return h;
  }
}

export function dimTagNone(): DimTag {
  return new DimTag(0, 0, 0, 0, 0, 0, 0, false);
}

export function dimTagDimensionless(): DimTag {
  return new DimTag(0, 0, 0, 0, 0, 0, 0, true);
}

export function dimTagSi(
  m: i32,
  kg: i32,
  s: i32,
  a: i32,
  k: i32,
  mol: i32,
  cd: i32
): DimTag {
  return new DimTag(m, kg, s, a, k, mol, cd, true);
}

export function dimTagMul(lhs: DimTag, rhs: DimTag): DimTag {
  if (!lhs.hasUnit && !rhs.hasUnit) return dimTagNone();
  return new DimTag(
    lhs.m + rhs.m,
    lhs.kg + rhs.kg,
    lhs.s + rhs.s,
    lhs.a + rhs.a,
    lhs.k + rhs.k,
    lhs.mol + rhs.mol,
    lhs.cd + rhs.cd,
    true
  );
}

export function dimTagDiv(lhs: DimTag, rhs: DimTag): DimTag {
  if (!lhs.hasUnit && !rhs.hasUnit) return dimTagNone();
  return new DimTag(
    lhs.m - rhs.m,
    lhs.kg - rhs.kg,
    lhs.s - rhs.s,
    lhs.a - rhs.a,
    lhs.k - rhs.k,
    lhs.mol - rhs.mol,
    lhs.cd - rhs.cd,
    true
  );
}

// ─── Port Signature Record ───────────────────────────────────────────────────

export class PortSignature {
  portId: i32;
  name: String;
  dir: i32;
  typeKind: i32;
  dim: DimTag;
  nullable: bool;
  arrayLen: i32; // -1 scalar / unspecified, >= 0 fixed length
  maxFloatErr: f64;
  indexBase: i32; // -1 unspecified, 0 (C/MS/HDL), 1 (Fortran/Modelica)

  constructor(
    portId: i32,
    name: String,
    dir: i32,
    typeKind: i32,
    dim: DimTag,
    nullable: bool,
    arrayLen: i32,
    maxFloatErr: f64,
    indexBase: i32
  ) {
    this.portId = portId;
    this.name = name;
    this.dir = dir;
    this.typeKind = typeKind;
    this.dim = dim;
    this.nullable = nullable;
    this.arrayLen = arrayLen;
    this.maxFloatErr = maxFloatErr;
    this.indexBase = indexBase;
  }
}

// ─── Refinement Predicate Record ─────────────────────────────────────────────

export class RefinementPred {
  isAssume: bool;
  op: i32;
  portA: i32;
  portB: i32; // used for AG_PRED_REL_DIFF_*
  lo: f64;
  hi: f64;
  strictLo: bool;
  strictHi: bool;

  constructor(
    isAssume: bool,
    op: i32,
    portA: i32,
    portB: i32,
    lo: f64,
    hi: f64,
    strictLo: bool,
    strictHi: bool
  ) {
    this.isAssume = isAssume;
    this.op = op;
    this.portA = portA;
    this.portB = portB;
    this.lo = lo;
    this.hi = hi;
    this.strictLo = strictLo;
    this.strictHi = strictHi;
  }
}

// ─── Assume/Guarantee Contract ───────────────────────────────────────────────

export class AgContract {
  contractId: i32;
  name: String;
  lang: i32;
  rigor: i32;
  indexBase: i32; // 0 for C/MS/HDL, 1 for Fortran/Modelica, -1 unspecified
  isCertified: bool;
  digest: u64;

  // Flat arena-backed object pointer arrays (Stage-0 safe, zero generics)
  portCount: i32;
  portCap: i32;
  portPtrs: usize*;

  predCount: i32;
  predCap: i32;
  predPtrs: usize*;

  constructor(contractId: i32, name: String, lang: i32) {
    this.contractId = contractId;
    this.name = name;
    this.lang = lang;
    this.rigor = AG_RIGOR_RIGOROUS;
    this.indexBase = -1;
    this.isCertified = true;
    this.digest = 0 as u64;

    this.portCount = 0;
    this.portCap = 16;
    this.predCount = 0;
    this.predCap = 32;
    unsafe {
      this.portPtrs = alloc(16 * 8) as usize*;
      this.predPtrs = alloc(32 * 8) as usize*;
    }
  }

  setIndexBase(base: i32): void {
    this.indexBase = base;
  }

  setRigor(r: i32): void {
    this.rigor = r;
  }

  ensurePortCap(): void {
    if (this.portCount < this.portCap) return;
    let nc = this.portCap * 2;
    unsafe {
      let np = alloc((nc as usize) * 8) as usize*;
      for (let i: i32 = 0; i < this.portCount; i += 1) {
        np[i] = this.portPtrs[i];
      }
      this.portPtrs = np;
    }
    this.portCap = nc;
  }

  ensurePredCap(): void {
    if (this.predCount < this.predCap) return;
    let nc = this.predCap * 2;
    unsafe {
      let np = alloc((nc as usize) * 8) as usize*;
      for (let i: i32 = 0; i < this.predCount; i += 1) {
        np[i] = this.predPtrs[i];
      }
      this.predPtrs = np;
    }
    this.predCap = nc;
  }

  addPort(
    name: String,
    dir: i32,
    typeKind: i32,
    dim: DimTag,
    nullable: bool,
    arrayLen: i32
  ): i32 {
    return this.addPortExt(name, dir, typeKind, dim, nullable, arrayLen, 0.0, this.indexBase);
  }

  addPortExt(
    name: String,
    dir: i32,
    typeKind: i32,
    dim: DimTag,
    nullable: bool,
    arrayLen: i32,
    maxFloatErr: f64,
    indexBase: i32
  ): i32 {
    this.ensurePortCap();
    let pid = this.portCount;
    let sig = new PortSignature(
      pid,
      name,
      dir,
      typeKind,
      dim,
      nullable,
      arrayLen,
      maxFloatErr,
      indexBase
    );
    unsafe {
      this.portPtrs[pid] = sig as usize;
    }
    this.portCount = pid + 1;
    return pid;
  }

  getPort(idx: i32): PortSignature {
    unsafe {
      return this.portPtrs[idx] as PortSignature;
    }
  }

  findPortByName(name: String): i32 {
    for (let i: i32 = 0; i < this.portCount; i += 1) {
      let p = this.getPort(i);
      if (auditStrEq(p.name, name)) return i;
    }
    return -1;
  }

  addAssumeRange(portId: i32, lo: f64, hi: f64): i32 {
    return this.addPredRaw(true, AG_PRED_RANGE, portId, -1, lo, hi, false, false);
  }

  addGuaranteeRange(portId: i32, lo: f64, hi: f64): i32 {
    return this.addPredRaw(false, AG_PRED_RANGE, portId, -1, lo, hi, false, false);
  }

  addAssumeBound(portId: i32, op: i32, rhs: f64): i32 {
    return this.addPredRaw(true, op, portId, -1, rhs, rhs, op == AG_PRED_GT, op == AG_PRED_LT);
  }

  addGuaranteeBound(portId: i32, op: i32, rhs: f64): i32 {
    return this.addPredRaw(false, op, portId, -1, rhs, rhs, op == AG_PRED_GT, op == AG_PRED_LT);
  }

  addAssumeRelDiff(portA: i32, portB: i32, op: i32, rhs: f64): i32 {
    return this.addPredRaw(true, op, portA, portB, rhs, rhs, false, false);
  }

  addGuaranteeRelDiff(portA: i32, portB: i32, op: i32, rhs: f64): i32 {
    return this.addPredRaw(false, op, portA, portB, rhs, rhs, false, false);
  }

  addPredRaw(
    isAssume: bool,
    op: i32,
    portA: i32,
    portB: i32,
    lo: f64,
    hi: f64,
    strictLo: bool,
    strictHi: bool
  ): i32 {
    this.ensurePredCap();
    let idx = this.predCount;
    let pred = new RefinementPred(isAssume, op, portA, portB, lo, hi, strictLo, strictHi);
    unsafe {
      this.predPtrs[idx] = pred as usize;
    }
    this.predCount = idx + 1;
    return idx;
  }

  getPred(idx: i32): RefinementPred {
    unsafe {
      return this.predPtrs[idx] as RefinementPred;
    }
  }

  // Extract effective interval [lo, hi] for a port under assumes (isAssume=true) or guarantees (isAssume=false).
  // Returns false if no bounds were declared on this port.
  getEffectiveInterval(
    portId: i32,
    isAssume: bool,
    outLo: f64*,
    outHi: f64*,
    outStrictLo: i32*,
    outStrictHi: i32*
  ): bool {
    let lo: f64 = -1.0e308;
    let hi: f64 = 1.0e308;
    let sLo: i32 = 0;
    let sHi: i32 = 0;
    let found = false;
    for (let i: i32 = 0; i < this.predCount; i += 1) {
      let pr = this.getPred(i);
      if (pr.isAssume != isAssume || pr.portA != portId || pr.portB >= 0) continue;
      if (pr.op == AG_PRED_RANGE) {
        found = true;
        if (pr.lo > lo) { lo = pr.lo; sLo = 0; }
        if (pr.hi < hi) { hi = pr.hi; sHi = 0; }
      } else if (pr.op == AG_PRED_GE) {
        found = true;
        if (pr.lo > lo) { lo = pr.lo; sLo = 0; }
      } else if (pr.op == AG_PRED_GT) {
        found = true;
        if (pr.lo > lo || (pr.lo == lo && sLo == 0)) { lo = pr.lo; sLo = 1; }
      } else if (pr.op == AG_PRED_LE) {
        found = true;
        if (pr.hi < hi) { hi = pr.hi; sHi = 0; }
      } else if (pr.op == AG_PRED_LT) {
        found = true;
        if (pr.hi < hi || (pr.hi == hi && sHi == 0)) { hi = pr.hi; sHi = 1; }
      } else if (pr.op == AG_PRED_EQ) {
        found = true;
        if (pr.lo > lo) { lo = pr.lo; sLo = 0; }
        if (pr.hi < hi) { hi = pr.hi; sHi = 0; }
      }
    }
    unsafe {
      outLo[0] = lo;
      outHi[0] = hi;
      outStrictLo[0] = sLo;
      outStrictHi[0] = sHi;
    }
    return found;
  }

  computeDigest(): u64 {
    let h = auditFnv1aInit();
    h = auditFnv1aStr(h, this.name);
    h = auditFnv1aMixI32(h, this.lang);
    h = auditFnv1aMixI32(h, this.rigor);
    h = auditFnv1aMixI32(h, this.indexBase);
    h = auditFnv1aMixI32(h, this.portCount);
    for (let i: i32 = 0; i < this.portCount; i += 1) {
      let p = this.getPort(i);
      h = auditFnv1aStr(h, p.name);
      h = auditFnv1aMixI32(h, p.dir);
      h = auditFnv1aMixI32(h, p.typeKind);
      h = p.dim.mixHash(h);
      h = auditFnv1aMixI32(h, 1 if p.nullable else 0);
      h = auditFnv1aMixI32(h, p.arrayLen);
      h = auditFnv1aMixF64(h, p.maxFloatErr);
    }
    h = auditFnv1aMixI32(h, this.predCount);
    for (let i: i32 = 0; i < this.predCount; i += 1) {
      let pr = this.getPred(i);
      h = auditFnv1aMixI32(h, 1 if pr.isAssume else 0);
      h = auditFnv1aMixI32(h, pr.op);
      h = auditFnv1aMixI32(h, pr.portA);
      h = auditFnv1aMixI32(h, pr.portB);
      h = auditFnv1aMixF64(h, pr.lo);
      h = auditFnv1aMixF64(h, pr.hi);
    }
    this.digest = h;
    return h;
  }
}
