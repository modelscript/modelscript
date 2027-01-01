// SPDX-License-Identifier: AGPL-3.0-or-later
// Interprocedural Call-String Summary Tables & Abstract Heap Modeling.
// Built on alias-domain.ms (AliasSolver / Steensgaard+Andersen points-to lattice).
// Provides:
//   - CallString: bounded k-CFA call-site context (hash/equals/push)
//   - IpCallGraph & Tarjan SCC bottom-up decomposition
//   - IpFnSummary & CallStringSummaryTable (parameter roles, return alias/null/interval/err)
//   - AbstractHeap: field-sensitive abstract heap built on AliasSolver
// Zero generics; Stage-0 bootstrap compatible.
import { alloc } from "@modelscript/std/mem/arena";
import {
  ALIAS_MAY,
  ALIAS_MUST,
  ALIAS_NO,
  ALLOC_GLOBAL,
  ALLOC_HEAP,
  ALLOC_PARAM,
  ALLOC_STACK,
  aliasNullJoin,
  AliasSolver,
  NULL_MAYBE,
  NULL_MUST,
  NULL_NONNULL,
  NULL_UNKNOWN,
  SITE_ALIVE,
  SITE_FREED,
  SITE_MOVED,
} from "./alias-domain";

export const MAX_CALL_STRING_DEPTH: i32 = 4;

// Parameter effect / ownership role bitflags
export const IP_ROLE_READ: i32 = 1;
export const IP_ROLE_WRITE: i32 = 2;
export const IP_ROLE_FREE: i32 = 4;
export const IP_ROLE_MOVE: i32 = 8;
export const IP_ROLE_ESCAPE: i32 = 16;
export const IP_ROLE_RETURN_ALIAS: i32 = 32;

// ─── 1. Bounded Call-String Context (k-CFA) ──────────────────────────────────

export class CallString {
  sites: i32*;
  len: i32;

  constructor() {
    this.len = 0;
    unsafe {
      this.sites = alloc((MAX_CALL_STRING_DEPTH as usize) * 4) as i32*;
      for (let i = 0; i < MAX_CALL_STRING_DEPTH; i += 1) {
        this.sites[i] = -1;
      }
    }
  }

  push(callSiteId: i32): CallString {
    let next = new CallString();
    let keep = this.len if this.len < (MAX_CALL_STRING_DEPTH - 1) else (MAX_CALL_STRING_DEPTH - 1);
    let start = this.len - keep;
    unsafe {
      let pos = 0;
      for (let i = 0; i < keep; i += 1) {
        next.sites[pos] = this.sites[start + i];
        pos += 1;
      }
      next.sites[pos] = callSiteId;
      next.len = pos + 1;
    }
    return next;
  }

  hash(): u64 {
    let h: u64 = 14695981039346656037 as u64;
    unsafe {
      for (let i = 0; i < this.len; i += 1) {
        let v = this.sites[i] as u64;
        h = (h ^ v) * (1099511628211 as u64);
      }
    }
    return h;
  }

  equals(other: CallString): bool {
    if (this.len != other.len) return false;
    unsafe {
      for (let i = 0; i < this.len; i += 1) {
        if (this.sites[i] != other.sites[i]) return false;
      }
    }
    return true;
  }
}

// ─── 2. Call Graph & Tarjan SCC Decomposition ────────────────────────────────

export class IpCallGraph {
  numNodes: i32;
  adj: u8*;

  constructor(numNodes: i32) {
    let n = numNodes if numNodes > 0 else 1;
    this.numNodes = n;
    unsafe {
      this.adj = alloc((n as usize) * (n as usize)) as u8*;
      for (let i = 0; i < n * n; i += 1) this.adj[i] = 0 as u8;
    }
  }

  addEdge(caller: i32, callee: i32): void {
    if (caller < 0 || caller >= this.numNodes || callee < 0 || callee >= this.numNodes) return;
    unsafe { this.adj[caller * this.numNodes + callee] = 1 as u8; }
  }

  hasEdge(caller: i32, callee: i32): bool {
    if (caller < 0 || caller >= this.numNodes || callee < 0 || callee >= this.numNodes) return false;
    unsafe { return this.adj[caller * this.numNodes + callee] != (0 as u8); }
  }
}

export class IpSccDecomp {
  numNodes: i32;
  sccCount: i32;
  nodeScc: i32*;
  sccSize: i32*;
  sccNodes: i32*;
  sccOffset: i32*;

  constructor(numNodes: i32) {
    let n = numNodes if numNodes > 0 else 1;
    this.numNodes = n;
    this.sccCount = 0;
    unsafe {
      this.nodeScc = alloc((n as usize) * 4) as i32*;
      this.sccSize = alloc((n as usize) * 4) as i32*;
      this.sccNodes = alloc((n as usize) * 4) as i32*;
      this.sccOffset = alloc((n as usize) * 4) as i32*;
      for (let i = 0; i < n; i += 1) {
        this.nodeScc[i] = -1;
        this.sccSize[i] = 0;
        this.sccNodes[i] = -1;
        this.sccOffset[i] = 0;
      }
    }
  }
}

function ipTarjanDfs(
  cg: IpCallGraph,
  v: i32,
  indices: i32*,
  lowlink: i32*,
  onStack: u8*,
  stack: i32*,
  state: i32*,
  dec: IpSccDecomp
): void {
  let n = cg.numNodes;
  unsafe {
    let idx = state[0];
    indices[v] = idx;
    lowlink[v] = idx;
    state[0] = idx + 1;
    stack[state[1]] = v;
    state[1] = state[1] + 1;
    onStack[v] = 1 as u8;

    for (let w = 0; w < n; w += 1) {
      if (cg.adj[v * n + w] == (0 as u8)) continue;
      if (indices[w] == -1) {
        ipTarjanDfs(cg, w, indices, lowlink, onStack, stack, state, dec);
        if (lowlink[w] < lowlink[v]) lowlink[v] = lowlink[w];
      } else if (onStack[w] != (0 as u8)) {
        if (indices[w] < lowlink[v]) lowlink[v] = indices[w];
      }
    }

    if (lowlink[v] == indices[v]) {
      let sccId = dec.sccCount;
      dec.sccOffset[sccId] = state[2];
      let sz = 0;
      while (state[1] > 0) {
        state[1] = state[1] - 1;
        let w = stack[state[1]];
        onStack[w] = 0 as u8;
        dec.nodeScc[w] = sccId;
        dec.sccNodes[state[2]] = w;
        state[2] = state[2] + 1;
        sz += 1;
        if (w == v) break;
      }
      dec.sccSize[sccId] = sz;
      dec.sccCount = sccId + 1;
    }
  }
}

export function computeIpCallGraphSccs(cg: IpCallGraph): IpSccDecomp {
  let n = cg.numNodes;
  let dec = new IpSccDecomp(n);
  unsafe {
    let indices = alloc((n as usize) * 4) as i32*;
    let lowlink = alloc((n as usize) * 4) as i32*;
    let onStack = alloc(n as usize) as u8*;
    let stack = alloc((n as usize) * 4) as i32*;
    let state = alloc(12 as usize) as i32*;
    state[0] = 0;
    state[1] = 0;
    state[2] = 0;
    for (let i = 0; i < n; i += 1) {
      indices[i] = -1;
      lowlink[i] = -1;
      onStack[i] = 0 as u8;
    }
    for (let v = 0; v < n; v += 1) {
      if (indices[v] == -1) {
        ipTarjanDfs(cg, v, indices, lowlink, onStack, stack, state, dec);
      }
    }
  }
  return dec;
}

// ─── 3. Interprocedural Function Summary & Call-String Table ─────────────────

export class IpFnSummary {
  fnId: i32;
  ctxHash: u64;
  paramCount: i32;
  paramRoles: i32*;
  returnNullState: i32;
  returnEscapes: bool;
  returnAliasParam: i32; // -1 if none/fresh
  returnAllocKind: i32;  // -1 if none, else ALLOC_HEAP / ALLOC_STACK / ...
  returnAllocSizeLo: i64;
  returnAllocSizeHi: i64;
  hasReturnIv: bool;
  returnIvLo: i64;
  returnIvHi: i64;
  errScale: f64*;
  errAdd: f64*;

  constructor(fnId: i32, ctxHash: u64, paramCount: i32) {
    let pc = paramCount if paramCount > 0 else 0;
    let allocPc = pc if pc > 0 else 1;
    this.fnId = fnId;
    this.ctxHash = ctxHash;
    this.paramCount = pc;
    this.returnNullState = NULL_UNKNOWN;
    this.returnEscapes = false;
    this.returnAliasParam = -1;
    this.returnAllocKind = -1;
    this.returnAllocSizeLo = 0 as i64;
    this.returnAllocSizeHi = 0 as i64;
    this.hasReturnIv = false;
    this.returnIvLo = 0 as i64;
    this.returnIvHi = 0 as i64;
    unsafe {
      this.paramRoles = alloc((allocPc as usize) * 4) as i32*;
      this.errScale = alloc((allocPc as usize) * 8) as f64*;
      this.errAdd = alloc((allocPc as usize) * 8) as f64*;
      for (let i = 0; i < allocPc; i += 1) {
        this.paramRoles[i] = 0;
        this.errScale[i] = 0.0;
        this.errAdd[i] = 0.0;
      }
    }
  }

  orParamRole(paramIdx: i32, role: i32): void {
    if (paramIdx < 0 || paramIdx >= this.paramCount) return;
    unsafe { this.paramRoles[paramIdx] = this.paramRoles[paramIdx] | role; }
  }

  getParamRole(paramIdx: i32): i32 {
    if (paramIdx < 0 || paramIdx >= this.paramCount) return 0;
    unsafe { return this.paramRoles[paramIdx]; }
  }

  setReturnInterval(lo: i64, hi: i64): void {
    this.hasReturnIv = true;
    this.returnIvLo = lo;
    this.returnIvHi = hi;
  }

  setReturnAlloc(kind: i32, sizeLo: i64, sizeHi: i64): void {
    this.returnAllocKind = kind;
    this.returnAllocSizeLo = sizeLo;
    this.returnAllocSizeHi = sizeHi;
  }

  // Monotone join of two summaries for the same (fnId, ctxHash). Returns true if changed.
  joinFrom(other: IpFnSummary): bool {
    let changed = false;
    let pc = this.paramCount if this.paramCount < other.paramCount else other.paramCount;
    unsafe {
      for (let i = 0; i < pc; i += 1) {
        let oldR = this.paramRoles[i];
        let nextR = oldR | other.paramRoles[i];
        if (nextR != oldR) {
          this.paramRoles[i] = nextR;
          changed = true;
        }
        if (other.errScale[i] > this.errScale[i]) {
          this.errScale[i] = other.errScale[i];
          changed = true;
        }
        if (other.errAdd[i] > this.errAdd[i]) {
          this.errAdd[i] = other.errAdd[i];
          changed = true;
        }
      }
    }
    let nextNull = aliasNullJoin(this.returnNullState, other.returnNullState);
    if (nextNull != this.returnNullState) {
      this.returnNullState = nextNull;
      changed = true;
    }
    if (other.returnEscapes && !this.returnEscapes) {
      this.returnEscapes = true;
      changed = true;
    }
    if (other.hasReturnIv) {
      if (!this.hasReturnIv) {
        this.hasReturnIv = true;
        this.returnIvLo = other.returnIvLo;
        this.returnIvHi = other.returnIvHi;
        changed = true;
      } else {
        if (other.returnIvLo < this.returnIvLo) { this.returnIvLo = other.returnIvLo; changed = true; }
        if (other.returnIvHi > this.returnIvHi) { this.returnIvHi = other.returnIvHi; changed = true; }
      }
    }
    if (other.returnAllocKind >= 0) {
      if (this.returnAllocKind < 0) {
        this.returnAllocKind = other.returnAllocKind;
        this.returnAllocSizeLo = other.returnAllocSizeLo;
        this.returnAllocSizeHi = other.returnAllocSizeHi;
        changed = true;
      } else {
        if (other.returnAllocSizeLo < this.returnAllocSizeLo) {
          this.returnAllocSizeLo = other.returnAllocSizeLo;
          changed = true;
        }
        if (other.returnAllocSizeHi > this.returnAllocSizeHi) {
          this.returnAllocSizeHi = other.returnAllocSizeHi;
          changed = true;
        }
      }
    }
    return changed;
  }
}

export class CallStringSummaryTable {
  cap: i32;
  count: i32;
  fnIds: i32*;
  ctxHashes: u64*;
  entries: usize*;

  constructor(maxEntries: i32) {
    let c = maxEntries if maxEntries > 0 else 64;
    this.cap = c;
    this.count = 0;
    unsafe {
      this.fnIds = alloc((c as usize) * 4) as i32*;
      this.ctxHashes = alloc((c as usize) * 8) as u64*;
      this.entries = alloc((c as usize) * 8) as usize*;
    }
  }

  lookupByHash(fnId: i32, ctxHash: u64): IpFnSummary? {
    unsafe {
      for (let i = 0; i < this.count; i += 1) {
        if (this.fnIds[i] == fnId && this.ctxHashes[i] == ctxHash) {
          return this.entries[i] as IpFnSummary;
        }
      }
    }
    return null;
  }

  lookup(fnId: i32, cs: CallString): IpFnSummary? {
    return this.lookupByHash(fnId, cs.hash());
  }

  // Stores or joins summary into table. Returns true if entry was newly inserted or changed.
  insertOrJoin(summary: IpFnSummary): bool {
    let existing = this.lookupByHash(summary.fnId, summary.ctxHash);
    if (existing != null) {
      return existing.joinFrom(summary);
    }
    if (this.count >= this.cap) return false;
    let i = this.count;
    unsafe {
      this.fnIds[i] = summary.fnId;
      this.ctxHashes[i] = summary.ctxHash;
      this.entries[i] = summary as usize;
    }
    this.count = i + 1;
    return true;
  }
}

// ─── 4. Field-Sensitive Abstract Heap (Built on AliasSolver) ─────────────────

export class AbstractHeap {
  alias: AliasSolver;
  fieldCap: i32;
  fieldCount: i32;
  edgeSite: i32*;
  edgeField: i32*;
  edgeTargetMask: u64*;

  constructor(maxVars: i32, maxSites: i32, maxConstraints: i32) {
    this.alias = new AliasSolver(maxVars, maxSites, maxConstraints);
    let fc = 128;
    this.fieldCap = fc;
    this.fieldCount = 0;
    unsafe {
      this.edgeSite = alloc((fc as usize) * 4) as i32*;
      this.edgeField = alloc((fc as usize) * 4) as i32*;
      this.edgeTargetMask = alloc((fc as usize) * 8) as u64*;
    }
  }

  allocHeap(ptrVar: i32, sizeLo: i64, sizeHi: i64, isSummary: bool, line: i32): i32 {
    let sid = this.alias.registerAllocSite(ALLOC_HEAP, sizeLo, sizeHi, isSummary, line);
    if (sid >= 0) this.alias.addAddrOf(ptrVar, sid);
    return sid;
  }

  allocStack(ptrVar: i32, sizeBytes: i64, line: i32): i32 {
    let sid = this.alias.registerAllocSite(ALLOC_STACK, sizeBytes, sizeBytes, false, line);
    if (sid >= 0) this.alias.addAddrOf(ptrVar, sid);
    return sid;
  }

  assignCopy(dstVar: i32, srcVar: i32): void {
    this.alias.addCopy(dstVar, srcVar);
  }

  assignMustCopy(dstVar: i32, srcVar: i32): void {
    this.alias.addMustCopy(dstVar, srcVar);
  }

  assignNull(ptrVar: i32): void {
    this.alias.addNullAssign(ptrVar);
  }

  markNonNull(ptrVar: i32): void {
    this.alias.setNullState(ptrVar, NULL_NONNULL);
  }

  escapeVar(ptrVar: i32): void {
    this.alias.markVarEscaped(ptrVar);
  }

  findFieldEdge(siteId: i32, fieldId: i32): i32 {
    unsafe {
      for (let i = 0; i < this.fieldCount; i += 1) {
        if (this.edgeSite[i] == siteId && this.edgeField[i] == fieldId) return i;
      }
    }
    return -1;
  }

  storeField(basePtrVar: i32, fieldId: i32, valPtrVar: i32): void {
    this.alias.addStore(basePtrVar, valPtrVar);
    this.alias.solve();
    let valMask = this.alias.ptsWord(valPtrVar, 0);
    if (valMask == (0 as u64)) return;
    let baseMask = this.alias.ptsWord(basePtrVar, 0);
    for (let s = 0; s < 64 && s < this.alias.siteCount; s += 1) {
      if ((baseMask & ((1 as u64) << (s as u64))) == (0 as u64)) continue;
      let idx = this.findFieldEdge(s, fieldId);
      if (idx >= 0) {
        unsafe { this.edgeTargetMask[idx] = this.edgeTargetMask[idx] | valMask; }
      } else if (this.fieldCount < this.fieldCap) {
        let ni = this.fieldCount;
        unsafe {
          this.edgeSite[ni] = s;
          this.edgeField[ni] = fieldId;
          this.edgeTargetMask[ni] = valMask;
        }
        this.fieldCount = ni + 1;
      }
    }
  }

  loadField(dstPtrVar: i32, basePtrVar: i32, fieldId: i32): void {
    this.alias.solve();
    let baseMask = this.alias.ptsWord(basePtrVar, 0);
    let foundAny = false;
    for (let s = 0; s < 64 && s < this.alias.siteCount; s += 1) {
      if ((baseMask & ((1 as u64) << (s as u64))) == (0 as u64)) continue;
      let idx = this.findFieldEdge(s, fieldId);
      if (idx < 0) continue;
      unsafe {
        let tm = this.edgeTargetMask[idx];
        for (let t = 0; t < 64 && t < this.alias.siteCount; t += 1) {
          if ((tm & ((1 as u64) << (t as u64))) != (0 as u64)) {
            this.alias.addAddrOf(dstPtrVar, t);
            foundAny = true;
          }
        }
      }
    }
    if (!foundAny) {
      this.alias.addLoad(dstPtrVar, basePtrVar);
    }
  }

  // Marks target allocation site(s) freed. Returns true if a single site was definitively freed.
  freeVar(ptrVar: i32): bool {
    this.alias.solve();
    let s = this.alias.singletonSite(ptrVar);
    if (s >= 0) {
      this.alias.setSiteState(s, SITE_FREED);
      return true;
    }
    // Weak update on all may-target sites
    for (let sid = 0; sid < this.alias.siteCount; sid += 1) {
      if (this.alias.mayPointToSite(ptrVar, sid)) {
        this.alias.setSiteState(sid, SITE_FREED);
      }
    }
    return false;
  }

  moveVar(ptrVar: i32): bool {
    this.alias.solve();
    let s = this.alias.singletonSite(ptrVar);
    if (s >= 0) {
      this.alias.setSiteState(s, SITE_MOVED);
      return true;
    }
    return false;
  }

  solve(): i32 {
    return this.alias.solve();
  }

  computeIslands(): AliasIslandPartition {
    return computeAliasIslands(this);
  }

  queryAlias(v1: i32, v2: i32): i32 {
    this.alias.solve();
    return this.alias.queryAlias(v1, v2);
  }

  isMayAlias(v1: i32, v2: i32): bool {
    return this.queryAlias(v1, v2) != ALIAS_NO;
  }

  isMustAlias(v1: i32, v2: i32): bool {
    return this.queryAlias(v1, v2) == ALIAS_MUST;
  }

  // Applies a callee summary at a call site, propagating escapes/frees/moves/return aliases.
  applyCallSummary(summary: IpFnSummary, argVars: i32*, argCount: i32, retVar: i32, line: i32): i32 {
    this.alias.solve();
    let n = argCount if argCount < summary.paramCount else summary.paramCount;
    for (let i = 0; i < n; i += 1) {
      unsafe {
        let av = argVars[i];
        let role = summary.getParamRole(i);
        if ((role & IP_ROLE_ESCAPE) != 0) {
          this.escapeVar(av);
        }
        if ((role & IP_ROLE_FREE) != 0) {
          this.freeVar(av);
        }
        if ((role & IP_ROLE_MOVE) != 0) {
          this.moveVar(av);
        }
      }
    }
    let retSite = -1;
    if (retVar >= 0) {
      if (summary.returnAllocKind >= 0) {
        retSite = this.alias.registerAllocSite(
          summary.returnAllocKind,
          summary.returnAllocSizeLo,
          summary.returnAllocSizeHi,
          false,
          line
        );
        if (retSite >= 0) {
          this.alias.addAddrOf(retVar, retSite);
        }
      }
      if (summary.returnAliasParam >= 0 && summary.returnAliasParam < argCount) {
        unsafe { this.assignCopy(retVar, argVars[summary.returnAliasParam]); }
      }
      if (summary.returnNullState != NULL_UNKNOWN) {
        this.alias.setNullState(retVar, aliasNullJoin(this.alias.getNullState(retVar), summary.returnNullState));
      }
      if (summary.returnEscapes) {
        this.escapeVar(retVar);
      }
    }
    this.alias.solve();
    return retSite;
  }
}

// ─── 5. Connected Alias Islands (Union-Find over Sites & Field Edges) ────────

export class AliasIslandPartition {
  siteCount: i32;
  islandCount: i32;
  siteIsland: i32*;
  islandSize: i32*;
  islandEscaped: u8*;
  islandPtrVarCount: i32*;

  constructor(siteCount: i32) {
    let sc = siteCount if siteCount > 0 else 0;
    let allocSc = sc if sc > 0 else 1;
    this.siteCount = sc;
    this.islandCount = 0;
    unsafe {
      this.siteIsland = alloc((allocSc as usize) * 4) as i32*;
      this.islandSize = alloc((allocSc as usize) * 4) as i32*;
      this.islandEscaped = alloc(allocSc as usize) as u8*;
      this.islandPtrVarCount = alloc((allocSc as usize) * 4) as i32*;
      for (let i = 0; i < allocSc; i += 1) {
        this.siteIsland[i] = -1;
        this.islandSize[i] = 0;
        this.islandEscaped[i] = 0 as u8;
        this.islandPtrVarCount[i] = 0;
      }
    }
  }

  islandOfSite(siteId: i32): i32 {
    if (siteId < 0 || siteId >= this.siteCount) return -1;
    unsafe { return this.siteIsland[siteId]; }
  }

  islandOfVar(heap: AbstractHeap, varId: i32): i32 {
    let solver = heap.alias;
    if (varId < 0 || varId >= solver.varCap || this.siteCount <= 0) return -1;
    let wc = solver.wordCount;
    unsafe {
      let base = varId * wc;
      for (let w = 0; w < wc; w += 1) {
        let bits = solver.varPts[base + w];
        if (bits == (0 as u64)) continue;
        for (let b = 0; b < 64; b += 1) {
          if ((bits & ((1 as u64) << (b as u64))) == (0 as u64)) continue;
          let sid = w * 64 + b;
          if (sid < this.siteCount) {
            return this.siteIsland[sid];
          }
        }
      }
    }
    return -1;
  }

  sameIslandSites(s1: i32, s2: i32): bool {
    let i1 = this.islandOfSite(s1);
    let i2 = this.islandOfSite(s2);
    return i1 >= 0 && i1 == i2;
  }

  isIslandEscaped(islandId: i32): bool {
    if (islandId < 0 || islandId >= this.islandCount) return true;
    unsafe { return this.islandEscaped[islandId] != (0 as u8); }
  }

  isIslandUniqueForVar(heap: AbstractHeap, varId: i32): bool {
    let solver = heap.alias;
    if (varId < 0 || varId >= solver.varCap) return false;
    let isl = this.islandOfVar(heap, varId);
    if (isl < 0 || isl >= this.islandCount) return false;
    unsafe {
      if (this.islandEscaped[isl] != (0 as u8)) return false;
      if (this.islandPtrVarCount[isl] != 1) return false;
    }
    // Verify no site in this island is freed or moved.
    unsafe {
      for (let s = 0; s < this.siteCount; s += 1) {
        if (this.siteIsland[s] == isl) {
          let st = solver.siteState[s];
          if (st == SITE_FREED || st == SITE_MOVED) return false;
        }
      }
    }
    return true;
  }
}

function islUfFind(parents: i32*, x: i32): i32 {
  let cur = x;
  unsafe {
    while (parents[cur] != cur) {
      let p = parents[cur];
      parents[cur] = parents[p];
      cur = p;
    }
  }
  return cur;
}

function islUfUnion(parents: i32*, ranks: i32*, a: i32, b: i32): void {
  let ra = islUfFind(parents, a);
  let rb = islUfFind(parents, b);
  if (ra == rb) return;
  unsafe {
    let rka = ranks[ra];
    let rkb = ranks[rb];
    if (rka < rkb) {
      parents[ra] = rb;
    } else if (rka > rkb) {
      parents[rb] = ra;
    } else {
      parents[rb] = ra;
      ranks[ra] = rka + 1;
    }
  }
}

// Partitions all abstract allocation sites in `heap` into connected alias islands
// over: (1) explicit field-reference edges, (2) Andersen site points-to edges,
// and (3) co-aliasing through any variable pointing to multiple sites.
export function computeAliasIslands(heap: AbstractHeap): AliasIslandPartition {
  heap.alias.solve();
  let solver = heap.alias;
  let sc = solver.siteCount;
  let part = new AliasIslandPartition(sc);
  if (sc <= 0) return part;

  let wc = solver.wordCount;
  unsafe {
    let parents = alloc((sc as usize) * 4) as i32*;
    let ranks = alloc((sc as usize) * 4) as i32*;
    let rootToIsl = alloc((sc as usize) * 4) as i32*;
    for (let s = 0; s < sc; s += 1) {
      parents[s] = s;
      ranks[s] = 0;
      rootToIsl[s] = -1;
    }

    // 1. Field-reference edges: edgeSite[i].field -> target bit in edgeTargetMask[i].
    for (let i = 0; i < heap.fieldCount; i += 1) {
      let src = heap.edgeSite[i];
      if (src < 0 || src >= sc) continue;
      let tm = heap.edgeTargetMask[i];
      if (tm == (0 as u64)) continue;
      for (let b = 0; b < 64 && b < sc; b += 1) {
        if ((tm & ((1 as u64) << (b as u64))) != (0 as u64)) {
          islUfUnion(parents, ranks, src, b);
        }
      }
    }

    // 2. Site-to-site Andersen points-to edges.
    for (let s = 0; s < sc; s += 1) {
      let base = s * wc;
      for (let w = 0; w < wc; w += 1) {
        let bits = solver.sitePts[base + w];
        if (bits == (0 as u64)) continue;
        for (let b = 0; b < 64; b += 1) {
          if ((bits & ((1 as u64) << (b as u64))) == (0 as u64)) continue;
          let tgt = w * 64 + b;
          if (tgt < sc) {
            islUfUnion(parents, ranks, s, tgt);
          }
        }
      }
    }

    // 3. Variable co-aliasing: all sites in a variable's points-to set share an island.
    for (let v = 0; v < solver.varCap; v += 1) {
      let base = v * wc;
      let firstSite = -1;
      for (let w = 0; w < wc; w += 1) {
        let bits = solver.varPts[base + w];
        if (bits == (0 as u64)) continue;
        for (let b = 0; b < 64; b += 1) {
          if ((bits & ((1 as u64) << (b as u64))) == (0 as u64)) continue;
          let sid = w * 64 + b;
          if (sid < sc) {
            if (firstSite < 0) firstSite = sid;
            else islUfUnion(parents, ranks, firstSite, sid);
          }
        }
      }
    }

    // 4. Assign dense island IDs and accumulate site counts & escape flags.
    let nextIsl = 0;
    for (let s = 0; s < sc; s += 1) {
      let r = islUfFind(parents, s);
      let islId = rootToIsl[r];
      if (islId < 0) {
        islId = nextIsl;
        rootToIsl[r] = islId;
        nextIsl += 1;
      }
      part.siteIsland[s] = islId;
      part.islandSize[islId] = part.islandSize[islId] + 1;
      let sk = solver.siteKind[s];
      if (
        solver.siteEscaped[s] != (0 as u8) ||
        sk == ALLOC_GLOBAL ||
        sk == ALLOC_PARAM
      ) {
        part.islandEscaped[islId] = 1 as u8;
      }
    }
    part.islandCount = nextIsl;

    // 5. Count distinct variables referencing each island and propagate var escapes.
    let seenIsl = alloc((nextIsl as usize) * 4) as i32*;
    for (let i = 0; i < nextIsl; i += 1) seenIsl[i] = -1;
    for (let v = 0; v < solver.varCap; v += 1) {
      let base = v * wc;
      let vEsc = solver.varEscaped[v] != (0 as u8);
      for (let w = 0; w < wc; w += 1) {
        let bits = solver.varPts[base + w];
        if (bits == (0 as u64)) continue;
        for (let b = 0; b < 64; b += 1) {
          if ((bits & ((1 as u64) << (b as u64))) == (0 as u64)) continue;
          let sid = w * 64 + b;
          if (sid < sc) {
            let islId = part.siteIsland[sid];
            if (islId >= 0 && islId < nextIsl) {
              if (seenIsl[islId] != v) {
                seenIsl[islId] = v;
                part.islandPtrVarCount[islId] = part.islandPtrVarCount[islId] + 1;
              }
              if (vEsc) {
                part.islandEscaped[islId] = 1 as u8;
              }
            }
          }
        }
      }
    }
  }
  return part;
}

export function getVarIslandId(heap: AbstractHeap, varId: i32): i32 {
  let part = computeAliasIslands(heap);
  return part.islandOfVar(heap, varId);
}

export function areSitesInSameIsland(heap: AbstractHeap, s1: i32, s2: i32): bool {
  let part = computeAliasIslands(heap);
  return part.sameIslandSites(s1, s2);
}

export function areVarsInSameIsland(heap: AbstractHeap, v1: i32, v2: i32): bool {
  let part = computeAliasIslands(heap);
  let i1 = part.islandOfVar(heap, v1);
  let i2 = part.islandOfVar(heap, v2);
  return i1 >= 0 && i1 == i2;
}

export function isIslandClosedAndUnique(heap: AbstractHeap, rootVar: i32): bool {
  let part = computeAliasIslands(heap);
  return part.isIslandUniqueForVar(heap, rootVar);
}
