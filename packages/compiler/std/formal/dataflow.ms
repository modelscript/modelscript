// SPDX-License-Identifier: AGPL-3.0-or-later
// Generic CFG Iterative DFS RPO, Monotone Worklist Dataflow Solver & Points-To Alias Domain.
import { stdAlloc } from "../alloc/arena";

export const DF_DIR_FWD: i32 = 0;
export const DF_DIR_BWD: i32 = 1;
export const DF_MEET_UNION: i32 = 0;
export const DF_MEET_INTERSECT: i32 = 1;
export const DF_MAX_ITERS: i32 = 1024;

// 48 bytes per BasicBlock
export struct DfBlock {
  succHead: i32;  // 1-based edge index into edgesPtr
  predHead: i32;  // 1-based reverse-edge index into revEdgesPtr
  genLo: i32;
  genHi: i32;
  killLo: i32;
  killHi: i32;
  inLo: i32;
  inHi: i32;
  outLo: i32;
  outHi: i32;
  pad1: i32;
  pad2: i32;
}

// 8 bytes per directed edge node
export struct DfEdgeNode {
  target: i32;    // block index
  next: i32;      // 1-based next edge index
}

export struct DfCfg {
  blocksPtr: usize;
  blockCount: i32;
  blockCap: i32;
  succEdgesPtr: usize;
  predEdgesPtr: usize;
  edgeCount: i32;
  edgeCap: i32;
  rpoPtr: usize;
  rpoCount: i32;
  boundLo: i32;
  boundHi: i32;
  visitedPtr: usize;
  stackBlkPtr: usize;
  stackEdgePtr: usize;
}

@unsafe
function dfBlockPtr(cfgPtr: usize, blkId: i32): usize {
  let cfg: DfCfg = changetype<DfCfg>(cfgPtr);
  return cfg.blocksPtr + ((blkId * 48) as usize);
}

export function dfNewCfg(maxBlocks: i32, maxEdges: i32): usize {
  let bc: i32 = maxBlocks > 4 ? maxBlocks : 64;
  let ec: i32 = maxEdges > 4 ? maxEdges : 128;
  let cp: usize = stdAlloc(sizeof(DfCfg));
  let c: DfCfg = changetype<DfCfg>(cp);
  c.blockCap = bc;
  c.blockCount = 0;
  c.blocksPtr = stdAlloc(bc * 48);

  c.edgeCap = ec;
  c.edgeCount = 0;
  c.succEdgesPtr = stdAlloc(ec * 8);
  c.predEdgesPtr = stdAlloc(ec * 8);

  c.rpoPtr = stdAlloc(bc * 4);
  c.rpoCount = 0;
  c.boundLo = 0;
  c.boundHi = 0;
  c.visitedPtr = stdAlloc(bc * 4);
  c.stackBlkPtr = stdAlloc(bc * 4);
  c.stackEdgePtr = stdAlloc(bc * 4);
  return cp;
}

@unsafe
export function dfAddBlock(cfgPtr: usize): i32 {
  if (cfgPtr == 0) return -1;
  let c: DfCfg = changetype<DfCfg>(cfgPtr);
  if (c.blockCount >= c.blockCap) return -1;
  let id: i32 = c.blockCount;
  c.blockCount += 1;
  let b: DfBlock = changetype<DfBlock>(dfBlockPtr(cfgPtr, id));
  b.succHead = 0;
  b.predHead = 0;
  b.genLo = 0;
  b.genHi = 0;
  b.killLo = 0;
  b.killHi = 0;
  b.inLo = 0;
  b.inHi = 0;
  b.outLo = 0;
  b.outHi = 0;
  return id;
}

@unsafe
export function dfAddEdge(cfgPtr: usize, fromBlk: i32, toBlk: i32): bool {
  if (cfgPtr == 0) return false;
  let c: DfCfg = changetype<DfCfg>(cfgPtr);
  if (fromBlk < 0 || fromBlk >= c.blockCount || toBlk < 0 || toBlk >= c.blockCount) return false;
  if (c.edgeCount >= c.edgeCap) return false;

  c.edgeCount += 1;
  let eIdx: i32 = c.edgeCount; // 1-based

  let bf: DfBlock = changetype<DfBlock>(dfBlockPtr(cfgPtr, fromBlk));
  let se: DfEdgeNode = changetype<DfEdgeNode>(c.succEdgesPtr + (((eIdx - 1) * 8) as usize));
  se.target = toBlk;
  se.next = bf.succHead;
  bf.succHead = eIdx;

  let bt: DfBlock = changetype<DfBlock>(dfBlockPtr(cfgPtr, toBlk));
  let pe: DfEdgeNode = changetype<DfEdgeNode>(c.predEdgesPtr + (((eIdx - 1) * 8) as usize));
  pe.target = fromBlk;
  pe.next = bt.predHead;
  bt.predHead = eIdx;
  return true;
}

@unsafe
export function dfSetGenKill(
  cfgPtr: usize,
  blkId: i32,
  genLo: i32,
  genHi: i32,
  killLo: i32,
  killHi: i32
): void {
  if (cfgPtr == 0) return;
  let c: DfCfg = changetype<DfCfg>(cfgPtr);
  if (blkId < 0 || blkId >= c.blockCount) return;
  let b: DfBlock = changetype<DfBlock>(dfBlockPtr(cfgPtr, blkId));
  b.genLo = genLo;
  b.genHi = genHi;
  b.killLo = killLo;
  b.killHi = killHi;
}

export function dfSetBoundary(cfgPtr: usize, lo: i32, hi: i32): void {
  if (cfgPtr == 0) return;
  let c: DfCfg = changetype<DfCfg>(cfgPtr);
  c.boundLo = lo;
  c.boundHi = hi;
}

@unsafe
export function dfComputeRpo(cfgPtr: usize, entryBlk: i32): i32 {
  if (cfgPtr == 0) return 0;
  let c: DfCfg = changetype<DfCfg>(cfgPtr);
  if (entryBlk < 0 || entryBlk >= c.blockCount) return 0;

  for (let i: i32 = 0; i < c.blockCount; i++) {
    store<i32>(c.visitedPtr + ((i * 4) as usize), 0);
  }

  let postPtr: usize = stdAlloc(c.blockCount * 4);
  let postCount: i32 = 0;

  let sp: i32 = 0;
  store<i32>(c.visitedPtr + ((entryBlk * 4) as usize), 1);
  store<i32>(c.stackBlkPtr, entryBlk);
  let eb: DfBlock = changetype<DfBlock>(dfBlockPtr(cfgPtr, entryBlk));
  store<i32>(c.stackEdgePtr, eb.succHead);
  sp = 1;

  while (sp > 0) {
    let topIdx: i32 = sp - 1;
    let curBlk: i32 = load<i32>(c.stackBlkPtr + ((topIdx * 4) as usize));
    let curEdge: i32 = load<i32>(c.stackEdgePtr + ((topIdx * 4) as usize));

    if (curEdge > 0) {
      let se: DfEdgeNode = changetype<DfEdgeNode>(c.succEdgesPtr + (((curEdge - 1) * 8) as usize));
      store<i32>(c.stackEdgePtr + ((topIdx * 4) as usize), se.next);
      let succBlk: i32 = se.target;
      let visAddr: usize = c.visitedPtr + ((succBlk * 4) as usize);
      if (load<i32>(visAddr) == 0) {
        store<i32>(visAddr, 1);
        let sb: DfBlock = changetype<DfBlock>(dfBlockPtr(cfgPtr, succBlk));
        store<i32>(c.stackBlkPtr + ((sp * 4) as usize), succBlk);
        store<i32>(c.stackEdgePtr + ((sp * 4) as usize), sb.succHead);
        sp += 1;
      }
    } else {
      store<i32>(postPtr + ((postCount * 4) as usize), curBlk);
      postCount += 1;
      sp -= 1;
    }
  }

  for (let i: i32 = 0; i < postCount; i++) {
    let blk: i32 = load<i32>(postPtr + (((postCount - 1 - i) * 4) as usize));
    store<i32>(c.rpoPtr + ((i * 4) as usize), blk);
  }
  c.rpoCount = postCount;
  return postCount;
}

@unsafe
export function dfRpoAt(cfgPtr: usize, pos: i32): i32 {
  if (cfgPtr == 0) return -1;
  let c: DfCfg = changetype<DfCfg>(cfgPtr);
  if (pos < 0 || pos >= c.rpoCount) return -1;
  return load<i32>(c.rpoPtr + ((pos * 4) as usize));
}

@unsafe
export function dfSolve(cfgPtr: usize, entryBlk: i32, dir: i32, meet: i32): i32 {
  if (cfgPtr == 0) return 0;
  let c: DfCfg = changetype<DfCfg>(cfgPtr);
  if (c.blockCount == 0) return 0;
  let nRpo: i32 = dfComputeRpo(cfgPtr, entryBlk);
  if (nRpo == 0) return 0;

  let topVal: i32 = meet == DF_MEET_INTERSECT ? -1 : 0;
  for (let i: i32 = 0; i < c.blockCount; i++) {
    let b: DfBlock = changetype<DfBlock>(dfBlockPtr(cfgPtr, i));
    if (dir == DF_DIR_FWD) {
      if (i == entryBlk) {
        b.inLo = c.boundLo;
        b.inHi = c.boundHi;
        b.outLo = b.genLo | (b.inLo & (~b.killLo));
        b.outHi = b.genHi | (b.inHi & (~b.killHi));
      } else {
        b.inLo = topVal;
        b.inHi = topVal;
        b.outLo = topVal;
        b.outHi = topVal;
      }
    } else {
      if (b.succHead == 0) {
        b.outLo = c.boundLo;
        b.outHi = c.boundHi;
      } else {
        b.outLo = topVal;
        b.outHi = topVal;
      }
      b.inLo = b.genLo | (b.outLo & (~b.killLo));
      b.inHi = b.genHi | (b.outHi & (~b.killHi));
    }
  }

  let iters: i32 = 0;
  while (iters < DF_MAX_ITERS) {
    let changed: bool = false;
    iters += 1;

    for (let k: i32 = 0; k < nRpo; k++) {
      let idx: i32 = dir == DF_DIR_FWD ? k : (nRpo - 1 - k);
      let blkId: i32 = load<i32>(c.rpoPtr + ((idx * 4) as usize));
      let b: DfBlock = changetype<DfBlock>(dfBlockPtr(cfgPtr, blkId));

      if (dir == DF_DIR_FWD) {
        let newInLo: i32 = blkId == entryBlk ? c.boundLo : (meet == DF_MEET_INTERSECT ? -1 : 0);
        let newInHi: i32 = blkId == entryBlk ? c.boundHi : (meet == DF_MEET_INTERSECT ? -1 : 0);
        let hasPred: bool = blkId == entryBlk;
        let peIdx: i32 = b.predHead;
        while (peIdx > 0) {
          let pe: DfEdgeNode = changetype<DfEdgeNode>(c.predEdgesPtr + (((peIdx - 1) * 8) as usize));
          let pb: DfBlock = changetype<DfBlock>(dfBlockPtr(cfgPtr, pe.target));
          if (!hasPred) {
            newInLo = pb.outLo;
            newInHi = pb.outHi;
            hasPred = true;
          } else if (meet == DF_MEET_INTERSECT) {
            newInLo = newInLo & pb.outLo;
            newInHi = newInHi & pb.outHi;
          } else {
            newInLo = newInLo | pb.outLo;
            newInHi = newInHi | pb.outHi;
          }
          peIdx = pe.next;
        }
        let newOutLo: i32 = b.genLo | (newInLo & (~b.killLo));
        let newOutHi: i32 = b.genHi | (newInHi & (~b.killHi));
        if (newInLo != b.inLo || newInHi != b.inHi || newOutLo != b.outLo || newOutHi != b.outHi) {
          b.inLo = newInLo;
          b.inHi = newInHi;
          b.outLo = newOutLo;
          b.outHi = newOutHi;
          changed = true;
        }
      } else {
        let newOutLo: i32 = b.succHead == 0 ? c.boundLo : (meet == DF_MEET_INTERSECT ? -1 : 0);
        let newOutHi: i32 = b.succHead == 0 ? c.boundHi : (meet == DF_MEET_INTERSECT ? -1 : 0);
        let hasSucc: bool = b.succHead == 0;
        let seIdx: i32 = b.succHead;
        while (seIdx > 0) {
          let se: DfEdgeNode = changetype<DfEdgeNode>(c.succEdgesPtr + (((seIdx - 1) * 8) as usize));
          let sb: DfBlock = changetype<DfBlock>(dfBlockPtr(cfgPtr, se.target));
          if (!hasSucc) {
            newOutLo = sb.inLo;
            newOutHi = sb.inHi;
            hasSucc = true;
          } else if (meet == DF_MEET_INTERSECT) {
            newOutLo = newOutLo & sb.inLo;
            newOutHi = newOutHi & sb.inHi;
          } else {
            newOutLo = newOutLo | sb.inLo;
            newOutHi = newOutHi | sb.inHi;
          }
          seIdx = se.next;
        }
        let newInLo: i32 = b.genLo | (newOutLo & (~b.killLo));
        let newInHi: i32 = b.genHi | (newOutHi & (~b.killHi));
        if (newInLo != b.inLo || newInHi != b.inHi || newOutLo != b.outLo || newOutHi != b.outHi) {
          b.inLo = newInLo;
          b.inHi = newInHi;
          b.outLo = newOutLo;
          b.outHi = newOutHi;
          changed = true;
        }
      }
    }

    if (!changed) break;
  }

  return iters;
}

@unsafe
export function dfBlockInLo(cfgPtr: usize, blkId: i32): i32 {
  let c: DfCfg = changetype<DfCfg>(cfgPtr);
  if (blkId < 0 || blkId >= c.blockCount) return 0;
  return changetype<DfBlock>(dfBlockPtr(cfgPtr, blkId)).inLo;
}

@unsafe
export function dfBlockInHi(cfgPtr: usize, blkId: i32): i32 {
  let c: DfCfg = changetype<DfCfg>(cfgPtr);
  if (blkId < 0 || blkId >= c.blockCount) return 0;
  return changetype<DfBlock>(dfBlockPtr(cfgPtr, blkId)).inHi;
}

@unsafe
export function dfBlockOutLo(cfgPtr: usize, blkId: i32): i32 {
  let c: DfCfg = changetype<DfCfg>(cfgPtr);
  if (blkId < 0 || blkId >= c.blockCount) return 0;
  return changetype<DfBlock>(dfBlockPtr(cfgPtr, blkId)).outLo;
}

@unsafe
export function dfBlockOutHi(cfgPtr: usize, blkId: i32): i32 {
  let c: DfCfg = changetype<DfCfg>(cfgPtr);
  if (blkId < 0 || blkId >= c.blockCount) return 0;
  return changetype<DfBlock>(dfBlockPtr(cfgPtr, blkId)).outHi;
}

// --- Points-To Alias Domain (Andersen Inclusion-Based + Steensgaard Union-Find) ---

export struct AliasConstraint {
  dst: i32;
  src: i32;
}

export struct AliasDomain {
  varCap: i32;
  ptsLoPtr: usize;
  ptsHiPtr: usize;
  heapPtsLoPtr: usize;
  heapPtsHiPtr: usize;
  ufParentPtr: usize;
  ufRankPtr: usize;
  copyPtr: usize;
  copyCount: i32;
  copyCap: i32;
  storePtr: usize;
  storeCount: i32;
  storeCap: i32;
  loadPtr: usize;
  loadCount: i32;
  loadCap: i32;
}

@unsafe
export function aliasNew(maxVars: i32, maxConstraints: i32): usize {
  let vc: i32 = maxVars > 4 ? maxVars : 64;
  let cc: i32 = maxConstraints > 4 ? maxConstraints : 128;
  let ap: usize = stdAlloc(sizeof(AliasDomain));
  let a: AliasDomain = changetype<AliasDomain>(ap);
  a.varCap = vc;
  a.ptsLoPtr = stdAlloc(vc * 4);
  a.ptsHiPtr = stdAlloc(vc * 4);
  a.heapPtsLoPtr = stdAlloc(64 * 4);
  a.heapPtsHiPtr = stdAlloc(64 * 4);
  a.ufParentPtr = stdAlloc(vc * 4);
  a.ufRankPtr = stdAlloc(vc * 4);
  for (let i: i32 = 0; i < vc; i++) {
    store<i32>(a.ptsLoPtr + ((i * 4) as usize), 0);
    store<i32>(a.ptsHiPtr + ((i * 4) as usize), 0);
    store<i32>(a.ufParentPtr + ((i * 4) as usize), i);
    store<i32>(a.ufRankPtr + ((i * 4) as usize), 0);
  }
  a.copyCap = cc;
  a.copyCount = 0;
  a.copyPtr = stdAlloc(cc * 8);
  a.storeCap = cc;
  a.storeCount = 0;
  a.storePtr = stdAlloc(cc * 8);
  a.loadCap = cc;
  a.loadCount = 0;
  a.loadPtr = stdAlloc(cc * 8);
  return ap;
}

@unsafe
export function aliasAddAlloc(aPtr: usize, ptrVar: i32, heapObjId: i32): void {
  if (aPtr == 0) return;
  let a: AliasDomain = changetype<AliasDomain>(aPtr);
  if (ptrVar < 0 || ptrVar >= a.varCap || heapObjId < 0 || heapObjId >= 64) return;
  if (heapObjId < 32) {
    let addr: usize = a.ptsLoPtr + ((ptrVar * 4) as usize);
    store<i32>(addr, load<i32>(addr) | (1 << heapObjId));
  } else {
    let addr: usize = a.ptsHiPtr + ((ptrVar * 4) as usize);
    store<i32>(addr, load<i32>(addr) | (1 << (heapObjId - 32)));
  }
}

export function aliasAddCopy(aPtr: usize, dstVar: i32, srcVar: i32): void {
  if (aPtr == 0) return;
  let a: AliasDomain = changetype<AliasDomain>(aPtr);
  if (dstVar < 0 || dstVar >= a.varCap || srcVar < 0 || srcVar >= a.varCap) return;
  if (a.copyCount >= a.copyCap) return;
  let c: AliasConstraint = changetype<AliasConstraint>(a.copyPtr + ((a.copyCount * 8) as usize));
  c.dst = dstVar;
  c.src = srcVar;
  a.copyCount += 1;
}

export function aliasAddStore(aPtr: usize, dstPtrVar: i32, srcValVar: i32): void {
  if (aPtr == 0) return;
  let a: AliasDomain = changetype<AliasDomain>(aPtr);
  if (dstPtrVar < 0 || dstPtrVar >= a.varCap || srcValVar < 0 || srcValVar >= a.varCap) return;
  if (a.storeCount >= a.storeCap) return;
  let c: AliasConstraint = changetype<AliasConstraint>(a.storePtr + ((a.storeCount * 8) as usize));
  c.dst = dstPtrVar;
  c.src = srcValVar;
  a.storeCount += 1;
}

export function aliasAddLoad(aPtr: usize, dstValVar: i32, srcPtrVar: i32): void {
  if (aPtr == 0) return;
  let a: AliasDomain = changetype<AliasDomain>(aPtr);
  if (dstValVar < 0 || dstValVar >= a.varCap || srcPtrVar < 0 || srcPtrVar >= a.varCap) return;
  if (a.loadCount >= a.loadCap) return;
  let c: AliasConstraint = changetype<AliasConstraint>(a.loadPtr + ((a.loadCount * 8) as usize));
  c.dst = dstValVar;
  c.src = srcPtrVar;
  a.loadCount += 1;
}

@unsafe
export function aliasSolve(aPtr: usize): i32 {
  if (aPtr == 0) return 0;
  let a: AliasDomain = changetype<AliasDomain>(aPtr);
  let iters: i32 = 0;
  while (iters < DF_MAX_ITERS) {
    let changed: bool = false;
    iters += 1;
    for (let i: i32 = 0; i < a.copyCount; i++) {
      let c: AliasConstraint = changetype<AliasConstraint>(a.copyPtr + ((i * 8) as usize));
      let dLoAddr: usize = a.ptsLoPtr + ((c.dst * 4) as usize);
      let dHiAddr: usize = a.ptsHiPtr + ((c.dst * 4) as usize);
      let sLo: i32 = load<i32>(a.ptsLoPtr + ((c.src * 4) as usize));
      let sHi: i32 = load<i32>(a.ptsHiPtr + ((c.src * 4) as usize));
      let oldLo: i32 = load<i32>(dLoAddr);
      let oldHi: i32 = load<i32>(dHiAddr);
      let newLo: i32 = oldLo | sLo;
      let newHi: i32 = oldHi | sHi;
      if (newLo != oldLo || newHi != oldHi) {
        store<i32>(dLoAddr, newLo);
        store<i32>(dHiAddr, newHi);
        changed = true;
      }
    }
    for (let i: i32 = 0; i < a.storeCount; i++) {
      let st: AliasConstraint = changetype<AliasConstraint>(a.storePtr + ((i * 8) as usize));
      let pLo: i32 = load<i32>(a.ptsLoPtr + ((st.dst * 4) as usize));
      let pHi: i32 = load<i32>(a.ptsHiPtr + ((st.dst * 4) as usize));
      let sLo: i32 = load<i32>(a.ptsLoPtr + ((st.src * 4) as usize));
      let sHi: i32 = load<i32>(a.ptsHiPtr + ((st.src * 4) as usize));
      if (pLo != 0 && (sLo != 0 || sHi != 0)) {
        for (let b: i32 = 0; b < 32; b++) {
          if ((pLo & (1 << b)) != 0) {
            let hLoAddr: usize = a.heapPtsLoPtr + ((b * 4) as usize);
            let hHiAddr: usize = a.heapPtsHiPtr + ((b * 4) as usize);
            let oLo: i32 = load<i32>(hLoAddr);
            let oHi: i32 = load<i32>(hHiAddr);
            if ((oLo | sLo) != oLo || (oHi | sHi) != oHi) {
              store<i32>(hLoAddr, oLo | sLo);
              store<i32>(hHiAddr, oHi | sHi);
              changed = true;
            }
          }
        }
      }
      if (pHi != 0 && (sLo != 0 || sHi != 0)) {
        for (let b: i32 = 0; b < 32; b++) {
          if ((pHi & (1 << b)) != 0) {
            let obj: i32 = 32 + b;
            let hLoAddr: usize = a.heapPtsLoPtr + ((obj * 4) as usize);
            let hHiAddr: usize = a.heapPtsHiPtr + ((obj * 4) as usize);
            let oLo: i32 = load<i32>(hLoAddr);
            let oHi: i32 = load<i32>(hHiAddr);
            if ((oLo | sLo) != oLo || (oHi | sHi) != oHi) {
              store<i32>(hLoAddr, oLo | sLo);
              store<i32>(hHiAddr, oHi | sHi);
              changed = true;
            }
          }
        }
      }
    }
    for (let i: i32 = 0; i < a.loadCount; i++) {
      let ld: AliasConstraint = changetype<AliasConstraint>(a.loadPtr + ((i * 8) as usize));
      let pLo: i32 = load<i32>(a.ptsLoPtr + ((ld.src * 4) as usize));
      let pHi: i32 = load<i32>(a.ptsHiPtr + ((ld.src * 4) as usize));
      let accLo: i32 = 0;
      let accHi: i32 = 0;
      if (pLo != 0) {
        for (let b: i32 = 0; b < 32; b++) {
          if ((pLo & (1 << b)) != 0) {
            accLo = accLo | load<i32>(a.heapPtsLoPtr + ((b * 4) as usize));
            accHi = accHi | load<i32>(a.heapPtsHiPtr + ((b * 4) as usize));
          }
        }
      }
      if (pHi != 0) {
        for (let b: i32 = 0; b < 32; b++) {
          if ((pHi & (1 << b)) != 0) {
            let obj: i32 = 32 + b;
            accLo = accLo | load<i32>(a.heapPtsLoPtr + ((obj * 4) as usize));
            accHi = accHi | load<i32>(a.heapPtsHiPtr + ((obj * 4) as usize));
          }
        }
      }
      let dLoAddr: usize = a.ptsLoPtr + ((ld.dst * 4) as usize);
      let dHiAddr: usize = a.ptsHiPtr + ((ld.dst * 4) as usize);
      let oldLo: i32 = load<i32>(dLoAddr);
      let oldHi: i32 = load<i32>(dHiAddr);
      if ((oldLo | accLo) != oldLo || (oldHi | accHi) != oldHi) {
        store<i32>(dLoAddr, oldLo | accLo);
        store<i32>(dHiAddr, oldHi | accHi);
        changed = true;
      }
    }
    if (!changed) break;
  }
  return iters;
}

@unsafe
export function aliasPtsLo(aPtr: usize, ptrVar: i32): i32 {
  let a: AliasDomain = changetype<AliasDomain>(aPtr);
  if (ptrVar < 0 || ptrVar >= a.varCap) return 0;
  return load<i32>(a.ptsLoPtr + ((ptrVar * 4) as usize));
}

@unsafe
export function aliasPtsHi(aPtr: usize, ptrVar: i32): i32 {
  let a: AliasDomain = changetype<AliasDomain>(aPtr);
  if (ptrVar < 0 || ptrVar >= a.varCap) return 0;
  return load<i32>(a.ptsHiPtr + ((ptrVar * 4) as usize));
}

@unsafe
export function aliasMayAlias(aPtr: usize, v1: i32, v2: i32): bool {
  if (aPtr == 0) return false;
  let a: AliasDomain = changetype<AliasDomain>(aPtr);
  if (v1 < 0 || v1 >= a.varCap || v2 < 0 || v2 >= a.varCap) return false;
  let lo1: i32 = load<i32>(a.ptsLoPtr + ((v1 * 4) as usize));
  let hi1: i32 = load<i32>(a.ptsHiPtr + ((v1 * 4) as usize));
  let lo2: i32 = load<i32>(a.ptsLoPtr + ((v2 * 4) as usize));
  let hi2: i32 = load<i32>(a.ptsHiPtr + ((v2 * 4) as usize));
  return ((lo1 & lo2) != 0) || ((hi1 & hi2) != 0);
}

@unsafe
function aliasUfFind(aPtr: usize, v: i32): i32 {
  let a: AliasDomain = changetype<AliasDomain>(aPtr);
  let cur: i32 = v;
  while (true) {
    let p: i32 = load<i32>(a.ufParentPtr + ((cur * 4) as usize));
    if (p == cur) break;
    let gp: i32 = load<i32>(a.ufParentPtr + ((p * 4) as usize));
    store<i32>(a.ufParentPtr + ((cur * 4) as usize), gp);
    cur = p;
  }
  return cur;
}

@unsafe
export function aliasUnify(aPtr: usize, v1: i32, v2: i32): void {
  if (aPtr == 0) return;
  let a: AliasDomain = changetype<AliasDomain>(aPtr);
  if (v1 < 0 || v1 >= a.varCap || v2 < 0 || v2 >= a.varCap) return;
  let r1: i32 = aliasUfFind(aPtr, v1);
  let r2: i32 = aliasUfFind(aPtr, v2);
  if (r1 == r2) return;
  let rk1: i32 = load<i32>(a.ufRankPtr + ((r1 * 4) as usize));
  let rk2: i32 = load<i32>(a.ufRankPtr + ((r2 * 4) as usize));
  if (rk1 < rk2) {
    store<i32>(a.ufParentPtr + ((r1 * 4) as usize), r2);
  } else if (rk1 > rk2) {
    store<i32>(a.ufParentPtr + ((r2 * 4) as usize), r1);
  } else {
    store<i32>(a.ufParentPtr + ((r2 * 4) as usize), r1);
    store<i32>(a.ufRankPtr + ((r1 * 4) as usize), rk1 + 1);
  }
}

export function aliasAreUnified(aPtr: usize, v1: i32, v2: i32): bool {
  if (aPtr == 0) return false;
  let a: AliasDomain = changetype<AliasDomain>(aPtr);
  if (v1 < 0 || v1 >= a.varCap || v2 < 0 || v2 >= a.varCap) return false;
  return aliasUfFind(aPtr, v1) == aliasUfFind(aPtr, v2);
}
