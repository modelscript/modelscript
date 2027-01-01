// SPDX-License-Identifier: AGPL-3.0-or-later
// Spatial & Temporal Memory-Safety Checker.
// Combines ReducedProduct intervals (ai-domains.ms) with AliasSolver (alias-domain.ms)
// and AbstractHeap / IpFnSummary (ai-heap-interproc.ms) to detect:
//   - Definite & potential out-of-bounds accesses (spatial safety)
//   - Definite & potential null pointer dereferences (nullability safety)
//   - Use-after-free, double-free, freeing stack memory, use-after-move (temporal safety)
//   - Returning dangling stack pointers & non-escaped heap memory leaks
// Zero generics; Stage-0 bootstrap compatible.
import { alloc } from "@modelscript/std/mem/arena";
import { ReducedProduct } from "./ai-domains";
import {
  ALLOC_HEAP,
  ALLOC_STACK,
  NULL_MAYBE,
  NULL_MUST,
  NULL_NONNULL,
  SITE_FREED,
  SITE_MOVED,
} from "./alias-domain";
import { AbstractHeap, IpFnSummary } from "./ai-heap-interproc";

export const MS_OK: i32 = 0;
export const MS_ERR_OOB: i32 = 1;
export const MS_ERR_POTENTIAL_OOB: i32 = 2;
export const MS_ERR_NULL_DEREF: i32 = 3;
export const MS_ERR_MAYBE_NULL: i32 = 4;
export const MS_ERR_USE_AFTER_FREE: i32 = 5;
export const MS_ERR_DOUBLE_FREE: i32 = 6;
export const MS_ERR_FREE_STACK: i32 = 7;
export const MS_ERR_USE_AFTER_MOVE: i32 = 8;
export const MS_ERR_DANGLING_RETURN: i32 = 9;
export const MS_WARN_LEAK: i32 = 10;
export const MS_ERR_POOL_MISMATCH: i32 = 11;
export const MS_ERR_DANGLING_ARENA: i32 = 12;
export const MS_ERR_POOL_LEAK: i32 = 13;

export const MS_POOL_NONE: i32 = -1;

export class MemSafetyViolation {
  code: i32;
  varId: i32;
  siteId: i32;
  line: i32;
  killLine: i32;
  accessLo: i64;
  accessHi: i64;

  constructor(
    code: i32,
    varId: i32,
    siteId: i32,
    line: i32,
    killLine: i32,
    accessLo: i64,
    accessHi: i64
  ) {
    this.code = code;
    this.varId = varId;
    this.siteId = siteId;
    this.line = line;
    this.killLine = killLine;
    this.accessLo = accessLo;
    this.accessHi = accessHi;
  }
}

export class MemSafetyChecker {
  heap: AbstractHeap;
  siteKillLine: i32*;
  sitePoolId: i32*;
  sitePoolClosed: u8*;
  viols: usize*;
  violCount: i32;
  violCap: i32;
  provedSafeCount: i32;

  constructor(maxVars: i32, maxSites: i32, maxConstraints: i32) {
    this.heap = new AbstractHeap(maxVars, maxSites, maxConstraints);
    let sc = this.heap.alias.siteCap;
    let vc = 128;
    this.violCount = 0;
    this.violCap = vc;
    this.provedSafeCount = 0;
    unsafe {
      this.siteKillLine = alloc((sc as usize) * 4) as i32*;
      this.sitePoolId = alloc((sc as usize) * 4) as i32*;
      this.sitePoolClosed = alloc(sc as usize) as u8*;
      this.viols = alloc((vc as usize) * 8) as usize*;
      for (let i = 0; i < sc; i += 1) {
        this.siteKillLine[i] = 0;
        this.sitePoolId[i] = MS_POOL_NONE;
        this.sitePoolClosed[i] = 0 as u8;
      }
    }
  }

  recordViolation(
    code: i32,
    varId: i32,
    siteId: i32,
    line: i32,
    killLine: i32,
    accessLo: i64,
    accessHi: i64
  ): i32 {
    if (this.violCount < this.violCap) {
      let v = new MemSafetyViolation(code, varId, siteId, line, killLine, accessLo, accessHi);
      unsafe { this.viols[this.violCount] = v as usize; }
      this.violCount += 1;
    }
    return code;
  }

  allocStack(ptrVar: i32, byteSize: i64, line: i32): i32 {
    return this.heap.allocStack(ptrVar, byteSize, line);
  }

  allocHeap(ptrVar: i32, sizeLo: i64, sizeHi: i64, line: i32): i32 {
    return this.heap.allocHeap(ptrVar, sizeLo, sizeHi, false, line);
  }

  // Tracks an allocation originating from a pool (`Slab`, `DmaPool`, or owned `Arena`).
  allocInPool(ptrVar: i32, poolId: i32, byteSize: i64, line: i32): i32 {
    let sid = this.heap.allocHeap(ptrVar, byteSize, byteSize, false, line);
    if (sid >= 0 && sid < this.heap.alias.siteCap) {
      unsafe {
        this.sitePoolId[sid] = poolId;
        this.sitePoolClosed[sid] = 0 as u8;
      }
    }
    return sid;
  }

  assignCopy(dstVar: i32, srcVar: i32): void {
    this.heap.assignCopy(dstVar, srcVar);
  }

  assignMustCopy(dstVar: i32, srcVar: i32): void {
    this.heap.assignMustCopy(dstVar, srcVar);
  }

  assignNull(ptrVar: i32): void {
    this.heap.assignNull(ptrVar);
  }

  markNonNull(ptrVar: i32): void {
    this.heap.markNonNull(ptrVar);
  }

  escapeVar(ptrVar: i32): void {
    this.heap.escapeVar(ptrVar);
  }

  freePtr(ptrVar: i32, line: i32): i32 {
    this.heap.solve();
    let ns = this.heap.alias.getNullState(ptrVar);
    if (ns == NULL_MUST) {
      return this.recordViolation(MS_ERR_NULL_DEREF, ptrVar, -1, line, 0, 0 as i64, 0 as i64);
    }
    let bad = MS_OK;
    let alias = this.heap.alias;
    for (let sid = 0; sid < alias.siteCount; sid += 1) {
      if (!alias.mayPointToSite(ptrVar, sid)) continue;
      unsafe {
        let kind = alias.siteKind[sid];
        let state = alias.siteState[sid];
        if (kind == ALLOC_STACK) {
          bad = this.recordViolation(MS_ERR_FREE_STACK, ptrVar, sid, line, 0, 0 as i64, 0 as i64);
        } else if (this.sitePoolId[sid] != MS_POOL_NONE) {
          bad = this.recordViolation(MS_ERR_POOL_MISMATCH, ptrVar, sid, line, this.siteKillLine[sid], 0 as i64, 0 as i64);
        } else if (state == SITE_FREED) {
          bad = this.recordViolation(MS_ERR_DOUBLE_FREE, ptrVar, sid, line, this.siteKillLine[sid], 0 as i64, 0 as i64);
        } else {
          alias.setSiteState(sid, SITE_FREED);
          this.siteKillLine[sid] = line;
        }
      }
    }
    return bad;
  }

  // Frees a pointer via a specific pool, verifying nullability, stack/double-free, and pool provenance.
  freeInPool(ptrVar: i32, poolId: i32, line: i32): i32 {
    this.heap.solve();
    let ns = this.heap.alias.getNullState(ptrVar);
    if (ns == NULL_MUST) {
      return this.recordViolation(MS_ERR_NULL_DEREF, ptrVar, -1, line, 0, 0 as i64, 0 as i64);
    }
    let bad = MS_OK;
    let alias = this.heap.alias;
    for (let sid = 0; sid < alias.siteCount; sid += 1) {
      if (!alias.mayPointToSite(ptrVar, sid)) continue;
      unsafe {
        let kind = alias.siteKind[sid];
        let state = alias.siteState[sid];
        if (kind == ALLOC_STACK) {
          bad = this.recordViolation(MS_ERR_FREE_STACK, ptrVar, sid, line, 0, 0 as i64, 0 as i64);
        } else if (this.sitePoolId[sid] != poolId) {
          bad = this.recordViolation(MS_ERR_POOL_MISMATCH, ptrVar, sid, line, this.siteKillLine[sid], 0 as i64, 0 as i64);
        } else if (state == SITE_FREED) {
          bad = this.recordViolation(MS_ERR_DOUBLE_FREE, ptrVar, sid, line, this.siteKillLine[sid], 0 as i64, 0 as i64);
        } else {
          alias.setSiteState(sid, SITE_FREED);
          this.siteKillLine[sid] = line;
        }
      }
    }
    return bad;
  }

  // Marks all live allocation sites belonging to `poolId` as freed/closed so subsequent
  // dereferences or returns report `MS_ERR_DANGLING_ARENA`.
  closePool(poolId: i32, line: i32): i32 {
    this.heap.solve();
    let alias = this.heap.alias;
    let closedCount = 0;
    for (let sid = 0; sid < alias.siteCount; sid += 1) {
      unsafe {
        if (this.sitePoolId[sid] == poolId && alias.siteState[sid] != SITE_FREED) {
          alias.setSiteState(sid, SITE_FREED);
          this.siteKillLine[sid] = line;
          this.sitePoolClosed[sid] = 1 as u8;
          closedCount += 1;
        }
      }
    }
    return closedCount;
  }

  movePtr(ptrVar: i32, line: i32): i32 {
    this.heap.solve();
    let alias = this.heap.alias;
    let sid = alias.singletonSite(ptrVar);
    if (sid >= 0) {
      unsafe {
        if (alias.siteState[sid] == SITE_MOVED) {
          return this.recordViolation(MS_ERR_USE_AFTER_MOVE, ptrVar, sid, line, this.siteKillLine[sid], 0 as i64, 0 as i64);
        }
        alias.setSiteState(sid, SITE_MOVED);
        this.siteKillLine[sid] = line;
      }
    }
    return MS_OK;
  }

  // Checks dereference of ptrVar at byte offset interval [offLo, offHi] accessing accessSize bytes.
  checkDeref(ptrVar: i32, offLo: i64, offHi: i64, accessSize: i64, line: i32): i32 {
    this.heap.solve();
    let alias = this.heap.alias;
    let ns = alias.getNullState(ptrVar);
    if (ns == NULL_MUST) {
      return this.recordViolation(MS_ERR_NULL_DEREF, ptrVar, -1, line, 0, offLo, offHi);
    }

    let accLo = offLo;
    let accHi = offHi + accessSize;
    let firstErr = MS_OK;
    if (ns == NULL_MAYBE) {
      firstErr = this.recordViolation(MS_ERR_MAYBE_NULL, ptrVar, -1, line, 0, accLo, accHi);
    }

    let checkedAny = false;
    for (let sid = 0; sid < alias.siteCount; sid += 1) {
      if (!alias.mayPointToSite(ptrVar, sid)) continue;
      checkedAny = true;
      unsafe {
        let state = alias.siteState[sid];
        if (state == SITE_FREED) {
          let errCode = MS_ERR_DANGLING_ARENA if this.sitePoolClosed[sid] != (0 as u8) else MS_ERR_USE_AFTER_FREE;
          let code = this.recordViolation(errCode, ptrVar, sid, line, this.siteKillLine[sid], accLo, accHi);
          if (firstErr == MS_OK) firstErr = code;
          continue;
        }
        if (state == SITE_MOVED) {
          let code = this.recordViolation(MS_ERR_USE_AFTER_MOVE, ptrVar, sid, line, this.siteKillLine[sid], accLo, accHi);
          if (firstErr == MS_OK) firstErr = code;
          continue;
        }
        let szLo = alias.siteSizeLo[sid];
        let szHi = alias.siteSizeHi[sid];
        // Definite out-of-bounds: negative access or lower bound >= max possible allocation size
        if (accHi <= (0 as i64) && accessSize > (0 as i64)) {
          let code = this.recordViolation(MS_ERR_OOB, ptrVar, sid, line, 0, accLo, accHi);
          if (firstErr == MS_OK) firstErr = code;
        } else if (offLo < (0 as i64)) {
          let code = MS_ERR_OOB if offHi < (0 as i64) else MS_ERR_POTENTIAL_OOB;
          this.recordViolation(code, ptrVar, sid, line, 0, accLo, accHi);
          if (firstErr == MS_OK) firstErr = code;
        } else if (szHi > (0 as i64) && offLo >= szHi) {
          let code = this.recordViolation(MS_ERR_OOB, ptrVar, sid, line, 0, accLo, accHi);
          if (firstErr == MS_OK) firstErr = code;
        } else if (szHi > (0 as i64) && accHi > szHi) {
          let code = this.recordViolation(MS_ERR_OOB if accLo >= szHi else MS_ERR_POTENTIAL_OOB, ptrVar, sid, line, 0, accLo, accHi);
          if (firstErr == MS_OK) firstErr = code;
        } else if (szLo > (0 as i64) && accHi > szLo) {
          let code = this.recordViolation(MS_ERR_POTENTIAL_OOB, ptrVar, sid, line, 0, accLo, accHi);
          if (firstErr == MS_OK) firstErr = code;
        }
      }
    }

    if (firstErr == MS_OK && checkedAny && ns == NULL_NONNULL) {
      this.provedSafeCount += 1;
    }
    return firstErr;
  }

  checkArrayAccess(ptrVar: i32, idxLo: i64, idxHi: i64, elemSize: i64, line: i32): i32 {
    let es = elemSize if elemSize > (0 as i64) else (1 as i64);
    return this.checkDeref(ptrVar, idxLo * es, idxHi * es, es, line);
  }

  checkArrayAccessRp(ptrVar: i32, idx: ReducedProduct, elemSize: i64, line: i32): i32 {
    if (idx.isBot) {
      this.provedSafeCount += 1;
      return MS_OK;
    }
    return this.checkArrayAccess(ptrVar, idx.lo, idx.hi, elemSize, line);
  }

  checkReturn(ptrVar: i32, line: i32): i32 {
    this.heap.solve();
    let alias = this.heap.alias;
    let firstErr = MS_OK;
    for (let sid = 0; sid < alias.siteCount; sid += 1) {
      if (!alias.mayPointToSite(ptrVar, sid)) continue;
      unsafe {
        if (this.sitePoolClosed[sid] != (0 as u8)) {
          let code = this.recordViolation(MS_ERR_DANGLING_ARENA, ptrVar, sid, line, this.siteKillLine[sid], 0 as i64, 0 as i64);
          if (firstErr == MS_OK) firstErr = code;
        } else if (alias.siteKind[sid] == ALLOC_STACK) {
          let code = this.recordViolation(MS_ERR_DANGLING_RETURN, ptrVar, sid, line, 0, 0 as i64, 0 as i64);
          if (firstErr == MS_OK) firstErr = code;
        } else {
          alias.setSiteEscaped(sid, true);
        }
      }
    }
    return firstErr;
  }

  checkLeaks(): i32 {
    this.heap.solve();
    let alias = this.heap.alias;
    let leaks = 0;
    for (let sid = 0; sid < alias.siteCount; sid += 1) {
      unsafe {
        if (
          alias.siteKind[sid] == ALLOC_HEAP &&
          this.sitePoolId[sid] == MS_POOL_NONE &&
          alias.siteState[sid] != SITE_FREED &&
          alias.siteEscaped[sid] == (0 as u8)
        ) {
          this.recordViolation(MS_WARN_LEAK, -1, sid, alias.siteLine[sid], 0, 0 as i64, 0 as i64);
          leaks += 1;
        }
      }
    }
    return leaks;
  }

  // Reports unfreed non-escaped pool allocations.
  // Emits `MS_ERR_POOL_LEAK` on kernel/embedded targets and `MS_WARN_LEAK` otherwise.
  checkPoolLeaks(isKernelOrEmbedded: bool): i32 {
    this.heap.solve();
    let alias = this.heap.alias;
    let code = MS_ERR_POOL_LEAK if isKernelOrEmbedded else MS_WARN_LEAK;
    let leaks = 0;
    for (let sid = 0; sid < alias.siteCount; sid += 1) {
      unsafe {
        if (this.sitePoolId[sid] != MS_POOL_NONE && alias.siteState[sid] != SITE_FREED && alias.siteEscaped[sid] == (0 as u8)) {
          this.recordViolation(code, -1, sid, alias.siteLine[sid], 0, 0 as i64, 0 as i64);
          leaks += 1;
        }
      }
    }
    return leaks;
  }

  applySummary(summary: IpFnSummary, argVars: i32*, argCount: i32, retVar: i32, line: i32): i32 {
    return this.heap.applyCallSummary(summary, argVars, argCount, retVar, line);
  }

  violationAt(idx: i32): MemSafetyViolation? {
    if (idx < 0 || idx >= this.violCount) return null;
    unsafe { return this.viols[idx] as MemSafetyViolation; }
  }

  hasViolationCode(code: i32): bool {
    unsafe {
      for (let i = 0; i < this.violCount; i += 1) {
        let v = this.viols[i] as MemSafetyViolation;
        if (v.code == code) return true;
      }
    }
    return false;
  }
}
