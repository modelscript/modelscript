// SPDX-License-Identifier: AGPL-3.0-or-later
// Flat Linear-Memory SoA Diagram Scene IR & Theme Color Utilities.
import { alloc } from "../mem/arena";
import { copyBytes } from "../mem/bytes";
import { max, min, round } from "../core/math";
import { ByteBuffer } from "../text/byte-buffer";
import { String } from "../text/string";

export enum DiagNodeKind {
  Container = 0,
  Block = 1,
  Port = 2,
  State = 3,
  Action = 4,
  Requirement = 5,
}

export enum DiagEdgeKind {
  Assoc = 0,
  Specializes = 1,
  TypedBy = 2,
  Flow = 3,
  Satisfy = 4,
}

export class DiagramScene {
  nodeCount: i32;
  nodeCap: i32;
  parentIdx: i32*;
  kind: i32*;
  x: f64*;
  y: f64*;
  w: f64*;
  h: f64*;
  layer: i32*;
  order: i32*;
  labelPtr: usize*;
  labelLen: i32*;
  subLabelPtr: usize*;
  subLabelLen: i32*;
  colorHexPtr: usize*;
  colorHexLen: i32*;

  edgeCount: i32;
  edgeCap: i32;
  edgeSrc: i32*;
  edgeDst: i32*;
  edgeKind: i32*;
  edgeLabelPtr: usize*;
  edgeLabelLen: i32*;
  routeOff: i32*;
  routeLen: i32*;

  ptsX: f64*;
  ptsY: f64*;
  ptsCount: i32;
  ptsCap: i32;

  darkTheme: i32;
}

function diagIrClampF64(x: f64, lo: f64, hi: f64): f64 {
  if (x < lo) return lo;
  if (x > hi) return hi;
  return x;
}

function diagIrGrowI32(oldPtr: i32*, count: i32, newCap: i32): i32* {
  unsafe {
    let np: i32* = alloc((newCap as usize) * 4usize) as i32*;
    if ((np as usize) == 0) return oldPtr;
    if (count > 0) copyBytes(np as usize, oldPtr as usize, (count as usize) * 4usize);
    return np;
  }
}

function diagIrGrowF64(oldPtr: f64*, count: i32, newCap: i32): f64* {
  unsafe {
    let np: f64* = alloc((newCap as usize) * 8usize) as f64*;
    if ((np as usize) == 0) return oldPtr;
    if (count > 0) copyBytes(np as usize, oldPtr as usize, (count as usize) * 8usize);
    return np;
  }
}

function diagIrGrowUsize(oldPtr: usize*, count: i32, newCap: i32): usize* {
  let slotSz: usize = sizeof(usize) as usize;
  unsafe {
    let np: usize* = alloc((newCap as usize) * slotSz) as usize*;
    if ((np as usize) == 0) return oldPtr;
    if (count > 0) copyBytes(np as usize, oldPtr as usize, (count as usize) * slotSz);
    return np;
  }
}

function diagIrAllocNodeArrays(sc: DiagramScene, cap: i32): void {
  let ni: usize = (cap as usize) * 4usize;
  let nf: usize = (cap as usize) * 8usize;
  let np: usize = (cap as usize) * (sizeof(usize) as usize);
  unsafe {
    sc.parentIdx = alloc(ni) as i32*;
    sc.kind = alloc(ni) as i32*;
    sc.x = alloc(nf) as f64*;
    sc.y = alloc(nf) as f64*;
    sc.w = alloc(nf) as f64*;
    sc.h = alloc(nf) as f64*;
    sc.layer = alloc(ni) as i32*;
    sc.order = alloc(ni) as i32*;
    sc.labelPtr = alloc(np) as usize*;
    sc.labelLen = alloc(ni) as i32*;
    sc.subLabelPtr = alloc(np) as usize*;
    sc.subLabelLen = alloc(ni) as i32*;
    sc.colorHexPtr = alloc(np) as usize*;
    sc.colorHexLen = alloc(ni) as i32*;
  }
}

function diagIrAllocEdgeArrays(sc: DiagramScene, cap: i32): void {
  let ni: usize = (cap as usize) * 4usize;
  let np: usize = (cap as usize) * (sizeof(usize) as usize);
  unsafe {
    sc.edgeSrc = alloc(ni) as i32*;
    sc.edgeDst = alloc(ni) as i32*;
    sc.edgeKind = alloc(ni) as i32*;
    sc.edgeLabelPtr = alloc(np) as usize*;
    sc.edgeLabelLen = alloc(ni) as i32*;
    sc.routeOff = alloc(ni) as i32*;
    sc.routeLen = alloc(ni) as i32*;
  }
}

export function diagNew(nodeCap: i32, edgeCap: i32, darkTheme: i32): DiagramScene {
  let nc: i32 = nodeCap if nodeCap > 8 else 16;
  let ec: i32 = edgeCap if edgeCap > 8 else 16;
  let pc: i32 = ec * 8;
  if (pc < 64) pc = 64;

  let sc: DiagramScene = 0 as DiagramScene;
  unsafe {
    sc = alloc(sizeof(DiagramScene)) as DiagramScene;
    if ((sc as usize) == 0) return 0 as DiagramScene;
    sc.nodeCount = 0;
    sc.nodeCap = nc;
    diagIrAllocNodeArrays(sc, nc);

    sc.edgeCount = 0;
    sc.edgeCap = ec;
    diagIrAllocEdgeArrays(sc, ec);

    let pf: usize = (pc as usize) * 8usize;
    sc.ptsX = alloc(pf) as f64*;
    sc.ptsY = alloc(pf) as f64*;
    sc.ptsCount = 0;
    sc.ptsCap = pc;
    sc.darkTheme = 1 if darkTheme != 0 else 0;
  }

  return sc;
}

function diagIrGrowNodes(sc: DiagramScene): void {
  let n: i32 = sc.nodeCount;
  let newCap: i32 = sc.nodeCap * 2 if sc.nodeCap > 0 else 16;
  sc.parentIdx = diagIrGrowI32(sc.parentIdx, n, newCap);
  sc.kind = diagIrGrowI32(sc.kind, n, newCap);
  sc.x = diagIrGrowF64(sc.x, n, newCap);
  sc.y = diagIrGrowF64(sc.y, n, newCap);
  sc.w = diagIrGrowF64(sc.w, n, newCap);
  sc.h = diagIrGrowF64(sc.h, n, newCap);
  sc.layer = diagIrGrowI32(sc.layer, n, newCap);
  sc.order = diagIrGrowI32(sc.order, n, newCap);
  sc.labelPtr = diagIrGrowUsize(sc.labelPtr, n, newCap);
  sc.labelLen = diagIrGrowI32(sc.labelLen, n, newCap);
  sc.subLabelPtr = diagIrGrowUsize(sc.subLabelPtr, n, newCap);
  sc.subLabelLen = diagIrGrowI32(sc.subLabelLen, n, newCap);
  sc.colorHexPtr = diagIrGrowUsize(sc.colorHexPtr, n, newCap);
  sc.colorHexLen = diagIrGrowI32(sc.colorHexLen, n, newCap);
  sc.nodeCap = newCap;
}

function diagIrGrowEdges(sc: DiagramScene): void {
  let m: i32 = sc.edgeCount;
  let newCap: i32 = sc.edgeCap * 2 if sc.edgeCap > 0 else 16;
  sc.edgeSrc = diagIrGrowI32(sc.edgeSrc, m, newCap);
  sc.edgeDst = diagIrGrowI32(sc.edgeDst, m, newCap);
  sc.edgeKind = diagIrGrowI32(sc.edgeKind, m, newCap);
  sc.edgeLabelPtr = diagIrGrowUsize(sc.edgeLabelPtr, m, newCap);
  sc.edgeLabelLen = diagIrGrowI32(sc.edgeLabelLen, m, newCap);
  sc.routeOff = diagIrGrowI32(sc.routeOff, m, newCap);
  sc.routeLen = diagIrGrowI32(sc.routeLen, m, newCap);
  sc.edgeCap = newCap;
}

export function diagAddNode(
  sc: DiagramScene,
  parentIdx: i32,
  kind: DiagNodeKind,
  w: f64,
  h: f64,
  label: String,
  subLabel: String,
  colorHex: String
): i32 {
  if ((sc as usize) == 0) return -1;
  if (sc.nodeCount >= sc.nodeCap) {
    diagIrGrowNodes(sc);
  }
  let idx: i32 = sc.nodeCount;
  let kInt: i32 = kind as i32;

  let lPtr: usize = label.data as usize;
  let sPtr: usize = subLabel.data as usize;
  let cPtr: usize = colorHex.data as usize;
  let lLen: i32 = (label.len as i32) if lPtr != 0 && label.len > 0 else 0;
  let sLen: i32 = (subLabel.len as i32) if sPtr != 0 && subLabel.len > 0 else 0;
  let cLen: i32 = (colorHex.len as i32) if cPtr != 0 && colorHex.len > 0 else 0;

  let nw: f64 = w;
  let nh: f64 = h;
  if (nw <= 0.0) {
    let maxCh: i32 = lLen if lLen > sLen else sLen;
    if (maxCh < 8) maxCh = 8;
    if (kInt == (DiagNodeKind.Port as i32)) {
      nw = (maxCh * 7 + 20) as f64;
      if (nw < 72.0) nw = 72.0;
    } else {
      nw = (maxCh * 8 + 40) as f64;
      if (nw < 150.0) nw = 150.0;
      if (nw > 320.0) nw = 320.0;
    }
  }
  if (nh <= 0.0) {
    if (kInt == (DiagNodeKind.Port as i32)) {
      nh = 40.0 if sLen > 0 else 30.0;
    } else {
      nh = 68.0 if sLen > 0 else 48.0;
    }
  }

  unsafe {
    sc.parentIdx[idx] = parentIdx;
    sc.kind[idx] = kInt;
    sc.x[idx] = 0.0;
    sc.y[idx] = 0.0;
    sc.w[idx] = nw;
    sc.h[idx] = nh;
    sc.layer[idx] = 0;
    sc.order[idx] = idx;
    sc.labelPtr[idx] = lPtr if lLen > 0 else 0;
    sc.labelLen[idx] = lLen;
    sc.subLabelPtr[idx] = sPtr if sLen > 0 else 0;
    sc.subLabelLen[idx] = sLen;
    sc.colorHexPtr[idx] = cPtr if cLen > 0 else 0;
    sc.colorHexLen[idx] = cLen;
  }
  sc.nodeCount = idx + 1;
  return idx;
}

export function diagAddEdge(
  sc: DiagramScene,
  srcIdx: i32,
  dstIdx: i32,
  kind: DiagEdgeKind,
  label: String
): i32 {
  if ((sc as usize) == 0) return -1;
  if (srcIdx < 0 || srcIdx >= sc.nodeCount || dstIdx < 0 || dstIdx >= sc.nodeCount) {
    return -1;
  }
  if (sc.edgeCount >= sc.edgeCap) {
    diagIrGrowEdges(sc);
  }
  let idx: i32 = sc.edgeCount;
  let lPtr: usize = label.data as usize;
  let lLen: i32 = (label.len as i32) if lPtr != 0 && label.len > 0 else 0;
  unsafe {
    sc.edgeSrc[idx] = srcIdx;
    sc.edgeDst[idx] = dstIdx;
    sc.edgeKind[idx] = kind as i32;
    sc.edgeLabelPtr[idx] = lPtr if lLen > 0 else 0;
    sc.edgeLabelLen[idx] = lLen;
    sc.routeOff[idx] = 0;
    sc.routeLen[idx] = 0;
  }
  sc.edgeCount = idx + 1;
  return idx;
}

export function diagPushWaypoint(sc: DiagramScene, px: f64, py: f64): i32 {
  if ((sc as usize) == 0) return -1;
  if (sc.ptsCount >= sc.ptsCap) {
    let newCap: i32 = sc.ptsCap * 2 if sc.ptsCap > 0 else 64;
    sc.ptsX = diagIrGrowF64(sc.ptsX, sc.ptsCount, newCap);
    sc.ptsY = diagIrGrowF64(sc.ptsY, sc.ptsCount, newCap);
    sc.ptsCap = newCap;
  }
  let idx: i32 = sc.ptsCount;
  unsafe {
    sc.ptsX[idx] = px;
    sc.ptsY[idx] = py;
  }
  sc.ptsCount = idx + 1;
  return idx;
}

function diagIrHexDigitVal(c: i32): i32 {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 65 && c <= 70) return c - 55;
  if (c >= 97 && c <= 102) return c - 87;
  return -1;
}

function diagIrHexLowerChar(n: i32): i32 {
  let d: i32 = n & 15;
  return (48 + d) if d < 10 else (87 + d);
}

function diagIrHueToRgb(p: f64, q: f64, tIn: f64): f64 {
  let t: f64 = tIn;
  if (t < 0.0) t += 1.0;
  if (t > 1.0) t -= 1.0;
  if (t < (1.0 / 6.0)) return p + (q - p) * 6.0 * t;
  if (t < 0.5) return q;
  if (t < (2.0 / 3.0)) return p + (q - p) * ((2.0 / 3.0) - t) * 6.0;
  return p;
}

// Invert #RRGGBB (or RRGGBB / #RGB) HSL lightness (L' = 1 - L) for dark/light theme adaptation.
export function diagInvertHexColor(hex: String, outBuf: ByteBuffer): i32 {
  let hexPtr: u8* = hex.data;
  let hexLen: i32 = hex.len as i32;
  if ((hexPtr as usize) == 0 || (outBuf as usize) == 0 || hexLen <= 0) return -1;

  let rByte: i32 = 0;
  let gByte: i32 = 0;
  let bByte: i32 = 0;

  unsafe {
    let off: i32 = 0;
    if ((hexPtr[0] as i32) == 35) {
      off = 1;
    }
    let rem: i32 = hexLen - off;
    if (rem == 6) {
      let r0: i32 = diagIrHexDigitVal(hexPtr[off] as i32);
      let r1: i32 = diagIrHexDigitVal(hexPtr[off + 1] as i32);
      let g0: i32 = diagIrHexDigitVal(hexPtr[off + 2] as i32);
      let g1: i32 = diagIrHexDigitVal(hexPtr[off + 3] as i32);
      let b0: i32 = diagIrHexDigitVal(hexPtr[off + 4] as i32);
      let b1: i32 = diagIrHexDigitVal(hexPtr[off + 5] as i32);
      if (r0 < 0 || r1 < 0 || g0 < 0 || g1 < 0 || b0 < 0 || b1 < 0) return -1;
      rByte = (r0 << 4) | r1;
      gByte = (g0 << 4) | g1;
      bByte = (b0 << 4) | b1;
    } else if (rem == 3) {
      let r0: i32 = diagIrHexDigitVal(hexPtr[off] as i32);
      let g0: i32 = diagIrHexDigitVal(hexPtr[off + 1] as i32);
      let b0: i32 = diagIrHexDigitVal(hexPtr[off + 2] as i32);
      if (r0 < 0 || g0 < 0 || b0 < 0) return -1;
      rByte = (r0 << 4) | r0;
      gByte = (g0 << 4) | g0;
      bByte = (b0 << 4) | b0;
    } else {
      return -1;
    }
  }

  let r: f64 = (rByte as f64) / 255.0;
  let g: f64 = (gByte as f64) / 255.0;
  let b: f64 = (bByte as f64) / 255.0;

  let cMax: f64 = max(r, max(g, b));
  let cMin: f64 = min(r, min(g, b));
  let d: f64 = cMax - cMin;
  let l: f64 = (cMax + cMin) * 0.5;
  let h: f64 = 0.0;
  let s: f64 = 0.0;

  if (d > 1.0e-9) {
    s = d / (2.0 - cMax - cMin) if l > 0.5 else d / (cMax + cMin);
    if (cMax == r) {
      h = (g - b) / d + (6.0 if g < b else 0.0);
    } else if (cMax == g) {
      h = (b - r) / d + 2.0;
    } else {
      h = (r - g) / d + 4.0;
    }
    h = h / 6.0;
  }

  let lInv: f64 = diagIrClampF64(1.0 - l, 0.0, 1.0);
  let nr: f64 = lInv;
  let ng: f64 = lInv;
  let nb: f64 = lInv;

  if (s > 1.0e-9) {
    let q: f64 = lInv * (1.0 + s) if lInv < 0.5 else lInv + s - lInv * s;
    let p: f64 = 2.0 * lInv - q;
    nr = diagIrHueToRgb(p, q, h + (1.0 / 3.0));
    ng = diagIrHueToRgb(p, q, h);
    nb = diagIrHueToRgb(p, q, h - (1.0 / 3.0));
  }

  let outR: i32 = diagIrClampF64(round(nr * 255.0), 0.0, 255.0) as i32;
  let outG: i32 = diagIrClampF64(round(ng * 255.0), 0.0, 255.0) as i32;
  let outB: i32 = diagIrClampF64(round(nb * 255.0), 0.0, 255.0) as i32;

  outBuf.writeByte(35);
  outBuf.writeByte(diagIrHexLowerChar(outR >> 4));
  outBuf.writeByte(diagIrHexLowerChar(outR & 15));
  outBuf.writeByte(diagIrHexLowerChar(outG >> 4));
  outBuf.writeByte(diagIrHexLowerChar(outG & 15));
  outBuf.writeByte(diagIrHexLowerChar(outB >> 4));
  outBuf.writeByte(diagIrHexLowerChar(outB & 15));
  return 7;
}
