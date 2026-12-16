// SPDX-License-Identifier: AGPL-3.0-or-later
// SysML v2 Deterministic Layered/Grid Layout & Self-Contained Dark-Mode SVG Renderer.
// Pure GC-free linear-memory ModelScript composing std/text/buf.ms.

import { stdAlloc, stdSliceEq } from "../../std/alloc/arena";
import { StdBuf as Buf, stdBufByte, stdBufI32, stdBufSlice, stdBufStr } from "../../std/text/buf";
import {
  REL_CONNECTS,
  REL_SATISFIES,
  REL_SPECIALIZES,
  REL_TYPED_BY,
  SYM_DEF,
  SYM_PACKAGE,
  SYM_USAGE,
  SysmlRelEdge,
  SysmlSymEntry,
  SysmlTable,
  sysmlRelPtr,
  sysmlStrLen,
  sysmlStrPtr,
  sysmlSymPtr,
} from "./indexer";
import { sysmlQueryResolve, sysmlResolveFeatureChain } from "./queries";

const NODE_DEF: i32 = 1;
const NODE_PART: i32 = 2;
const NODE_PORT: i32 = 3;
const NODE_REQ: i32 = 4;
const NODE_ACTION: i32 = 5;

@inline
function emitQuote(out: usize): void {
  stdBufByte(out, 34);
}

@unsafe
function emitAttrLit(out: usize, name: ptr<u8>, val: ptr<u8>): void {
  stdBufByte(out, 32);
  stdBufStr(out, name);
  stdBufByte(out, 61);
  emitQuote(out);
  stdBufStr(out, val);
  emitQuote(out);
}

@unsafe
function emitAttrI32(out: usize, name: ptr<u8>, val: i32): void {
  stdBufByte(out, 32);
  stdBufStr(out, name);
  stdBufByte(out, 61);
  emitQuote(out);
  stdBufI32(out, val);
  emitQuote(out);
}

@unsafe
function emitXmlEscaped(out: usize, p: usize, len: i32): void {
  if (p == 0 || len <= 0) return;
  for (let i: i32 = 0; i < len; i += 1) {
    let c: i32 = load<u8>(p + (i as usize)) as i32;
    if (c == 60) stdBufStr(out, "&lt;" as ptr<u8>);
    else if (c == 62) stdBufStr(out, "&gt;" as ptr<u8>);
    else if (c == 38) stdBufStr(out, "&amp;" as ptr<u8>);
    else if (c == 34) stdBufStr(out, "&quot;" as ptr<u8>);
    else if (c == 39) stdBufStr(out, "&apos;" as ptr<u8>);
    else if (c == 10 || c == 13 || c == 9) stdBufByte(out, 32);
    else if (c >= 32) stdBufByte(out, c);
  }
}

@inline
function kwIs(tp: usize, kwId: i32, lit: ptr<u8>, len: i32): bool {
  if (kwId < 0) return false;
  return stdSliceEq(sysmlStrPtr(tp, kwId), sysmlStrLen(tp, kwId), lit as usize, len);
}

@unsafe
function classifySvgNode(tp: usize, se: SysmlSymEntry): i32 {
  if (se.nameId < 0) return 0;
  if (kwIs(tp, se.elemKwId, "requirement" as ptr<u8>, 11)) return NODE_REQ;
  if (kwIs(tp, se.elemKwId, "port" as ptr<u8>, 4)) return NODE_PORT;
  if (
    kwIs(tp, se.elemKwId, "action" as ptr<u8>, 6) ||
    kwIs(tp, se.elemKwId, "state" as ptr<u8>, 5) ||
    kwIs(tp, se.elemKwId, "calc" as ptr<u8>, 4)
  ) {
    return NODE_ACTION;
  }
  if (se.kind == SYM_DEF) return NODE_DEF;
  if (se.kind == SYM_USAGE) {
    if (
      kwIs(tp, se.elemKwId, "part" as ptr<u8>, 4) ||
      kwIs(tp, se.elemKwId, "item" as ptr<u8>, 4) ||
      kwIs(tp, se.elemKwId, "connection" as ptr<u8>, 10) ||
      kwIs(tp, se.elemKwId, "interface" as ptr<u8>, 9) ||
      kwIs(tp, se.elemKwId, "allocation" as ptr<u8>, 10) ||
      kwIs(tp, se.elemKwId, "constraint" as ptr<u8>, 10)
    ) {
      return NODE_PART;
    }
  }
  return 0;
}

@unsafe
function isMemberCompSym(tp: usize, se: SysmlSymEntry): bool {
  if (se.kind != SYM_USAGE) return false;
  if (
    kwIs(tp, se.elemKwId, "attribute" as ptr<u8>, 9) ||
    kwIs(tp, se.elemKwId, "feature" as ptr<u8>, 7) ||
    kwIs(tp, se.elemKwId, "require" as ptr<u8>, 7) ||
    kwIs(tp, se.elemKwId, "assume" as ptr<u8>, 6) ||
    kwIs(tp, se.elemKwId, "assert" as ptr<u8>, 6) ||
    kwIs(tp, se.elemKwId, "port" as ptr<u8>, 4) ||
    kwIs(tp, se.elemKwId, "part" as ptr<u8>, 4) ||
    kwIs(tp, se.elemKwId, "return" as ptr<u8>, 6)
  ) {
    return true;
  }
  return false;
}

@unsafe
function computePkgDepth(tp: usize, symId: i32): i32 {
  let d: i32 = 0;
  let cur: i32 = changetype<SysmlSymEntry>(sysmlSymPtr(tp, symId)).parentId;
  let guard: i32 = 0;
  while (cur >= 0 && guard < 16) {
    let pe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, cur));
    if (pe.kind == SYM_PACKAGE) d += 1;
    cur = pe.parentId;
    guard += 1;
  }
  return d;
}

@unsafe
function computeSpecTier(
  tp: usize,
  symId: i32,
  symCount: i32,
  symToNode: ptr<i32>,
  tierCache: ptr<i32>,
  visiting: ptr<u8>,
  depth: i32
): i32 {
  if (symId < 0 || symId >= symCount || depth > 16) return 0;
  let ni: i32 = symToNode[symId];
  if (ni >= 0 && tierCache[ni] >= 0) return tierCache[ni];
  if (visiting[symId] != 0) return 0;
  visiting[symId] = 1;

  let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, symId));
  let best: i32 = 0;
  if (se.superNameId >= 0) {
    let sup: i32 = sysmlQueryResolve(tp, se.parentId, se.superNameId);
    if (sup >= 0 && sup != symId) {
      let t: i32 = 1 + computeSpecTier(tp, sup, symCount, symToNode, tierCache, visiting, depth + 1);
      if (t > best) best = t;
    }
  }
  if (se.typeNameId >= 0) {
    let typ: i32 = sysmlQueryResolve(tp, se.parentId, se.typeNameId);
    if (typ >= 0 && typ != symId) {
      let t: i32 = 1 + computeSpecTier(tp, typ, symCount, symToNode, tierCache, visiting, depth + 1);
      if (t > best) best = t;
    }
  }
  // Child usages sit below their parent definition if nested
  if (se.parentId >= 0 && se.parentId < symCount && symToNode[se.parentId] >= 0) {
    let pt: i32 = 1 + computeSpecTier(tp, se.parentId, symCount, symToNode, tierCache, visiting, depth + 1);
    if (pt > best) best = pt;
  }

  visiting[symId] = 0;
  if (ni >= 0) tierCache[ni] = best;
  return best;
}

@unsafe
function countMembers(tp: usize, ownerSymId: i32): i32 {
  let tbl: SysmlTable = changetype<SysmlTable>(tp);
  let cnt: i32 = 0;
  for (let i: i32 = 0; i < tbl.symCount; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tp, i));
    if (se.parentId == ownerSymId && isMemberCompSym(tp, se)) {
      cnt += 1;
    }
  }
  return cnt;
}

@unsafe
function nodeStrokeColor(kind: i32): ptr<u8> {
  match (kind) {
    1 => { return "#38bdf8" as ptr<u8>; },
    2 => { return "#34d399" as ptr<u8>; },
    3 => { return "#60a5fa" as ptr<u8>; },
    4 => { return "#fbbf24" as ptr<u8>; },
    5 => { return "#c084fc" as ptr<u8>; },
    _ => { return "#94a3b8" as ptr<u8>; }
  }
}

@unsafe
function nodeFillColor(kind: i32): ptr<u8> {
  match (kind) {
    1 => { return "#162235" as ptr<u8>; },
    2 => { return "#122624" as ptr<u8>; },
    3 => { return "#172554" as ptr<u8>; },
    4 => { return "#261d15" as ptr<u8>; },
    5 => { return "#211936" as ptr<u8>; },
    _ => { return "#1e293b" as ptr<u8>; }
  }
}

@unsafe
function edgeColor(kind: i32): ptr<u8> {
  if (kind == REL_SPECIALIZES) return "#38bdf8" as ptr<u8>;
  if (kind == REL_TYPED_BY) return "#a78bfa" as ptr<u8>;
  if (kind == REL_CONNECTS) return "#34d399" as ptr<u8>;
  if (kind == REL_SATISFIES) return "#fbbf24" as ptr<u8>;
  return "#94a3b8" as ptr<u8>;
}

@unsafe
function edgeMarkerId(kind: i32): ptr<u8> {
  if (kind == REL_SPECIALIZES) return "url(#arrow-spec)" as ptr<u8>;
  if (kind == REL_TYPED_BY) return "url(#arrow-typed)" as ptr<u8>;
  if (kind == REL_CONNECTS) return "url(#arrow-conn)" as ptr<u8>;
  if (kind == REL_SATISFIES) return "url(#arrow-sat)" as ptr<u8>;
  return "url(#arrow-conn)" as ptr<u8>;
}

@unsafe
function edgeLabelLit(kind: i32): ptr<u8> {
  if (kind == REL_SPECIALIZES) return "specializes" as ptr<u8>;
  if (kind == REL_TYPED_BY) return "typed by" as ptr<u8>;
  if (kind == REL_CONNECTS) return "connect" as ptr<u8>;
  if (kind == REL_SATISFIES) return "satisfy" as ptr<u8>;
  return "rel" as ptr<u8>;
}

@unsafe
function emitSvgMarker(out: usize, id: ptr<u8>, fill: ptr<u8>, stroke: ptr<u8>, isHollow: bool): void {
  stdBufStr(out, "    <marker" as ptr<u8>);
  emitAttrLit(out, "id" as ptr<u8>, id);
  emitAttrLit(out, "viewBox" as ptr<u8>, "0 0 10 10" as ptr<u8>);
  emitAttrLit(out, "refX" as ptr<u8>, "9" as ptr<u8>);
  emitAttrLit(out, "refY" as ptr<u8>, "5" as ptr<u8>);
  emitAttrLit(out, "markerWidth" as ptr<u8>, "8" as ptr<u8>);
  emitAttrLit(out, "markerHeight" as ptr<u8>, "8" as ptr<u8>);
  emitAttrLit(out, "orient" as ptr<u8>, "auto-start-reverse" as ptr<u8>);
  stdBufStr(out, "><path" as ptr<u8>);
  emitAttrLit(out, "d" as ptr<u8>, "M 0 1 L 10 5 L 0 9 z" as ptr<u8>);
  emitAttrLit(out, "fill" as ptr<u8>, isHollow ? ("#0b1120" as ptr<u8>) : fill);
  emitAttrLit(out, "stroke" as ptr<u8>, stroke);
  emitAttrLit(out, "stroke-width" as ptr<u8>, "1.5" as ptr<u8>);
  stdBufStr(out, "/></marker>\n" as ptr<u8>);
}

@unsafe
function resolveSvgEndpoint(tp: usize, scopeId: i32, nameId: i32): i32 {
  if (nameId < 0) return -1;
  let direct: i32 = sysmlQueryResolve(tp, scopeId, nameId);
  if (direct >= 0) return direct;
  return sysmlResolveFeatureChain(tp, scopeId, sysmlStrPtr(tp, nameId), sysmlStrLen(tp, nameId));
}

// Compute deterministic layered/grid layout and emit self-contained dark-mode SVG diagram.
@unsafe
export fn sysmlExportSvg(tp: ptr<SysmlTable>, out: ptr<Buf>): i32 {
  let tpAddr: usize = tp as usize;
  let outAddr: usize = out as usize;
  if (tpAddr == 0 || outAddr == 0) return -1;

  let tbl: SysmlTable = changetype<SysmlTable>(tpAddr);
  let nSyms: i32 = tbl.symCount;
  let nAlloc: i32 = nSyms > 0 ? nSyms : 1;

  let symToNode: ptr<i32> = stdAlloc(nAlloc * 4) as ptr<i32>;
  for (let i: i32 = 0; i < nSyms; i += 1) symToNode[i] = -1;

  let maxNodes: i32 = 256;
  let nodeSymIds: ptr<i32> = stdAlloc(maxNodes * 4) as ptr<i32>;
  let nodeKinds: ptr<i32> = stdAlloc(maxNodes * 4) as ptr<i32>;
  let nodePkgDepth: ptr<i32> = stdAlloc(maxNodes * 4) as ptr<i32>;
  let nodeTier: ptr<i32> = stdAlloc(maxNodes * 4) as ptr<i32>;
  let nodeW: ptr<i32> = stdAlloc(maxNodes * 4) as ptr<i32>;
  let nodeH: ptr<i32> = stdAlloc(maxNodes * 4) as ptr<i32>;
  let nodeX: ptr<i32> = stdAlloc(maxNodes * 4) as ptr<i32>;
  let nodeY: ptr<i32> = stdAlloc(maxNodes * 4) as ptr<i32>;
  let nodeCompCnt: ptr<i32> = stdAlloc(maxNodes * 4) as ptr<i32>;
  let nodeCount: i32 = 0;

  // 1. Collect diagram nodes (definitions, parts, ports, requirements, actions)
  for (let i: i32 = 0; i < nSyms && nodeCount < maxNodes; i += 1) {
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, i));
    let nk: i32 = classifySvgNode(tpAddr, se);
    if (nk == 0) continue;
    symToNode[i] = nodeCount;
    nodeSymIds[nodeCount] = i;
    nodeKinds[nodeCount] = nk;
    nodePkgDepth[nodeCount] = computePkgDepth(tpAddr, i);
    nodeTier[nodeCount] = -1;

    let nameLen: i32 = se.nameId >= 0 ? sysmlStrLen(tpAddr, se.nameId) : 8;
    let kwLen: i32 = se.elemKwId >= 0 ? sysmlStrLen(tpAddr, se.elemKwId) : 7;
    let estW: i32 = (nameLen > kwLen + 6 ? nameLen : kwLen + 6) * 8 + 44;
    if (estW < 190) estW = 190;
    if (estW > 300) estW = 300;
    let mCnt: i32 = countMembers(tpAddr, i);
    if (mCnt > 6) mCnt = 6;
    nodeCompCnt[nodeCount] = mCnt;
    nodeW[nodeCount] = estW;
    nodeH[nodeCount] = 48 + (mCnt > 0 ? (mCnt * 18 + 14) : 0);
    nodeCount += 1;
  }

  // 2. Compute specialization/typing tiers
  let visiting: ptr<u8> = stdAlloc(nAlloc) as ptr<u8>;
  for (let i: i32 = 0; i < nSyms; i += 1) visiting[i] = 0;
  for (let ni: i32 = 0; ni < nodeCount; ni += 1) {
    computeSpecTier(tpAddr, nodeSymIds[ni], nSyms, symToNode, nodeTier, visiting, 0);
  }

  // 3. Deterministic layered / grid sort by (pkgDepth, specTier, symId)
  let order: ptr<i32> = stdAlloc((nodeCount > 0 ? nodeCount : 1) * 4) as ptr<i32>;
  for (let i: i32 = 0; i < nodeCount; i += 1) order[i] = i;
  for (let i: i32 = 0; i < nodeCount; i += 1) {
    for (let j: i32 = i + 1; j < nodeCount; j += 1) {
      let a: i32 = order[i];
      let b: i32 = order[j];
      let swap: bool = false;
      if (nodePkgDepth[a] != nodePkgDepth[b]) {
        swap = nodePkgDepth[b] < nodePkgDepth[a];
      } else if (nodeTier[a] != nodeTier[b]) {
        swap = nodeTier[b] < nodeTier[a];
      } else {
        swap = nodeSymIds[b] < nodeSymIds[a];
      }
      if (swap) {
        order[i] = b;
        order[j] = a;
      }
    }
  }

  // Assign deterministic coordinates grouped into layer rows (max 5 per row)
  let padX: i32 = 48;
  let padY: i32 = 56;
  let hGap: i32 = 56;
  let vGap: i32 = 72;
  let maxCols: i32 = 5;

  let curY: i32 = padY;
  let maxCanvasW: i32 = 640;
  let idx: i32 = 0;
  while (idx < nodeCount) {
    let grpD: i32 = nodePkgDepth[order[idx]];
    let grpT: i32 = nodeTier[order[idx]];
    let rowX: i32 = padX + grpD * 18;
    let rowMaxH: i32 = 0;
    let col: i32 = 0;
    while (idx < nodeCount && col < maxCols && nodePkgDepth[order[idx]] == grpD && nodeTier[order[idx]] == grpT) {
      let ni: i32 = order[idx];
      nodeX[ni] = rowX;
      nodeY[ni] = curY;
      rowX += nodeW[ni] + hGap;
      if (nodeH[ni] > rowMaxH) rowMaxH = nodeH[ni];
      if (rowX > maxCanvasW) maxCanvasW = rowX;
      col += 1;
      idx += 1;
    }
    curY += rowMaxH + vGap;
  }

  let canvasW: i32 = maxCanvasW + padX;
  let canvasH: i32 = (curY > padY ? curY : 200) + 40;

  // 4. Collect orthogonal relationship edges (REL_SPECIALIZES, REL_TYPED_BY, REL_CONNECTS, REL_SATISFIES)
  let maxEdges: i32 = 512;
  let eSrc: ptr<i32> = stdAlloc(maxEdges * 4) as ptr<i32>;
  let eTgt: ptr<i32> = stdAlloc(maxEdges * 4) as ptr<i32>;
  let eKind: ptr<i32> = stdAlloc(maxEdges * 4) as ptr<i32>;
  let eCount: i32 = 0;

  for (let ri: i32 = 0; ri < tbl.relCount && eCount < maxEdges; ri += 1) {
    let r: SysmlRelEdge = changetype<SysmlRelEdge>(sysmlRelPtr(tpAddr, ri));
    if (r.kind != REL_SPECIALIZES && r.kind != REL_TYPED_BY && r.kind != REL_CONNECTS && r.kind != REL_SATISFIES) {
      continue;
    }
    let sSym: i32 = -1;
    let tSym: i32 = -1;
    if (r.kind == REL_SPECIALIZES || r.kind == REL_TYPED_BY) {
      sSym = r.ownerSymId;
      if (sSym >= 0 && sSym < nSyms && r.tgtNameId >= 0) {
        let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, sSym));
        tSym = resolveSvgEndpoint(tpAddr, se.parentId, r.tgtNameId);
      }
    } else if (r.kind == REL_SATISFIES) {
      if (r.srcNameId >= 0) tSym = resolveSvgEndpoint(tpAddr, r.ownerSymId, r.srcNameId);
      if (r.tgtNameId >= 0) sSym = resolveSvgEndpoint(tpAddr, r.ownerSymId, r.tgtNameId);
      else sSym = r.ownerSymId;
    } else {
      if (r.srcNameId >= 0) sSym = resolveSvgEndpoint(tpAddr, r.ownerSymId, r.srcNameId);
      else sSym = r.ownerSymId;
      if (r.tgtNameId >= 0) tSym = resolveSvgEndpoint(tpAddr, r.ownerSymId, r.tgtNameId);
    }
    if (sSym < 0 || sSym >= nSyms || tSym < 0 || tSym >= nSyms) continue;
    let sNode: i32 = symToNode[sSym];
    let tNode: i32 = symToNode[tSym];
    // Lift un-boxed child members (e.g. dotted port or part attribute) to parent node if needed
    if (sNode < 0) {
      let ps: i32 = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, sSym)).parentId;
      if (ps >= 0 && ps < nSyms) sNode = symToNode[ps];
    }
    if (tNode < 0) {
      let pt: i32 = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, tSym)).parentId;
      if (pt >= 0 && pt < nSyms) tNode = symToNode[pt];
    }
    if (sNode < 0 || tNode < 0 || sNode == tNode) continue;

    eSrc[eCount] = sNode;
    eTgt[eCount] = tNode;
    eKind[eCount] = r.kind;
    eCount += 1;
  }

  // 5. Emit self-contained dark-mode SVG
  stdBufStr(outAddr, "<svg" as ptr<u8>);
  emitAttrLit(outAddr, "xmlns" as ptr<u8>, "http://www.w3.org/2000/svg" as ptr<u8>);
  emitAttrI32(outAddr, "width" as ptr<u8>, canvasW);
  emitAttrI32(outAddr, "height" as ptr<u8>, canvasH);
  stdBufStr(outAddr, " viewBox=" as ptr<u8>);
  emitQuote(outAddr);
  stdBufStr(outAddr, "0 0 " as ptr<u8>);
  stdBufI32(outAddr, canvasW);
  stdBufByte(outAddr, 32);
  stdBufI32(outAddr, canvasH);
  emitQuote(outAddr);
  stdBufStr(outAddr, ">\n" as ptr<u8>);

  // Defs & arrowheads
  stdBufStr(outAddr, "  <defs>\n" as ptr<u8>);
  emitSvgMarker(outAddr, "arrow-spec" as ptr<u8>, "#38bdf8" as ptr<u8>, "#38bdf8" as ptr<u8>, true);
  emitSvgMarker(outAddr, "arrow-typed" as ptr<u8>, "#a78bfa" as ptr<u8>, "#a78bfa" as ptr<u8>, false);
  emitSvgMarker(outAddr, "arrow-conn" as ptr<u8>, "#34d399" as ptr<u8>, "#34d399" as ptr<u8>, false);
  emitSvgMarker(outAddr, "arrow-sat" as ptr<u8>, "#fbbf24" as ptr<u8>, "#fbbf24" as ptr<u8>, false);
  stdBufStr(outAddr, "  </defs>\n" as ptr<u8>);

  // Dark background
  stdBufStr(outAddr, "  <rect" as ptr<u8>);
  emitAttrLit(outAddr, "width" as ptr<u8>, "100%" as ptr<u8>);
  emitAttrLit(outAddr, "height" as ptr<u8>, "100%" as ptr<u8>);
  emitAttrLit(outAddr, "fill" as ptr<u8>, "#0b1120" as ptr<u8>);
  stdBufStr(outAddr, "/>\n" as ptr<u8>);

  // Package container frames computed from laid-out child bounds
  for (let pi: i32 = 0; pi < nSyms; pi += 1) {
    let pe: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, pi));
    if (pe.kind != SYM_PACKAGE || pe.nameId < 0) continue;
    let minX: i32 = 1000000;
    let minY: i32 = 1000000;
    let maxX: i32 = -1;
    let maxY: i32 = -1;
    for (let ni: i32 = 0; ni < nodeCount; ni += 1) {
      let curP: i32 = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, nodeSymIds[ni])).parentId;
      let inside: bool = false;
      let guard: i32 = 0;
      while (curP >= 0 && guard < 16) {
        if (curP == pi) { inside = true; break; }
        curP = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, curP)).parentId;
        guard += 1;
      }
      if (!inside) continue;
      if (nodeX[ni] < minX) minX = nodeX[ni];
      if (nodeY[ni] < minY) minY = nodeY[ni];
      if (nodeX[ni] + nodeW[ni] > maxX) maxX = nodeX[ni] + nodeW[ni];
      if (nodeY[ni] + nodeH[ni] > maxY) maxY = nodeY[ni] + nodeH[ni];
    }
    if (maxX > minX && maxY > minY) {
      let px: i32 = minX - 18;
      let py: i32 = minY - 28;
      let pw: i32 = (maxX - minX) + 36;
      let ph: i32 = (maxY - minY) + 46;
      stdBufStr(outAddr, "  <g><rect" as ptr<u8>);
      emitAttrI32(outAddr, "x" as ptr<u8>, px);
      emitAttrI32(outAddr, "y" as ptr<u8>, py);
      emitAttrI32(outAddr, "width" as ptr<u8>, pw);
      emitAttrI32(outAddr, "height" as ptr<u8>, ph);
      emitAttrI32(outAddr, "rx" as ptr<u8>, 10);
      emitAttrLit(outAddr, "fill" as ptr<u8>, "#0f172a" as ptr<u8>);
      emitAttrLit(outAddr, "fill-opacity" as ptr<u8>, "0.55" as ptr<u8>);
      emitAttrLit(outAddr, "stroke" as ptr<u8>, "#334155" as ptr<u8>);
      emitAttrLit(outAddr, "stroke-dasharray" as ptr<u8>, "6,4" as ptr<u8>);
      stdBufStr(outAddr, "/><text" as ptr<u8>);
      emitAttrI32(outAddr, "x" as ptr<u8>, px + 10);
      emitAttrI32(outAddr, "y" as ptr<u8>, py + 17);
      emitAttrLit(outAddr, "fill" as ptr<u8>, "#64748b" as ptr<u8>);
      emitAttrLit(outAddr, "font-family" as ptr<u8>, "monospace" as ptr<u8>);
      emitAttrLit(outAddr, "font-size" as ptr<u8>, "11" as ptr<u8>);
      stdBufStr(outAddr, ">package " as ptr<u8>);
      emitXmlEscaped(outAddr, sysmlStrPtr(tpAddr, pe.nameId), sysmlStrLen(tpAddr, pe.nameId));
      stdBufStr(outAddr, "</text></g>\n" as ptr<u8>);
    }
  }

  // Orthogonal routed edges with arrowheads
  for (let ei: i32 = 0; ei < eCount; ei += 1) {
    let s: i32 = eSrc[ei];
    let t: i32 = eTgt[ei];
    let k: i32 = eKind[ei];
    let laneOff: i32 = ((ei % 5) - 2) * 8;

    let sxMid: i32 = nodeX[s] + (nodeW[s] / 2) + laneOff;
    let txMid: i32 = nodeX[t] + (nodeW[t] / 2) + laneOff;
    let syMid: i32 = nodeY[s] + (nodeH[s] / 2);
    let tyMid: i32 = nodeY[t] + (nodeH[t] / 2);

    let x1: i32 = sxMid;
    let y1: i32 = syMid;
    let x2: i32 = txMid;
    let y2: i32 = tyMid;
    let midX: i32 = (x1 + x2) / 2;
    let midY: i32 = (y1 + y2) / 2;
    let vertRoute: bool = true;

    if (nodeY[t] > nodeY[s] + nodeH[s] + 8) {
      y1 = nodeY[s] + nodeH[s];
      y2 = nodeY[t];
      midY = (y1 + y2) / 2 + laneOff;
      vertRoute = true;
    } else if (nodeY[s] > nodeY[t] + nodeH[t] + 8) {
      y1 = nodeY[s];
      y2 = nodeY[t] + nodeH[t];
      midY = (y1 + y2) / 2 + laneOff;
      vertRoute = true;
    } else {
      vertRoute = false;
      if (nodeX[t] >= nodeX[s]) {
        x1 = nodeX[s] + nodeW[s];
        x2 = nodeX[t];
      } else {
        x1 = nodeX[s];
        x2 = nodeX[t] + nodeW[t];
      }
      y1 = syMid + laneOff;
      y2 = tyMid + laneOff;
      midX = (x1 + x2) / 2;
    }

    stdBufStr(outAddr, "  <path" as ptr<u8>);
    stdBufStr(outAddr, " d=" as ptr<u8>);
    emitQuote(outAddr);
    stdBufStr(outAddr, "M " as ptr<u8>);
    stdBufI32(outAddr, x1);
    stdBufByte(outAddr, 32);
    stdBufI32(outAddr, y1);
    if (vertRoute) {
      stdBufStr(outAddr, " L " as ptr<u8>);
      stdBufI32(outAddr, x1);
      stdBufByte(outAddr, 32);
      stdBufI32(outAddr, midY);
      stdBufStr(outAddr, " L " as ptr<u8>);
      stdBufI32(outAddr, x2);
      stdBufByte(outAddr, 32);
      stdBufI32(outAddr, midY);
    } else {
      stdBufStr(outAddr, " L " as ptr<u8>);
      stdBufI32(outAddr, midX);
      stdBufByte(outAddr, 32);
      stdBufI32(outAddr, y1);
      stdBufStr(outAddr, " L " as ptr<u8>);
      stdBufI32(outAddr, midX);
      stdBufByte(outAddr, 32);
      stdBufI32(outAddr, y2);
    }
    stdBufStr(outAddr, " L " as ptr<u8>);
    stdBufI32(outAddr, x2);
    stdBufByte(outAddr, 32);
    stdBufI32(outAddr, y2);
    emitQuote(outAddr);

    emitAttrLit(outAddr, "fill" as ptr<u8>, "none" as ptr<u8>);
    emitAttrLit(outAddr, "stroke" as ptr<u8>, edgeColor(k));
    emitAttrLit(outAddr, "stroke-width" as ptr<u8>, "1.6" as ptr<u8>);
    if (k == REL_TYPED_BY || k == REL_SATISFIES) {
      emitAttrLit(outAddr, "stroke-dasharray" as ptr<u8>, "6,4" as ptr<u8>);
    }
    emitAttrLit(outAddr, "marker-end" as ptr<u8>, edgeMarkerId(k));
    stdBufStr(outAddr, "/>\n" as ptr<u8>);

    // Edge stereotype label
    let lx: i32 = (x1 + x2) / 2;
    let ly: i32 = vertRoute ? (midY - 5) : ((y1 + y2) / 2 - 5);
    stdBufStr(outAddr, "  <text" as ptr<u8>);
    emitAttrI32(outAddr, "x" as ptr<u8>, lx);
    emitAttrI32(outAddr, "y" as ptr<u8>, ly);
    emitAttrLit(outAddr, "text-anchor" as ptr<u8>, "middle" as ptr<u8>);
    emitAttrLit(outAddr, "fill" as ptr<u8>, edgeColor(k));
    emitAttrLit(outAddr, "font-family" as ptr<u8>, "monospace" as ptr<u8>);
    emitAttrLit(outAddr, "font-size" as ptr<u8>, "10" as ptr<u8>);
    stdBufStr(outAddr, ">&#171;" as ptr<u8>);
    stdBufStr(outAddr, edgeLabelLit(k));
    stdBufStr(outAddr, "&#187;</text>\n" as ptr<u8>);
  }

  // Node cards with stereotype header & member compartment
  for (let ni: i32 = 0; ni < nodeCount; ni += 1) {
    let sid: i32 = nodeSymIds[ni];
    let se: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, sid));
    let x: i32 = nodeX[ni];
    let y: i32 = nodeY[ni];
    let w: i32 = nodeW[ni];
    let h: i32 = nodeH[ni];
    let nk: i32 = nodeKinds[ni];

    stdBufStr(outAddr, "  <g>\n    <rect" as ptr<u8>);
    emitAttrI32(outAddr, "x" as ptr<u8>, x);
    emitAttrI32(outAddr, "y" as ptr<u8>, y);
    emitAttrI32(outAddr, "width" as ptr<u8>, w);
    emitAttrI32(outAddr, "height" as ptr<u8>, h);
    emitAttrI32(outAddr, "rx" as ptr<u8>, 8);
    emitAttrLit(outAddr, "fill" as ptr<u8>, nodeFillColor(nk));
    emitAttrLit(outAddr, "stroke" as ptr<u8>, nodeStrokeColor(nk));
    emitAttrLit(outAddr, "stroke-width" as ptr<u8>, "1.8" as ptr<u8>);
    stdBufStr(outAddr, "/>\n" as ptr<u8>);

    // Stereotype line
    stdBufStr(outAddr, "    <text" as ptr<u8>);
    emitAttrI32(outAddr, "x" as ptr<u8>, x + w / 2);
    emitAttrI32(outAddr, "y" as ptr<u8>, y + 17);
    emitAttrLit(outAddr, "text-anchor" as ptr<u8>, "middle" as ptr<u8>);
    emitAttrLit(outAddr, "fill" as ptr<u8>, nodeStrokeColor(nk));
    emitAttrLit(outAddr, "font-family" as ptr<u8>, "monospace" as ptr<u8>);
    emitAttrLit(outAddr, "font-size" as ptr<u8>, "10" as ptr<u8>);
    stdBufStr(outAddr, ">&#171;" as ptr<u8>);
    if (se.elemKwId >= 0) emitXmlEscaped(outAddr, sysmlStrPtr(tpAddr, se.elemKwId), sysmlStrLen(tpAddr, se.elemKwId));
    else stdBufStr(outAddr, "element" as ptr<u8>);
    if (se.kind == SYM_DEF) stdBufStr(outAddr, " def" as ptr<u8>);
    stdBufStr(outAddr, "&#187;</text>\n" as ptr<u8>);

    // Name line
    stdBufStr(outAddr, "    <text" as ptr<u8>);
    emitAttrI32(outAddr, "x" as ptr<u8>, x + w / 2);
    emitAttrI32(outAddr, "y" as ptr<u8>, y + 36);
    emitAttrLit(outAddr, "text-anchor" as ptr<u8>, "middle" as ptr<u8>);
    emitAttrLit(outAddr, "fill" as ptr<u8>, "#f8fafc" as ptr<u8>);
    emitAttrLit(outAddr, "font-family" as ptr<u8>, "sans-serif" as ptr<u8>);
    emitAttrLit(outAddr, "font-size" as ptr<u8>, "13" as ptr<u8>);
    emitAttrLit(outAddr, "font-weight" as ptr<u8>, "bold" as ptr<u8>);
    stdBufByte(outAddr, 62);
    emitXmlEscaped(outAddr, sysmlStrPtr(tpAddr, se.nameId), sysmlStrLen(tpAddr, se.nameId));
    stdBufStr(outAddr, "</text>\n" as ptr<u8>);

    // Member compartment divider & rows
    if (nodeCompCnt[ni] > 0) {
      stdBufStr(outAddr, "    <line" as ptr<u8>);
      emitAttrI32(outAddr, "x1" as ptr<u8>, x);
      emitAttrI32(outAddr, "y1" as ptr<u8>, y + 46);
      emitAttrI32(outAddr, "x2" as ptr<u8>, x + w);
      emitAttrI32(outAddr, "y2" as ptr<u8>, y + 46);
      emitAttrLit(outAddr, "stroke" as ptr<u8>, nodeStrokeColor(nk));
      emitAttrLit(outAddr, "stroke-opacity" as ptr<u8>, "0.45" as ptr<u8>);
      stdBufStr(outAddr, "/>\n" as ptr<u8>);

      let drawn: i32 = 0;
      for (let m: i32 = 0; m < nSyms && drawn < 6; m += 1) {
        let me: SysmlSymEntry = changetype<SysmlSymEntry>(sysmlSymPtr(tpAddr, m));
        if (me.parentId != sid || !isMemberCompSym(tpAddr, me)) continue;
        stdBufStr(outAddr, "    <text" as ptr<u8>);
        emitAttrI32(outAddr, "x" as ptr<u8>, x + 10);
        emitAttrI32(outAddr, "y" as ptr<u8>, y + 63 + drawn * 18);
        emitAttrLit(outAddr, "fill" as ptr<u8>, "#cbd5e1" as ptr<u8>);
        emitAttrLit(outAddr, "font-family" as ptr<u8>, "monospace" as ptr<u8>);
        emitAttrLit(outAddr, "font-size" as ptr<u8>, "11" as ptr<u8>);
        stdBufByte(outAddr, 62);
        if (me.elemKwId >= 0) {
          emitXmlEscaped(outAddr, sysmlStrPtr(tpAddr, me.elemKwId), sysmlStrLen(tpAddr, me.elemKwId));
          stdBufByte(outAddr, 32);
        }
        if (me.nameId >= 0) {
          emitXmlEscaped(outAddr, sysmlStrPtr(tpAddr, me.nameId), sysmlStrLen(tpAddr, me.nameId));
        } else {
          stdBufStr(outAddr, "<expr>" as ptr<u8>);
        }
        if (me.typeNameId >= 0) {
          stdBufStr(outAddr, " : " as ptr<u8>);
          emitXmlEscaped(outAddr, sysmlStrPtr(tpAddr, me.typeNameId), sysmlStrLen(tpAddr, me.typeNameId));
        }
        stdBufStr(outAddr, "</text>\n" as ptr<u8>);
        drawn += 1;
      }
    }
    stdBufStr(outAddr, "  </g>\n" as ptr<u8>);
  }

  stdBufStr(outAddr, "</svg>\n" as ptr<u8>);
  return nodeCount;
}
