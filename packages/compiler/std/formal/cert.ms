// SPDX-License-Identifier: AGPL-3.0-or-later
// Outward-Rounded Interval Arithmetic & Auditable Solver Proof Certificates.

import { stdAlloc } from "../alloc/arena";
import { fabs, fmax, fmin } from "../math/elementary";

function inflate(val: f64): f64 {
  return fabs(val) * 1e-15 + 1e-300;
}

export fn oiAdd(outLoHi: ptr<f64>, aLo: f64, aHi: f64, bLo: f64, bHi: f64): void {
  let lo: f64 = aLo + bLo;
  let hi: f64 = aHi + bHi;
  outLoHi[0] = lo - inflate(lo);
  outLoHi[1] = hi + inflate(hi);
}

export fn oiMul(outLoHi: ptr<f64>, aLo: f64, aHi: f64, bLo: f64, bHi: f64): void {
  let p1: f64 = aLo * bLo;
  let p2: f64 = aLo * bHi;
  let p3: f64 = aHi * bLo;
  let p4: f64 = aHi * bHi;
  let lo: f64 = fmin(fmin(p1, p2), fmin(p3, p4));
  let hi: f64 = fmax(fmax(p1, p2), fmax(p3, p4));
  outLoHi[0] = lo - inflate(lo);
  outLoHi[1] = hi + inflate(hi);
}

export newtype CertClaimId = i32;

export enum CertStatus {
  Failed = 0,
  Passed = 1,
  Empty = 2,
}

export struct CertEntry {
  claimId: i32;
  lo: f64;
  hi: f64;
  observed: f64;
  passed: i32;

  fn isPassed(self: ptr<CertEntry>): bool {
    return (self as usize) != 0 && self.passed != 0;
  }

  fn status(self: ptr<CertEntry>): CertStatus {
    if ((self as usize) == 0) return CertStatus.Empty;
    return self.passed != 0 ? CertStatus.Passed : CertStatus.Failed;
  }

  fn margin(self: ptr<CertEntry>): f64 {
    if ((self as usize) == 0) return 0.0;
    let dLo: f64 = self.observed - self.lo;
    let dHi: f64 = self.hi - self.observed;
    return fmin(dLo, dHi);
  }
}

export struct ProofCert {
  count: i32;
  cap: i32;
  allPassed: i32;
  entriesPtr: ptr<CertEntry>;

  fn create(initCap: i32): ptr<ProofCert> {
    return certNew(initCap) as ptr<ProofCert>;
  }

  fn verifyEnclosure(self: ptr<ProofCert>, claimId: CertClaimId, lo: f64, hi: f64, observed: f64): bool {
    return certVerifyEnclosure(self as usize, claimId as i32, lo, hi, observed);
  }

  fn entryAt(self: ptr<ProofCert>, idx: i32): ptr<CertEntry> {
    if ((self as usize) == 0 || idx < 0 || idx >= self.count) return 0 as ptr<CertEntry>;
    return ((self.entriesPtr as usize) + ((idx * sizeof(CertEntry)) as usize)) as ptr<CertEntry>;
  }

  fn isAllPassed(self: ptr<ProofCert>): bool {
    return (self as usize) != 0 && self.allPassed != 0;
  }

  fn status(self: ptr<ProofCert>): CertStatus {
    if ((self as usize) == 0 || self.count <= 0) return CertStatus.Empty;
    return self.allPassed != 0 ? CertStatus.Passed : CertStatus.Failed;
  }

  fn passedCount(self: ptr<ProofCert>): i32 {
    if ((self as usize) == 0) return 0;
    let n: i32 = 0;
    for (let i: i32 = 0; i < self.count; i += 1) {
      let e: ptr<CertEntry> = self.entryAt(i);
      if (e.passed != 0) n += 1;
    }
    return n;
  }

  fn failedCount(self: ptr<ProofCert>): i32 {
    if ((self as usize) == 0) return 0;
    return self.count - self.passedCount();
  }
}

export fn certNew(initCap: i32): usize {
  let c: i32 = initCap > 8 ? initCap : 16;
  let cp: usize = stdAlloc(sizeof(ProofCert));
  let cert: ProofCert = changetype<ProofCert>(cp);
  cert.count = 0;
  cert.cap = c;
  cert.allPassed = 1;
  cert.entriesPtr = stdAlloc(c * sizeof(CertEntry)) as ptr<CertEntry>;
  return cp;
}

export fn certVerifyEnclosure(cp: usize, claimId: i32, lo: f64, hi: f64, observed: f64): bool {
  let cert: ProofCert = changetype<ProofCert>(cp);
  if (cert.count >= cert.cap) {
    let nc: i32 = cert.cap * 2;
    let ne: ptr<CertEntry> = stdAlloc(nc * sizeof(CertEntry)) as ptr<CertEntry>;
    memory.copy(ne as usize, cert.entriesPtr as usize, cert.count * sizeof(CertEntry));
    cert.entriesPtr = ne;
    cert.cap = nc;
  }
  let ok: i32 = (observed >= lo && observed <= hi) ? 1 : 0;
  if (ok == 0) cert.allPassed = 0;
  let e: CertEntry = changetype<CertEntry>((cert.entriesPtr as usize) + ((cert.count * sizeof(CertEntry)) as usize));
  e.claimId = claimId;
  e.lo = lo;
  e.hi = hi;
  e.observed = observed;
  e.passed = ok;
  cert.count += 1;
  return ok != 0;
}
