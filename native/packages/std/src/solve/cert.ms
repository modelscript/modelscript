// SPDX-License-Identifier: AGPL-3.0-or-later
// Auditable Verification & Solver Proof Certificates with Strict Rigor Enforcement
// (`@modelscript/std/solve/cert`).
// Reuses `IntervalF64` from `@modelscript/std/math/reach` and `ByteBuffer` / `OutputStream`.

import { alloc, arenaMark, arenaReset } from "../mem/arena";
import { abs, isFinite, isNaN } from "../core/math";
import { Error } from "../core/error";
import { OutputStream } from "../io/stream";
import { IntervalF64 } from "../math/reach";
import { ByteBuffer } from "../text/byte-buffer";
import { String } from "../text/string";

export enum RigorLevel {
  ExactRational = 0,
  OutwardF64 = 1,
  FloatingPoint = 2,
  Heuristic = 3,
}

export enum ClaimKind {
  Enclosure = 0,
  Residual = 1,
  Invariant = 2,
  NonNegativity = 3,
}

export enum CertStatus {
  Pending = 0,
  Proven = 1,
  Violated = 2,
  Unknown = 3,
}

export struct CertClaim {
  id: i32;
  kind: ClaimKind;
  status: CertStatus;
  rigor: RigorLevel;
  lo: f64;
  hi: f64;
  observed: f64;
  residual: f64;
  tol: f64;
  passed: bool;
}

export function isRigorFormal(rigor: RigorLevel): bool {
  return rigor == RigorLevel.ExactRational || rigor == RigorLevel.OutwardF64;
}

function writeF64Json(buf: ByteBuffer, val: f64): void {
  if (isNaN(val) || !isFinite(val)) {
    let sNull: String = "null";
    buf.writeView(sNull);
    return;
  }
  if (val == 0.0) {
    buf.writeByte(48);
    return;
  }
  let v: f64 = val;
  if (v < 0.0) {
    buf.writeByte(45);
    v = -v;
  }
  let exp10: i32 = 0;
  let useExp: bool = v >= 1.0e15 || v < 1.0e-4;
  if (useExp) {
    while (v >= 10.0) {
      v = v / 10.0;
      exp10 += 1;
    }
    while (v < 1.0) {
      v = v * 10.0;
      exp10 -= 1;
    }
  }
  let intPart: i64 = v as i64;
  let frac: f64 = v - (intPart as f64);
  buf.writeDecimalI64(intPart);

  // Pack up to 12 decimal digits (4 bits each) in one i64 to avoid allocation.
  let packed: i64 = 0 as i64;
  let lastNonZero: i32 = -1;
  for (let i: i32 = 0; i < 12; i += 1) {
    frac = frac * 10.0;
    let d: i32 = frac as i32;
    if (d < 0) d = 0;
    if (d > 9) d = 9;
    frac = frac - (d as f64);
    packed = packed | ((d as i64) << ((i * 4) as i64));
    if (d != 0) lastNonZero = i;
  }
  if (lastNonZero >= 0) {
    buf.writeByte(46); // '.'
    for (let i: i32 = 0; i <= lastNonZero; i += 1) {
      let d: i32 = ((packed >> ((i * 4) as i64)) & (15 as i64)) as i32;
      buf.writeByte(48 + d);
    }
  }
  if (useExp) {
    buf.writeByte(101); // 'e'
    if (exp10 >= 0) buf.writeByte(43); // '+'
    buf.writeDecimalI32(exp10);
  }
}

function certStatusName(status: CertStatus): String {
  if (status == CertStatus.Pending) { let s: String = "pending"; return s; }
  if (status == CertStatus.Proven) { let s: String = "proven"; return s; }
  if (status == CertStatus.Violated) { let s: String = "violated"; return s; }
  let s: String = "unknown";
  return s;
}

function rigorLevelName(rigor: RigorLevel): String {
  if (rigor == RigorLevel.ExactRational) { let s: String = "exact-rational"; return s; }
  if (rigor == RigorLevel.OutwardF64) { let s: String = "outward-f64"; return s; }
  if (rigor == RigorLevel.FloatingPoint) { let s: String = "floating-point"; return s; }
  let s: String = "heuristic";
  return s;
}

function claimKindName(kind: ClaimKind): String {
  if (kind == ClaimKind.Enclosure) { let s: String = "enclosure"; return s; }
  if (kind == ClaimKind.Residual) { let s: String = "residual"; return s; }
  if (kind == ClaimKind.Invariant) { let s: String = "invariant"; return s; }
  let s: String = "non-negativity";
  return s;
}

// SoA proof certificate storing all claim fields in contiguous typed arrays.
export class ProofCertificate {
  count: i32;
  cap: i32;
  status: CertStatus;
  rigor: RigorLevel;
  isCertifiedSafe: bool;
  ids: i32*;
  kinds: i32*;
  statuses: i32*;
  rigors: i32*;
  los: f64*;
  his: f64*;
  observeds: f64*;
  residuals: f64*;
  tols: f64*;
  passeds: u8*;

  constructor(rigor: RigorLevel, initCap: i32) {
    let cap: i32 = initCap if initCap > 8 else 16;
    this.count = 0;
    this.cap = cap;
    this.status = CertStatus.Pending;
    this.rigor = rigor;
    this.isCertifiedSafe = false;
    unsafe {
      this.ids = alloc((cap as usize) * 4usize) as i32*;
      this.kinds = alloc((cap as usize) * 4usize) as i32*;
      this.statuses = alloc((cap as usize) * 4usize) as i32*;
      this.rigors = alloc((cap as usize) * 4usize) as i32*;
      this.los = alloc((cap as usize) * 8usize) as f64*;
      this.his = alloc((cap as usize) * 8usize) as f64*;
      this.observeds = alloc((cap as usize) * 8usize) as f64*;
      this.residuals = alloc((cap as usize) * 8usize) as f64*;
      this.tols = alloc((cap as usize) * 8usize) as f64*;
      this.passeds = alloc(cap as usize) as u8*;
    }
  }

  static create(rigor: RigorLevel, initCap: i32): ProofCertificate {
    return new ProofCertificate(rigor, initCap);
  }

  ensureCapacity(): void {
    if (this.count < this.cap) return;
    let nc: i32 = this.cap * 2;
    unsafe {
      let nIds: i32* = alloc((nc as usize) * 4usize) as i32*;
      let nKinds: i32* = alloc((nc as usize) * 4usize) as i32*;
      let nStatuses: i32* = alloc((nc as usize) * 4usize) as i32*;
      let nRigors: i32* = alloc((nc as usize) * 4usize) as i32*;
      let nLos: f64* = alloc((nc as usize) * 8usize) as f64*;
      let nHis: f64* = alloc((nc as usize) * 8usize) as f64*;
      let nObs: f64* = alloc((nc as usize) * 8usize) as f64*;
      let nRes: f64* = alloc((nc as usize) * 8usize) as f64*;
      let nTols: f64* = alloc((nc as usize) * 8usize) as f64*;
      let nPass: u8* = alloc(nc as usize) as u8*;

      for (let i: i32 = 0; i < this.count; i += 1) {
        nIds[i] = this.ids[i];
        nKinds[i] = this.kinds[i];
        nStatuses[i] = this.statuses[i];
        nRigors[i] = this.rigors[i];
        nLos[i] = this.los[i];
        nHis[i] = this.his[i];
        nObs[i] = this.observeds[i];
        nRes[i] = this.residuals[i];
        nTols[i] = this.tols[i];
        nPass[i] = this.passeds[i];
      }

      this.ids = nIds;
      this.kinds = nKinds;
      this.statuses = nStatuses;
      this.rigors = nRigors;
      this.los = nLos;
      this.his = nHis;
      this.observeds = nObs;
      this.residuals = nRes;
      this.tols = nTols;
      this.passeds = nPass;
    }
    this.cap = nc;
  }

  addEnclosureClaim(lo: f64, hi: f64, observed: f64): i32 {
    this.ensureCapacity();
    let idx: i32 = this.count;
    let passed: bool = !isNaN(lo) && !isNaN(hi) && !isNaN(observed) && lo <= hi && observed >= lo && observed <= hi;
    let st: CertStatus = CertStatus.Violated;
    if (passed) {
      st = CertStatus.Proven if isRigorFormal(this.rigor) else CertStatus.Unknown;
    }
    unsafe {
      this.ids[idx] = idx;
      this.kinds[idx] = ClaimKind.Enclosure as i32;
      this.statuses[idx] = st as i32;
      this.rigors[idx] = this.rigor as i32;
      this.los[idx] = lo;
      this.his[idx] = hi;
      this.observeds[idx] = observed;
      this.residuals[idx] = 0.0;
      this.tols[idx] = 0.0;
      this.passeds[idx] = 1u8 if passed else 0u8;
    }
    this.count = idx + 1;
    return idx;
  }

  addIntervalClaim(iv: IntervalF64, observed: f64): i32 {
    return this.addEnclosureClaim(iv.lo, iv.hi, observed);
  }

  addResidualClaim(residual: f64, tol: f64): i32 {
    this.ensureCapacity();
    let idx: i32 = this.count;
    let passed: bool = !isNaN(residual) && !isNaN(tol) && tol >= 0.0 && abs(residual) <= tol;
    let st: CertStatus = CertStatus.Violated;
    if (passed) {
      st = CertStatus.Proven if isRigorFormal(this.rigor) else CertStatus.Unknown;
    }
    unsafe {
      this.ids[idx] = idx;
      this.kinds[idx] = ClaimKind.Residual as i32;
      this.statuses[idx] = st as i32;
      this.rigors[idx] = this.rigor as i32;
      this.los[idx] = -tol;
      this.his[idx] = tol;
      this.observeds[idx] = residual;
      this.residuals[idx] = residual;
      this.tols[idx] = tol;
      this.passeds[idx] = 1u8 if passed else 0u8;
    }
    this.count = idx + 1;
    return idx;
  }

  getClaim(idx: i32): CertClaim {
    if (idx < 0 || idx >= this.count) {
      return CertClaim {
        id: -1,
        kind: ClaimKind.Enclosure,
        status: CertStatus.Unknown,
        rigor: this.rigor,
        lo: 0.0,
        hi: 0.0,
        observed: 0.0,
        residual: 0.0,
        tol: 0.0,
        passed: false,
      };
    }
    unsafe {
      return CertClaim {
        id: this.ids[idx],
        kind: this.kinds[idx] as ClaimKind,
        status: this.statuses[idx] as CertStatus,
        rigor: this.rigors[idx] as RigorLevel,
        lo: this.los[idx],
        hi: this.his[idx],
        observed: this.observeds[idx],
        residual: this.residuals[idx],
        tol: this.tols[idx],
        passed: this.passeds[idx] != 0u8,
      };
    }
  }

  verifyAll(): CertStatus {
    if (this.count <= 0) {
      this.status = CertStatus.Pending;
      this.isCertifiedSafe = false;
      return this.status;
    }
    let formal: bool = isRigorFormal(this.rigor);
    let anyViolated: bool = false;
    let anyUnknown: bool = !formal;

    unsafe {
      for (let i: i32 = 0; i < this.count; i += 1) {
        let kind: ClaimKind = this.kinds[i] as ClaimKind;
        let ok: bool = false;
        if (kind == ClaimKind.Enclosure) {
          let lo: f64 = this.los[i];
          let hi: f64 = this.his[i];
          let obs: f64 = this.observeds[i];
          ok = !isNaN(lo) && !isNaN(hi) && !isNaN(obs) && lo <= hi && obs >= lo && obs <= hi;
        } else if (kind == ClaimKind.Residual) {
          let r: f64 = this.residuals[i];
          let t: f64 = this.tols[i];
          ok = !isNaN(r) && !isNaN(t) && t >= 0.0 && abs(r) <= t;
        } else {
          ok = this.passeds[i] != 0u8;
        }
        this.passeds[i] = 1u8 if ok else 0u8;
        if (!ok) {
          this.statuses[i] = CertStatus.Violated as i32;
          anyViolated = true;
        } else if (!formal || !isRigorFormal(this.rigors[i] as RigorLevel)) {
          this.statuses[i] = CertStatus.Unknown as i32;
          anyUnknown = true;
        } else {
          this.statuses[i] = CertStatus.Proven as i32;
        }
      }
    }

    if (anyViolated) {
      this.status = CertStatus.Violated;
      this.isCertifiedSafe = false;
    } else if (anyUnknown) {
      this.status = CertStatus.Unknown;
      this.isCertifiedSafe = false;
    } else {
      this.status = CertStatus.Proven;
      this.isCertifiedSafe = true;
    }
    return this.status;
  }

  isSafe(): bool {
    return this.isCertifiedSafe && isRigorFormal(this.rigor);
  }

  claimCount(): i32 {
    return this.count;
  }

  formatJson(buf: ByteBuffer): i32 {
    unsafe {
      if ((buf as usize) == 0) return 0;
    }
    let startLen: isize = buf.len;
    this.verifyAll();

    let sStatus: String = "{\"status\":\"";
    let sRigor: String = "\",\"rigor\":\"";
    let sSafe: String = "\",\"isCertifiedSafe\":";
    let sTrue: String = "true";
    let sFalse: String = "false";
    let sCount: String = ",\"claimCount\":";
    let sClaims: String = ",\"claims\":[";
    let sId: String = "{\"id\":";
    let sKind: String = ",\"kind\":\"";
    let sCStatus: String = "\",\"status\":\"";
    let sLo: String = "\",\"lo\":";
    let sHi: String = ",\"hi\":";
    let sObs: String = ",\"observed\":";
    let sRes: String = ",\"residual\":";
    let sTol: String = ",\"tol\":";
    let sPass: String = ",\"passed\":";
    let sFoot: String = "]}";

    buf.writeView(sStatus);
    buf.writeView(certStatusName(this.status));
    buf.writeView(sRigor);
    buf.writeView(rigorLevelName(this.rigor));
    buf.writeView(sSafe);
    buf.writeView(sTrue if this.isCertifiedSafe else sFalse);
    buf.writeView(sCount);
    buf.writeDecimalI32(this.count);
    buf.writeView(sClaims);

    unsafe {
      for (let i: i32 = 0; i < this.count; i += 1) {
        if (i > 0) buf.writeByte(44); // ','
        buf.writeView(sId);
        buf.writeDecimalI32(this.ids[i]);
        buf.writeView(sKind);
        buf.writeView(claimKindName(this.kinds[i] as ClaimKind));
        buf.writeView(sCStatus);
        buf.writeView(certStatusName(this.statuses[i] as CertStatus));
        buf.writeView(sLo);
        writeF64Json(buf, this.los[i]);
        buf.writeView(sHi);
        writeF64Json(buf, this.his[i]);
        buf.writeView(sObs);
        writeF64Json(buf, this.observeds[i]);
        buf.writeView(sRes);
        writeF64Json(buf, this.residuals[i]);
        buf.writeView(sTol);
        writeF64Json(buf, this.tols[i]);
        buf.writeView(sPass);
        buf.writeView(sTrue if this.passeds[i] != 0u8 else sFalse);
        buf.writeByte(125); // '}'
      }
    }

    buf.writeView(sFoot);
    return (buf.len - startLen) as i32;
  }

  formatJsonStream(out: OutputStream): i32 throws Error {
    let savedPos: usize = arenaMark();
    let tmp: ByteBuffer = new ByteBuffer(256);
    let _n: i32 = this.formatJson(tmp);
    let written: i32 = out.writeView(tmp.toView());
    arenaReset(savedPos);
    return written;
  }
}
