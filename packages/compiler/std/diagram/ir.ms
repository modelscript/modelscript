// SPDX-License-Identifier: AGPL-3.0-or-later
// Flat Linear-Memory SoA Diagram Scene IR & Theme Color Utilities.
// Pure GC-free ModelScript; zero memory.copy; safe on WASM32 and x86-64 ELF64.

import { stdAlloc } from "../alloc/arena";
import { clampF64, fmax, fmin, roundF64 } from "../math/elementary";
import { StdBuf as Buf, stdBufByte } from "../text/buf";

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

export struct DiagramScene {
  nodeCount: i32;
  nodeCap: i32;
  parentIdx: ptr<i32>;
  kind: ptr<i32>;
  x: ptr<f64>;
  y: ptr<f64>;
  w: ptr<f64>;
  h: ptr<f64>;
  layer: ptr<i32>;
  order: ptr<i32>;
  labelPtr: ptr<usize>;
  labelLen: ptr<i32>;
  subLabelPtr: ptr<usize>;
  subLabelLen: ptr<i32>;
  colorHexPtr: ptr<usize>;
  colorHexLen: ptr<i32>;

  edgeCount: i32;
  edgeCap: i32;
  edgeSrc: ptr<i32>;
  edgeDst: ptr<i32>;
  edgeKind: ptr<i32>;
  edgeLabelPtr: ptr<usize>;
  edgeLabelLen: ptr<i32>;
  routeOff: ptr<i32>;
  routeLen: ptr<i32>;

  ptsX: ptr<f64>;
  ptsY: ptr<f64>;
  ptsCount: i32;
  ptsCap: i32;

  darkTheme: i32;
}

struct UsizeSlot {
  v: usize;
}

function growI32(oldPtr: ptr<i32>, count: i32, newCap: i32): ptr<i32> {
  let np: ptr<i32> = stdAlloc(newCap * 4) as ptr<i32>;
  if ((np as usize) == 0) return oldPtr;
  for (let i: i32 = 0; i < count; i += 1) {
    np[i] = oldPtr[i];
  }
  return np;
}

function growF64(oldPtr: ptr<f64>, count: i32, newCap: i32): ptr<f64> {
  let np: ptr<f64> = stdAlloc(newCap * 8) as ptr<f64>;
  if ((np as usize) == 0) return oldPtr;
  for (let i: i32 = 0; i < count; i += 1) {
    np[i] = oldPtr[i];
  }
  return np;
}

function growUsize(oldPtr: ptr<usize>, count: i32, newCap: i32): ptr<usize> {
  let np: ptr<usize> = stdAlloc(newCap * (sizeof(UsizeSlot) as i32)) as ptr<usize>;
  if ((np as usize) == 0) return oldPtr;
  for (let i: i32 = 0; i < count; i += 1) {
    np[i] = oldPtr[i];
  }
  return np;
}

function allocNodeArrays(sc: DiagramScene, cap: i32): void {
  let i32Stride: i32 = 4;
  let f64Stride: i32 = 8;
  let ptrStride: i32 = sizeof(UsizeSlot) as i32;
  sc.parentIdx = stdAlloc(cap * i32Stride) as ptr<i32>;
  sc.kind = stdAlloc(cap * i32Stride) as ptr<i32>;
  sc.x = stdAlloc(cap * f64Stride) as ptr<f64>;
  sc.y = stdAlloc(cap * f64Stride) as ptr<f64>;
  sc.w = stdAlloc(cap * f64Stride) as ptr<f64>;
  sc.h = stdAlloc(cap * f64Stride) as ptr<f64>;
  sc.layer = stdAlloc(cap * i32Stride) as ptr<i32>;
  sc.order = stdAlloc(cap * i32Stride) as ptr<i32>;
  sc.labelPtr = stdAlloc(cap * ptrStride) as ptr<usize>;
  sc.labelLen = stdAlloc(cap * i32Stride) as ptr<i32>;
  sc.subLabelPtr = stdAlloc(cap * ptrStride) as ptr<usize>;
  sc.subLabelLen = stdAlloc(cap * i32Stride) as ptr<i32>;
  sc.colorHexPtr = stdAlloc(cap * ptrStride) as ptr<usize>;
  sc.colorHexLen = stdAlloc(cap * i32Stride) as ptr<i32>;
}

function allocEdgeArrays(sc: DiagramScene, cap: i32): void {
  let i32Stride: i32 = 4;
  let ptrStride: i32 = sizeof(UsizeSlot) as i32;
  sc.edgeSrc = stdAlloc(cap * i32Stride) as ptr<i32>;
  sc.edgeDst = stdAlloc(cap * i32Stride) as ptr<i32>;
  sc.edgeKind = stdAlloc(cap * i32Stride) as ptr<i32>;
  sc.edgeLabelPtr = stdAlloc(cap * ptrStride) as ptr<usize>;
  sc.edgeLabelLen = stdAlloc(cap * i32Stride) as ptr<i32>;
  sc.routeOff = stdAlloc(cap * i32Stride) as ptr<i32>;
  sc.routeLen = stdAlloc(cap * i32Stride) as ptr<i32>;
}

export function diagNew(nodeCap: i32, edgeCap: i32, darkTheme: i32): usize {
  let nc: i32 = nodeCap if nodeCap > 8 else 16;
  let ec: i32 = edgeCap if edgeCap > 8 else 16;
  let pc: i32 = ec * 8;
  if (pc < 64) pc = 64;

  let scPtr: usize = stdAlloc(sizeof(DiagramScene) as i32);
  if (scPtr == 0) return 0;
  let sc: DiagramScene = (scPtr as DiagramScene);

  sc.nodeCount = 0;
  sc.nodeCap = nc;
  allocNodeArrays(sc, nc);

  sc.edgeCount = 0;
  sc.edgeCap = ec;
  allocEdgeArrays(sc, ec);

  let f64Stride: i32 = 8;
  sc.ptsX = stdAlloc(pc * f64Stride) as ptr<f64>;
  sc.ptsY = stdAlloc(pc * f64Stride) as ptr<f64>;
  sc.ptsCount = 0;
  sc.ptsCap = pc;
  sc.darkTheme = 1 if darkTheme != 0 else 0;

  return scPtr;
}

function growNodes(sc: DiagramScene): void {
  let n: i32 = sc.nodeCount;
  let newCap: i32 = sc.nodeCap * 2 if sc.nodeCap > 0 else 16;
  sc.parentIdx = growI32(sc.parentIdx, n, newCap);
  sc.kind = growI32(sc.kind, n, newCap);
  sc.x = growF64(sc.x, n, newCap);
  sc.y = growF64(sc.y, n, newCap);
  sc.w = growF64(sc.w, n, newCap);
  sc.h = growF64(sc.h, n, newCap);
  sc.layer = growI32(sc.layer, n, newCap);
  sc.order = growI32(sc.order, n, newCap);
  sc.labelPtr = growUsize(sc.labelPtr, n, newCap);
  sc.labelLen = growI32(sc.labelLen, n, newCap);
  sc.subLabelPtr = growUsize(sc.subLabelPtr, n, newCap);
  sc.subLabelLen = growI32(sc.subLabelLen, n, newCap);
  sc.colorHexPtr = growUsize(sc.colorHexPtr, n, newCap);
  sc.colorHexLen = growI32(sc.colorHexLen, n, newCap);
  sc.nodeCap = newCap;
}

function growEdges(sc: DiagramScene): void {
  let m: i32 = sc.edgeCount;
  let newCap: i32 = sc.edgeCap * 2 if sc.edgeCap > 0 else 16;
  sc.edgeSrc = growI32(sc.edgeSrc, m, newCap);
  sc.edgeDst = growI32(sc.edgeDst, m, newCap);
  sc.edgeKind = growI32(sc.edgeKind, m, newCap);
  sc.edgeLabelPtr = growUsize(sc.edgeLabelPtr, m, newCap);
  sc.edgeLabelLen = growI32(sc.edgeLabelLen, m, newCap);
  sc.routeOff = growI32(sc.routeOff, m, newCap);
  sc.routeLen = growI32(sc.routeLen, m, newCap);
  sc.edgeCap = newCap;
}

export function diagAddNode(
  scPtr: usize,
  parentIdx: i32,
  kind: i32,
  w: f64,
  h: f64,
  labelPtr: usize,
  labelLen: i32,
  subLabelPtr: usize,
  subLabelLen: i32,
  colorHexPtr: usize,
  colorHexLen: i32
): i32 {
  if (scPtr == 0) return -1;
  let sc: DiagramScene = (scPtr as DiagramScene);
  if (sc.nodeCount >= sc.nodeCap) {
    growNodes(sc);
  }
  let idx: i32 = sc.nodeCount;

  let lLen: i32 = labelLen if labelPtr != 0 && labelLen > 0 else 0;
  let sLen: i32 = subLabelLen if subLabelPtr != 0 && subLabelLen > 0 else 0;
  let cLen: i32 = colorHexLen if colorHexPtr != 0 && colorHexLen > 0 else 0;

  let nw: f64 = w;
  let nh: f64 = h;
  if (nw <= 0.0) {
    let maxCh: i32 = lLen if lLen > sLen else sLen;
    if (maxCh < 8) maxCh = 8;
    if (kind == (DiagNodeKind.Port as i32)) {
      nw = (maxCh * 7 + 20) as f64;
      if (nw < 72.0) nw = 72.0;
    } else {
      nw = (maxCh * 8 + 40) as f64;
      if (nw < 150.0) nw = 150.0;
      if (nw > 320.0) nw = 320.0;
    }
  }
  if (nh <= 0.0) {
    if (kind == (DiagNodeKind.Port as i32)) {
      nh = 40.0 if sLen > 0 else 30.0;
    } else {
      nh = 68.0 if sLen > 0 else 48.0;
    }
  }

  sc.parentIdx[idx] = parentIdx;
  sc.kind[idx] = kind;
  sc.x[idx] = 0.0;
  sc.y[idx] = 0.0;
  sc.w[idx] = nw;
  sc.h[idx] = nh;
  sc.layer[idx] = 0;
  sc.order[idx] = idx;
  sc.labelPtr[idx] = labelPtr if lLen > 0 else 0;
  sc.labelLen[idx] = lLen;
  sc.subLabelPtr[idx] = subLabelPtr if sLen > 0 else 0;
  sc.subLabelLen[idx] = sLen;
  sc.colorHexPtr[idx] = colorHexPtr if cLen > 0 else 0;
  sc.colorHexLen[idx] = cLen;
  sc.nodeCount = idx + 1;
  return idx;
}

export function diagAddEdge(
  scPtr: usize,
  srcIdx: i32,
  dstIdx: i32,
  kind: i32,
  labelPtr: usize,
  labelLen: i32
): i32 {
  if (scPtr == 0) return -1;
  let sc: DiagramScene = (scPtr as DiagramScene);
  if (srcIdx < 0 || srcIdx >= sc.nodeCount || dstIdx < 0 || dstIdx >= sc.nodeCount) {
    return -1;
  }
  if (sc.edgeCount >= sc.edgeCap) {
    growEdges(sc);
  }
  let idx: i32 = sc.edgeCount;
  let lLen: i32 = labelLen if labelPtr != 0 && labelLen > 0 else 0;
  sc.edgeSrc[idx] = srcIdx;
  sc.edgeDst[idx] = dstIdx;
  sc.edgeKind[idx] = kind;
  sc.edgeLabelPtr[idx] = labelPtr if lLen > 0 else 0;
  sc.edgeLabelLen[idx] = lLen;
  sc.routeOff[idx] = 0;
  sc.routeLen[idx] = 0;
  sc.edgeCount = idx + 1;
  return idx;
}

export function diagPushWaypoint(scPtr: usize, px: f64, py: f64): i32 {
  if (scPtr == 0) return -1;
  let sc: DiagramScene = (scPtr as DiagramScene);
  if (sc.ptsCount >= sc.ptsCap) {
    let newCap: i32 = sc.ptsCap * 2 if sc.ptsCap > 0 else 64;
    sc.ptsX = growF64(sc.ptsX, sc.ptsCount, newCap);
    sc.ptsY = growF64(sc.ptsY, sc.ptsCount, newCap);
    sc.ptsCap = newCap;
  }
  let idx: i32 = sc.ptsCount;
  sc.ptsX[idx] = px;
  sc.ptsY[idx] = py;
  sc.ptsCount = idx + 1;
  return idx;
}

@inline
function hexDigitVal(c: i32): i32 {
  if (c >= 48 && c <= 57) return c - 48;
  if (c >= 65 && c <= 70) return c - 55;
  if (c >= 97 && c <= 102) return c - 87;
  return -1;
}

@inline
function hexLowerChar(n: i32): i32 {
  let d: i32 = n & 15;
  return 48 + d if d < 10 else 87 + d;
}

function hueToRgb(p: f64, q: f64, tIn: f64): f64 {
  let t: f64 = tIn;
  if (t < 0.0) t += 1.0;
  if (t > 1.0) t -= 1.0;
  if (t < (1.0 / 6.0)) return p + (q - p) * 6.0 * t;
  if (t < 0.5) return q;
  if (t < (2.0 / 3.0)) return p + (q - p) * ((2.0 / 3.0) - t) * 6.0;
  return p;
}

// Invert #RRGGBB (or RRGGBB / #RGB) HSL lightness (L' = 1 - L) for dark/light theme adaptation.
export function diagInvertHexColor(hexPtr: usize, hexLen: i32, outBuf: ptr<Buf>): i32 {
  let outAddr: usize = outBuf as usize;
  if (hexPtr == 0 || outAddr == 0 || hexLen <= 0) return -1;

  let off: i32 = 0;
  if ((load<u8>(hexPtr) as i32) == 35) {
    off = 1;
  }
  let rem: i32 = hexLen - off;
  let rByte: i32 = 0;
  let gByte: i32 = 0;
  let bByte: i32 = 0;

  if (rem == 6) {
    let r0: i32 = hexDigitVal(load<u8>(hexPtr + (off as usize)) as i32);
    let r1: i32 = hexDigitVal(load<u8>(hexPtr + ((off + 1) as usize)) as i32);
    let g0: i32 = hexDigitVal(load<u8>(hexPtr + ((off + 2) as usize)) as i32);
    let g1: i32 = hexDigitVal(load<u8>(hexPtr + ((off + 3) as usize)) as i32);
    let b0: i32 = hexDigitVal(load<u8>(hexPtr + ((off + 4) as usize)) as i32);
    let b1: i32 = hexDigitVal(load<u8>(hexPtr + ((off + 5) as usize)) as i32);
    if (r0 < 0 || r1 < 0 || g0 < 0 || g1 < 0 || b0 < 0 || b1 < 0) return -1;
    rByte = (r0 << 4) | r1;
    gByte = (g0 << 4) | g1;
    bByte = (b0 << 4) | b1;
  } else if (rem == 3) {
    let r0: i32 = hexDigitVal(load<u8>(hexPtr + (off as usize)) as i32);
    let g0: i32 = hexDigitVal(load<u8>(hexPtr + ((off + 1) as usize)) as i32);
    let b0: i32 = hexDigitVal(load<u8>(hexPtr + ((off + 2) as usize)) as i32);
    if (r0 < 0 || g0 < 0 || b0 < 0) return -1;
    rByte = (r0 << 4) | r0;
    gByte = (g0 << 4) | g0;
    bByte = (b0 << 4) | b0;
  } else {
    return -1;
  }

  let r: f64 = (rByte as f64) / 255.0;
  let g: f64 = (gByte as f64) / 255.0;
  let b: f64 = (bByte as f64) / 255.0;

  let cMax: f64 = fmax(r, fmax(g, b));
  let cMin: f64 = fmin(r, fmin(g, b));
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

  // Invert lightness while preserving hue and saturation
  let lInv: f64 = clampF64(1.0 - l, 0.0, 1.0);
  let nr: f64 = lInv;
  let ng: f64 = lInv;
  let nb: f64 = lInv;

  if (s > 1.0e-9) {
    let q: f64 = lInv * (1.0 + s) if lInv < 0.5 else lInv + s - lInv * s;
    let p: f64 = 2.0 * lInv - q;
    nr = hueToRgb(p, q, h + (1.0 / 3.0));
    ng = hueToRgb(p, q, h);
    nb = hueToRgb(p, q, h - (1.0 / 3.0));
  }

  let outR: i32 = clampF64(roundF64(nr * 255.0), 0.0, 255.0) as i32;
  let outG: i32 = clampF64(roundF64(ng * 255.0), 0.0, 255.0) as i32;
  let outB: i32 = clampF64(roundF64(nb * 255.0), 0.0, 255.0) as i32;

  stdBufByte(outAddr, 35);
  stdBufByte(outAddr, hexLowerChar(outR >> 4));
  stdBufByte(outAddr, hexLowerChar(outR & 15));
  stdBufByte(outAddr, hexLowerChar(outG >> 4));
  stdBufByte(outAddr, hexLowerChar(outG & 15));
  stdBufByte(outAddr, hexLowerChar(outB >> 4));
  stdBufByte(outAddr, hexLowerChar(outB & 15));
  return 7;
}
