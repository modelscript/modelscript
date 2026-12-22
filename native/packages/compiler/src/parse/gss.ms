// SPDX-License-Identifier: AGPL-3.0-or-later
// Linear-memory Struct-of-Arrays Graph-Structured Stack (GSS) & RNGLR Core.
// Provides:
//   - Zero-allocation deterministic single-stack fast path (`detPush` / `detPop` / `promoteToGss`).
//   - O(1) open-addressed state+generation frontier hash merging (`mergeOrGetNode`).
//   - O(1) open-addressed edge deduplication (`addEdge` / `addEdgeEx`).
//   - Iterative k-step path enumeration with zero recursion (`enumeratePaths` / `enumerateEdgePaths`).
//   - RNGLR right-nullable reduction & epsilon-cycle suppression helpers.
//   - O(1) generation-tagged `reset()` for multi-parse reuse with zero leaks.
import { alloc, scratchAlloc } from "@modelscript/std/mem/arena";
import { copyBytes, zeroBytes } from "@modelscript/std/mem/bytes";

export const GSS_NONE: i32 = -1;

export const GSS_NODE_DETERMINISTIC: i32 = 1;
export const GSS_NODE_EPSILON: i32 = 2;
export const GSS_NODE_ACCEPTING: i32 = 4;

@inline
function gssLoadI32(base: usize, idx: i32): i32 {
  unsafe { let p = (base + ((idx as usize) * 4usize)) as i32*;
  return p[0]; }
}

@inline
function gssStoreI32(base: usize, idx: i32, val: i32): void {
  unsafe { let p = (base + ((idx as usize) * 4usize)) as i32*;
  p[0] = val; }
}

@inline
function gssCopyI32(dst: usize, src: usize, count: i32): void {
  if (count <= 0) return;
  copyBytes(dst, src, (count as usize) * 4usize);
}

@inline
function gssZeroI32(dst: usize, count: i32): void {
  if (count <= 0) return;
  zeroBytes(dst, (count as usize) * 4usize);
}

function gssNextPow2(n: i32): i32 {
  let c = 16;
  while (c < n) {
    if (c >= 1073741824) return c;
    c = c << 1;
  }
  return c;
}

@inline
function gssHashMix(h: i32, v: i32): i32 {
  let x = h ^ v;
  return x * 16777619;
}

@inline
function gssHash2(a: i32, b: i32): i32 {
  let h = gssHashMix(-2128831035, a);
  h = gssHashMix(h, b);
  return h ^ (h >> 16);
}

@inline
function gssHash3(a: i32, b: i32, c: i32): i32 {
  let h = gssHashMix(-2128831035, a);
  h = gssHashMix(h, b);
  h = gssHashMix(h, c);
  return h ^ (h >> 16);
}

export class Gss {
  // Node SoA buffers
  nodeStatePtr: usize;
  nodeGenPtr: usize;
  nodeFirstEdgePtr: usize;
  nodeEdgeCountPtr: usize;
  nodeDetParentPtr: usize;
  nodeReduceCountPtr: usize;
  nodeDepthPtr: usize;
  nodeFlagsPtr: usize;
  nodeCount: i32;
  nodeCap: i32;

  // Edge SoA buffers
  edgeTargetPtr: usize;
  edgeNextPtr: usize;
  edgeCstValPtr: usize;
  edgeStartOffPtr: usize;
  edgeEndOffPtr: usize;
  edgePrecScorePtr: usize;
  edgeReduceCountPtr: usize;
  edgeCount: i32;
  edgeCap: i32;

  // Open-addressed frontier hash table: (state, gen) -> nodeId
  frontierStatePtr: usize;
  frontierGenPtr: usize;
  frontierNodePtr: usize;
  frontierTagPtr: usize;
  frontierCap: i32;
  frontierMask: i32;
  frontierTag: i32;
  frontierUsed: i32;

  // Active & next frontier node-ID lists
  activeHeadsPtr: usize;
  nextHeadsPtr: usize;
  activeHeadCount: i32;
  nextHeadCount: i32;
  headListCap: i32;

  // Open-addressed edge deduplication table: (fromNode, toNode, cstVal) -> edgeId
  edgeHashFromPtr: usize;
  edgeHashToPtr: usize;
  edgeHashCstPtr: usize;
  edgeHashIdPtr: usize;
  edgeHashTagPtr: usize;
  edgeHashCap: i32;
  edgeHashMask: i32;
  edgeHashTag: i32;
  edgeHashUsed: i32;

  // Open-addressed RNGLR epsilon emission set: (state, gen, ruleId)
  epsHashStatePtr: usize;
  epsHashGenPtr: usize;
  epsHashRulePtr: usize;
  epsHashTagPtr: usize;
  epsHashCap: i32;
  epsHashMask: i32;
  epsHashTag: i32;
  epsHashUsed: i32;

  // Deterministic single-stack fast path
  detStatesPtr: usize;
  detCstValsPtr: usize;
  detGensPtr: usize;
  detStartsPtr: usize;
  detEndsPtr: usize;
  detLen: i32;
  detCap: i32;
  detMode: bool;
  detReduceCount: i32;
  detCurGen: i32;

  // Reusable iterative DFS stack for `enumeratePaths` / `enumerateEdgePaths`
  iterNodePtr: usize;
  iterEdgePtr: usize;
  iterPickedEdgePtr: usize;
  iterPickedValPtr: usize;
  iterCap: i32;

  // State & telemetry
  currentGen: i32;
  mergeCount: i32;
  edgeDedupCount: i32;
  epsDedupCount: i32;
  useScratch: bool;
  allocatedBytes: usize;

  constructor(initNodeCap: i32, initEdgeCap: i32) {
    this.useScratch = false;
    this.allocatedBytes = 0;
    this.initStorage(initNodeCap, initEdgeCap);
  }

  @alloc(ManualScratch)
  static createScratch(initNodeCap: i32, initEdgeCap: i32): Gss {
    unsafe { let g = scratchAlloc(sizeof(Gss) as usize) as Gss;
    g.useScratch = true;
    g.allocatedBytes = 0;
    g.initStorage(initNodeCap, initEdgeCap);
    return g; }
  }

  @alloc(ManualScratch)
  private allocBuf(bytes: usize): usize {
    this.allocatedBytes = this.allocatedBytes + bytes;
    if (this.useScratch) return scratchAlloc(bytes);
    return alloc(bytes);
  }

  @alloc(ManualScratch)
  private initStorage(initNodeCap: i32, initEdgeCap: i32): void {
    let nCap = initNodeCap if initNodeCap >= 16 else 64;
    let eCap = initEdgeCap if initEdgeCap >= 16 else 128;
    let fCap = gssNextPow2(nCap * 2);
    let ehCap = gssNextPow2(eCap * 2);
    let epCap = 64;
    let dCap = 64;
    let iCap = 64;
    let hCap = 64;

    let nBytes = (nCap as usize) * 4usize;
    this.nodeStatePtr = this.allocBuf(nBytes);
    this.nodeGenPtr = this.allocBuf(nBytes);
    this.nodeFirstEdgePtr = this.allocBuf(nBytes);
    this.nodeEdgeCountPtr = this.allocBuf(nBytes);
    this.nodeDetParentPtr = this.allocBuf(nBytes);
    this.nodeReduceCountPtr = this.allocBuf(nBytes);
    this.nodeDepthPtr = this.allocBuf(nBytes);
    this.nodeFlagsPtr = this.allocBuf(nBytes);
    this.nodeCount = 0;
    this.nodeCap = nCap;

    let eBytes = (eCap as usize) * 4usize;
    this.edgeTargetPtr = this.allocBuf(eBytes);
    this.edgeNextPtr = this.allocBuf(eBytes);
    this.edgeCstValPtr = this.allocBuf(eBytes);
    this.edgeStartOffPtr = this.allocBuf(eBytes);
    this.edgeEndOffPtr = this.allocBuf(eBytes);
    this.edgePrecScorePtr = this.allocBuf(eBytes);
    this.edgeReduceCountPtr = this.allocBuf(eBytes);
    this.edgeCount = 0;
    this.edgeCap = eCap;

    let fBytes = (fCap as usize) * 4usize;
    this.frontierStatePtr = this.allocBuf(fBytes);
    this.frontierGenPtr = this.allocBuf(fBytes);
    this.frontierNodePtr = this.allocBuf(fBytes);
    this.frontierTagPtr = this.allocBuf(fBytes);
    gssZeroI32(this.frontierTagPtr, fCap);
    this.frontierCap = fCap;
    this.frontierMask = fCap - 1;
    this.frontierTag = 1;
    this.frontierUsed = 0;

    let hBytes = (hCap as usize) * 4usize;
    this.activeHeadsPtr = this.allocBuf(hBytes);
    this.nextHeadsPtr = this.allocBuf(hBytes);
    this.activeHeadCount = 0;
    this.nextHeadCount = 0;
    this.headListCap = hCap;

    let ehBytes = (ehCap as usize) * 4usize;
    this.edgeHashFromPtr = this.allocBuf(ehBytes);
    this.edgeHashToPtr = this.allocBuf(ehBytes);
    this.edgeHashCstPtr = this.allocBuf(ehBytes);
    this.edgeHashIdPtr = this.allocBuf(ehBytes);
    this.edgeHashTagPtr = this.allocBuf(ehBytes);
    gssZeroI32(this.edgeHashTagPtr, ehCap);
    this.edgeHashCap = ehCap;
    this.edgeHashMask = ehCap - 1;
    this.edgeHashTag = 1;
    this.edgeHashUsed = 0;

    let epBytes = (epCap as usize) * 4usize;
    this.epsHashStatePtr = this.allocBuf(epBytes);
    this.epsHashGenPtr = this.allocBuf(epBytes);
    this.epsHashRulePtr = this.allocBuf(epBytes);
    this.epsHashTagPtr = this.allocBuf(epBytes);
    gssZeroI32(this.epsHashTagPtr, epCap);
    this.epsHashCap = epCap;
    this.epsHashMask = epCap - 1;
    this.epsHashTag = 1;
    this.epsHashUsed = 0;

    let dBytes = (dCap as usize) * 4usize;
    this.detStatesPtr = this.allocBuf(dBytes);
    this.detCstValsPtr = this.allocBuf(dBytes);
    this.detGensPtr = this.allocBuf(dBytes);
    this.detStartsPtr = this.allocBuf(dBytes);
    this.detEndsPtr = this.allocBuf(dBytes);
    this.detLen = 0;
    this.detCap = dCap;
    this.detMode = true;
    this.detReduceCount = 0;
    this.detCurGen = 0;

    let iBytes = (iCap as usize) * 4usize;
    this.iterNodePtr = this.allocBuf(iBytes);
    this.iterEdgePtr = this.allocBuf(iBytes);
    this.iterPickedEdgePtr = this.allocBuf(iBytes);
    this.iterPickedValPtr = this.allocBuf(iBytes);
    this.iterCap = iCap;

    this.currentGen = 0;
    this.mergeCount = 0;
    this.edgeDedupCount = 0;
    this.epsDedupCount = 0;
  }

  // O(1) reset for reuse across parses with zero new allocations.
  reset(): void {
    this.nodeCount = 0;
    this.edgeCount = 0;
    this.detLen = 0;
    this.detMode = true;
    this.detReduceCount = 0;
    this.detCurGen = 0;
    this.currentGen = 0;
    this.activeHeadCount = 0;
    this.nextHeadCount = 0;
    this.mergeCount = 0;
    this.edgeDedupCount = 0;
    this.epsDedupCount = 0;

    this.bumpFrontierTag();
    this.bumpEdgeHashTag();
    this.bumpEpsHashTag();
  }

  estimatedBytes(): usize {
    return this.allocatedBytes;
  }

  private bumpFrontierTag(): void {
    this.frontierTag += 1;
    if (this.frontierTag == 0) {
      this.frontierTag = 1;
      gssZeroI32(this.frontierTagPtr, this.frontierCap);
    }
    this.frontierUsed = 0;
  }

  private bumpEdgeHashTag(): void {
    this.edgeHashTag += 1;
    if (this.edgeHashTag == 0) {
      this.edgeHashTag = 1;
      gssZeroI32(this.edgeHashTagPtr, this.edgeHashCap);
    }
    this.edgeHashUsed = 0;
  }

  private bumpEpsHashTag(): void {
    this.epsHashTag += 1;
    if (this.epsHashTag == 0) {
      this.epsHashTag = 1;
      gssZeroI32(this.epsHashTagPtr, this.epsHashCap);
    }
    this.epsHashUsed = 0;
  }

  @alloc(ManualScratch)
  private growNodes(): void {
    let oldCap = this.nodeCap;
    let newCap = oldCap * 2;
    let oldCount = this.nodeCount;
    let newBytes = (newCap as usize) * 4usize;

    let nState = this.allocBuf(newBytes);
    let nGen = this.allocBuf(newBytes);
    let nFirst = this.allocBuf(newBytes);
    let nCnt = this.allocBuf(newBytes);
    let nParent = this.allocBuf(newBytes);
    let nRed = this.allocBuf(newBytes);
    let nDepth = this.allocBuf(newBytes);
    let nFlags = this.allocBuf(newBytes);

    gssCopyI32(nState, this.nodeStatePtr, oldCount);
    gssCopyI32(nGen, this.nodeGenPtr, oldCount);
    gssCopyI32(nFirst, this.nodeFirstEdgePtr, oldCount);
    gssCopyI32(nCnt, this.nodeEdgeCountPtr, oldCount);
    gssCopyI32(nParent, this.nodeDetParentPtr, oldCount);
    gssCopyI32(nRed, this.nodeReduceCountPtr, oldCount);
    gssCopyI32(nDepth, this.nodeDepthPtr, oldCount);
    gssCopyI32(nFlags, this.nodeFlagsPtr, oldCount);

    this.nodeStatePtr = nState;
    this.nodeGenPtr = nGen;
    this.nodeFirstEdgePtr = nFirst;
    this.nodeEdgeCountPtr = nCnt;
    this.nodeDetParentPtr = nParent;
    this.nodeReduceCountPtr = nRed;
    this.nodeDepthPtr = nDepth;
    this.nodeFlagsPtr = nFlags;
    this.nodeCap = newCap;
  }

  @alloc(ManualScratch)
  private growEdges(): void {
    let oldCap = this.edgeCap;
    let newCap = oldCap * 2;
    let oldCount = this.edgeCount;
    let newBytes = (newCap as usize) * 4usize;

    let nTarget = this.allocBuf(newBytes);
    let nNext = this.allocBuf(newBytes);
    let nCst = this.allocBuf(newBytes);
    let nStart = this.allocBuf(newBytes);
    let nEnd = this.allocBuf(newBytes);
    let nPrec = this.allocBuf(newBytes);
    let nRed = this.allocBuf(newBytes);

    gssCopyI32(nTarget, this.edgeTargetPtr, oldCount);
    gssCopyI32(nNext, this.edgeNextPtr, oldCount);
    gssCopyI32(nCst, this.edgeCstValPtr, oldCount);
    gssCopyI32(nStart, this.edgeStartOffPtr, oldCount);
    gssCopyI32(nEnd, this.edgeEndOffPtr, oldCount);
    gssCopyI32(nPrec, this.edgePrecScorePtr, oldCount);
    gssCopyI32(nRed, this.edgeReduceCountPtr, oldCount);

    this.edgeTargetPtr = nTarget;
    this.edgeNextPtr = nNext;
    this.edgeCstValPtr = nCst;
    this.edgeStartOffPtr = nStart;
    this.edgeEndOffPtr = nEnd;
    this.edgePrecScorePtr = nPrec;
    this.edgeReduceCountPtr = nRed;
    this.edgeCap = newCap;
  }

  @alloc(ManualScratch)
  private growFrontierHash(): void {
    let oldCap = this.frontierCap;
    let newCap = oldCap * 2;
    let newMask = newCap - 1;
    let newBytes = (newCap as usize) * 4usize;
    let tagVal = this.frontierTag;

    let oState = this.frontierStatePtr;
    let oGen = this.frontierGenPtr;
    let oNode = this.frontierNodePtr;
    let oTag = this.frontierTagPtr;

    let nState = this.allocBuf(newBytes);
    let nGen = this.allocBuf(newBytes);
    let nNode = this.allocBuf(newBytes);
    let nTag = this.allocBuf(newBytes);
    gssZeroI32(nTag, newCap);

    for (let i = 0; i < oldCap; i++) {
      if (gssLoadI32(oTag, i) == tagVal) {
        let st = gssLoadI32(oState, i);
        let gn = gssLoadI32(oGen, i);
        let nid = gssLoadI32(oNode, i);
        let slot = gssHash2(st, gn) & newMask;
        while (gssLoadI32(nTag, slot) == tagVal) {
          slot = (slot + 1) & newMask;
        }
        gssStoreI32(nTag, slot, tagVal);
        gssStoreI32(nState, slot, st);
        gssStoreI32(nGen, slot, gn);
        gssStoreI32(nNode, slot, nid);
      }
    }

    this.frontierStatePtr = nState;
    this.frontierGenPtr = nGen;
    this.frontierNodePtr = nNode;
    this.frontierTagPtr = nTag;
    this.frontierCap = newCap;
    this.frontierMask = newMask;
  }

  @alloc(ManualScratch)
  private growEdgeHash(): void {
    let oldCap = this.edgeHashCap;
    let newCap = oldCap * 2;
    let newMask = newCap - 1;
    let newBytes = (newCap as usize) * 4usize;
    let tagVal = this.edgeHashTag;

    let oFrom = this.edgeHashFromPtr;
    let oTo = this.edgeHashToPtr;
    let oCst = this.edgeHashCstPtr;
    let oId = this.edgeHashIdPtr;
    let oTag = this.edgeHashTagPtr;

    let nFrom = this.allocBuf(newBytes);
    let nTo = this.allocBuf(newBytes);
    let nCst = this.allocBuf(newBytes);
    let nId = this.allocBuf(newBytes);
    let nTag = this.allocBuf(newBytes);
    gssZeroI32(nTag, newCap);

    for (let i = 0; i < oldCap; i++) {
      if (gssLoadI32(oTag, i) == tagVal) {
        let fr = gssLoadI32(oFrom, i);
        let to = gssLoadI32(oTo, i);
        let cv = gssLoadI32(oCst, i);
        let eid = gssLoadI32(oId, i);
        let slot = gssHash3(fr, to, cv) & newMask;
        while (gssLoadI32(nTag, slot) == tagVal) {
          slot = (slot + 1) & newMask;
        }
        gssStoreI32(nTag, slot, tagVal);
        gssStoreI32(nFrom, slot, fr);
        gssStoreI32(nTo, slot, to);
        gssStoreI32(nCst, slot, cv);
        gssStoreI32(nId, slot, eid);
      }
    }

    this.edgeHashFromPtr = nFrom;
    this.edgeHashToPtr = nTo;
    this.edgeHashCstPtr = nCst;
    this.edgeHashIdPtr = nId;
    this.edgeHashTagPtr = nTag;
    this.edgeHashCap = newCap;
    this.edgeHashMask = newMask;
  }

  @alloc(ManualScratch)
  private growEpsHash(): void {
    let oldCap = this.epsHashCap;
    let newCap = oldCap * 2;
    let newMask = newCap - 1;
    let newBytes = (newCap as usize) * 4usize;
    let tagVal = this.epsHashTag;

    let oState = this.epsHashStatePtr;
    let oGen = this.epsHashGenPtr;
    let oRule = this.epsHashRulePtr;
    let oTag = this.epsHashTagPtr;

    let nState = this.allocBuf(newBytes);
    let nGen = this.allocBuf(newBytes);
    let nRule = this.allocBuf(newBytes);
    let nTag = this.allocBuf(newBytes);
    gssZeroI32(nTag, newCap);

    for (let i = 0; i < oldCap; i++) {
      if (gssLoadI32(oTag, i) == tagVal) {
        let st = gssLoadI32(oState, i);
        let gn = gssLoadI32(oGen, i);
        let rl = gssLoadI32(oRule, i);
        let slot = gssHash3(st, gn, rl) & newMask;
        while (gssLoadI32(nTag, slot) == tagVal) {
          slot = (slot + 1) & newMask;
        }
        gssStoreI32(nTag, slot, tagVal);
        gssStoreI32(nState, slot, st);
        gssStoreI32(nGen, slot, gn);
        gssStoreI32(nRule, slot, rl);
      }
    }

    this.epsHashStatePtr = nState;
    this.epsHashGenPtr = nGen;
    this.epsHashRulePtr = nRule;
    this.epsHashTagPtr = nTag;
    this.epsHashCap = newCap;
    this.epsHashMask = newMask;
  }

  @alloc(ManualScratch)
  private growDetStack(): void {
    let newCap = this.detCap * 2;
    let cnt = this.detLen;
    let newBytes = (newCap as usize) * 4usize;

    let nStates = this.allocBuf(newBytes);
    let nCsts = this.allocBuf(newBytes);
    let nGens = this.allocBuf(newBytes);
    let nStarts = this.allocBuf(newBytes);
    let nEnds = this.allocBuf(newBytes);

    gssCopyI32(nStates, this.detStatesPtr, cnt);
    gssCopyI32(nCsts, this.detCstValsPtr, cnt);
    gssCopyI32(nGens, this.detGensPtr, cnt);
    gssCopyI32(nStarts, this.detStartsPtr, cnt);
    gssCopyI32(nEnds, this.detEndsPtr, cnt);

    this.detStatesPtr = nStates;
    this.detCstValsPtr = nCsts;
    this.detGensPtr = nGens;
    this.detStartsPtr = nStarts;
    this.detEndsPtr = nEnds;
    this.detCap = newCap;
  }

  @alloc(ManualScratch)
  private growHeadLists(): void {
    let newCap = this.headListCap * 2;
    let newBytes = (newCap as usize) * 4usize;
    let nActive = this.allocBuf(newBytes);
    let nNext = this.allocBuf(newBytes);
    gssCopyI32(nActive, this.activeHeadsPtr, this.activeHeadCount);
    gssCopyI32(nNext, this.nextHeadsPtr, this.nextHeadCount);
    this.activeHeadsPtr = nActive;
    this.nextHeadsPtr = nNext;
    this.headListCap = newCap;
  }

  @alloc(ManualScratch)
  private ensureIterCap(need: i32): void {
    if (need <= this.iterCap) return;
    let newCap = this.iterCap;
    while (newCap < need) {
      newCap = newCap * 2;
    }
    let newBytes = (newCap as usize) * 4usize;
    this.iterNodePtr = this.allocBuf(newBytes);
    this.iterEdgePtr = this.allocBuf(newBytes);
    this.iterPickedEdgePtr = this.allocBuf(newBytes);
    this.iterPickedValPtr = this.allocBuf(newBytes);
    this.iterCap = newCap;
  }

  // ========================================================================
  // Zero-allocation deterministic single-stack fast path
  // ========================================================================

  isDeterministic(): bool {
    return this.detMode;
  }

  detDepth(): i32 {
    return this.detLen;
  }

  detTopState(): i32 {
    if (this.detLen <= 0) return GSS_NONE;
    return gssLoadI32(this.detStatesPtr, this.detLen - 1);
  }

  detTopCst(): i32 {
    if (this.detLen <= 0) return GSS_NONE;
    return gssLoadI32(this.detCstValsPtr, this.detLen - 1);
  }

  detStateAt(idx: i32): i32 {
    if (idx < 0 || idx >= this.detLen) return GSS_NONE;
    return gssLoadI32(this.detStatesPtr, idx);
  }

  detCstAt(idx: i32): i32 {
    if (idx < 0 || idx >= this.detLen) return GSS_NONE;
    return gssLoadI32(this.detCstValsPtr, idx);
  }

  detGenAt(idx: i32): i32 {
    if (idx < 0 || idx >= this.detLen) return GSS_NONE;
    return gssLoadI32(this.detGensPtr, idx);
  }

  detStartAt(idx: i32): i32 {
    if (idx < 0 || idx >= this.detLen) return -1;
    return gssLoadI32(this.detStartsPtr, idx);
  }

  detEndAt(idx: i32): i32 {
    if (idx < 0 || idx >= this.detLen) return -1;
    return gssLoadI32(this.detEndsPtr, idx);
  }

  detSetTop(state: i32, cstVal: i32): void {
    if (this.detLen <= 0) return;
    let idx = this.detLen - 1;
    gssStoreI32(this.detStatesPtr, idx, state);
    gssStoreI32(this.detCstValsPtr, idx, cstVal);
  }

  detPush(state: i32, cstVal: i32): void {
    let idx = this.detLen;
    if (idx >= this.detCap) this.growDetStack();
    gssStoreI32(this.detStatesPtr, idx, state);
    gssStoreI32(this.detCstValsPtr, idx, cstVal);
    gssStoreI32(this.detGensPtr, idx, idx);
    gssStoreI32(this.detStartsPtr, idx, -1);
    gssStoreI32(this.detEndsPtr, idx, -1);
    this.detLen = idx + 1;
    this.detCurGen = idx;
  }

  detPushEx(state: i32, cstVal: i32, startOff: i32, endOff: i32): void {
    let idx = this.detLen;
    if (idx >= this.detCap) this.growDetStack();
    gssStoreI32(this.detStatesPtr, idx, state);
    gssStoreI32(this.detCstValsPtr, idx, cstVal);
    gssStoreI32(this.detGensPtr, idx, idx);
    gssStoreI32(this.detStartsPtr, idx, startOff);
    gssStoreI32(this.detEndsPtr, idx, endOff);
    this.detLen = idx + 1;
    this.detCurGen = idx;
  }

  detPushAt(state: i32, cstVal: i32, gen: i32, startOff: i32, endOff: i32): void {
    let idx = this.detLen;
    if (idx >= this.detCap) this.growDetStack();
    gssStoreI32(this.detStatesPtr, idx, state);
    gssStoreI32(this.detCstValsPtr, idx, cstVal);
    gssStoreI32(this.detGensPtr, idx, gen);
    gssStoreI32(this.detStartsPtr, idx, startOff);
    gssStoreI32(this.detEndsPtr, idx, endOff);
    this.detLen = idx + 1;
    this.detCurGen = gen;
  }

  detPop(count: i32): void {
    if (count <= 0) return;
    if (count >= this.detLen) {
      this.detLen = 0;
      this.detCurGen = 0;
    } else {
      this.detLen -= count;
      this.detCurGen = gssLoadI32(this.detGensPtr, this.detLen - 1);
    }
  }

  // Promotes the deterministic single stack into the full GSS (idempotent).
  // Returns the top GSS node ID (or GSS_NONE if the stack was empty).
  promoteToGss(): i32 {
    return this.promoteToGssAt(-1);
  }

  promoteToGssAt(topGen: i32): i32 {
    if (!this.detMode) {
      if (this.activeHeadCount > 0) return gssLoadI32(this.activeHeadsPtr, 0);
      if (this.nodeCount > 0) return this.nodeCount - 1;
      return GSS_NONE;
    }
    this.detMode = false;
    let dLen = this.detLen;
    if (dLen <= 0) {
      this.activeHeadCount = 0;
      return GSS_NONE;
    }

    let prevNode = GSS_NONE;
    for (let i = 0; i < dLen; i++) {
      let st = gssLoadI32(this.detStatesPtr, i);
      let cv = gssLoadI32(this.detCstValsPtr, i);
      let gn = gssLoadI32(this.detGensPtr, i);
      let sOff = gssLoadI32(this.detStartsPtr, i);
      let eOff = gssLoadI32(this.detEndsPtr, i);

      let isTop = i == dLen - 1;
      if (isTop && topGen >= 0) {
        gn = topGen;
      }

      // Historical interior frames use allocNode to guarantee zero accidental
      // collapse/self-loops even when caller reuses generation values.
      // Only the live top frame enters the frontier merge table.
      let nid = this.mergeOrGetNode(st, gn) if isTop else this.allocNode(st, gn);
      gssStoreI32(this.nodeDetParentPtr, nid, prevNode);
      gssStoreI32(this.nodeDepthPtr, nid, i + 1);
      gssStoreI32(this.nodeFlagsPtr, nid, GSS_NODE_DETERMINISTIC);
      if (isTop) {
        gssStoreI32(this.nodeReduceCountPtr, nid, this.detReduceCount);
        this.currentGen = gn;
      }
      if (prevNode >= 0) {
        this.addEdge(nid, prevNode, cv, sOff, eOff);
      }
      prevNode = nid;
    }

    this.activeHeadCount = 0;
    this.pushActiveHead(prevNode);
    return prevNode;
  }

  // ========================================================================
  // Nodes & O(1) Frontier State-Hash Merging
  // ========================================================================

  allocNode(state: i32, gen: i32): i32 {
    this.detMode = false;
    let id = this.nodeCount;
    if (id >= this.nodeCap) this.growNodes();
    this.nodeCount = id + 1;
    gssStoreI32(this.nodeStatePtr, id, state);
    gssStoreI32(this.nodeGenPtr, id, gen);
    gssStoreI32(this.nodeFirstEdgePtr, id, GSS_NONE);
    gssStoreI32(this.nodeEdgeCountPtr, id, 0);
    gssStoreI32(this.nodeDetParentPtr, id, GSS_NONE);
    gssStoreI32(this.nodeReduceCountPtr, id, 0);
    gssStoreI32(this.nodeDepthPtr, id, 0);
    gssStoreI32(this.nodeFlagsPtr, id, 0);
    return id;
  }

  findFrontierNode(state: i32, gen: i32): i32 {
    let mask = this.frontierMask;
    let tagVal = this.frontierTag;
    let fTag = this.frontierTagPtr;
    let fState = this.frontierStatePtr;
    let fGen = this.frontierGenPtr;
    let fNode = this.frontierNodePtr;
    let slot = gssHash2(state, gen) & mask;
    while (gssLoadI32(fTag, slot) == tagVal) {
      if (gssLoadI32(fState, slot) == state && gssLoadI32(fGen, slot) == gen) {
        return gssLoadI32(fNode, slot);
      }
      slot = (slot + 1) & mask;
    }
    return GSS_NONE;
  }

  // O(1) open-addressed frontier merge: returns existing node if (state, gen)
  // is already in the active frontier table; otherwise allocates and registers one.
  mergeOrGetNode(state: i32, gen: i32): i32 {
    this.detMode = false;
    if ((this.frontierUsed + 1) * 2 > this.frontierCap) {
      this.growFrontierHash();
    }
    let mask = this.frontierMask;
    let tagVal = this.frontierTag;
    let fTag = this.frontierTagPtr;
    let fState = this.frontierStatePtr;
    let fGen = this.frontierGenPtr;
    let fNode = this.frontierNodePtr;
    let slot = gssHash2(state, gen) & mask;
    while (gssLoadI32(fTag, slot) == tagVal) {
      if (gssLoadI32(fState, slot) == state && gssLoadI32(fGen, slot) == gen) {
        this.mergeCount += 1;
        return gssLoadI32(fNode, slot);
      }
      slot = (slot + 1) & mask;
    }
    let nid = this.allocNode(state, gen);
    gssStoreI32(fTag, slot, tagVal);
    gssStoreI32(fState, slot, state);
    gssStoreI32(fGen, slot, gen);
    gssStoreI32(fNode, slot, nid);
    this.frontierUsed += 1;
    return nid;
  }

  clearFrontier(): void {
    this.bumpFrontierTag();
  }

  beginFrontier(gen: i32): void {
    this.detMode = false;
    this.currentGen = gen;
    this.bumpFrontierTag();
  }

  pushActiveHead(nodeId: i32): void {
    if (this.activeHeadCount >= this.headListCap) this.growHeadLists();
    gssStoreI32(this.activeHeadsPtr, this.activeHeadCount, nodeId);
    this.activeHeadCount += 1;
  }

  pushNextHead(nodeId: i32): void {
    if (this.nextHeadCount >= this.headListCap) this.growHeadLists();
    gssStoreI32(this.nextHeadsPtr, this.nextHeadCount, nodeId);
    this.nextHeadCount += 1;
  }

  swapFrontiers(): void {
    let tmpPtr = this.activeHeadsPtr;
    this.activeHeadsPtr = this.nextHeadsPtr;
    this.nextHeadsPtr = tmpPtr;
    this.activeHeadCount = this.nextHeadCount;
    this.nextHeadCount = 0;
  }

  activeHeadAt(idx: i32): i32 {
    if (idx < 0 || idx >= this.activeHeadCount) return GSS_NONE;
    return gssLoadI32(this.activeHeadsPtr, idx);
  }

  nextHeadAt(idx: i32): i32 {
    if (idx < 0 || idx >= this.nextHeadCount) return GSS_NONE;
    return gssLoadI32(this.nextHeadsPtr, idx);
  }

  nodeState(nodeId: i32): i32 {
    if (nodeId < 0 || nodeId >= this.nodeCount) return GSS_NONE;
    return gssLoadI32(this.nodeStatePtr, nodeId);
  }

  nodeGen(nodeId: i32): i32 {
    if (nodeId < 0 || nodeId >= this.nodeCount) return GSS_NONE;
    return gssLoadI32(this.nodeGenPtr, nodeId);
  }

  nodeFirstEdge(nodeId: i32): i32 {
    if (nodeId < 0 || nodeId >= this.nodeCount) return GSS_NONE;
    return gssLoadI32(this.nodeFirstEdgePtr, nodeId);
  }

  nodeEdgeCount(nodeId: i32): i32 {
    if (nodeId < 0 || nodeId >= this.nodeCount) return 0;
    return gssLoadI32(this.nodeEdgeCountPtr, nodeId);
  }

  nodeDetParent(nodeId: i32): i32 {
    if (nodeId < 0 || nodeId >= this.nodeCount) return GSS_NONE;
    return gssLoadI32(this.nodeDetParentPtr, nodeId);
  }

  nodeReduceCount(nodeId: i32): i32 {
    if (nodeId < 0 || nodeId >= this.nodeCount) return 0;
    return gssLoadI32(this.nodeReduceCountPtr, nodeId);
  }

  setNodeReduceCount(nodeId: i32, count: i32): void {
    if (nodeId < 0 || nodeId >= this.nodeCount) return;
    gssStoreI32(this.nodeReduceCountPtr, nodeId, count);
  }

  nodeDepth(nodeId: i32): i32 {
    if (nodeId < 0 || nodeId >= this.nodeCount) return 0;
    return gssLoadI32(this.nodeDepthPtr, nodeId);
  }

  setNodeDepth(nodeId: i32, depth: i32): void {
    if (nodeId < 0 || nodeId >= this.nodeCount) return;
    gssStoreI32(this.nodeDepthPtr, nodeId, depth);
  }

  nodeFlags(nodeId: i32): i32 {
    if (nodeId < 0 || nodeId >= this.nodeCount) return 0;
    return gssLoadI32(this.nodeFlagsPtr, nodeId);
  }

  setNodeFlags(nodeId: i32, flags: i32): void {
    if (nodeId < 0 || nodeId >= this.nodeCount) return;
    gssStoreI32(this.nodeFlagsPtr, nodeId, flags);
  }

  // ========================================================================
  // Edges & O(1) Parallel-Edge Deduplication
  // ========================================================================

  findEdge(fromNode: i32, toNode: i32, cstVal: i32): i32 {
    if (fromNode < 0 || fromNode >= this.nodeCount) return GSS_NONE;
    let mask = this.edgeHashMask;
    let tagVal = this.edgeHashTag;
    let eTag = this.edgeHashTagPtr;
    let eFrom = this.edgeHashFromPtr;
    let eTo = this.edgeHashToPtr;
    let eCst = this.edgeHashCstPtr;
    let eId = this.edgeHashIdPtr;
    let slot = gssHash3(fromNode, toNode, cstVal) & mask;
    while (gssLoadI32(eTag, slot) == tagVal) {
      if (
        gssLoadI32(eFrom, slot) == fromNode &&
        gssLoadI32(eTo, slot) == toNode &&
        gssLoadI32(eCst, slot) == cstVal
      ) {
        return gssLoadI32(eId, slot);
      }
      slot = (slot + 1) & mask;
    }
    return GSS_NONE;
  }

  hasEdge(fromNode: i32, toNode: i32, cstVal: i32): bool {
    return this.findEdge(fromNode, toNode, cstVal) >= 0;
  }

  addEdge(fromNode: i32, toNode: i32, cstVal: i32, startOff: i32, endOff: i32): i32 {
    return this.addEdgeEx(fromNode, toNode, cstVal, startOff, endOff, 0, 0);
  }

  // Inserts an edge (fromNode -> toNode, cstVal) unless an identical parallel
  // edge already exists. Returns the new or existing edge ID.
  addEdgeEx(
    fromNode: i32,
    toNode: i32,
    cstVal: i32,
    startOff: i32,
    endOff: i32,
    precScore: i32,
    reduceCount: i32
  ): i32 {
    if (fromNode < 0 || fromNode >= this.nodeCount) return GSS_NONE;
    if ((this.edgeHashUsed + 1) * 2 > this.edgeHashCap) {
      this.growEdgeHash();
    }
    let mask = this.edgeHashMask;
    let tagVal = this.edgeHashTag;
    let eTag = this.edgeHashTagPtr;
    let eFrom = this.edgeHashFromPtr;
    let eTo = this.edgeHashToPtr;
    let eCst = this.edgeHashCstPtr;
    let eId = this.edgeHashIdPtr;
    let slot = gssHash3(fromNode, toNode, cstVal) & mask;
    while (gssLoadI32(eTag, slot) == tagVal) {
      if (
        gssLoadI32(eFrom, slot) == fromNode &&
        gssLoadI32(eTo, slot) == toNode &&
        gssLoadI32(eCst, slot) == cstVal
      ) {
        let existingId = gssLoadI32(eId, slot);
        this.edgeDedupCount += 1;
        if (precScore > gssLoadI32(this.edgePrecScorePtr, existingId)) {
          gssStoreI32(this.edgePrecScorePtr, existingId, precScore);
          gssStoreI32(this.edgeReduceCountPtr, existingId, reduceCount);
        }
        return existingId;
      }
      slot = (slot + 1) & mask;
    }

    let eid = this.edgeCount;
    if (eid >= this.edgeCap) this.growEdges();
    this.edgeCount = eid + 1;

    let prevFirst = gssLoadI32(this.nodeFirstEdgePtr, fromNode);
    gssStoreI32(this.edgeTargetPtr, eid, toNode);
    gssStoreI32(this.edgeNextPtr, eid, prevFirst);
    gssStoreI32(this.edgeCstValPtr, eid, cstVal);
    gssStoreI32(this.edgeStartOffPtr, eid, startOff);
    gssStoreI32(this.edgeEndOffPtr, eid, endOff);
    gssStoreI32(this.edgePrecScorePtr, eid, precScore);
    gssStoreI32(this.edgeReduceCountPtr, eid, reduceCount);

    gssStoreI32(this.nodeFirstEdgePtr, fromNode, eid);
    gssStoreI32(this.nodeEdgeCountPtr, fromNode, gssLoadI32(this.nodeEdgeCountPtr, fromNode) + 1);

    gssStoreI32(eTag, slot, tagVal);
    gssStoreI32(eFrom, slot, fromNode);
    gssStoreI32(eTo, slot, toNode);
    gssStoreI32(eCst, slot, cstVal);
    gssStoreI32(eId, slot, eid);
    this.edgeHashUsed += 1;
    return eid;
  }

  edgeTarget(edgeId: i32): i32 {
    if (edgeId < 0 || edgeId >= this.edgeCount) return GSS_NONE;
    return gssLoadI32(this.edgeTargetPtr, edgeId);
  }

  edgeNext(edgeId: i32): i32 {
    if (edgeId < 0 || edgeId >= this.edgeCount) return GSS_NONE;
    return gssLoadI32(this.edgeNextPtr, edgeId);
  }

  edgeCstVal(edgeId: i32): i32 {
    if (edgeId < 0 || edgeId >= this.edgeCount) return GSS_NONE;
    return gssLoadI32(this.edgeCstValPtr, edgeId);
  }

  edgeStartOff(edgeId: i32): i32 {
    if (edgeId < 0 || edgeId >= this.edgeCount) return -1;
    return gssLoadI32(this.edgeStartOffPtr, edgeId);
  }

  edgeEndOff(edgeId: i32): i32 {
    if (edgeId < 0 || edgeId >= this.edgeCount) return -1;
    return gssLoadI32(this.edgeEndOffPtr, edgeId);
  }

  edgePrecScore(edgeId: i32): i32 {
    if (edgeId < 0 || edgeId >= this.edgeCount) return 0;
    return gssLoadI32(this.edgePrecScorePtr, edgeId);
  }

  edgeReduceCount(edgeId: i32): i32 {
    if (edgeId < 0 || edgeId >= this.edgeCount) return 0;
    return gssLoadI32(this.edgeReduceCountPtr, edgeId);
  }

  // ========================================================================
  // Iterative Path Enumeration (zero recursion, zero per-call allocation)
  // ========================================================================

  // Enumerates all paths of length `popLen` starting from `startNode`.
  // Writes flat records of stride `popLen + 1` into `outBuf`:
  //   [targetNode, cstVal_0, cstVal_1, ..., cstVal_{popLen-1}]
  // where cstVal_0..cstVal_{popLen-1} are in LEFT-TO-RIGHT RHS order.
  // Returns the number of paths written (bounded by `maxPaths`).
  enumeratePaths(startNode: i32, popLen: i32, outBuf: i32*, maxPaths: i32): i32 {
    return this.enumeratePathsInternal(startNode, popLen, outBuf, maxPaths, false);
  }

  // Same as `enumeratePaths`, except writes edge IDs instead of CST values:
  //   [targetNode, edgeId_0, edgeId_1, ..., edgeId_{popLen-1}]
  // in LEFT-TO-RIGHT RHS order.
  enumerateEdgePaths(startNode: i32, popLen: i32, outBuf: i32*, maxPaths: i32): i32 {
    return this.enumeratePathsInternal(startNode, popLen, outBuf, maxPaths, true);
  }

  private enumeratePathsInternal(
    startNode: i32,
    popLen: i32,
    outBuf: i32*,
    maxPaths: i32,
    emitEdgeIds: bool
  ): i32 {
    if (popLen < 0 || maxPaths <= 0) return 0;

    // Deterministic fast path (before promotion)
    if (this.detMode) {
      if (this.detLen <= 0 || popLen >= this.detLen) return 0;
      let targetIdx = this.detLen - 1 - popLen;
      let outBase = outBuf as usize;
      gssStoreI32(outBase, 0, targetIdx);
      for (let i = 0; i < popLen; i++) {
        let v = (targetIdx + 1 + i) if emitEdgeIds else gssLoadI32(this.detCstValsPtr, targetIdx + 1 + i);
        gssStoreI32(outBase, 1 + i, v);
      }
      return 1;
    }

    if (startNode < 0 || startNode >= this.nodeCount) return 0;
    let outBase = outBuf as usize;

    // Zero-length (epsilon) reduction path: stays at startNode.
    if (popLen == 0) {
      gssStoreI32(outBase, 0, startNode);
      return 1;
    }

    // Fast path for length-1 reduction (most common in LR grammars).
    if (popLen == 1) {
      let found = 0;
      let eid = gssLoadI32(this.nodeFirstEdgePtr, startNode);
      let eTarget = this.edgeTargetPtr;
      let eNext = this.edgeNextPtr;
      let eCst = this.edgeCstValPtr;
      while (eid >= 0 && found < maxPaths) {
        let tgt = gssLoadI32(eTarget, eid);
        if (tgt >= 0) {
          let off = found * 2;
          gssStoreI32(outBase, off, tgt);
          gssStoreI32(outBase, off + 1, eid if emitEdgeIds else gssLoadI32(eCst, eid));
          found += 1;
        }
        eid = gssLoadI32(eNext, eid);
      }
      return found;
    }

    // General iterative DFS for popLen >= 2 (no recursion!).
    this.ensureIterCap(popLen + 1);
    let iNode = this.iterNodePtr;
    let iEdge = this.iterEdgePtr;
    let iPickedVal = this.iterPickedValPtr;

    let nFirst = this.nodeFirstEdgePtr;
    let eTarget = this.edgeTargetPtr;
    let eNext = this.edgeNextPtr;
    let eCst = this.edgeCstValPtr;

    let stride = popLen + 1;
    let found = 0;
    let depth = 0;
    gssStoreI32(iNode, 0, startNode);
    gssStoreI32(iEdge, 0, gssLoadI32(nFirst, startNode));

    while (depth >= 0) {
      let eid = gssLoadI32(iEdge, depth);
      if (eid < 0) {
        depth -= 1;
        continue;
      }
      // Advance cursor for backtracking before descending.
      gssStoreI32(iEdge, depth, gssLoadI32(eNext, eid));
      let tgt = gssLoadI32(eTarget, eid);
      if (tgt < 0) continue;

      gssStoreI32(iPickedVal, depth, eid if emitEdgeIds else gssLoadI32(eCst, eid));

      if (depth + 1 == popLen) {
        let off = found * stride;
        gssStoreI32(outBase, off, tgt);
        // Reverse picked hops into left-to-right RHS order.
        for (let k = 0; k < popLen; k++) {
          let srcIdx = popLen - 1 - k;
          gssStoreI32(outBase, off + 1 + k, gssLoadI32(iPickedVal, srcIdx));
        }
        found += 1;
        if (found >= maxPaths) return found;
      } else {
        let nextDepth = depth + 1;
        gssStoreI32(iNode, nextDepth, tgt);
        gssStoreI32(iEdge, nextDepth, gssLoadI32(nFirst, tgt));
        depth = nextDepth;
      }
    }
    return found;
  }

  // ========================================================================
  // RNGLR Right-Nullable & Epsilon Reduction Helpers
  // ========================================================================

  // Number of symbols to pop for a right-nullable reduction A -> alpha beta
  // where `rhsLen = |alpha beta|` and `nullableSuffixLen = |beta|`.
  static rnglrPopLen(rhsLen: i32, nullableSuffixLen: i32): i32 {
    if (rhsLen <= 0) return 0;
    let suf = nullableSuffixLen if nullableSuffixLen > 0 else 0;
    if (suf >= rhsLen) return 0;
    return rhsLen - suf;
  }

  // True if the reduction pops 0 symbols (pure epsilon or fully nullable RHS).
  static isEpsilonReduction(rhsLen: i32, nullableSuffixLen: i32): bool {
    return Gss.rnglrPopLen(rhsLen, nullableSuffixLen) == 0;
  }

  rnglrHasEpsilon(state: i32, gen: i32, ruleId: i32): bool {
    let mask = this.epsHashMask;
    let tagVal = this.epsHashTag;
    let tPtr = this.epsHashTagPtr;
    let sPtr = this.epsHashStatePtr;
    let gPtr = this.epsHashGenPtr;
    let rPtr = this.epsHashRulePtr;
    let slot = gssHash3(state, gen, ruleId) & mask;
    while (gssLoadI32(tPtr, slot) == tagVal) {
      if (
        gssLoadI32(sPtr, slot) == state &&
        gssLoadI32(gPtr, slot) == gen &&
        gssLoadI32(rPtr, slot) == ruleId
      ) {
        return true;
      }
      slot = (slot + 1) & mask;
    }
    return false;
  }

  // Marks (state, gen, ruleId) as having fired its epsilon / 0-pop reduction.
  // Returns `true` if newly marked (safe to emit), `false` if already emitted
  // (suppresses infinite epsilon cycles).
  rnglrMarkEpsilon(state: i32, gen: i32, ruleId: i32): bool {
    if ((this.epsHashUsed + 1) * 2 > this.epsHashCap) {
      this.growEpsHash();
    }
    let mask = this.epsHashMask;
    let tagVal = this.epsHashTag;
    let tPtr = this.epsHashTagPtr;
    let sPtr = this.epsHashStatePtr;
    let gPtr = this.epsHashGenPtr;
    let rPtr = this.epsHashRulePtr;
    let slot = gssHash3(state, gen, ruleId) & mask;
    while (gssLoadI32(tPtr, slot) == tagVal) {
      if (
        gssLoadI32(sPtr, slot) == state &&
        gssLoadI32(gPtr, slot) == gen &&
        gssLoadI32(rPtr, slot) == ruleId
      ) {
        this.epsDedupCount += 1;
        return false;
      }
      slot = (slot + 1) & mask;
    }
    gssStoreI32(tPtr, slot, tagVal);
    gssStoreI32(sPtr, slot, state);
    gssStoreI32(gPtr, slot, gen);
    gssStoreI32(rPtr, slot, ruleId);
    this.epsHashUsed += 1;
    return true;
  }

  rnglrClearEpsilon(): void {
    this.bumpEpsHashTag();
  }

  // Enumerates RNGLR reduction paths for a rule with `nullableSuffixLen` trailing
  // nullable symbols. For 0-pop (epsilon / fully nullable) reductions, suppresses
  // duplicate emissions at the same (state, gen, ruleId) to prevent cycles.
  // Output stride is `popLen + 1` where `popLen = Gss.rnglrPopLen(rhsLen, nullableSuffixLen)`.
  rnglrEnumerateRightNullable(
    startNode: i32,
    rhsLen: i32,
    nullableSuffixLen: i32,
    ruleId: i32,
    outBuf: i32*,
    maxPaths: i32
  ): i32 {
    if (maxPaths <= 0) return 0;
    let popLen = Gss.rnglrPopLen(rhsLen, nullableSuffixLen);
    if (popLen == 0) {
      let st = this.detTopState() if this.detMode else this.nodeState(startNode);
      let gn = this.detCurGen if this.detMode else this.nodeGen(startNode);
      if (st < 0) return 0;
      if (!this.rnglrMarkEpsilon(st, gn, ruleId)) return 0;
      let target = (this.detLen - 1) if this.detMode else startNode;
      if (target < 0) return 0;
      gssStoreI32(outBuf as usize, 0, target);
      return 1;
    }
    return this.enumeratePathsInternal(startNode, popLen, outBuf, maxPaths, false);
  }
}
