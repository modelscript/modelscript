// SPDX-License-Identifier: AGPL-3.0-or-later
// Dependency-Injection (DI) Graph Verifier.
// Checks acyclicity (Tarjan SCC), lifetime/scope inversion (captive dependencies),
// missing bindings, and duplicate registrations.
// Stage-0 compatible: flat SoA arena classes, zero generics, strict unsafe blocks.
import { alloc } from "@modelscript/std/mem/arena";
import { bytesSliceEqual } from "@modelscript/std/mem/bytes";
import { String } from "@modelscript/std/text/string";

// Scopes ordered from shortest-lived (0) to longest-lived (3).
export const DI_SCOPE_TRANSIENT: i32 = 0;
export const DI_SCOPE_REQUEST: i32 = 1;
export const DI_SCOPE_SCOPED: i32 = 2;
export const DI_SCOPE_SINGLETON: i32 = 3;

export const DI_OK: i32 = 0;
export const DI_ERR_CYCLE: i32 = 1;
export const DI_ERR_MISSING_BINDING: i32 = 2;
export const DI_ERR_SCOPE_INVERSION: i32 = 3;
export const DI_ERR_DUPLICATE_BINDING: i32 = 4;
export const DI_WARN_SINGLETON_TRANSIENT: i32 = 5;

function diStrEq(aPtr: usize, aLen: i32, bPtr: usize, bLen: i32): bool {
  let al = aLen if aLen > 0 else 0;
  let bl = bLen if bLen > 0 else 0;
  return bytesSliceEqual(aPtr, al as usize, bPtr, bl as usize);
}

export class DiReport {
  verified: bool;
  errCount: i32;
  warnCount: i32;
  cycleCount: i32;
  sccCount: i32;
  diagCount: i32;
  diagCap: i32;
  diagCodes: i32*;
  diagIsErr: u8*;
  diagFrom: i32*;
  diagTo: i32*;

  constructor() {
    let cap = 32;
    this.verified = true;
    this.errCount = 0;
    this.warnCount = 0;
    this.cycleCount = 0;
    this.sccCount = 0;
    this.diagCount = 0;
    this.diagCap = cap;
    unsafe {
      this.diagCodes = alloc((cap as usize) * 4) as i32*;
      this.diagIsErr = alloc(cap as usize) as u8*;
      this.diagFrom = alloc((cap as usize) * 4) as i32*;
      this.diagTo = alloc((cap as usize) * 4) as i32*;
    }
  }

  pushDiag(code: i32, isErr: bool, fromId: i32, toId: i32): void {
    if (this.diagCount >= this.diagCap) {
      let nc = this.diagCap * 2;
      unsafe {
        let nC = alloc((nc as usize) * 4) as i32*;
        let nE = alloc(nc as usize) as u8*;
        let nF = alloc((nc as usize) * 4) as i32*;
        let nT = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.diagCount; i += 1) {
          nC[i] = this.diagCodes[i];
          nE[i] = this.diagIsErr[i];
          nF[i] = this.diagFrom[i];
          nT[i] = this.diagTo[i];
        }
        this.diagCodes = nC;
        this.diagIsErr = nE;
        this.diagFrom = nF;
        this.diagTo = nT;
      }
      this.diagCap = nc;
    }
    let idx = this.diagCount;
    unsafe {
      this.diagCodes[idx] = code;
      this.diagIsErr[idx] = 1u8 if isErr else 0u8;
      this.diagFrom[idx] = fromId;
      this.diagTo[idx] = toId;
    }
    this.diagCount = idx + 1;
    if (isErr) {
      this.errCount += 1;
      this.verified = false;
    } else {
      this.warnCount += 1;
    }
  }

  hasCode(code: i32): bool {
    unsafe {
      for (let i: i32 = 0; i < this.diagCount; i += 1) {
        if (this.diagCodes[i] == code) return true;
      }
    }
    return false;
  }
}

export class DiGraphVerifier {
  strictTransient: bool;

  // Bindings
  nodeCount: i32;
  nodeCap: i32;
  nodeNamePtrs: usize*;
  nodeNameLens: i32*;
  nodeScopes: i32*;
  hasDupErr: bool;

  // Dependency edges: resolved (from -> to) and unresolved named requests
  edgeCount: i32;
  edgeCap: i32;
  edgeFrom: i32*;
  edgeTo: i32*;

  reqCount: i32;
  reqCap: i32;
  reqConsumer: i32*;
  reqNamePtrs: usize*;
  reqNameLens: i32*;

  // Tarjan SCC scratch state stored on instance (Stage-0 closure-free)
  tjIndex: i32;
  tjIndices: i32*;
  tjLowlink: i32*;
  tjOnStack: u8*;
  tjStack: i32*;
  tjTop: i32;

  constructor(strictTransient: bool) {
    this.strictTransient = strictTransient;
    this.nodeCount = 0;
    this.nodeCap = 32;
    this.hasDupErr = false;
    this.edgeCount = 0;
    this.edgeCap = 64;
    this.reqCount = 0;
    this.reqCap = 64;
    this.tjIndex = 0;
    this.tjTop = 0;
    unsafe {
      this.nodeNamePtrs = alloc(32 * 8) as usize*;
      this.nodeNameLens = alloc(32 * 4) as i32*;
      this.nodeScopes = alloc(32 * 4) as i32*;
      this.edgeFrom = alloc(64 * 4) as i32*;
      this.edgeTo = alloc(64 * 4) as i32*;
      this.reqConsumer = alloc(64 * 4) as i32*;
      this.reqNamePtrs = alloc(64 * 8) as usize*;
      this.reqNameLens = alloc(64 * 4) as i32*;
      this.tjIndices = alloc(32 * 4) as i32*;
      this.tjLowlink = alloc(32 * 4) as i32*;
      this.tjOnStack = alloc(32) as u8*;
      this.tjStack = alloc(32 * 4) as i32*;
    }
  }

  findBinding(name: String): i32 {
    unsafe {
      for (let i: i32 = 0; i < this.nodeCount; i += 1) {
        if (diStrEq(this.nodeNamePtrs[i], this.nodeNameLens[i], name.data as usize, name.len as i32)) {
          return i;
        }
      }
    }
    return -1;
  }

  findBindingRaw(namePtr: usize, nameLen: i32): i32 {
    unsafe {
      for (let i: i32 = 0; i < this.nodeCount; i += 1) {
        if (diStrEq(this.nodeNamePtrs[i], this.nodeNameLens[i], namePtr, nameLen)) {
          return i;
        }
      }
    }
    return -1;
  }

  registerBinding(name: String, scope: i32): i32 {
    if (this.findBinding(name) >= 0) {
      this.hasDupErr = true;
    }
    if (this.nodeCount >= this.nodeCap) {
      let nc = this.nodeCap * 2;
      unsafe {
        let nP = alloc((nc as usize) * 8) as usize*;
        let nL = alloc((nc as usize) * 4) as i32*;
        let nS = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.nodeCount; i += 1) {
          nP[i] = this.nodeNamePtrs[i];
          nL[i] = this.nodeNameLens[i];
          nS[i] = this.nodeScopes[i];
        }
        this.nodeNamePtrs = nP;
        this.nodeNameLens = nL;
        this.nodeScopes = nS;
      }
      this.nodeCap = nc;
    }
    let id = this.nodeCount;
    unsafe {
      this.nodeNamePtrs[id] = name.data as usize;
      this.nodeNameLens[id] = name.len as i32;
      this.nodeScopes[id] = scope;
    }
    this.nodeCount = id + 1;
    return id;
  }

  addDependency(consumerId: i32, providerId: i32): void {
    if (this.edgeCount >= this.edgeCap) {
      let nc = this.edgeCap * 2;
      unsafe {
        let nF = alloc((nc as usize) * 4) as i32*;
        let nT = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.edgeCount; i += 1) {
          nF[i] = this.edgeFrom[i];
          nT[i] = this.edgeTo[i];
        }
        this.edgeFrom = nF;
        this.edgeTo = nT;
      }
      this.edgeCap = nc;
    }
    let idx = this.edgeCount;
    unsafe {
      this.edgeFrom[idx] = consumerId;
      this.edgeTo[idx] = providerId;
    }
    this.edgeCount = idx + 1;
  }

  requireByName(consumerId: i32, targetName: String): void {
    if (this.reqCount >= this.reqCap) {
      let nc = this.reqCap * 2;
      unsafe {
        let nC = alloc((nc as usize) * 4) as i32*;
        let nP = alloc((nc as usize) * 8) as usize*;
        let nL = alloc((nc as usize) * 4) as i32*;
        for (let i: i32 = 0; i < this.reqCount; i += 1) {
          nC[i] = this.reqConsumer[i];
          nP[i] = this.reqNamePtrs[i];
          nL[i] = this.reqNameLens[i];
        }
        this.reqConsumer = nC;
        this.reqNamePtrs = nP;
        this.reqNameLens = nL;
      }
      this.reqCap = nc;
    }
    let idx = this.reqCount;
    unsafe {
      this.reqConsumer[idx] = consumerId;
      this.reqNamePtrs[idx] = targetName.data as usize;
      this.reqNameLens[idx] = targetName.len as i32;
    }
    this.reqCount = idx + 1;
  }

  tarjanStrongConnect(u: i32, rep: DiReport): void {
    unsafe {
      this.tjIndices[u] = this.tjIndex;
      this.tjLowlink[u] = this.tjIndex;
      this.tjIndex += 1;
      this.tjStack[this.tjTop] = u;
      this.tjTop += 1;
      this.tjOnStack[u] = 1u8;

      for (let e: i32 = 0; e < this.edgeCount; e += 1) {
        if (this.edgeFrom[e] != u) continue;
        let v = this.edgeTo[e];
        if (v < 0 || v >= this.nodeCount) continue;
        if (this.tjIndices[v] < 0) {
          this.tarjanStrongConnect(v, rep);
          if (this.tjLowlink[v] < this.tjLowlink[u]) {
            this.tjLowlink[u] = this.tjLowlink[v];
          }
        } else if (this.tjOnStack[v] != 0u8) {
          if (this.tjIndices[v] < this.tjLowlink[u]) {
            this.tjLowlink[u] = this.tjIndices[v];
          }
        }
      }

      if (this.tjLowlink[u] == this.tjIndices[u]) {
        rep.sccCount += 1;
        let sccSize: i32 = 0;
        let first: i32 = -1;
        while (this.tjTop > 0) {
          this.tjTop -= 1;
          let w = this.tjStack[this.tjTop];
          this.tjOnStack[w] = 0u8;
          if (first < 0) first = w;
          sccSize += 1;
          if (w == u) break;
        }
        let selfLoop = false;
        if (sccSize == 1) {
          for (let e: i32 = 0; e < this.edgeCount; e += 1) {
            if (this.edgeFrom[e] == u && this.edgeTo[e] == u) {
              selfLoop = true;
              break;
            }
          }
        }
        if (sccSize > 1 || selfLoop) {
          rep.cycleCount += 1;
          rep.pushDiag(DI_ERR_CYCLE, true, u, first);
        }
      }
    }
  }

  verify(): DiReport {
    let rep = new DiReport();
    let n = this.nodeCount;

    if (this.hasDupErr) {
      rep.pushDiag(DI_ERR_DUPLICATE_BINDING, true, -1, -1);
    }

    // 1. Resolve named dependency requests & report missing bindings
    unsafe {
      for (let r: i32 = 0; r < this.reqCount; r += 1) {
        let cons = this.reqConsumer[r];
        let target = this.findBindingRaw(this.reqNamePtrs[r], this.reqNameLens[r]);
        if (target < 0) {
          rep.pushDiag(DI_ERR_MISSING_BINDING, true, cons, r);
        } else {
          this.addDependency(cons, target);
        }
      }
    }

    // 2. Scope / lifetime inversion (captive dependency) checks
    unsafe {
      for (let e: i32 = 0; e < this.edgeCount; e += 1) {
        let u = this.edgeFrom[e];
        let v = this.edgeTo[e];
        if (u < 0 || u >= n || v < 0 || v >= n) {
          rep.pushDiag(DI_ERR_MISSING_BINDING, true, u, v);
          continue;
        }
        let uScope = this.nodeScopes[u];
        let vScope = this.nodeScopes[v];
        if (uScope > vScope) {
          if (vScope == DI_SCOPE_TRANSIENT && !this.strictTransient && uScope == DI_SCOPE_SINGLETON) {
            rep.pushDiag(DI_WARN_SINGLETON_TRANSIENT, false, u, v);
          } else if (vScope != DI_SCOPE_TRANSIENT || this.strictTransient) {
            rep.pushDiag(DI_ERR_SCOPE_INVERSION, true, u, v);
          }
        }
      }
    }

    // 3. Tarjan SCC cycle detection
    if (n > 0) {
      unsafe {
        this.tjIndices = alloc((n as usize) * 4) as i32*;
        this.tjLowlink = alloc((n as usize) * 4) as i32*;
        this.tjOnStack = alloc(n as usize) as u8*;
        this.tjStack = alloc((n as usize) * 4) as i32*;
        for (let i: i32 = 0; i < n; i += 1) {
          this.tjIndices[i] = -1;
          this.tjLowlink[i] = 0;
          this.tjOnStack[i] = 0u8;
        }
        this.tjIndex = 0;
        this.tjTop = 0;
        for (let i: i32 = 0; i < n; i += 1) {
          if (this.tjIndices[i] < 0) {
            this.tarjanStrongConnect(i, rep);
          }
        }
      }
    }

    return rep;
  }
}
