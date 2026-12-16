// SPDX-License-Identifier: AGPL-3.0-or-later
// Auditable Verification & Solver Proof Certificates with Strict Rigor Enforcement.
// Ported from packages/solve/src/certificate.ts.

import { stdAlloc, stdArenaMark, stdArenaReset } from "../alloc/arena";
import { BufWriter, bwWriteBytes } from "../io/streams";
import { fabs } from "../math/elementary";
import { StdBuf, stdBufByte, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufStr } from "../text/buf";
import { Interval, ivIsFinite, ivIsNaN } from "./interval";

export enum RigorLevel {
  ExactRational = 0,
  OutwardF64 = 1,
  FloatingPoint = 2,
  Heuristic = 3
}

export enum ClaimKind {
  Enclosure = 0,
  Residual = 1,
  Invariant = 2,
  NonNegativity = 3
}

export enum CertStatus {
  Pending = 0,
  Proven = 1,
  Violated = 2,
  Unknown = 3
}

export newtype ClaimId = i32;

export struct CertScratchScope {
  mark: usize;
  export fn exit(self: CertScratchScope): void {
    stdArenaReset(self.mark);
  }
}

export struct CertClaim {
  id: ClaimId;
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

export fn isRigorFormal(rigor: RigorLevel): bool {
  let ok: bool = false;
  match (rigor) {
    ExactRational => { ok = true; },
    OutwardF64 => { ok = true; },
    _ => { ok = false; }
  }
  return ok;
}

fn bufPushI64Exact(bufPtr: usize, val: i64): void {
  if (val == 0) {
    stdBufByte(bufPtr, 48);
    return;
  }
  let v: i64 = val;
  if (v < 0) {
    stdBufByte(bufPtr, 45);
    v = -v;
  }
  let pow10: i64 = 1;
  while (pow10 <= v / 10) {
    pow10 = pow10 * 10;
  }
  while (pow10 > 0) {
    let d: i32 = (v / pow10) as i32;
    stdBufByte(bufPtr, 48 + d);
    v = v - (d as i64) * pow10;
    pow10 = pow10 / 10;
  }
}

fn bufPushF64Json(bufPtr: usize, val: f64): void {
  if (ivIsNaN(val) || !ivIsFinite(val)) {
    stdBufStr(bufPtr, "null" as ptr<u8>);
    return;
  }
  if (val == 0.0) {
    stdBufByte(bufPtr, 48);
    return;
  }
  let v: f64 = val;
  if (v < 0.0) {
    stdBufByte(bufPtr, 45);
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
  bufPushI64Exact(bufPtr, intPart);

  // Pack up to 12 decimal digits (4 bits each) in a single i64 to avoid heap allocation
  let packed: i64 = 0;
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
    stdBufByte(bufPtr, 46); // '.'
    for (let i: i32 = 0; i <= lastNonZero; i += 1) {
      let d: i32 = ((packed >> ((i * 4) as i64)) & 15) as i32;
      stdBufByte(bufPtr, 48 + d);
    }
  }
  if (useExp) {
    stdBufByte(bufPtr, 101); // 'e'
    if (exp10 >= 0) stdBufByte(bufPtr, 43); // '+'
    stdBufI32(bufPtr, exp10);
  }
}

fn certStatusStr(status: CertStatus): ptr<u8> {
  match (status) {
    Pending => { return "pending" as ptr<u8>; },
    Proven => { return "proven" as ptr<u8>; },
    Violated => { return "violated" as ptr<u8>; },
    Unknown => { return "unknown" as ptr<u8>; },
    _ => { return "unknown" as ptr<u8>; }
  }
}

fn rigorLevelStr(rigor: RigorLevel): ptr<u8> {
  match (rigor) {
    ExactRational => { return "exact-rational" as ptr<u8>; },
    OutwardF64 => { return "outward-f64" as ptr<u8>; },
    FloatingPoint => { return "floating-point" as ptr<u8>; },
    Heuristic => { return "heuristic" as ptr<u8>; },
    _ => { return "heuristic" as ptr<u8>; }
  }
}

fn claimKindStr(kind: ClaimKind): ptr<u8> {
  match (kind) {
    Enclosure => { return "enclosure" as ptr<u8>; },
    Residual => { return "residual" as ptr<u8>; },
    Invariant => { return "invariant" as ptr<u8>; },
    NonNegativity => { return "non-negativity" as ptr<u8>; },
    _ => { return "enclosure" as ptr<u8>; }
  }
}

// SoA proof certificate storing all claim fields in contiguous typed arrays.
export struct ProofCertificate {
  count: i32;
  cap: i32;
  status: CertStatus;
  rigor: RigorLevel;
  isCertifiedSafe: bool;
  ids: ptr<i32>;
  kinds: ptr<i32>;
  statuses: ptr<i32>;
  rigors: ptr<i32>;
  los: ptr<f64>;
  his: ptr<f64>;
  observeds: ptr<f64>;
  residuals: ptr<f64>;
  tols: ptr<f64>;
  passeds: ptr<u8>;

  export fn create(rigor: RigorLevel, initCap: i32): ptr<ProofCertificate> {
    let cap: i32 = initCap > 8 ? initCap : 16;
    let cert: ptr<ProofCertificate> = stdAlloc(sizeof(ProofCertificate)) as ptr<ProofCertificate>;
    cert.count = 0;
    cert.cap = cap;
    cert.status = CertStatus.Pending;
    cert.rigor = rigor;
    cert.isCertifiedSafe = false;
    cert.ids = stdAlloc(cap * 4) as ptr<i32>;
    cert.kinds = stdAlloc(cap * 4) as ptr<i32>;
    cert.statuses = stdAlloc(cap * 4) as ptr<i32>;
    cert.rigors = stdAlloc(cap * 4) as ptr<i32>;
    cert.los = stdAlloc(cap * 8) as ptr<f64>;
    cert.his = stdAlloc(cap * 8) as ptr<f64>;
    cert.observeds = stdAlloc(cap * 8) as ptr<f64>;
    cert.residuals = stdAlloc(cap * 8) as ptr<f64>;
    cert.tols = stdAlloc(cap * 8) as ptr<f64>;
    cert.passeds = stdAlloc(cap) as ptr<u8>;
    return cert;
  }

  export fn ensureCapacity(self: ptr<ProofCertificate>): void {
    if (self.count < self.cap) return;
    let nc: i32 = self.cap * 2;
    let nIds: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nKinds: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nStatuses: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nRigors: ptr<i32> = stdAlloc(nc * 4) as ptr<i32>;
    let nLos: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    let nHis: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    let nObserveds: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    let nResiduals: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    let nTols: ptr<f64> = stdAlloc(nc * 8) as ptr<f64>;
    let nPasseds: ptr<u8> = stdAlloc(nc) as ptr<u8>;

    for (let i: i32 = 0; i < self.count; i += 1) {
      nIds[i] = self.ids[i];
      nKinds[i] = self.kinds[i];
      nStatuses[i] = self.statuses[i];
      nRigors[i] = self.rigors[i];
      nLos[i] = self.los[i];
      nHis[i] = self.his[i];
      nObserveds[i] = self.observeds[i];
      nResiduals[i] = self.residuals[i];
      nTols[i] = self.tols[i];
      nPasseds[i] = self.passeds[i];
    }

    self.ids = nIds;
    self.kinds = nKinds;
    self.statuses = nStatuses;
    self.rigors = nRigors;
    self.los = nLos;
    self.his = nHis;
    self.observeds = nObserveds;
    self.residuals = nResiduals;
    self.tols = nTols;
    self.passeds = nPasseds;
    self.cap = nc;
  }

  export fn addEnclosureClaim(self: ptr<ProofCertificate>, lo: f64, hi: f64, observed: f64): ClaimId {
    self.ensureCapacity();
    let idx: i32 = self.count;
    let passed: bool = !ivIsNaN(lo) && !ivIsNaN(hi) && !ivIsNaN(observed) && lo <= hi && observed >= lo && observed <= hi;
    let st: CertStatus = CertStatus.Violated;
    if (passed) {
      st = isRigorFormal(self.rigor) ? CertStatus.Proven : CertStatus.Unknown;
    }
    self.ids[idx] = idx;
    self.kinds[idx] = ClaimKind.Enclosure as i32;
    self.statuses[idx] = st as i32;
    self.rigors[idx] = self.rigor as i32;
    self.los[idx] = lo;
    self.his[idx] = hi;
    self.observeds[idx] = observed;
    self.residuals[idx] = 0.0;
    self.tols[idx] = 0.0;
    self.passeds[idx] = passed ? (1 as u8) : (0 as u8);
    self.count = idx + 1;
    return idx as ClaimId;
  }

  export fn addIntervalClaim(self: ptr<ProofCertificate>, iv: Interval, observed: f64): ClaimId {
    return self.addEnclosureClaim(iv.lo, iv.hi, observed);
  }

  export fn addResidualClaim(self: ptr<ProofCertificate>, residual: f64, tol: f64): ClaimId {
    self.ensureCapacity();
    let idx: i32 = self.count;
    let passed: bool = !ivIsNaN(residual) && !ivIsNaN(tol) && tol >= 0.0 && fabs(residual) <= tol;
    let st: CertStatus = CertStatus.Violated;
    if (passed) {
      st = isRigorFormal(self.rigor) ? CertStatus.Proven : CertStatus.Unknown;
    }
    self.ids[idx] = idx;
    self.kinds[idx] = ClaimKind.Residual as i32;
    self.statuses[idx] = st as i32;
    self.rigors[idx] = self.rigor as i32;
    self.los[idx] = -tol;
    self.his[idx] = tol;
    self.observeds[idx] = residual;
    self.residuals[idx] = residual;
    self.tols[idx] = tol;
    self.passeds[idx] = passed ? (1 as u8) : (0 as u8);
    self.count = idx + 1;
    return idx as ClaimId;
  }

  export fn getClaim(self: ptr<ProofCertificate>, idx: i32): CertClaim {
    if (idx < 0 || idx >= self.count) {
      return CertClaim {
        id: -1 as ClaimId,
        kind: ClaimKind.Enclosure,
        status: CertStatus.Unknown,
        rigor: self.rigor,
        lo: 0.0,
        hi: 0.0,
        observed: 0.0,
        residual: 0.0,
        tol: 0.0,
        passed: false,
      };
    }
    return CertClaim {
      id: self.ids[idx] as ClaimId,
      kind: self.kinds[idx] as ClaimKind,
      status: self.statuses[idx] as CertStatus,
      rigor: self.rigors[idx] as RigorLevel,
      lo: self.los[idx],
      hi: self.his[idx],
      observed: self.observeds[idx],
      residual: self.residuals[idx],
      tol: self.tols[idx],
      passed: self.passeds[idx] != (0 as u8),
    };
  }

  export fn verifyAll(self: ptr<ProofCertificate>): CertStatus {
    if (self.count <= 0) {
      self.status = CertStatus.Pending;
      self.isCertifiedSafe = false;
      return self.status;
    }
    let formal: bool = isRigorFormal(self.rigor);
    let anyViolated: bool = false;
    let anyUnknown: bool = !formal;

    for (let i: i32 = 0; i < self.count; i += 1) {
      let kind: ClaimKind = self.kinds[i] as ClaimKind;
      let ok: bool = false;
      match (kind) {
        Enclosure => {
          let lo: f64 = self.los[i];
          let hi: f64 = self.his[i];
          let obs: f64 = self.observeds[i];
          ok = !ivIsNaN(lo) && !ivIsNaN(hi) && !ivIsNaN(obs) && lo <= hi && obs >= lo && obs <= hi;
        },
        Residual => {
          let r: f64 = self.residuals[i];
          let t: f64 = self.tols[i];
          ok = !ivIsNaN(r) && !ivIsNaN(t) && t >= 0.0 && fabs(r) <= t;
        },
        _ => {
          ok = self.passeds[i] != (0 as u8);
        }
      }
      self.passeds[i] = ok ? (1 as u8) : (0 as u8);
      if (!ok) {
        self.statuses[i] = CertStatus.Violated as i32;
        anyViolated = true;
      } else if (!formal || !isRigorFormal(self.rigors[i] as RigorLevel)) {
        self.statuses[i] = CertStatus.Unknown as i32;
        anyUnknown = true;
      } else {
        self.statuses[i] = CertStatus.Proven as i32;
      }
    }

    if (anyViolated) {
      self.status = CertStatus.Violated;
      self.isCertifiedSafe = false;
    } else if (anyUnknown) {
      self.status = CertStatus.Unknown;
      self.isCertifiedSafe = false;
    } else {
      self.status = CertStatus.Proven;
      self.isCertifiedSafe = true;
    }
    return self.status;
  }

  export fn isSafe(self: ptr<ProofCertificate>): bool {
    return self.isCertifiedSafe && isRigorFormal(self.rigor);
  }

  export fn claimCount(self: ptr<ProofCertificate>): i32 {
    return self.count;
  }

  export fn formatJson(self: ptr<ProofCertificate>, buf: ptr<StdBuf>): i32 {
    let bPtr: usize = buf as usize;
    if (bPtr == 0) return 0;
    let startLen: i32 = stdBufLen(bPtr);
    self.verifyAll();

    stdBufStr(bPtr, "{\"status\":\"" as ptr<u8>);
    stdBufStr(bPtr, certStatusStr(self.status));
    stdBufStr(bPtr, "\",\"rigor\":\"" as ptr<u8>);
    stdBufStr(bPtr, rigorLevelStr(self.rigor));
    stdBufStr(bPtr, "\",\"isCertifiedSafe\":" as ptr<u8>);
    stdBufStr(bPtr, (self.isCertifiedSafe ? "true" : "false") as ptr<u8>);
    stdBufStr(bPtr, ",\"claimCount\":" as ptr<u8>);
    stdBufI32(bPtr, self.count);
    stdBufStr(bPtr, ",\"claims\":[" as ptr<u8>);

    for (let i: i32 = 0; i < self.count; i += 1) {
      if (i > 0) stdBufByte(bPtr, 44); // ','
      let kind: ClaimKind = self.kinds[i] as ClaimKind;
      let st: CertStatus = self.statuses[i] as CertStatus;
      stdBufStr(bPtr, "{\"id\":" as ptr<u8>);
      stdBufI32(bPtr, self.ids[i]);
      stdBufStr(bPtr, ",\"kind\":\"" as ptr<u8>);
      stdBufStr(bPtr, claimKindStr(kind));
      stdBufStr(bPtr, "\",\"status\":\"" as ptr<u8>);
      stdBufStr(bPtr, certStatusStr(st));
      stdBufStr(bPtr, "\",\"lo\":" as ptr<u8>);
      bufPushF64Json(bPtr, self.los[i]);
      stdBufStr(bPtr, ",\"hi\":" as ptr<u8>);
      bufPushF64Json(bPtr, self.his[i]);
      stdBufStr(bPtr, ",\"observed\":" as ptr<u8>);
      bufPushF64Json(bPtr, self.observeds[i]);
      stdBufStr(bPtr, ",\"residual\":" as ptr<u8>);
      bufPushF64Json(bPtr, self.residuals[i]);
      stdBufStr(bPtr, ",\"tol\":" as ptr<u8>);
      bufPushF64Json(bPtr, self.tols[i]);
      stdBufStr(bPtr, ",\"passed\":" as ptr<u8>);
      stdBufStr(bPtr, (self.passeds[i] != (0 as u8) ? "true" : "false") as ptr<u8>);
      stdBufByte(bPtr, 125); // '}'
    }

    stdBufStr(bPtr, "]}" as ptr<u8>);
    return stdBufLen(bPtr) - startLen;
  }

  export fn formatJsonWriter(self: ptr<ProofCertificate>, bw: ptr<BufWriter>): i32 {
    let bwPtr: usize = bw as usize;
    if (bwPtr == 0) return 0;
    let written: i32 = 0;
    with (CertScratchScope { mark: stdArenaMark() }) {
      let tmp: ptr<StdBuf> = stdBufNew(256) as ptr<StdBuf>;
      let n: i32 = self.formatJson(tmp);
      written = bwWriteBytes(bwPtr, stdBufDataPtr(tmp as usize), n);
    }
    return written;
  }
}
