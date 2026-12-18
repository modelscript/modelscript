// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-GC PSCAD .pscx (XML) GLR CST Walker & EmtSolver Lowerer.

import { ScratchPool } from "../../std/alloc/scratch-pool";
import { sqrtF64 } from "../../std/math/elementary";
import {
  EmtBranchId,
  EmtSolver,
  emtFactorSystemKernel,
  emtSetSwitchStateKernel,
  emtStepKernel,
} from "../../std/domain/power/power-systems";
import { emtInitSteadyStateKernel } from "../../std/domain/power/power-emt-ext";
import { powerLowerTablesToEmt } from "../../domains/power-lowerer";
import { CstArena, CstNode, cstNodePtr } from "../../dsl/linear-cst";
import {
  CST_R_XML_ATTR,
  CST_R_XML_ELEM,
  pscadGlrLastArena,
  pscadParseWithAotGlrFormat,
} from "./generated-glr-table";

export struct PscadCircuit {
  nNodes: i32;
  nBranches: i32;
  nSources: i32;
  brKind: ptr<i32>;
  brFrom: ptr<i32>;
  brTo: ptr<i32>;
  brR: ptr<f64>;
  brL: ptr<f64>;
  brC: ptr<f64>;
  srcNode: ptr<i32>;
  srcAmp: ptr<f64>;
  srcFreqHz: ptr<f64>;
  srcPhaseRad: ptr<f64>;
  srcRInt: ptr<f64>;
  // Appended Phase 4 timed-fault metadata (preserves existing ABI offsets)
  brROff: ptr<f64>;
  brTOn: ptr<f64>;
  brTDur: ptr<f64>;
  faultBranchIdx: i32;
  faultTOn: f64;
  faultTDur: f64;
  faultROn: f64;
  faultROff: f64;
}

struct XmlCstTree {
  arenaPtr: usize;
  srcPtr: usize;
  elemCount: i32;
  cstId: ptr<i32>;
  nameStart: ptr<i32>;
  nameEnd: ptr<i32>;
  firstChild: ptr<i32>;
  lastChild: ptr<i32>;
  nextSibling: ptr<i32>;
}

function sliceLitEq(p: usize, len: i32, lit: ptr<u8>, litLen: i32): bool {
  if (len != litLen) return false;
  for (let i: i32 = 0; i < len; i += 1) {
    if (load<u8>(p + (i as usize)) != load<u8>((lit as usize) + (i as usize))) return false;
  }
  return true;
}

function sliceEndsWithLit(p: usize, len: i32, lit: ptr<u8>, litLen: i32): bool {
  if (len < litLen) return false;
  let off: i32 = len - litLen;
  for (let i: i32 = 0; i < litLen; i += 1) {
    if (load<u8>(p + ((off + i) as usize)) != load<u8>((lit as usize) + (i as usize))) return false;
  }
  return true;
}

function parseF64Slice(p: usize, len: i32): f64 {
  let i: i32 = 0;
  while (i < len && (load<u8>(p + (i as usize)) == 32 || load<u8>(p + (i as usize)) == 9)) i += 1;
  let neg: bool = false;
  if (i < len && load<u8>(p + (i as usize)) == 45) { neg = true; i += 1; }
  else if (i < len && load<u8>(p + (i as usize)) == 43) { i += 1; }
  let val: f64 = 0.0;
  while (i < len) {
    let c: u8 = load<u8>(p + (i as usize));
    if (c >= 48 && c <= 57) { val = val * 10.0 + ((c - 48) as f64); i += 1; }
    else break;
  }
  if (i < len && load<u8>(p + (i as usize)) == 46) {
    i += 1;
    let sc: f64 = 0.1;
    while (i < len) {
      let c: u8 = load<u8>(p + (i as usize));
      if (c >= 48 && c <= 57) { val += ((c - 48) as f64) * sc; sc *= 0.1; i += 1; }
      else break;
    }
  }
  if (i < len && (load<u8>(p + (i as usize)) == 101 || load<u8>(p + (i as usize)) == 69)) {
    i += 1;
    let expNeg: bool = false;
    if (i < len && load<u8>(p + (i as usize)) == 45) { expNeg = true; i += 1; }
    else if (i < len && load<u8>(p + (i as usize)) == 43) { i += 1; }
    let expVal: i32 = 0;
    while (i < len) {
      let c: u8 = load<u8>(p + (i as usize));
      if (c >= 48 && c <= 57) { expVal = expVal * 10 + ((c - 48) as i32); i += 1; }
      else break;
    }
    let scale: f64 = 1.0;
    let k: i32 = 0;
    while (k < expVal && k < 64) {
      scale *= 10.0;
      k += 1;
    }
    if (expNeg) val /= scale;
    else val *= scale;
  }
  return -val if neg else val;
}

function parseI32Slice(p: usize, len: i32): i32 {
  return parseF64Slice(p, len) as i32;
}

function parsePortPos(p: usize, len: i32, outDx: ptr<i32>, outDy: ptr<i32>): bool {
  let i: i32 = 0;
  while (i < len) {
    let c: u8 = load<u8>(p + (i as usize));
    if (c == 91 || c == 32 || c == 9) i += 1;
    else break;
  }
  if (i >= len) return false;
  let negX: bool = false;
  let cx: u8 = load<u8>(p + (i as usize));
  if (cx == 45) { negX = true; i += 1; }
  else if (cx == 43) { i += 1; }
  let dx: i32 = 0;
  let hasX: bool = false;
  while (i < len) {
    let c: u8 = load<u8>(p + (i as usize));
    if (c >= 48 && c <= 57) { dx = dx * 10 + ((c - 48) as i32); hasX = true; i += 1; }
    else break;
  }
  if (!hasX) return false;
  if (negX) dx = -dx;

  let hasComma: bool = false;
  while (i < len) {
    let c: u8 = load<u8>(p + (i as usize));
    if (c == 32 || c == 9) i += 1;
    else if (c == 44 && !hasComma) { hasComma = true; i += 1; }
    else break;
  }
  if (!hasComma || i >= len) return false;

  let negY: bool = false;
  let cy: u8 = load<u8>(p + (i as usize));
  if (cy == 45) { negY = true; i += 1; }
  else if (cy == 43) { i += 1; }
  let dy: i32 = 0;
  let hasY: bool = false;
  while (i < len) {
    let c: u8 = load<u8>(p + (i as usize));
    if (c >= 48 && c <= 57) { dy = dy * 10 + ((c - 48) as i32); hasY = true; i += 1; }
    else break;
  }
  if (!hasY) return false;
  if (negY) dy = -dy;
  outDx[0] = dx;
  outDy[0] = dy;
  return true;
}

function leftmostLeafId(arenaPtr: usize, nid: i32): i32 {
  let cur: i32 = nid;
  let guard: i32 = 0;
  while (cur >= 0 && guard < 64) {
    let n: CstNode = ((cstNodePtr(arenaPtr, cur)) as CstNode);
    if (n.firstChild < 0) return cur;
    cur = n.firstChild;
    guard += 1;
  }
  return cur;
}

function collectXmlElems(tree: ptr<XmlCstTree>, cstNodeId: i32, parentElem: i32, maxElems: i32): void {
  if (cstNodeId < 0) return;
  let n: CstNode = ((cstNodePtr(tree.arenaPtr, cstNodeId)) as CstNode);
  let curParent: i32 = parentElem;
  if (n.kind == CST_R_XML_ELEM && tree.elemCount < maxElems) {
    let eid: i32 = tree.elemCount;
    tree.elemCount = eid + 1;
    tree.cstId[eid] = cstNodeId;
    tree.firstChild[eid] = -1;
    tree.lastChild[eid] = -1;
    tree.nextSibling[eid] = -1;
    // Direct child 0 is '<', child 1 is xml_name
    let c0: i32 = n.firstChild;
    let c1: i32 = ((cstNodePtr(tree.arenaPtr, c0)) as CstNode).nextSibling if c0 >= 0 else -1;
    let nameLeaf: i32 = leftmostLeafId(tree.arenaPtr, c1);
    if (nameLeaf >= 0) {
      let ln: CstNode = ((cstNodePtr(tree.arenaPtr, nameLeaf)) as CstNode);
      tree.nameStart[eid] = ln.start;
      tree.nameEnd[eid] = ln.end;
    } else {
      tree.nameStart[eid] = 0;
      tree.nameEnd[eid] = 0;
    }
    if (parentElem >= 0) {
      let lc: i32 = tree.lastChild[parentElem];
      if (lc >= 0) tree.nextSibling[lc] = eid;
      else tree.firstChild[parentElem] = eid;
      tree.lastChild[parentElem] = eid;
    }
    curParent = eid;
  }
  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    collectXmlElems(tree, ch, curParent, maxElems);
    ch = ((cstNodePtr(tree.arenaPtr, ch)) as CstNode).nextSibling;
  }
}

function findAttrInSubtree(tree: ptr<XmlCstTree>, subId: i32, name: ptr<u8>, nameLen: i32, spanBuf: ptr<i32>): i32 {
  if (subId < 0) return 0;
  let n: CstNode = ((cstNodePtr(tree.arenaPtr, subId)) as CstNode);
  if (n.kind == CST_R_XML_ATTR) {
    let keyNode: i32 = leftmostLeafId(tree.arenaPtr, n.firstChild);
    let valNode: i32 = n.lastChild;
    if (keyNode >= 0 && valNode >= 0) {
      let kn: CstNode = ((cstNodePtr(tree.arenaPtr, keyNode)) as CstNode);
      let vn: CstNode = ((cstNodePtr(tree.arenaPtr, valNode)) as CstNode);
      if (sliceLitEq(tree.srcPtr + (kn.start as usize), kn.end - kn.start, name, nameLen)) {
        let vs: i32 = vn.start;
        let ve: i32 = vn.end;
        if (ve - vs >= 2 && load<u8>(tree.srcPtr + (vs as usize)) == 34) {
          vs += 1;
          ve -= 1;
        }
        spanBuf[0] = vs;
        spanBuf[1] = ve;
        return 1;
      }
    }
    return 0;
  }
  let ch: i32 = n.firstChild;
  while (ch >= 0) {
    if (findAttrInSubtree(tree, ch, name, nameLen, spanBuf) != 0) return 1;
    ch = ((cstNodePtr(tree.arenaPtr, ch)) as CstNode).nextSibling;
  }
  return 0;
}

function getElemAttrSpan(tree: ptr<XmlCstTree>, eid: i32, name: ptr<u8>, nameLen: i32, spanBuf: ptr<i32>): i32 {
  let en: CstNode = ((cstNodePtr(tree.arenaPtr, tree.cstId[eid])) as CstNode);
  let c0: i32 = en.firstChild;
  let c1: i32 = ((cstNodePtr(tree.arenaPtr, c0)) as CstNode).nextSibling if c0 >= 0 else -1;
  let attrsNode: i32 = ((cstNodePtr(tree.arenaPtr, c1)) as CstNode).nextSibling if c1 >= 0 else -1;
  if (attrsNode < 0) return 0;
  return findAttrInSubtree(tree, attrsNode, name, nameLen, spanBuf);
}

function getCompNameSpan(tree: ptr<XmlCstTree>, eid: i32, spanBuf: ptr<i32>): i32 {
  let ok: i32 = getElemAttrSpan(tree, eid, "defn" as ptr<u8>, 4, spanBuf);
  if (ok == 0) {
    ok = getElemAttrSpan(tree, eid, "name" as ptr<u8>, 4, spanBuf);
  }
  if (ok == 0) return 0;
  let s: i32 = spanBuf[0];
  let e: i32 = spanBuf[1];
  let start: i32 = s;
  for (let i: i32 = s; i < e; i += 1) {
    if (load<u8>(tree.srcPtr + (i as usize)) == 58) start = i + 1;
  }
  spanBuf[0] = start;
  return 1;
}

function getAttrF64(tree: ptr<XmlCstTree>, eid: i32, name: ptr<u8>, nameLen: i32, defVal: f64, spanBuf: ptr<i32>): f64 {
  if (getElemAttrSpan(tree, eid, name, nameLen, spanBuf) != 0) {
    return parseF64Slice(tree.srcPtr + (spanBuf[0] as usize), spanBuf[1] - spanBuf[0]);
  }
  let ch: i32 = tree.firstChild[eid];
  while (ch >= 0) {
    let tagPtr: usize = tree.srcPtr + (tree.nameStart[ch] as usize);
    let tagLen: i32 = tree.nameEnd[ch] - tree.nameStart[ch];
    if (sliceLitEq(tagPtr, tagLen, "param" as ptr<u8>, 5)) {
      if (getElemAttrSpan(tree, ch, "name" as ptr<u8>, 4, spanBuf) != 0 &&
          sliceLitEq(tree.srcPtr + (spanBuf[0] as usize), spanBuf[1] - spanBuf[0], name, nameLen)) {
        if (getElemAttrSpan(tree, ch, "value" as ptr<u8>, 5, spanBuf) != 0) {
          return parseF64Slice(tree.srcPtr + (spanBuf[0] as usize), spanBuf[1] - spanBuf[0]);
        }
      }
    }
    ch = tree.nextSibling[ch];
  }
  return defVal;
}

function getAttrI32(tree: ptr<XmlCstTree>, eid: i32, name: ptr<u8>, nameLen: i32, defVal: i32, spanBuf: ptr<i32>): i32 {
  if (getElemAttrSpan(tree, eid, name, nameLen, spanBuf) == 0) return defVal;
  return parseI32Slice(tree.srcPtr + (spanBuf[0] as usize), spanBuf[1] - spanBuf[0]);
}

function wfFind(parent: ptr<i32>, x: i32): i32 {
  let r: i32 = x;
  while (parent[r] != r) r = parent[r];
  let cur: i32 = x;
  while (cur != r) {
    let nxt: i32 = parent[cur];
    parent[cur] = r;
    cur = nxt;
  }
  return r;
}

function wfUnion(parent: ptr<i32>, a: i32, b: i32): void {
  let ra: i32 = wfFind(parent, a);
  let rb: i32 = wfFind(parent, b);
  if (ra != rb) parent[rb] = ra;
}

function wfInternPt(ptsX: ptr<i32>, ptsY: ptr<i32>, parent: ptr<i32>, countPtr: ptr<i32>, maxPts: i32, x: i32, y: i32): i32 {
  let n: i32 = countPtr[0];
  for (let i: i32 = 0; i < n; i += 1) {
    if (ptsX[i] == x && ptsY[i] == y) return i;
  }
  if (n >= maxPts) return 0;
  ptsX[n] = x;
  ptsY[n] = y;
  parent[n] = n;
  countPtr[0] = n + 1;
  return n;
}

export function pscadParsePscx(pool: ptr<ScratchPool>, src: usize, len: i32): ptr<PscadCircuit> {
  let maxBr: i32 = 1024;
  let maxSrc: i32 = 128;
  let c: ptr<PscadCircuit> = pool.allocBytes(sizeof(PscadCircuit) as i32) as ptr<PscadCircuit>;
  c.nNodes = 1;
  c.nBranches = 0;
  c.nSources = 0;
  c.brKind = pool.allocI32(maxBr);
  c.brFrom = pool.allocI32(maxBr);
  c.brTo = pool.allocI32(maxBr);
  c.brR = pool.allocF64(maxBr);
  c.brL = pool.allocF64(maxBr);
  c.brC = pool.allocF64(maxBr);
  c.srcNode = pool.allocI32(maxSrc);
  c.srcAmp = pool.allocF64(maxSrc);
  c.srcFreqHz = pool.allocF64(maxSrc);
  c.srcPhaseRad = pool.allocF64(maxSrc);
  c.srcRInt = pool.allocF64(maxSrc);
  c.brROff = pool.allocF64(maxBr);
  c.brTOn = pool.allocF64(maxBr);
  c.brTDur = pool.allocF64(maxBr);
  for (let i: i32 = 0; i < maxBr; i += 1) {
    c.brROff[i] = 1.0e8;
    c.brTOn[i] = 0.0;
    c.brTDur[i] = 0.0;
  }
  c.faultBranchIdx = -1;
  c.faultTOn = 0.0;
  c.faultTDur = 0.0;
  c.faultROn = 0.01;
  c.faultROff = 1.0e8;

  // Parse via generated AOT GLR tables (pscad.grammar.ms `pscx = seq(xmlRules(xml_name), eof)`)
  let rootId: i32 = pscadParseWithAotGlrFormat("pscx" as ptr<u8> as usize, 4, src, len);
  let arenaPtr: usize = pscadGlrLastArena();
  if (rootId < 0 || arenaPtr == 0) return c;
  let arena: CstArena = (arenaPtr as CstArena);

  let maxElems: i32 = 4096;
  let tree: ptr<XmlCstTree> = pool.allocBytes(sizeof(XmlCstTree) as i32) as ptr<XmlCstTree>;
  tree.arenaPtr = arenaPtr;
  tree.srcPtr = arena.srcPtr;
  tree.elemCount = 0;
  tree.cstId = pool.allocI32(maxElems);
  tree.nameStart = pool.allocI32(maxElems);
  tree.nameEnd = pool.allocI32(maxElems);
  tree.firstChild = pool.allocI32(maxElems);
  tree.lastChild = pool.allocI32(maxElems);
  tree.nextSibling = pool.allocI32(maxElems);
  collectXmlElems(tree, rootId, -1, maxElems);

  let spanBuf: ptr<i32> = pool.allocI32(2);
  let dxBuf: ptr<i32> = pool.allocI32(1);
  let dyBuf: ptr<i32> = pool.allocI32(1);

  // Pass 1: Trace <Wire>, <Bus>, and component <port> connectivity via union-find
  let maxPts: i32 = 2048;
  let ptsX: ptr<i32> = pool.allocI32(maxPts);
  let ptsY: ptr<i32> = pool.allocI32(maxPts);
  let wfParent: ptr<i32> = pool.allocI32(maxPts);
  let isGroundPt: ptr<i32> = pool.allocI32(maxPts);
  for (let i: i32 = 0; i < maxPts; i += 1) isGroundPt[i] = 0;
  let ptCountPtr: ptr<i32> = pool.allocI32(1);
  ptCountPtr[0] = 0;

  let maxBuses: i32 = 256;
  let busX: ptr<i32> = pool.allocI32(maxBuses);
  let busY: ptr<i32> = pool.allocI32(maxBuses);
  let busLen: ptr<i32> = pool.allocI32(maxBuses);
  let busOrient: ptr<i32> = pool.allocI32(maxBuses);
  let busPt: ptr<i32> = pool.allocI32(maxBuses);
  let busCount: i32 = 0;

  let maxSegs: i32 = 1024;
  let segX1: ptr<i32> = pool.allocI32(maxSegs);
  let segY1: ptr<i32> = pool.allocI32(maxSegs);
  let segX2: ptr<i32> = pool.allocI32(maxSegs);
  let segY2: ptr<i32> = pool.allocI32(maxSegs);
  let segCount: i32 = 0;

  for (let eid: i32 = 0; eid < tree.elemCount; eid += 1) {
    let tagPtr: usize = tree.srcPtr + (tree.nameStart[eid] as usize);
    let tagLen: i32 = tree.nameEnd[eid] - tree.nameStart[eid];
    if (sliceLitEq(tagPtr, tagLen, "Wire" as ptr<u8>, 4)) {
      let ch: i32 = tree.firstChild[eid];
      let prevPt: i32 = -1;
      let prevX: i32 = 0;
      let prevY: i32 = 0;
      let hasVertices: bool = false;
      while (ch >= 0) {
        let cTagPtr: usize = tree.srcPtr + (tree.nameStart[ch] as usize);
        let cTagLen: i32 = tree.nameEnd[ch] - tree.nameStart[ch];
        if (sliceLitEq(cTagPtr, cTagLen, "vertex" as ptr<u8>, 6)) {
          hasVertices = true;
          let vx: i32 = getAttrI32(tree, ch, "x" as ptr<u8>, 1, 0, spanBuf);
          let vy: i32 = getAttrI32(tree, ch, "y" as ptr<u8>, 1, 0, spanBuf);
          let pt: i32 = wfInternPt(ptsX, ptsY, wfParent, ptCountPtr, maxPts, vx, vy);
          if (prevPt >= 0) {
            wfUnion(wfParent, prevPt, pt);
            if (segCount < maxSegs) {
              segX1[segCount] = prevX; segY1[segCount] = prevY;
              segX2[segCount] = vx; segY2[segCount] = vy;
              segCount += 1;
            }
          }
          prevPt = pt;
          prevX = vx;
          prevY = vy;
        }
        ch = tree.nextSibling[ch];
      }
      if (!hasVertices) {
        let x1: i32 = getAttrI32(tree, eid, "x1" as ptr<u8>, 2, getAttrI32(tree, eid, "x" as ptr<u8>, 1, 0, spanBuf), spanBuf);
        let y1: i32 = getAttrI32(tree, eid, "y1" as ptr<u8>, 2, getAttrI32(tree, eid, "y" as ptr<u8>, 1, 0, spanBuf), spanBuf);
        let dx: i32 = getAttrI32(tree, eid, "dx" as ptr<u8>, 2, 0, spanBuf);
        let dy: i32 = getAttrI32(tree, eid, "dy" as ptr<u8>, 2, 0, spanBuf);
        let x2: i32 = getAttrI32(tree, eid, "x2" as ptr<u8>, 2, x1 + dx, spanBuf);
        let y2: i32 = getAttrI32(tree, eid, "y2" as ptr<u8>, 2, y1 + dy, spanBuf);
        let p1: i32 = wfInternPt(ptsX, ptsY, wfParent, ptCountPtr, maxPts, x1, y1);
        let p2: i32 = wfInternPt(ptsX, ptsY, wfParent, ptCountPtr, maxPts, x2, y2);
        wfUnion(wfParent, p1, p2);
        if (segCount < maxSegs) {
          segX1[segCount] = x1; segY1[segCount] = y1;
          segX2[segCount] = x2; segY2[segCount] = y2;
          segCount += 1;
        }
      }
    } else if (sliceLitEq(tagPtr, tagLen, "Bus" as ptr<u8>, 3)) {
      if (busCount < maxBuses) {
        let bx: i32 = getAttrI32(tree, eid, "x" as ptr<u8>, 1, 0, spanBuf);
        let by: i32 = getAttrI32(tree, eid, "y" as ptr<u8>, 1, 0, spanBuf);
        let blen: i32 = getAttrI32(tree, eid, "length" as ptr<u8>, 6, 0, spanBuf);
        let borient: i32 = getAttrI32(tree, eid, "orient" as ptr<u8>, 6, 0, spanBuf);
        let bpt: i32 = wfInternPt(ptsX, ptsY, wfParent, ptCountPtr, maxPts, bx, by);
        busX[busCount] = bx; busY[busCount] = by;
        busLen[busCount] = blen; busOrient[busCount] = borient;
        busPt[busCount] = bpt;
        busCount += 1;
      }
    } else if (sliceLitEq(tagPtr, tagLen, "User" as ptr<u8>, 4) || sliceLitEq(tagPtr, tagLen, "Component" as ptr<u8>, 9)) {
      let isGnd: bool = false;
      if (getCompNameSpan(tree, eid, spanBuf) != 0) {
        let cnPtr: usize = tree.srcPtr + (spanBuf[0] as usize);
        let cnLen: i32 = spanBuf[1] - spanBuf[0];
        if (sliceLitEq(cnPtr, cnLen, "ground" as ptr<u8>, 6) || sliceEndsWithLit(cnPtr, cnLen, "ground" as ptr<u8>, 6)) {
          isGnd = true;
        }
      }
      let cx: i32 = getAttrI32(tree, eid, "x" as ptr<u8>, 1, 0, spanBuf);
      let cy: i32 = getAttrI32(tree, eid, "y" as ptr<u8>, 1, 0, spanBuf);
      let hasPorts: bool = false;
      let ch: i32 = tree.firstChild[eid];
      while (ch >= 0) {
        let cTagPtr: usize = tree.srcPtr + (tree.nameStart[ch] as usize);
        let cTagLen: i32 = tree.nameEnd[ch] - tree.nameStart[ch];
        if (sliceLitEq(cTagPtr, cTagLen, "port" as ptr<u8>, 4)) {
          if (getElemAttrSpan(tree, ch, "pos" as ptr<u8>, 3, spanBuf) != 0 &&
              parsePortPos(tree.srcPtr + (spanBuf[0] as usize), spanBuf[1] - spanBuf[0], dxBuf, dyBuf)) {
            hasPorts = true;
            let pt: i32 = wfInternPt(ptsX, ptsY, wfParent, ptCountPtr, maxPts, cx + dxBuf[0], cy + dyBuf[0]);
            if (isGnd) isGroundPt[pt] = 1;
          }
        }
        ch = tree.nextSibling[ch];
      }
      if (isGnd && !hasPorts) {
        let pt: i32 = wfInternPt(ptsX, ptsY, wfParent, ptCountPtr, maxPts, cx, cy);
        isGroundPt[pt] = 1;
      }
    }
  }

  let ptCount: i32 = ptCountPtr[0];
  for (let b: i32 = 0; b < busCount; b += 1) {
    let bx: i32 = busX[b]; let by: i32 = busY[b];
    let blen: i32 = busLen[b]; let borient: i32 = busOrient[b];
    let bpt: i32 = busPt[b];
    if (borient == 1 || borient == 3 || borient == 90 || borient == 270) {
      let minY: i32 = by if blen >= 0 else by + blen;
      let maxY: i32 = by + blen if blen >= 0 else by;
      for (let i: i32 = 0; i < ptCount; i += 1) {
        if (ptsX[i] == bx && ptsY[i] >= minY && ptsY[i] <= maxY) wfUnion(wfParent, bpt, i);
      }
    } else {
      let minX: i32 = bx if blen >= 0 else bx + blen;
      let maxX: i32 = bx + blen if blen >= 0 else bx;
      for (let i: i32 = 0; i < ptCount; i += 1) {
        if (ptsY[i] == by && ptsX[i] >= minX && ptsX[i] <= maxX) wfUnion(wfParent, bpt, i);
      }
    }
  }

  for (let s: i32 = 0; s < segCount; s += 1) {
    let x1: i32 = segX1[s]; let y1: i32 = segY1[s];
    let x2: i32 = segX2[s]; let y2: i32 = segY2[s];
    let anchor: i32 = wfInternPt(ptsX, ptsY, wfParent, ptCountPtr, maxPts, x1, y1);
    if (y1 == y2) {
      let minX: i32 = x1 if x1 < x2 else x2; let maxX: i32 = x1 if x1 > x2 else x2;
      for (let i: i32 = 0; i < ptCount; i += 1) {
        if (ptsY[i] == y1 && ptsX[i] >= minX && ptsX[i] <= maxX) wfUnion(wfParent, anchor, i);
      }
    } else if (x1 == x2) {
      let minY: i32 = y1 if y1 < y2 else y2; let maxY: i32 = y1 if y1 > y2 else y2;
      for (let i: i32 = 0; i < ptCount; i += 1) {
        if (ptsX[i] == x1 && ptsY[i] >= minY && ptsY[i] <= maxY) wfUnion(wfParent, anchor, i);
      }
    }
  }

  let isGroundRoot: ptr<i32> = pool.allocI32(maxPts);
  let rootToNode: ptr<i32> = pool.allocI32(maxPts);
  for (let i: i32 = 0; i < ptCount; i += 1) { isGroundRoot[i] = 0; rootToNode[i] = -2; }
  for (let i: i32 = 0; i < ptCount; i += 1) {
    if (isGroundPt[i] != 0) isGroundRoot[wfFind(wfParent, i)] = 1;
  }
  let wireNodes: i32 = 0;
  for (let i: i32 = 0; i < ptCount; i += 1) {
    let r: i32 = wfFind(wfParent, i);
    if (rootToNode[r] == -2) {
      if (isGroundRoot[r] != 0) rootToNode[r] = -1;
      else { rootToNode[r] = wireNodes; wireNodes += 1; }
    }
  }
  if (wireNodes > c.nNodes) c.nNodes = wireNodes;

  // Pass 2: Extract components from XML CST elements
  for (let eid: i32 = 0; eid < tree.elemCount; eid += 1) {
    let tagPtr: usize = tree.srcPtr + (tree.nameStart[eid] as usize);
    let tagLen: i32 = tree.nameEnd[eid] - tree.nameStart[eid];
    if (sliceLitEq(tagPtr, tagLen, "User" as ptr<u8>, 4) || sliceLitEq(tagPtr, tagLen, "Component" as ptr<u8>, 9)) {
      if (getCompNameSpan(tree, eid, spanBuf) == 0) continue;
      let nPtr: usize = tree.srcPtr + (spanBuf[0] as usize);
      let nLen: i32 = spanBuf[1] - spanBuf[0];

      if (sliceLitEq(nPtr, nLen, "ground" as ptr<u8>, 6) || sliceEndsWithLit(nPtr, nLen, "ground" as ptr<u8>, 6)) {
        continue;
      }

      if (sliceLitEq(nPtr, nLen, "tfaultn" as ptr<u8>, 7) || sliceEndsWithLit(nPtr, nLen, ":tfaultn" as ptr<u8>, 8)) {
        let tfVal: f64 = getAttrF64(tree, eid, "TF" as ptr<u8>, 2, -1.0, spanBuf);
        if (tfVal <= 0.0) tfVal = getAttrF64(tree, eid, "Ton" as ptr<u8>, 3, -1.0, spanBuf);
        if (tfVal <= 0.0) tfVal = getAttrF64(tree, eid, "tOn" as ptr<u8>, 3, 0.0, spanBuf);
        let dfVal: f64 = getAttrF64(tree, eid, "DF" as ptr<u8>, 2, -1.0, spanBuf);
        if (dfVal <= 0.0) dfVal = getAttrF64(tree, eid, "Tdur" as ptr<u8>, 4, -1.0, spanBuf);
        if (dfVal <= 0.0) dfVal = getAttrF64(tree, eid, "Duration" as ptr<u8>, 8, -1.0, spanBuf);
        if (dfVal <= 0.0) dfVal = getAttrF64(tree, eid, "tDur" as ptr<u8>, 4, 0.0, spanBuf);
        let ronVal: f64 = getAttrF64(tree, eid, "RON" as ptr<u8>, 3, -1.0, spanBuf);
        let roffVal: f64 = getAttrF64(tree, eid, "ROFF" as ptr<u8>, 4, -1.0, spanBuf);
        if (tfVal > 0.0) {
          c.faultTOn = tfVal;
          c.faultTDur = dfVal;
        }
        if (ronVal > 0.0) c.faultROn = ronVal;
        if (roffVal > 0.0) c.faultROff = roffVal;
        let fb: i32 = c.faultBranchIdx;
        if (fb >= 0 && fb < c.nBranches && tfVal > 0.0 && c.brTOn[fb] <= 0.0) {
          c.brKind[fb] = 6;
          c.brL[fb] = 0.0;
          c.brTOn[fb] = tfVal;
          c.brTDur[fb] = dfVal;
          if (ronVal > 0.0) c.brR[fb] = ronVal;
          if (roffVal > 0.0) c.brROff[fb] = roffVal;
        }
        let hasFromTo: bool =
          getAttrI32(tree, eid, "from" as ptr<u8>, 4, -99, spanBuf) != -99 ||
          getAttrI32(tree, eid, "to" as ptr<u8>, 2, -99, spanBuf) != -99;
        if (!hasFromTo) continue;
      }

      let fromN: i32 = getAttrI32(tree, eid, "from" as ptr<u8>, 4, -99, spanBuf);
      let toN: i32 = getAttrI32(tree, eid, "to" as ptr<u8>, 2, -99, spanBuf);
      if (fromN == -99 || toN == -99) {
        let cx: i32 = getAttrI32(tree, eid, "x" as ptr<u8>, 1, 0, spanBuf);
        let cy: i32 = getAttrI32(tree, eid, "y" as ptr<u8>, 1, 0, spanBuf);
        let port0Node: i32 = -1;
        let port1Node: i32 = -1;
        let portCount: i32 = 0;
        let ch: i32 = tree.firstChild[eid];
        while (ch >= 0) {
          let cTagPtr: usize = tree.srcPtr + (tree.nameStart[ch] as usize);
          let cTagLen: i32 = tree.nameEnd[ch] - tree.nameStart[ch];
          if (sliceLitEq(cTagPtr, cTagLen, "port" as ptr<u8>, 4)) {
            if (getElemAttrSpan(tree, ch, "pos" as ptr<u8>, 3, spanBuf) != 0 &&
                parsePortPos(tree.srcPtr + (spanBuf[0] as usize), spanBuf[1] - spanBuf[0], dxBuf, dyBuf)) {
              let pt: i32 = wfInternPt(ptsX, ptsY, wfParent, ptCountPtr, maxPts, cx + dxBuf[0], cy + dyBuf[0]);
              let node: i32 = rootToNode[wfFind(wfParent, pt)] if pt < ptCount else -1;
              if (portCount == 0) port0Node = node;
              else if (portCount == 1) port1Node = node;
              portCount += 1;
            }
          }
          ch = tree.nextSibling[ch];
        }
        if (fromN == -99) {
          if (portCount > 0) fromN = port0Node;
          else if (ptCount > 0) {
            let px1: i32 = getAttrI32(tree, eid, "x1" as ptr<u8>, 2, cx, spanBuf);
            let py1: i32 = getAttrI32(tree, eid, "y1" as ptr<u8>, 2, cy, spanBuf);
            let p1: i32 = wfInternPt(ptsX, ptsY, wfParent, ptCountPtr, maxPts, px1, py1);
            fromN = rootToNode[wfFind(wfParent, p1)] if p1 < ptCount else 0;
          } else fromN = 0;
        }
        if (toN == -99) {
          if (portCount > 0) toN = port1Node if portCount >= 2 else -1;
          else if (ptCount > 0) {
            let px2: i32 = getAttrI32(tree, eid, "x2" as ptr<u8>, 2, -1, spanBuf);
            let py2: i32 = getAttrI32(tree, eid, "y2" as ptr<u8>, 2, -1, spanBuf);
            if (px2 >= 0 && py2 >= 0) {
              let p2: i32 = wfInternPt(ptsX, ptsY, wfParent, ptCountPtr, maxPts, px2, py2);
              toN = rootToNode[wfFind(wfParent, p2)] if p2 < ptCount else -1;
            } else toN = -1;
          } else toN = -1;
        }
      }
      if (fromN + 1 > c.nNodes) c.nNodes = fromN + 1;
      if (toN + 1 > c.nNodes) c.nNodes = toN + 1;

      let isSource: bool =
        sliceLitEq(nPtr, nLen, "source_1" as ptr<u8>, 8) ||
        sliceLitEq(nPtr, nLen, "source_3" as ptr<u8>, 8) ||
        sliceLitEq(nPtr, nLen, "source_3p" as ptr<u8>, 9);

      if (isSource) {
        if (fromN >= 0 && c.nSources < maxSrc) {
          let si: i32 = c.nSources;
          c.srcNode[si] = fromN;
          c.srcAmp[si] = getAttrF64(tree, eid, "V" as ptr<u8>, 1, 100.0, spanBuf);
          c.srcFreqHz[si] = getAttrF64(tree, eid, "f" as ptr<u8>, 1, 60.0, spanBuf);
          c.srcPhaseRad[si] = 0.0;
          c.srcRInt[si] = getAttrF64(tree, eid, "R" as ptr<u8>, 1, 0.25, spanBuf);
          c.nSources = si + 1;
        }
      } else if (fromN != toN && (fromN >= 0 || toN >= 0) && c.nBranches < maxBr) {
        let bi: i32 = c.nBranches;
        let rVal: f64 = getAttrF64(tree, eid, "R" as ptr<u8>, 1, 1.0, spanBuf);
        let lVal: f64 = getAttrF64(tree, eid, "L" as ptr<u8>, 1, 0.01, spanBuf);
        let cVal: f64 = getAttrF64(tree, eid, "C" as ptr<u8>, 1, 1.0e-5, spanBuf);
        let rOffVal: f64 = 1.0e8;
        let tOnVal: f64 = 0.0;
        let tDurVal: f64 = 0.0;
        let kind: i32 = 0;

        if (sliceLitEq(nPtr, nLen, "resistor" as ptr<u8>, 8)) {
          kind = 0;
        } else if (sliceLitEq(nPtr, nLen, "tpflt" as ptr<u8>, 5) || sliceLitEq(nPtr, nLen, "tfaultn" as ptr<u8>, 7)) {
          let rOn: f64 = getAttrF64(tree, eid, "RON" as ptr<u8>, 3, -1.0, spanBuf);
          if (rOn <= 0.0) rOn = getAttrF64(tree, eid, "Rf" as ptr<u8>, 2, -1.0, spanBuf);
          if (rOn <= 0.0) rOn = getAttrF64(tree, eid, "R" as ptr<u8>, 1, c.faultROn if c.faultROn > 0.0 else 1.0, spanBuf);
          let rOff: f64 = getAttrF64(tree, eid, "ROFF" as ptr<u8>, 4, -1.0, spanBuf);
          if (rOff <= 0.0) rOff = getAttrF64(tree, eid, "Ropen" as ptr<u8>, 5, c.faultROff if c.faultROff > 0.0 else 1.0e8, spanBuf);
          let tOn: f64 = getAttrF64(tree, eid, "TF" as ptr<u8>, 2, -1.0, spanBuf);
          if (tOn <= 0.0) tOn = getAttrF64(tree, eid, "Ton" as ptr<u8>, 3, -1.0, spanBuf);
          if (tOn <= 0.0) tOn = getAttrF64(tree, eid, "tOn" as ptr<u8>, 3, -1.0, spanBuf);
          if (tOn <= 0.0) tOn = getAttrF64(tree, eid, "t_start" as ptr<u8>, 7, -1.0, spanBuf);
          if (tOn <= 0.0) tOn = c.faultTOn;
          let tDur: f64 = getAttrF64(tree, eid, "DF" as ptr<u8>, 2, -1.0, spanBuf);
          if (tDur <= 0.0) tDur = getAttrF64(tree, eid, "Tdur" as ptr<u8>, 4, -1.0, spanBuf);
          if (tDur <= 0.0) tDur = getAttrF64(tree, eid, "tDur" as ptr<u8>, 4, -1.0, spanBuf);
          if (tDur <= 0.0) tDur = getAttrF64(tree, eid, "Duration" as ptr<u8>, 8, -1.0, spanBuf);
          if (tDur <= 0.0) tDur = getAttrF64(tree, eid, "duration" as ptr<u8>, 8, -1.0, spanBuf);
          if (tDur <= 0.0) tDur = c.faultTDur;
          rVal = rOn;
          rOffVal = rOff;
          tOnVal = tOn;
          tDurVal = tDur;
          c.faultBranchIdx = bi;
          if (tOn > 0.0) {
            kind = 6;
            lVal = 0.0; // Start fault switch open (closed = false)
            c.faultTOn = tOn;
            c.faultTDur = tDur;
            c.faultROn = rOn;
            c.faultROff = rOff;
          } else {
            kind = 0;
          }
        } else if (sliceLitEq(nPtr, nLen, "fixed_load" as ptr<u8>, 10)) {
          kind = 0;
          let pMw: f64 = getAttrF64(tree, eid, "P" as ptr<u8>, 1, -1.0, spanBuf);
          let vKv: f64 = getAttrF64(tree, eid, "V" as ptr<u8>, 1, -1.0, spanBuf);
          if (pMw > 0.0 && vKv > 0.0) rVal = (vKv * vKv) / pMw;
          else rVal = getAttrF64(tree, eid, "R" as ptr<u8>, 1, 100.0, spanBuf);
        } else if (
          sliceLitEq(nPtr, nLen, "inductor" as ptr<u8>, 8) ||
          sliceLitEq(nPtr, nLen, "xfmr-3p2w" as ptr<u8>, 9) ||
          sliceLitEq(nPtr, nLen, "xfmr-3p" as ptr<u8>, 7)
        ) {
          kind = 1;
          lVal = getAttrF64(tree, eid, "L" as ptr<u8>, 1, -1.0, spanBuf);
          if (lVal <= 0.0) lVal = getAttrF64(tree, eid, "X" as ptr<u8>, 1, 0.05, spanBuf);
        } else if (sliceLitEq(nPtr, nLen, "capacitor" as ptr<u8>, 9)) {
          kind = 2;
        } else if (sliceLitEq(nPtr, nLen, "rl" as ptr<u8>, 2)) {
          kind = 3;
        } else if (sliceLitEq(nPtr, nLen, "rlc" as ptr<u8>, 3)) {
          kind = 4;
        } else if (
          sliceLitEq(nPtr, nLen, "breaker" as ptr<u8>, 7) ||
          sliceLitEq(nPtr, nLen, "breaker1" as ptr<u8>, 8) ||
          sliceLitEq(nPtr, nLen, "breaker3" as ptr<u8>, 8) ||
          sliceLitEq(nPtr, nLen, "peswitch" as ptr<u8>, 8)
        ) {
          kind = 6;
          lVal = 1.0;
          rVal = getAttrF64(tree, eid, "R" as ptr<u8>, 1, -1.0, spanBuf);
          if (rVal <= 0.0) rVal = getAttrF64(tree, eid, "Rclosed" as ptr<u8>, 7, -1.0, spanBuf);
          if (rVal <= 0.0) rVal = getAttrF64(tree, eid, "Ron" as ptr<u8>, 3, 0.005, spanBuf);
        } else if (sliceLitEq(nPtr, nLen, "tline" as ptr<u8>, 5) || sliceLitEq(nPtr, nLen, "tline_3p" as ptr<u8>, 8)) {
          kind = 7;
          let zcVal: f64 = getAttrF64(tree, eid, "Zc" as ptr<u8>, 2, -1.0, spanBuf);
          let tauVal: f64 = getAttrF64(tree, eid, "tau" as ptr<u8>, 3, -1.0, spanBuf);
          let lLine: f64 = getAttrF64(tree, eid, "L" as ptr<u8>, 1, -1.0, spanBuf);
          let cLine: f64 = getAttrF64(tree, eid, "C" as ptr<u8>, 1, -1.0, spanBuf);
          if (zcVal <= 0.0) zcVal = sqrtF64(lLine / cLine) if (lLine > 0.0 && cLine > 0.0) else 400.0;
          if (tauVal <= 0.0) {
            let lenKm: f64 = getAttrF64(tree, eid, "Length" as ptr<u8>, 6, 1.0, spanBuf);
            tauVal = (lenKm * sqrtF64(lLine * cLine)) if (lLine > 0.0 && cLine > 0.0 && lenKm > 0.0) else 2.0e-4;
          }
          lVal = zcVal;
          cVal = tauVal;
        } else {
          kind = 0;
          rVal = 10.0;
        }
        c.brKind[bi] = kind;
        c.brFrom[bi] = fromN;
        c.brTo[bi] = toN;
        c.brR[bi] = rVal;
        c.brL[bi] = lVal;
        c.brC[bi] = cVal;
        c.brROff[bi] = rOffVal;
        c.brTOn[bi] = tOnVal;
        c.brTDur[bi] = tDurVal;
        c.nBranches = bi + 1;
      }
    }
  }
  return c;
}

export function pscadSimulatePscxEx(
  pool: ptr<ScratchPool>,
  c: ptr<PscadCircuit>,
  dt: f64,
  steps: i32,
  steadyInit: bool
): ptr<EmtSolver> {
  return pscadSimulatePscxTrace(pool, c, dt, steps, steadyInit, 0 as ptr<f64>, 0 as ptr<f64>, 0);
}

export function pscadSimulatePscxTraceNode(
  pool: ptr<ScratchPool>,
  c: ptr<PscadCircuit>,
  dt: f64,
  steps: i32,
  steadyInit: bool,
  nodeIdx: i32,
  outT: ptr<f64>,
  outV: ptr<f64>,
  maxPts: i32
): ptr<EmtSolver> {
  let emt: ptr<EmtSolver> = powerLowerTablesToEmt(
    pool,
    c.nNodes,
    c.nBranches,
    c.brKind,
    c.brFrom,
    c.brTo,
    c.brR,
    c.brL,
    c.brC,
    c.nSources,
    c.srcNode,
    c.srcAmp,
    c.srcFreqHz,
    c.srcPhaseRad,
    c.srcRInt,
    dt
  );

  let hasTimedFault: bool = false;
  for (let b: i32 = 0; b < c.nBranches; b += 1) {
    if (c.brTOn[b] > 0.0 && emt.brKind[b] == 6) {
      hasTimedFault = true;
      if (c.brROff[b] > 1.0) {
        emt.brROff[b] = c.brROff[b];
        if (emt.brClosed[b] == 0) {
          emt.brGTotal[b] = 1.0 / emt.brROff[b];
          emt.factored = false;
        }
      }
    }
  }

  if (steadyInit) {
    let fHz: f64 = 60.0;
    for (let s: i32 = 0; s < c.nSources; s += 1) {
      if (c.srcFreqHz[s] > 1.0e-6) {
        fHz = c.srcFreqHz[s];
        break;
      }
    }
    emtInitSteadyStateKernel(emt, pool, fHz);
  }

  let targetNode: i32 = nodeIdx if (nodeIdx >= 0 && nodeIdx < emt.nNodes) else 0;

  for (let i: i32 = 0; i < steps; i += 1) {
    if (hasTimedFault) {
      for (let b: i32 = 0; b < c.nBranches; b += 1) {
        let tOn: f64 = c.brTOn[b];
        if (tOn > 0.0 && emt.brKind[b] == 6) {
          let tDur: f64 = c.brTDur[b];
          let wantClosed: bool = emt.time >= tOn && (tDur <= 0.0 || emt.time < (tOn + tDur));
          let wasClosed: bool = emt.brClosed[b] != 0;
          if (wantClosed != wasClosed) {
            emtSetSwitchStateKernel(emt, b as EmtBranchId, wantClosed);
            emtFactorSystemKernel(emt);
          }
        }
      }
    }
    if (!emtStepKernel(emt)) break;
    if (i < maxPts && (outT as usize) != 0 && (outV as usize) != 0) {
      outT[i] = emt.time;
      outV[i] = emt.vNode[targetNode] if emt.nNodes > 0 else 0.0;
    }
  }
  return emt;
}

export function pscadSimulatePscxTrace(
  pool: ptr<ScratchPool>,
  c: ptr<PscadCircuit>,
  dt: f64,
  steps: i32,
  steadyInit: bool,
  outT: ptr<f64>,
  outV0: ptr<f64>,
  maxPts: i32
): ptr<EmtSolver> {
  return pscadSimulatePscxTraceNode(pool, c, dt, steps, steadyInit, 0, outT, outV0, maxPts);
}

export function pscadSimulatePscx(pool: ptr<ScratchPool>, c: ptr<PscadCircuit>, dt: f64, steps: i32): ptr<EmtSolver> {
  return pscadSimulatePscxEx(pool, c, dt, steps, false);
}
