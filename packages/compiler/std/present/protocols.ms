// SPDX-License-Identifier: AGPL-3.0-or-later
// Advanced Desktop Presentation Protocols (Zero-Allocation):
// 1) IME / Text-Input (preedit + commit buffer)
// 2) Multi-Touch Gestures (pinch/swipe) + Relative Pointer Lock
// 3) Color Management & HDR->SDR Tone Mapping (sRGB, Display-P3, BT.2020 PQ/HLG)
// 4) Accessibility Tree (Role, Bounds, Hit-Testing, Focus)

import { KERR_INVAL, KERR_NOSPC, KERR_OK, memCopy, memZero } from "../sys/core/types";

// ---------------------------------------------------------------------------
// 1) IME / Text-Input Protocol
// ---------------------------------------------------------------------------

export const TEXT_INPUT_MAX_PREEDIT: i32 = 64;

export struct TextInputState {
  active: i32;
  preeditLen: i32;
  cursorPos: i32;
  commitCount: i32;
  preeditBuf: u64; // 64-byte inline UTF-8 storage via 8 x u64 (7 extra fields below)
  _b1: u64; _b2: u64; _b3: u64; _b4: u64; _b5: u64; _b6: u64; _b7: u64;
}

@no_alloc
export fn textInputInit(stPtr: usize): i32 {
  if (stPtr == 0) return KERR_INVAL;
  memZero(stPtr, sizeof(TextInputState));
  changetype<TextInputState>(stPtr).active = 1;
  return KERR_OK;
}

@no_alloc
export fn textInputSetPreedit(stPtr: usize, utf8Ptr: usize, len: i32, cursorPos: i32): i32 {
  if (stPtr == 0 || (len > 0 && utf8Ptr == 0) || len < 0 || len > TEXT_INPUT_MAX_PREEDIT) {
    return KERR_INVAL;
  }
  let st: TextInputState = changetype<TextInputState>(stPtr);
  let bufPtr: usize = (&st.preeditBuf) as usize;
  if (len > 0) {
    memCopy(bufPtr, utf8Ptr, len);
  }
  st.preeditLen = len;
  st.cursorPos = cursorPos;
  return KERR_OK;
}

@no_alloc
export fn textInputCommit(stPtr: usize, outBufPtr: usize, outCap: i32): i32 {
  if (stPtr == 0 || outBufPtr == 0 || outCap <= 0) return KERR_INVAL;
  let st: TextInputState = changetype<TextInputState>(stPtr);
  if (st.preeditLen > outCap) return KERR_NOSPC;
  let n: i32 = st.preeditLen;
  if (n > 0) {
    memCopy(outBufPtr, (&st.preeditBuf) as usize, n);
  }
  st.preeditLen = 0;
  st.cursorPos = 0;
  st.commitCount = st.commitCount + 1;
  return n;
}

// ---------------------------------------------------------------------------
// 2) Multi-Touch Gestures & Relative Pointer Lock
// ---------------------------------------------------------------------------

export struct GestureState {
  activeTouches: i32;
  _pad0: i32;
  t0X: i32; t0Y: i32;
  t1X: i32; t1Y: i32;
  initialSpanSq: i32;
  pinchScaleFp16: i32; // 65536 = 1.0x
  swipeDx: i32;
  swipeDy: i32;
}

function absI32(v: i32): i32 {
  return v < 0 ? -v : v;
}

function manhattanDist(x0: i32, y0: i32, x1: i32, y1: i32): i32 {
  return absI32(x1 - x0) + absI32(y1 - y0);
}

@no_alloc
export fn gestureInit(gsPtr: usize): i32 {
  if (gsPtr == 0) return KERR_INVAL;
  memZero(gsPtr, sizeof(GestureState));
  changetype<GestureState>(gsPtr).pinchScaleFp16 = 65536;
  return KERR_OK;
}

@no_alloc
export fn gestureTouchDown(gsPtr: usize, slot: i32, x: i32, y: i32): i32 {
  if (gsPtr == 0 || slot < 0 || slot > 1) return KERR_INVAL;
  let g: GestureState = changetype<GestureState>(gsPtr);
  let bit: i32 = 1 << slot;
  if ((g.activeTouches & bit) == 0) {
    g.activeTouches = g.activeTouches | bit;
  }
  if (slot == 0) {
    g.t0X = x; g.t0Y = y;
  } else {
    g.t1X = x; g.t1Y = y;
  }
  if (g.activeTouches == 3) {
    let d: i32 = manhattanDist(g.t0X, g.t0Y, g.t1X, g.t1Y);
    g.initialSpanSq = d > 0 ? d : 1;
    g.pinchScaleFp16 = 65536;
  }
  return KERR_OK;
}

@no_alloc
export fn gestureTouchMove(gsPtr: usize, slot: i32, x: i32, y: i32): i32 {
  if (gsPtr == 0 || slot < 0 || slot > 1) return KERR_INVAL;
  let g: GestureState = changetype<GestureState>(gsPtr);
  let oldMidX: i32 = (g.t0X + g.t1X) >> 1;
  let oldMidY: i32 = (g.t0Y + g.t1Y) >> 1;
  if (slot == 0) {
    g.t0X = x; g.t0Y = y;
  } else {
    g.t1X = x; g.t1Y = y;
  }
  if (g.activeTouches == 3) {
    let curSpan: i32 = manhattanDist(g.t0X, g.t0Y, g.t1X, g.t1Y);
    let base: i32 = g.initialSpanSq > 0 ? g.initialSpanSq : 1;
    g.pinchScaleFp16 = (curSpan * 65536) / base;
    let newMidX: i32 = (g.t0X + g.t1X) >> 1;
    let newMidY: i32 = (g.t0Y + g.t1Y) >> 1;
    g.swipeDx = g.swipeDx + (newMidX - oldMidX);
    g.swipeDy = g.swipeDy + (newMidY - oldMidY);
  }
  return KERR_OK;
}

@no_alloc
export fn gestureTouchUp(gsPtr: usize, slot: i32): i32 {
  if (gsPtr == 0 || slot < 0 || slot > 1) return KERR_INVAL;
  let g: GestureState = changetype<GestureState>(gsPtr);
  g.activeTouches = g.activeTouches & (~(1 << slot));
  return KERR_OK;
}

export struct PointerLockState {
  locked: i32;
  _pad0: i32;
  ownerToken: i64;
  accumDx: i32;
  accumDy: i32;
}

@no_alloc
export fn pointerLockInit(plPtr: usize): i32 {
  if (plPtr == 0) return KERR_INVAL;
  memZero(plPtr, sizeof(PointerLockState));
  return KERR_OK;
}

@no_alloc
export fn pointerLockAcquire(plPtr: usize, ownerToken: i64): i32 {
  if (plPtr == 0) return KERR_INVAL;
  let p: PointerLockState = changetype<PointerLockState>(plPtr);
  p.locked = 1;
  p.ownerToken = ownerToken;
  p.accumDx = 0;
  p.accumDy = 0;
  return KERR_OK;
}

@no_alloc
export fn pointerLockRelease(plPtr: usize): i32 {
  if (plPtr == 0) return KERR_INVAL;
  let p: PointerLockState = changetype<PointerLockState>(plPtr);
  p.locked = 0;
  return KERR_OK;
}

@no_alloc
export fn pointerLockAccumRel(plPtr: usize, dx: i32, dy: i32): i32 {
  if (plPtr == 0) return KERR_INVAL;
  let p: PointerLockState = changetype<PointerLockState>(plPtr);
  if (p.locked == 0) return 0;
  p.accumDx = p.accumDx + dx;
  p.accumDy = p.accumDy + dy;
  return 1;
}

// ---------------------------------------------------------------------------
// 3) Color Management & HDR Tone Mapping
// ---------------------------------------------------------------------------

export const COLOR_SRGB: i32 = 0;
export const COLOR_DISPLAY_P3: i32 = 1;
export const COLOR_BT2020_PQ: i32 = 2;
export const COLOR_BT2020_HLG: i32 = 3;

export struct ColorProfile {
  primaries: i32;
  maxNits: f32;
  minNits: f32;
  _pad0: i32;
}

@no_alloc
export fn colorToneMapChannelHdrToSdr(hdrNits: f32, maxNits: f32): i32 {
  if (hdrNits <= (0.0 as f32)) return 0;
  let peak: f32 = maxNits > (1.0 as f32) ? maxNits : (1000.0 as f32);
  let norm: f32 = hdrNits / (80.0 as f32);
  let whiteNorm: f32 = peak / (80.0 as f32);
  let mapped: f32 = (norm * ((1.0 as f32) + norm / (whiteNorm * whiteNorm))) / ((1.0 as f32) + norm);
  if (mapped < (0.0 as f32)) mapped = 0.0 as f32;
  if (mapped > (1.0 as f32)) mapped = 1.0 as f32;
  let q: i32 = (mapped * (255.0 as f32) + (0.5 as f32)) as i32;
  if (q < 0) q = 0;
  if (q > 255) q = 255;
  return q;
}

@no_alloc
export fn colorConvertBufferHdrToRgba8(
  srcF32RgbaPtr: usize,
  dstRgba8Ptr: usize,
  pixelCount: i32,
  maxNits: f32
): i32 {
  if (srcF32RgbaPtr == 0 || dstRgba8Ptr == 0 || pixelCount <= 0) return KERR_INVAL;
  for (let i: i32 = 0; i < pixelCount; i++) {
    let sp: usize = srcF32RgbaPtr + ((i * 16) as usize);
    let r: i32 = colorToneMapChannelHdrToSdr(load<f32>(sp), maxNits);
    let g: i32 = colorToneMapChannelHdrToSdr(load<f32>(sp + (4 as usize)), maxNits);
    let b: i32 = colorToneMapChannelHdrToSdr(load<f32>(sp + (8 as usize)), maxNits);
    let aF: f32 = load<f32>(sp + (12 as usize));
    if (aF < (0.0 as f32)) aF = 0.0 as f32;
    if (aF > (1.0 as f32)) aF = 1.0 as f32;
    let a: i32 = (aF * (255.0 as f32) + (0.5 as f32)) as i32;
    let px: i32 = r | (g << 8) | (b << 16) | (a << 24);
    store<i32>(dstRgba8Ptr + ((i * 4) as usize), px);
  }
  return KERR_OK;
}

// ---------------------------------------------------------------------------
// 4) Accessibility Tree (A11y)
// ---------------------------------------------------------------------------

export const A11Y_ROLE_WINDOW: i32 = 1;
export const A11Y_ROLE_BUTTON: i32 = 2;
export const A11Y_ROLE_TEXT: i32 = 3;

export struct A11yNode {
  used: i32;
  role: i32;
  x: i32;
  y: i32;
  w: i32;
  h: i32;
  parentId: i32;
  labelHash: i32;
}

export struct A11yTree {
  nodesPtr: usize;
  maxNodes: i32;
  nodeCount: i32;
  focusedId: i32;
  _pad0: i32;
}

export fn a11yTreeRequiredBytes(maxNodes: i32): i32 {
  if (maxNodes <= 0) return 0;
  return maxNodes * (sizeof(A11yNode) as i32);
}

@no_alloc
export fn a11yTreeInitAt(treePtr: usize, nodesMemPtr: usize, maxNodes: i32): i32 {
  if (treePtr == 0 || nodesMemPtr == 0 || maxNodes <= 0) return KERR_INVAL;
  memZero(nodesMemPtr, a11yTreeRequiredBytes(maxNodes));
  let t: A11yTree = changetype<A11yTree>(treePtr);
  t.nodesPtr = nodesMemPtr;
  t.maxNodes = maxNodes;
  t.nodeCount = 0;
  t.focusedId = -1;
  return KERR_OK;
}

@no_alloc
export fn a11yAddNode(
  treePtr: usize,
  role: i32,
  parentId: i32,
  x: i32,
  y: i32,
  w: i32,
  h: i32,
  labelHash: i32
): i32 {
  if (treePtr == 0 || w <= 0 || h <= 0) return KERR_INVAL;
  let t: A11yTree = changetype<A11yTree>(treePtr);
  if (t.nodeCount >= t.maxNodes) return KERR_NOSPC;
  let id: i32 = t.nodeCount;
  t.nodeCount = id + 1;
  let np: usize = t.nodesPtr + ((id * (sizeof(A11yNode) as i32)) as usize);
  let n: A11yNode = changetype<A11yNode>(np);
  n.used = 1;
  n.role = role;
  n.parentId = parentId;
  n.x = x;
  n.y = y;
  n.w = w;
  n.h = h;
  n.labelHash = labelHash;
  return id;
}

@no_alloc
export fn a11ySetFocus(treePtr: usize, nodeId: i32): i32 {
  if (treePtr == 0 || nodeId < 0) return KERR_INVAL;
  let t: A11yTree = changetype<A11yTree>(treePtr);
  if (nodeId >= t.nodeCount) return KERR_INVAL;
  t.focusedId = nodeId;
  return KERR_OK;
}

@no_alloc
export fn a11yHitTest(treePtr: usize, x: i32, y: i32): i32 {
  if (treePtr == 0) return -1;
  let t: A11yTree = changetype<A11yTree>(treePtr);
  for (let i: i32 = t.nodeCount - 1; i >= 0; i--) {
    let np: usize = t.nodesPtr + ((i * (sizeof(A11yNode) as i32)) as usize);
    let n: A11yNode = changetype<A11yNode>(np);
    if (n.used != 0 && x >= n.x && y >= n.y && x < n.x + n.w && y < n.y + n.h) {
      return i;
    }
  }
  return -1;
}
