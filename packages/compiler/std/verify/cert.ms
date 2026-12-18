// SPDX-License-Identifier: AGPL-3.0-or-later
// Outward-Rounded Interval Arithmetic & Auditable Solver Proof Certificates.

import { stdAlloc } from "../alloc/arena";
import { addDown, addUp, mulDown, mulUp } from "../math/rounding";
import { fmax, fmin } from "../math/elementary";

export function oiAdd(outLoHi: ptr<f64>, aLo: f64, aHi: f64, bLo: f64, bHi: f64): void {
  outLoHi[0] = addDown(aLo, bLo);
  outLoHi[1] = addUp(aHi, bHi);
}

export function oiMul(outLoHi: ptr<f64>, aLo: f64, aHi: f64, bLo: f64, bHi: f64): void {
  let p1d: f64 = mulDown(aLo, bLo);
  let p2d: f64 = mulDown(aLo, bHi);
  let p3d: f64 = mulDown(aHi, bLo);
  let p4d: f64 = mulDown(aHi, bHi);
  let p1u: f64 = mulUp(aLo, bLo);
  let p2u: f64 = mulUp(aLo, bHi);
  let p3u: f64 = mulUp(aHi, bLo);
  let p4u: f64 = mulUp(aHi, bHi);
  outLoHi[0] = fmin(fmin(p1d, p2d), fmin(p3d, p4d));
  outLoHi[1] = fmax(fmax(p1u, p2u), fmax(p3u, p4u));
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

  isPassed(): bool {
    return (this as usize) != 0 && this.passed != 0;
  }

  status(): CertStatus {
    if ((this as usize) == 0) return CertStatus.Empty;
    return CertStatus.Passed if this.passed != 0 else CertStatus.Failed;
  }

  margin(): f64 {
    if ((this as usize) == 0) return 0.0;
    let dLo: f64 = this.observed - this.lo;
    let dHi: f64 = this.hi - this.observed;
    return fmin(dLo, dHi);
  }
}

export struct ProofCert {
  count: i32;
  cap: i32;
  allPassed: i32;
  entriesPtr: ptr<CertEntry>;

  create(initCap: i32): ptr<ProofCert> {
    return certNew(initCap) as ptr<ProofCert>;
  }

  verifyEnclosure(claimId: CertClaimId, lo: f64, hi: f64, observed: f64): bool {
    return certVerifyEnclosure(this as usize, claimId as i32, lo, hi, observed);
  }

  entryAt(idx: i32): ptr<CertEntry> {
    if ((this as usize) == 0 || idx < 0 || idx >= this.count) return 0 as ptr<CertEntry>;
    return ((this.entriesPtr as usize) + ((idx * sizeof(CertEntry)) as usize)) as ptr<CertEntry>;
  }

  isAllPassed(): bool {
    return (this as usize) != 0 && this.allPassed != 0;
  }

  status(): CertStatus {
    if ((this as usize) == 0 || this.count <= 0) return CertStatus.Empty;
    return CertStatus.Passed if this.allPassed != 0 else CertStatus.Failed;
  }

  passedCount(): i32 {
    if ((this as usize) == 0) return 0;
    let n: i32 = 0;
    for (let i: i32 = 0; i < this.count; i += 1) {
      let e: ptr<CertEntry> = this.entryAt(i);
      if (e.passed != 0) n += 1;
    }
    return n;
  }

  failedCount(): i32 {
    if ((this as usize) == 0) return 0;
    return this.count - this.passedCount();
  }
}

export function certNew(initCap: i32): usize {
  let c: i32 = initCap if initCap > 8 else 16;
  let cp: usize = stdAlloc(sizeof(ProofCert));
  let cert: ProofCert = (cp as ProofCert);
  cert.count = 0;
  cert.cap = c;
  cert.allPassed = 1;
  cert.entriesPtr = stdAlloc(c * sizeof(CertEntry)) as ptr<CertEntry>;
  return cp;
}

export function certVerifyEnclosure(cp: usize, claimId: i32, lo: f64, hi: f64, observed: f64): bool {
  let cert: ProofCert = (cp as ProofCert);
  if (cert.count >= cert.cap) {
    let nc: i32 = cert.cap * 2;
    let ne: ptr<CertEntry> = stdAlloc(nc * sizeof(CertEntry)) as ptr<CertEntry>;
    memory.copy(ne as usize, cert.entriesPtr as usize, cert.count * sizeof(CertEntry));
    cert.entriesPtr = ne;
    cert.cap = nc;
  }
  let ok: i32 = 1 if (observed >= lo && observed <= hi) else 0;
  if (ok == 0) cert.allPassed = 0;
  let e: CertEntry = (((cert.entriesPtr as usize) + ((cert.count * sizeof(CertEntry)) as usize)) as CertEntry);
  e.claimId = claimId;
  e.lo = lo;
  e.hi = hi;
  e.observed = observed;
  e.passed = ok;
  cert.count += 1;
  return ok != 0;
}
