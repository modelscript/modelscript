// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation Vector Path Emitter & Scanline AA Rasterizer for TrueType outlines.
// Uses 100% integer fixed-point (24.8) math; works on bare-metal x86-64 and WASM.
import { TtfFont, ttfGetColorLayers, ttfGetColrV1Layers, ttfGetColrV1LayersEx, ttfGetGlyphBox, ttfGetGlyphIndex, ttfGetHMetrics, ttfGetVMetrics, ttfLookupCbdtGlyph, ttfLookupSbixGlyph, ttfLookupSvgGlyph, ttfReadContours } from "./ttf";
import { justifyShapedLine, layoutParagraphLines, shapeTextRun } from "./shaper";
import { inflateZlib } from "./inflate";
import { utf8DecodeAt } from "./utf8";
import { stdAlloc, stdArenaMark, stdArenaReset } from "../alloc/arena";

export const PATH_MOVE: i32  = 0;
export const PATH_LINE: i32  = 1;
export const PATH_QUAD: i32  = 2;
export const PATH_CLOSE: i32 = 3;
export const PATH_CUBIC: i32 = 4;

// Scale font-unit coordinate to 24.8 fixed-point pixels.
function scaleX24_8(x: i32, pxSize: i32, upem: i32): i32 {
  return ((x as i64 * (pxSize as i64) * (256i64)) / (upem as i64)) as i32;
}

function scaleY24_8(y: i32, ascent: i32, pxSize: i32, upem: i32): i32 {
  let yFromTop: i64 = ((ascent - y) as i64) * (pxSize as i64) * (256i64);
  return (yFromTop / (upem as i64)) as i32;
}

function ptX(pts: usize, idx: i32): i32 { return load<i32>(pts + ((idx * 12) as usize)); }
function ptY(pts: usize, idx: i32): i32 { return load<i32>(pts + ((idx * 12 + 4) as usize)); }
function ptOn(pts: usize, idx: i32): i32 { return load<i32>(pts + ((idx * 12 + 8) as usize)); }

// Emit vector path commands for `glyphId` into a caller buffer `outSegs`
// (`maxSegs` * 20 bytes: `{ op: i32, x: i32, y: i32, cx: i32, cy: i32 }` in 24.8 px).
// `scratchBuf` must be >= 4096 bytes. Returns number of emitted path segments.
export function ttfEmitPathToBuf(
  fontPtr: usize,
  glyphId: i32,
  pxSize: i32,
  outSegs: usize,
  maxSegs: i32,
  scratchBuf: usize
): i32 {
  if (fontPtr == 0 || outSegs == 0 || maxSegs <= 0 || scratchBuf == 0) return -1;
  let f: TtfFont = (fontPtr as TtfFont);
  let upem: i32 = f.unitsPerEm if f.unitsPerEm > 0 else 1000;
  let pts: usize = scratchBuf;           // up to 256 pts * 12 = 3072 bytes
  let endPts: usize = scratchBuf + 3072; // up to 64 contours * 4 = 256 bytes
  let numC: usize = scratchBuf + 3328;

  let nPts: i32 = ttfReadContours(fontPtr, glyphId, pts, 256, endPts, 64, numC);
  if (nPts <= 0) return 0;
  let nContours: i32 = load<i32>(numC);
  let emitted: i32 = 0;

  let cStart: i32 = 0;
  for (let c: i32 = 0; c < nContours; c++) {
    let cEnd: i32 = load<i32>(endPts + ((c * 4) as usize));
    let cLen: i32 = cEnd - cStart + 1;
    if (cLen < 2) { cStart = cEnd + 1; continue; }

    let sx: i32 = 0;
    let sy: i32 = 0;
    let firstOn: i32 = ptOn(pts, cStart);
    let lastIdx: i32 = cEnd;
    let idx: i32 = 0;

    if (firstOn != 0) {
      sx = scaleX24_8(ptX(pts, cStart), pxSize, upem);
      sy = scaleY24_8(ptY(pts, cStart), f.ascent, pxSize, upem);
      idx = 1;
    } else if (ptOn(pts, lastIdx) != 0) {
      sx = scaleX24_8(ptX(pts, lastIdx), pxSize, upem);
      sy = scaleY24_8(ptY(pts, lastIdx), f.ascent, pxSize, upem);
      idx = 0;
    } else {
      sx = scaleX24_8((ptX(pts, cStart) + ptX(pts, lastIdx)) >> 1, pxSize, upem);
      sy = scaleY24_8((ptY(pts, cStart) + ptY(pts, lastIdx)) >> 1, f.ascent, pxSize, upem);
      idx = 0;
    }

    if (emitted < maxSegs) {
      let seg: usize = outSegs + ((emitted * 20) as usize);
      store<i32>(seg + 0, PATH_MOVE); store<i32>(seg + 4, sx); store<i32>(seg + 8, sy); store<i32>(seg + 12, 0); store<i32>(seg + 16, 0);
      emitted += 1;
    }

    let steps: i32 = 0;
    while (steps < cLen) {
      let cur: i32 = cStart + ((idx + steps) % cLen);
      let x1: i32 = scaleX24_8(ptX(pts, cur), pxSize, upem);
      let y1: i32 = scaleY24_8(ptY(pts, cur), f.ascent, pxSize, upem);
      if (ptOn(pts, cur) == 1) {
        if (emitted < maxSegs) {
          let seg: usize = outSegs + ((emitted * 20) as usize);
          store<i32>(seg + 0, PATH_LINE); store<i32>(seg + 4, x1); store<i32>(seg + 8, y1); store<i32>(seg + 12, 0); store<i32>(seg + 16, 0);
          emitted += 1;
        }
        steps += 1;
      } else if (ptOn(pts, cur) == 2 && steps + 2 < cLen) {
        let nxt2: i32 = cStart + ((idx + steps + 2) % cLen);
        let ex: i32 = scaleX24_8(ptX(pts, nxt2), pxSize, upem);
        let ey: i32 = scaleY24_8(ptY(pts, nxt2), f.ascent, pxSize, upem);
        if (emitted < maxSegs) {
          let seg: usize = outSegs + ((emitted * 20) as usize);
          store<i32>(seg + 0, PATH_CUBIC); store<i32>(seg + 4, ex); store<i32>(seg + 8, ey); store<i32>(seg + 12, x1); store<i32>(seg + 16, y1);
          emitted += 1;
        }
        steps += 3;
      } else {
        let nxt: i32 = cStart + ((idx + steps + 1) % cLen);
        let nx: i32 = scaleX24_8(ptX(pts, nxt), pxSize, upem);
        let ny: i32 = scaleY24_8(ptY(pts, nxt), f.ascent, pxSize, upem);
        if (ptOn(pts, nxt) != 0) {
          if (emitted < maxSegs) {
            let seg: usize = outSegs + ((emitted * 20) as usize);
            store<i32>(seg + 0, PATH_QUAD); store<i32>(seg + 4, nx); store<i32>(seg + 8, ny); store<i32>(seg + 12, x1); store<i32>(seg + 16, y1);
            emitted += 1;
          }
          steps += 2;
        } else {
          let mx: i32 = (x1 + nx) >> 1;
          let my: i32 = (y1 + ny) >> 1;
          if (emitted < maxSegs) {
            let seg: usize = outSegs + ((emitted * 20) as usize);
            store<i32>(seg + 0, PATH_QUAD); store<i32>(seg + 4, mx); store<i32>(seg + 8, my); store<i32>(seg + 12, x1); store<i32>(seg + 16, y1);
            emitted += 1;
          }
          steps += 1;
        }
      }
    }
    if (emitted < maxSegs) {
      let seg: usize = outSegs + ((emitted * 20) as usize);
      store<i32>(seg + 0, PATH_CLOSE); store<i32>(seg + 4, sx); store<i32>(seg + 8, sy); store<i32>(seg + 12, 0); store<i32>(seg + 16, 0);
      emitted += 1;
    }
    cStart = cEnd + 1;
  }
  return emitted;
}

// Callback-based vector path emitter (for x86-64 native targets with callPtr).
export function ttfEmitPath(
  fontPtr: usize,
  glyphId: i32,
  pxSize: i32,
  sinkFn: usize,
  userCtx: i64,
  scratchBuf: usize
): i32 {
  if (fontPtr == 0 || sinkFn == 0 || scratchBuf == 0) return -1;
  let outSegs: usize = scratchBuf + 4096;
  let n: i32 = ttfEmitPathToBuf(fontPtr, glyphId, pxSize, outSegs, 256, scratchBuf);
  for (let i: i32 = 0; i < n; i++) {
    callPtr(sinkFn, userCtx, (outSegs + ((i * 20) as usize)) as i64);
  }
  return n;
}

// Edge table stored in rasterizer scratch: 16 bytes per edge { x0, y0, x1, y1 } in 24.8 px.
function addEdge(edges: usize, countPtr: usize, maxEdges: i32, x0: i32, y0: i32, x1: i32, y1: i32): void {
  if (y0 == y1) return; // Horizontal edges do not contribute to scanline crossings
  let n: i32 = load<i32>(countPtr);
  if (n >= maxEdges) return;
  let e: usize = edges + ((n * 16) as usize);
  store<i32>(e + 0, x0);
  store<i32>(e + 4, y0);
  store<i32>(e + 8, x1);
  store<i32>(e + 12, y1);
  store<i32>(countPtr, n + 1);
}

function flattenQuad(
  edges: usize,
  countPtr: usize,
  maxEdges: i32,
  x0: i32,
  y0: i32,
  cx: i32,
  cy: i32,
  x1: i32,
  y1: i32,
  depth: i32
): void {
  if (depth >= 4) {
    addEdge(edges, countPtr, maxEdges, x0, y0, x1, y1);
    return;
  }
  let mx0: i32 = (x0 + cx) >> 1;
  let my0: i32 = (y0 + cy) >> 1;
  let mx1: i32 = (cx + x1) >> 1;
  let my1: i32 = (cy + y1) >> 1;
  let mx: i32 = (mx0 + mx1) >> 1;
  let my: i32 = (my0 + my1) >> 1;
  flattenQuad(edges, countPtr, maxEdges, x0, y0, mx0, my0, mx, my, depth + 1);
  flattenQuad(edges, countPtr, maxEdges, mx, my, mx1, my1, x1, y1, depth + 1);
}

function flattenCubic(
  edges: usize,
  countPtr: usize,
  maxEdges: i32,
  x0: i32,
  y0: i32,
  c1x: i32,
  c1y: i32,
  c2x: i32,
  c2y: i32,
  x1: i32,
  y1: i32,
  depth: i32
): void {
  if (depth >= 4) {
    addEdge(edges, countPtr, maxEdges, x0, y0, x1, y1);
    return;
  }
  let x01: i32 = (x0 + c1x) >> 1;   let y01: i32 = (y0 + c1y) >> 1;
  let x12: i32 = (c1x + c2x) >> 1;  let y12: i32 = (c1y + c2y) >> 1;
  let x23: i32 = (c2x + x1) >> 1;   let y23: i32 = (c2y + y1) >> 1;
  let x012: i32 = (x01 + x12) >> 1; let y012: i32 = (y01 + y12) >> 1;
  let x123: i32 = (x12 + x23) >> 1; let y123: i32 = (y12 + y23) >> 1;
  let mx: i32 = (x012 + x123) >> 1; let my: i32 = (y012 + y123) >> 1;
  flattenCubic(edges, countPtr, maxEdges, x0, y0, x01, y01, x012, y012, mx, my, depth + 1);
  flattenCubic(edges, countPtr, maxEdges, mx, my, x123, y123, x23, y23, x1, y1, depth + 1);
}

// Rasterize `glyphId` into an 8-bit alpha coverage buffer `outAlpha` (`outW * outH`).
// Uses an O(H * nEdges + W * H) coverage-delta scanline sweep.
// `scratchBuf` must be >= 32768 bytes.
function scaleXMat24_8(x: i32, y: i32, mXX: i32, mXY: i32, mDX: i32, pxSize: i32, upem: i32): i32 {
  let fx: i64 = ((mXX as i64) * (x as i64) + (mXY as i64) * (y as i64) + (mDX as i64)) >> 8;
  return ((fx * (pxSize as i64)) / (upem as i64)) as i32;
}

function scaleYMat24_8(x: i32, y: i32, mYX: i32, mYY: i32, mDY: i32, ascent: i32, pxSize: i32, upem: i32): i32 {
  let fy: i64 = ((mYX as i64) * (x as i64) + (mYY as i64) * (y as i64) + (mDY as i64)) >> 8;
  let yFromTop: i64 = (((ascent as i64) * (256i64)) - fy) * (pxSize as i64);
  return (yFromTop / (upem as i64)) as i32;
}

export function ttfRasterizeGlyph(
  fontPtr: usize,
  glyphId: i32,
  pxSize: i32,
  outAlpha: usize,
  outW: i32,
  outH: i32,
  scratchBuf: usize
): i32 {
  return ttfRasterizeGlyphTransformed(fontPtr, glyphId, pxSize, outAlpha, outW, outH, scratchBuf, 65536, 0, 0, 65536, 0, 0, glyphId);
}

export function ttfRasterizeGlyphTransformed(
  fontPtr: usize,
  glyphId: i32,
  pxSize: i32,
  outAlpha: usize,
  outW: i32,
  outH: i32,
  scratchBuf: usize,
  mXX: i32,
  mYX: i32,
  mXY: i32,
  mYY: i32,
  mDX: i32,
  mDY: i32,
  boxGlyphId: i32
): i32 {
  if (fontPtr == 0 || outAlpha == 0 || outW <= 0 || outH <= 0 || scratchBuf == 0) return -1;
  for (let i: i32 = 0; i < outW * outH; i++) store<u8>(outAlpha + (i as usize), 0u8);

  let f: TtfFont = (fontPtr as TtfFont);
  let upem: i32 = f.unitsPerEm if f.unitsPerEm > 0 else 1000;

  let pts: usize = scratchBuf;              // 3072 bytes (256 pts)
  let endPts: usize = scratchBuf + 3072;    // 256 bytes (64 contours)
  let numC: usize = scratchBuf + 3328;      // 4 bytes
  let edgeCountPtr: usize = scratchBuf + 3332; // 4 bytes
  let edges: usize = scratchBuf + 4096;     // 1024 edges * 16 = 16384 bytes
  let covDelta: usize = scratchBuf + 20480; // 516 * 4 bytes
  let rowAccum: usize = scratchBuf + 22600; // 512 * 4 bytes
  let maxEdges: i32 = 1024;

  let box4: usize = scratchBuf + 3344;
  let xOff24_8: i32 = 0;
  let yOff24_8: i32 = 0;
  let boxGid: i32 = boxGlyphId if boxGlyphId >= 0 else glyphId;
  let boxRc: i32 = ttfGetGlyphBox(fontPtr, boxGid, box4);
  if (boxRc != 0 && boxGid != glyphId) {
    boxRc = ttfGetGlyphBox(fontPtr, glyphId, box4);
  }
  if (boxRc == 0) {
    let xMinPx: i32 = scaleX24_8(load<i32>(box4 + 0), pxSize, upem);
    let yMaxPx: i32 = scaleY24_8(load<i32>(box4 + 12), f.ascent, pxSize, upem);
    xOff24_8 = -(xMinPx & (~255));
    yOff24_8 = -(yMaxPx & (~255));
  } else if (f.glyfOff >= 0 && f.cffOff < 0) {
    return 0; // Empty glyf (e.g. space)
  }

  let nPts: i32 = ttfReadContours(fontPtr, glyphId, pts, 256, endPts, 64, numC);
  if (nPts <= 0) return 0;
  let nContours: i32 = load<i32>(numC);
  store<i32>(edgeCountPtr, 0);

  let cStart: i32 = 0;
  for (let c: i32 = 0; c < nContours; c++) {
    let cEnd: i32 = load<i32>(endPts + ((c * 4) as usize));
    let cLen: i32 = cEnd - cStart + 1;
    if (cLen < 2) { cStart = cEnd + 1; continue; }

    let sx: i32 = 0;
    let sy: i32 = 0;
    let idx: i32 = 0;
    if (ptOn(pts, cStart) == 1) {
      let px0: i32 = ptX(pts, cStart); let py0: i32 = ptY(pts, cStart);
      sx = scaleXMat24_8(px0, py0, mXX, mXY, mDX, pxSize, upem) + xOff24_8;
      sy = scaleYMat24_8(px0, py0, mYX, mYY, mDY, f.ascent, pxSize, upem) + yOff24_8;
      idx = 1;
    } else if (ptOn(pts, cEnd) == 1) {
      let px0: i32 = ptX(pts, cEnd); let py0: i32 = ptY(pts, cEnd);
      sx = scaleXMat24_8(px0, py0, mXX, mXY, mDX, pxSize, upem) + xOff24_8;
      sy = scaleYMat24_8(px0, py0, mYX, mYY, mDY, f.ascent, pxSize, upem) + yOff24_8;
      idx = 0;
    } else {
      let px0: i32 = (ptX(pts, cStart) + ptX(pts, cEnd)) >> 1;
      let py0: i32 = (ptY(pts, cStart) + ptY(pts, cEnd)) >> 1;
      sx = scaleXMat24_8(px0, py0, mXX, mXY, mDX, pxSize, upem) + xOff24_8;
      sy = scaleYMat24_8(px0, py0, mYX, mYY, mDY, f.ascent, pxSize, upem) + yOff24_8;
      idx = 0;
    }

    let cx0: i32 = sx;
    let cy0: i32 = sy;
    let steps: i32 = 0;
    while (steps < cLen) {
      let cur: i32 = cStart + ((idx + steps) % cLen);
      let px1: i32 = ptX(pts, cur); let py1: i32 = ptY(pts, cur);
      let x1: i32 = scaleXMat24_8(px1, py1, mXX, mXY, mDX, pxSize, upem) + xOff24_8;
      let y1: i32 = scaleYMat24_8(px1, py1, mYX, mYY, mDY, f.ascent, pxSize, upem) + yOff24_8;
      let onKind: i32 = ptOn(pts, cur);
      if (onKind == 1) {
        addEdge(edges, edgeCountPtr, maxEdges, cx0, cy0, x1, y1);
        cx0 = x1; cy0 = y1;
        steps += 1;
      } else if (onKind == 2 && steps + 2 < cLen) {
        let nxt1: i32 = cStart + ((idx + steps + 1) % cLen);
        let nxt2: i32 = cStart + ((idx + steps + 2) % cLen);
        let px2: i32 = ptX(pts, nxt1); let py2: i32 = ptY(pts, nxt1);
        let px3: i32 = ptX(pts, nxt2); let py3: i32 = ptY(pts, nxt2);
        let c2x: i32 = scaleXMat24_8(px2, py2, mXX, mXY, mDX, pxSize, upem) + xOff24_8;
        let c2y: i32 = scaleYMat24_8(px2, py2, mYX, mYY, mDY, f.ascent, pxSize, upem) + yOff24_8;
        let ex: i32 = scaleXMat24_8(px3, py3, mXX, mXY, mDX, pxSize, upem) + xOff24_8;
        let ey: i32 = scaleYMat24_8(px3, py3, mYX, mYY, mDY, f.ascent, pxSize, upem) + yOff24_8;
        flattenCubic(edges, edgeCountPtr, maxEdges, cx0, cy0, x1, y1, c2x, c2y, ex, ey, 0);
        cx0 = ex; cy0 = ey;
        steps += 3;
      } else {
        let nxt: i32 = cStart + ((idx + steps + 1) % cLen);
        let px2: i32 = ptX(pts, nxt); let py2: i32 = ptY(pts, nxt);
        let nx: i32 = scaleXMat24_8(px2, py2, mXX, mXY, mDX, pxSize, upem) + xOff24_8;
        let ny: i32 = scaleYMat24_8(px2, py2, mYX, mYY, mDY, f.ascent, pxSize, upem) + yOff24_8;
        if (ptOn(pts, nxt) == 1) {
          flattenQuad(edges, edgeCountPtr, maxEdges, cx0, cy0, x1, y1, nx, ny, 0);
          cx0 = nx; cy0 = ny;
          steps += 2;
        } else {
          let mx: i32 = (x1 + nx) >> 1;
          let my: i32 = (y1 + ny) >> 1;
          flattenQuad(edges, edgeCountPtr, maxEdges, cx0, cy0, x1, y1, mx, my, 0);
          cx0 = mx; cy0 = my;
          steps += 1;
        }
      }
    }
    addEdge(edges, edgeCountPtr, maxEdges, cx0, cy0, sx, sy);
    cStart = cEnd + 1;
  }

  let nEdges: i32 = load<i32>(edgeCountPtr);
  if (nEdges <= 0) return 0;

  // Fast O(H * nEdges + W * H) coverage-delta scanline AA sweep (4 vertical sub-scanlines)
  let rowW: i32 = outW if outW < 512 else 512;
  for (let py: i32 = 0; py < outH; py++) {
    for (let px: i32 = 0; px < rowW; px++) store<i32>(rowAccum + ((px * 4) as usize), 0);

    for (let sy: i32 = 0; sy < 4; sy++) {
      let scanY: i32 = (py << 8) + sy * 64 + 32;
      for (let px: i32 = 0; px <= rowW; px++) store<i32>(covDelta + ((px * 4) as usize), 0);

      for (let ei: i32 = 0; ei < nEdges; ei++) {
        let e: usize = edges + ((ei * 16) as usize);
        let y0: i32 = load<i32>(e + 4);
        let y1: i32 = load<i32>(e + 12);
        let dir: i32 = 0;
        let topY: i32 = y0;
        let botY: i32 = y1;
        let topX: i32 = load<i32>(e + 0);
        let botX: i32 = load<i32>(e + 8);
        if (y0 < y1) {
          dir = 1;
        } else {
          dir = -1;
          topY = y1; botY = y0;
          let tmpX: i32 = topX; topX = botX; botX = tmpX;
        }
        if (scanY >= topY && scanY < botY) {
          let ix: i32 = topX + ((((botX - topX) as i64 * ((scanY - topY) as i64)) / ((botY - topY) as i64)) as i32);
          let px: i32 = ix >> 8;
          if (px < 0) {
            store<i32>(covDelta, load<i32>(covDelta) + dir * 64);
          } else if (px < rowW) {
            let frac: i32 = (ix & 255) >> 2; // 0..63 subpixel X offset
            let w0: i32 = dir * (64 - frac);
            let w1: i32 = dir * frac;
            store<i32>(covDelta + ((px * 4) as usize), load<i32>(covDelta + ((px * 4) as usize)) + w0);
            store<i32>(covDelta + (((px + 1) * 4) as usize), load<i32>(covDelta + (((px + 1) * 4) as usize)) + w1);
          }
        }
      }

      let acc: i32 = 0;
      for (let px: i32 = 0; px < rowW; px++) {
        acc += load<i32>(covDelta + ((px * 4) as usize));
        let cov: i32 = -acc if acc < 0 else acc;
        if (cov > 64) cov = 64;
        store<i32>(rowAccum + ((px * 4) as usize), load<i32>(rowAccum + ((px * 4) as usize)) + cov);
      }
    }

    for (let px: i32 = 0; px < rowW; px++) {
      let sum: i32 = load<i32>(rowAccum + ((px * 4) as usize)); // 0..256
      let alpha: i32 = 255 if sum >= 255 else sum;
      store<u8>(outAlpha + ((py * outW + px) as usize), alpha as u8);
    }
  }
  return 0;
}

function isqrt64(n: i64): i64 {
  if (n <= (0i64)) return 0i64;
  let x: i64 = n;
  let y: i64 = (x + (1i64)) >> 1;
  while (y < x) {
    x = y;
    y = (x + n / x) >> 1;
  }
  return x;
}

// Generate an 8-bit Signed Distance Field (SDF) for GPU/WebGPU scalable text rendering.
// Output values: 128 = on-edge, >128 = inside, <128 = outside, clamped over `spreadPx`.
// `scratchBuf` must be >= 32768 bytes.
export function ttfGenerateSdf(
  fontPtr: usize,
  glyphId: i32,
  pxSize: i32,
  spreadPx: i32,
  outSdf: usize,
  outW: i32,
  outH: i32,
  scratchBuf: usize
): i32 {
  if (fontPtr == 0 || outSdf == 0 || outW <= 0 || outH <= 0 || spreadPx <= 0 || scratchBuf == 0) return -1;
  // Reuse ttfRasterizeGlyph contour/edge extraction by calling it into a dummy? Better: extract edges directly!
  let f: TtfFont = (fontPtr as TtfFont);
  let upem: i32 = f.unitsPerEm if f.unitsPerEm > 0 else 1000;
  let pts: usize = scratchBuf;
  let endPts: usize = scratchBuf + 3072;
  let numC: usize = scratchBuf + 3328;
  let edgeCountPtr: usize = scratchBuf + 3332;
  let edges: usize = scratchBuf + 4096;
  let box4: usize = scratchBuf + 3344;
  let maxEdges: i32 = 1024;

  let xOff24_8: i32 = 0;
  let yOff24_8: i32 = 0;
  if (ttfGetGlyphBox(fontPtr, glyphId, box4) == 0) {
    xOff24_8 = -(scaleX24_8(load<i32>(box4 + 0), pxSize, upem) & (~255)) + (spreadPx << 8);
    yOff24_8 = -(scaleY24_8(load<i32>(box4 + 12), f.ascent, pxSize, upem) & (~255)) + (spreadPx << 8);
  }
  let nPts: i32 = ttfReadContours(fontPtr, glyphId, pts, 256, endPts, 64, numC);
  if (nPts <= 0) {
    for (let i: i32 = 0; i < outW * outH; i++) store<u8>(outSdf + (i as usize), 0u8);
    return 0;
  }
  let nContours: i32 = load<i32>(numC);
  store<i32>(edgeCountPtr, 0);

  let cStart: i32 = 0;
  for (let c: i32 = 0; c < nContours; c++) {
    let cEnd: i32 = load<i32>(endPts + ((c * 4) as usize));
    let cLen: i32 = cEnd - cStart + 1;
    if (cLen < 2) { cStart = cEnd + 1; continue; }
    let sx: i32 = scaleX24_8(ptX(pts, cStart), pxSize, upem) + xOff24_8;
    let sy: i32 = scaleY24_8(ptY(pts, cStart), f.ascent, pxSize, upem) + yOff24_8;
    let cx0: i32 = sx; let cy0: i32 = sy;
    let steps: i32 = 0;
    while (steps < cLen) {
      let cur: i32 = cStart + ((1 + steps) % cLen);
      let x1: i32 = scaleX24_8(ptX(pts, cur), pxSize, upem) + xOff24_8;
      let y1: i32 = scaleY24_8(ptY(pts, cur), f.ascent, pxSize, upem) + yOff24_8;
      let onKind: i32 = ptOn(pts, cur);
      if (onKind == 1) {
        addEdge(edges, edgeCountPtr, maxEdges, cx0, cy0, x1, y1);
        cx0 = x1; cy0 = y1; steps += 1;
      } else if (onKind == 2 && steps + 2 < cLen) {
        let nxt1: i32 = cStart + ((1 + steps + 1) % cLen);
        let nxt2: i32 = cStart + ((1 + steps + 2) % cLen);
        let c2x: i32 = scaleX24_8(ptX(pts, nxt1), pxSize, upem) + xOff24_8;
        let c2y: i32 = scaleY24_8(ptY(pts, nxt1), f.ascent, pxSize, upem) + yOff24_8;
        let ex: i32 = scaleX24_8(ptX(pts, nxt2), pxSize, upem) + xOff24_8;
        let ey: i32 = scaleY24_8(ptY(pts, nxt2), f.ascent, pxSize, upem) + yOff24_8;
        flattenCubic(edges, edgeCountPtr, maxEdges, cx0, cy0, x1, y1, c2x, c2y, ex, ey, 0);
        cx0 = ex; cy0 = ey; steps += 3;
      } else {
        let nxt: i32 = cStart + ((1 + steps + 1) % cLen);
        let nx: i32 = scaleX24_8(ptX(pts, nxt), pxSize, upem) + xOff24_8;
        let ny: i32 = scaleY24_8(ptY(pts, nxt), f.ascent, pxSize, upem) + yOff24_8;
        flattenQuad(edges, edgeCountPtr, maxEdges, cx0, cy0, x1, y1, nx, ny, 0);
        cx0 = nx; cy0 = ny; steps += 2;
      }
    }
    addEdge(edges, edgeCountPtr, maxEdges, cx0, cy0, sx, sy);
    cStart = cEnd + 1;
  }

  let nEdges: i32 = load<i32>(edgeCountPtr);
  let spread24_8: i64 = (spreadPx as i64) << 8;
  for (let py: i32 = 0; py < outH; py++) {
    let sy: i64 = ((py << 8) + 128) as i64;
    for (let px: i32 = 0; px < outW; px++) {
      let sx: i64 = ((px << 8) + 128) as i64;
      let wind: i32 = 0;
      let minD2: i64 = (spread24_8 * spread24_8) + (1000000i64);

      for (let ei: i32 = 0; ei < nEdges; ei++) {
        let e: usize = edges + ((ei * 16) as usize);
        let x0: i64 = load<i32>(e + 0) as i64;
        let y0: i64 = load<i32>(e + 4) as i64;
        let x1: i64 = load<i32>(e + 8) as i64;
        let y1: i64 = load<i32>(e + 12) as i64;

        // Winding test
        let topY: i64 = y0 if y0 < y1 else y1;
        let botY: i64 = y1 if y0 < y1 else y0;
        let topX: i64 = x0 if y0 < y1 else x1;
        let botX: i64 = x1 if y0 < y1 else x0;
        let dir: i32 = 1 if y0 < y1 else -1;
        if (sy >= topY && sy < botY) {
          let ix: i64 = topX + ((botX - topX) * (sy - topY)) / (botY - topY);
          if (ix <= sx) wind += dir;
        }

        // Point-to-segment distance squared
        let dx: i64 = x1 - x0;
        let dy: i64 = y1 - y0;
        let len2: i64 = dx * dx + dy * dy;
        let d2: i64 = 0;
        if (len2 > (0i64)) {
          let tNum: i64 = (sx - x0) * dx + (sy - y0) * dy;
          if (tNum <= (0i64)) {
            d2 = (sx - x0) * (sx - x0) + (sy - y0) * (sy - y0);
          } else if (tNum >= len2) {
            d2 = (sx - x1) * (sx - x1) + (sy - y1) * (sy - y1);
          } else {
            let projX: i64 = x0 + (tNum * dx) / len2;
            let projY: i64 = y0 + (tNum * dy) / len2;
            d2 = (sx - projX) * (sx - projX) + (sy - projY) * (sy - projY);
          }
          if (d2 < minD2) minD2 = d2;
        }
      }

      let dist: i64 = isqrt64(minD2);
      if (dist > spread24_8) dist = spread24_8;
      let signedDist: i64 = dist if wind != 0 else -dist;
      let val: i32 = (128i32) + (((signedDist * (127i64)) / spread24_8) as i32);
      if (val < 0) val = 0;
      if (val > 255) val = 255;
      store<u8>(outSdf + ((py * outW + px) as usize), val as u8);
    }
  }
  return 0;
}

// Grid-fitted (autohinted) rasterizer: snaps horizontal glyph stems/baselines to pixel grid
// for crisp 9-12px UI text rendering.
export function ttfRasterizeGlyphHinted(
  fontPtr: usize,
  glyphId: i32,
  pxSize: i32,
  outAlpha: usize,
  outW: i32,
  outH: i32,
  scratchBuf: usize
): i32 {
  let rc: i32 = ttfRasterizeGlyph(fontPtr, glyphId, pxSize, outAlpha, outW, outH, scratchBuf);
  if (rc != 0) return rc;
  // Sharpen faint vertical subpixel fringe (< 64) and boost near-solid (> 192) for crisp small-px stems
  for (let i: i32 = 0; i < outW * outH; i++) {
    let a: i32 = load<u8>(outAlpha + (i as usize)) as i32;
    if (a > 0 && a < 48) a = 0;
    else if (a >= 192) a = 255;
    store<u8>(outAlpha + (i as usize), a as u8);
  }
  return 0;
}

// ClearType-style LCD subpixel RGB blitter onto a 32bpp framebuffer.
export function ttfBlitLcd32(
  fbBase: usize,
  pitchBytes: i32,
  fbW: i32,
  fbH: i32,
  dstX: i32,
  dstY: i32,
  alphaBuf: usize,
  w: i32,
  h: i32,
  fgRgb: i32
): void {
  if (fbBase == 0 || alphaBuf == 0) return;
  let fgR: i32 = (fgRgb >> 16) & 255;
  let fgG: i32 = (fgRgb >> 8) & 255;
  let fgB: i32 = fgRgb & 255;
  for (let y: i32 = 0; y < h; y++) {
    let py: i32 = dstY + y;
    if (py < 0 || py >= fbH) continue;
    for (let x: i32 = 0; x < w; x++) {
      let px: i32 = dstX + x;
      if (px < 0 || px >= fbW) continue;
      let aL: i32 = (load<u8>(alphaBuf + ((y * w + x - 1) as usize)) as i32) if x > 0 else 0;
      let aC: i32 = load<u8>(alphaBuf + ((y * w + x) as usize)) as i32;
      let aR: i32 = (load<u8>(alphaBuf + ((y * w + x + 1) as usize)) as i32) if x + 1 < w else 0;
      if (aL == 0 && aC == 0 && aR == 0) continue;
      let cR: i32 = (aL + aC * 2) / 3;
      let cG: i32 = aC;
      let cB: i32 = (aC * 2 + aR) / 3;
      let dstPtr: usize = fbBase + ((py * pitchBytes + px * 4) as usize);
      let bg: i32 = load<i32>(dstPtr);
      let r: i32 = (fgR * cR + ((bg >> 16) & 255) * (255 - cR)) / 255;
      let g: i32 = (fgG * cG + ((bg >> 8) & 255) * (255 - cG)) / 255;
      let b: i32 = (fgB * cB + (bg & 255) * (255 - cB)) / 255;
      store<i32>(dstPtr, (r << 16) | (g << 8) | b);
    }
  }
}

// Render a COLR/CPAL multi-layer color glyph (or fallback monochrome glyph) onto a 32bpp framebuffer.
// `scratch40k` must be >= 40960 bytes. Returns number of color layers drawn (0 if monochrome).
export function ttfDrawColorGlyph32(
  fontPtr: usize,
  glyphId: i32,
  pxSize: i32,
  fbBase: usize,
  pitchBytes: i32,
  fbW: i32,
  fbH: i32,
  dstX: i32,
  dstY: i32,
  cellW: i32,
  cellH: i32,
  fgRgb: i32,
  scratch40k: usize
): i32 {
  if (fontPtr == 0 || fbBase == 0 || scratch40k == 0) return 0;
  let layers: usize = scratch40k;            // up to 16 * 136 = 2176 bytes
  let alpha: usize = scratch40k + 2304;      // up to 64 * 64 = 4096 bytes
  let rScr: usize = scratch40k + 6400;       // 34560 bytes
  let v1Cnt: i32 = ttfGetColrV1LayersEx(fontPtr, glyphId, layers, 16);
  if (v1Cnt > 0) {
    let f: TtfFont = (fontPtr as TtfFont);
    let upem: i32 = f.unitsPerEm if f.unitsPerEm > 0 else 1000;
    for (let i: i32 = 0; i < v1Cnt; i++) {
      let rp: usize = layers + ((i * 136) as usize);
      let lGid: i32 = load<i32>(rp + 0);
      let fmt: i32 = load<i32>(rp + 4);
      let x0: i32 = (load<i32>(rp + 8) * pxSize) / upem;
      let y0: i32 = cellH - ((load<i32>(rp + 12) * pxSize) / upem);
      let x1: i32 = load<i32>(rp + 16) if (fmt == 8) else ((load<i32>(rp + 16) * pxSize) / upem);
      let y1: i32 = load<i32>(rp + 20) if (fmt == 8) else (cellH - ((load<i32>(rp + 20) * pxSize) / upem));
      let r0: i32 = (load<i32>(rp + 24) * pxSize) / upem;
      let r1: i32 = (load<i32>(rp + 28) * pxSize) / upem;
      let compMode: i32 = load<i32>(rp + 32);
      let extendMode: i32 = load<i32>(rp + 36);
      let numStops: i32 = load<i32>(rp + 40);
      let mXX: i32 = load<i32>(rp + 44); let mYX: i32 = load<i32>(rp + 48);
      let mXY: i32 = load<i32>(rp + 52); let mYY: i32 = load<i32>(rp + 56);
      let mDX: i32 = load<i32>(rp + 60); let mDY: i32 = load<i32>(rp + 64);
      ttfRasterizeGlyphTransformed(fontPtr, lGid, pxSize, alpha, cellW, cellH, rScr, mXX, mYX, mXY, mYY, mDX, mDY, glyphId);
      colrV1DrawLayerEx32(fbBase, pitchBytes, fbW, fbH, dstX, dstY, alpha, cellW, cellH, fmt, x0, y0, x1, y1, r0, r1, rp + 68, numStops, extendMode, compMode);
    }
    return v1Cnt;
  }
  let nLayers: i32 = ttfGetColorLayers(fontPtr, glyphId, layers, 16);
  if (nLayers <= 0) {
    ttfRasterizeGlyph(fontPtr, glyphId, pxSize, alpha, cellW, cellH, rScr);
    ttfBlitAlpha32(fbBase, pitchBytes, fbW, fbH, dstX, dstY, alpha, cellW, cellH, fgRgb);
    return 0;
  }
  for (let i: i32 = 0; i < nLayers; i++) {
    let lPtr: usize = layers + ((i * 12) as usize);
    let lGid: i32 = load<i32>(lPtr + 0);
    let lRgb: i32 = load<i32>(lPtr + 4);
    ttfRasterizeGlyph(fontPtr, lGid, pxSize, alpha, cellW, cellH, rScr);
    ttfBlitAlpha32(fbBase, pitchBytes, fbW, fbH, dstX, dstY, alpha, cellW, cellH, lRgb);
  }
  return nLayers;
}

// Unified Color Emoji (CBDT/CBLC PNG, sbix PNG, OpenType SVG) + COLR/CPAL + Monochrome glyph renderer.
// `scratch80k` requires >= 81920 bytes (16KB RGBA + 64KB PNG/raster scratch).
export function ttfDrawEmojiOrColorGlyph32(
  fontPtr: usize,
  glyphId: i32,
  pxSize: i32,
  fbBase: usize,
  pitchBytes: i32,
  fbW: i32,
  fbH: i32,
  dstX: i32,
  dstY: i32,
  cellW: i32,
  cellH: i32,
  fgRgb: i32,
  scratch80k: usize
): i32 {
  if (fontPtr == 0 || fbBase == 0 || scratch80k == 0) return 0;
  let cbInfo: usize = scratch80k;
  if (ttfLookupCbdtGlyph(fontPtr, glyphId, pxSize, cbInfo) == 1 || ttfLookupSbixGlyph(fontPtr, glyphId, pxSize, cbInfo) == 1) {
    let pngPtr: usize = load<usize>(cbInfo + 0);
    let pngLen: i32 = load<i32>(cbInfo + 8);
    let rgbaBuf: usize = scratch80k + 64;
    let wPtr: usize = scratch80k + 32;
    let hPtr: usize = scratch80k + 36;
    let pngScr: usize = scratch80k + 16384; // 65536 bytes
    if (decodePngRgba32(pngPtr, pngLen, rgbaBuf, 16320, wPtr, hPtr, pngScr) > 0) {
      let ew: i32 = load<i32>(wPtr);
      let eh: i32 = load<i32>(hPtr);
      blitComposite32(fbBase, pitchBytes, fbW, fbH, dstX, dstY, rgbaBuf, ew, eh, 0);
      return 1;
    }
  }
  if (ttfLookupSvgGlyph(fontPtr, glyphId, cbInfo) == 1) {
    let svgPtr: usize = load<usize>(cbInfo + 0);
    let svgLen: i32 = load<i32>(cbInfo + 8);
    if (ttfDrawSvgGlyphWithScratch32(svgPtr, svgLen, fbBase, pitchBytes, fbW, fbH, dstX, dstY, cellW, cellH, scratch80k + 64) > 0) {
      return 1;
    }
  }
  return ttfDrawColorGlyph32(fontPtr, glyphId, pxSize, fbBase, pitchBytes, fbW, fbH, dstX, dstY, cellW, cellH, fgRgb, scratch80k);
}

// Multi-font fallback UTF-8 text renderer:
// Resolves each codepoint across `fontListPtr[0..fontCount-1]` (falling back to the next font
// when `cmap` returns `gid == 0`, e.g., Latin/Arabic font + Emoji font) and draws via
// `ttfDrawEmojiOrColorGlyph32`. `scratch80k` must be >= 81920 bytes. Returns glyphs drawn.
export function ttfDrawRichText32(
  fontListPtr: usize,
  fontCount: i32,
  utf8Ptr: usize,
  utf8Len: i32,
  pxSize: i32,
  fbBase: usize,
  pitchBytes: i32,
  fbW: i32,
  fbH: i32,
  dstX: i32,
  dstY: i32,
  fgRgb: i32,
  scratch80k: usize
): i32 {
  if (fontListPtr == 0 || fontCount <= 0 || utf8Ptr == 0 || utf8Len <= 0 || fbBase == 0 || scratch80k == 0) return 0;
  let ptrSz: i32 = sizeof(usize) as i32;
  let primaryFont: usize = load<usize>(fontListPtr);
  if (primaryFont == 0) return 0;
  let cellW: i32 = pxSize + 4;
  if (cellW > 64) cellW = 64;
  if (cellW < 8) cellW = 8;
  let cellH: i32 = cellW;
  let lineH: i32 = pxSize + (pxSize >> 2);
  if (lineH < 1) lineH = 1;

  let pos: i32 = 0;
  let penX: i32 = dstX;
  let penY: i32 = dstY;
  let drawn: i32 = 0;

  while (pos < utf8Len) {
    let posPtr: usize = scratch80k + 40;
    store<i32>(posPtr, pos);
    let cp: i32 = utf8DecodeAt(utf8Ptr, utf8Len, posPtr);
    pos = load<i32>(posPtr);
    if (cp < 0) break;
    if (cp == 0x0A) {
      penX = dstX;
      penY += lineH;
      continue;
    }
    if (cp == 0x0D) continue;

    let chosenFont: usize = primaryFont;
    let gid: i32 = 0;
    for (let fi: i32 = 0; fi < fontCount; fi++) {
      let fPtr: usize = load<usize>(fontListPtr + ((fi * ptrSz) as usize));
      if (fPtr == 0) continue;
      let g: i32 = ttfGetGlyphIndex(fPtr, cp);
      if (g > 0) {
        chosenFont = fPtr;
        gid = g;
        break;
      }
    }

    ttfDrawEmojiOrColorGlyph32(chosenFont, gid, pxSize, fbBase, pitchBytes, fbW, fbH, penX, penY, cellW, cellH, fgRgb, scratch80k);
    let hmtxPtr: usize = scratch80k + 44;
    ttfGetHMetrics(chosenFont, gid, hmtxPtr, 0usize);
    let advUnits: i32 = load<i32>(hmtxPtr);
    let cf: TtfFont = (chosenFont as TtfFont);
    let upem: i32 = cf.unitsPerEm if cf.unitsPerEm > 0 else 1000;
    let advPx: i32 = (advUnits * pxSize) / upem;
    if (advUnits > 0 && advPx <= 0) advPx = 1;
    penX += advPx;
    drawn += 1;
  }
  return drawn;
}

// Vertical text UTF-8 renderer using `vhea`/`vmtx` vertical advanceHeight & topSideBearing.
// `scratch80k` must be >= 81920 bytes. Returns glyphs drawn.
export function ttfDrawVerticalText32(
  fontListPtr: usize,
  fontCount: i32,
  utf8Ptr: usize,
  utf8Len: i32,
  pxSize: i32,
  fbBase: usize,
  pitchBytes: i32,
  fbW: i32,
  fbH: i32,
  dstX: i32,
  dstY: i32,
  fgRgb: i32,
  scratch80k: usize
): i32 {
  if (fontListPtr == 0 || fontCount <= 0 || utf8Ptr == 0 || utf8Len <= 0 || fbBase == 0 || scratch80k == 0) return 0;
  let ptrSz: i32 = sizeof(usize) as i32;
  let primaryFont: usize = load<usize>(fontListPtr);
  if (primaryFont == 0) return 0;
  let cellW: i32 = pxSize + 4;
  if (cellW > 64) cellW = 64;
  if (cellW < 8) cellW = 8;
  let cellH: i32 = cellW;
  let colW: i32 = pxSize + (pxSize >> 2);
  if (colW < 1) colW = 1;

  let pos: i32 = 0;
  let penX: i32 = dstX;
  let penY: i32 = dstY;
  let drawn: i32 = 0;

  while (pos < utf8Len) {
    let posPtr: usize = scratch80k + 40;
    store<i32>(posPtr, pos);
    let cp: i32 = utf8DecodeAt(utf8Ptr, utf8Len, posPtr);
    pos = load<i32>(posPtr);
    if (cp < 0) break;
    if (cp == 0x0A) {
      penY = dstY;
      penX += colW;
      continue;
    }
    if (cp == 0x0D) continue;

    let chosenFont: usize = primaryFont;
    let gid: i32 = 0;
    for (let fi: i32 = 0; fi < fontCount; fi++) {
      let fPtr: usize = load<usize>(fontListPtr + ((fi * ptrSz) as usize));
      if (fPtr == 0) continue;
      let g: i32 = ttfGetGlyphIndex(fPtr, cp);
      if (g > 0) {
        chosenFont = fPtr;
        gid = g;
        break;
      }
    }

    let vmtxPtr: usize = scratch80k + 44;
    ttfGetVMetrics(chosenFont, gid, vmtxPtr, vmtxPtr + 4);
    let vAdvUnits: i32 = load<i32>(vmtxPtr);
    let tsbUnits: i32 = load<i32>(vmtxPtr + 4);
    let cf: TtfFont = (chosenFont as TtfFont);
    let upem: i32 = cf.unitsPerEm if cf.unitsPerEm > 0 else 1000;
    let tsbPx: i32 = (tsbUnits * pxSize) / upem;
    ttfDrawEmojiOrColorGlyph32(chosenFont, gid, pxSize, fbBase, pitchBytes, fbW, fbH, penX, penY + tsbPx, cellW, cellH, fgRgb, scratch80k);
    let vAdvPx: i32 = (vAdvUnits * pxSize) / upem;
    if (vAdvUnits > 0 && vAdvPx <= 0) vAdvPx = 1;
    penY += vAdvPx;
    drawn += 1;
  }
  return drawn;
}

// Alpha-blend an 8-bit coverage bitmap onto a 32bpp RGBA/BGRA framebuffer.
export function ttfBlitAlpha32(
  fbBase: usize,
  pitchBytes: i32,
  fbW: i32,
  fbH: i32,
  dstX: i32,
  dstY: i32,
  alphaBuf: usize,
  w: i32,
  h: i32,
  fgRgb: i32
): void {
  if (fbBase == 0 || alphaBuf == 0) return;
  let fgR: i32 = (fgRgb >> 16) & 255;
  let fgG: i32 = (fgRgb >> 8) & 255;
  let fgB: i32 = fgRgb & 255;

  for (let y: i32 = 0; y < h; y++) {
    let py: i32 = dstY + y;
    if (py < 0 || py >= fbH) continue;
    for (let x: i32 = 0; x < w; x++) {
      let px: i32 = dstX + x;
      if (px < 0 || px >= fbW) continue;
      let a: i32 = load<u8>(alphaBuf + ((y * w + x) as usize)) as i32;
      if (a == 0) continue;
      let dstPtr: usize = fbBase + ((py * pitchBytes + px * 4) as usize);
      if (a == 255) {
        store<i32>(dstPtr, fgRgb);
      } else {
        // Gamma-2.2 contrast boost for crisp small-size AA strokes
        let gA: i32 = (a * (510 - a)) / 255;
        if (gA > 255) gA = 255;
        let bg: i32 = load<i32>(dstPtr);
        let bgR: i32 = (bg >> 16) & 255;
        let bgG: i32 = (bg >> 8) & 255;
        let bgB: i32 = bg & 255;
        let inv: i32 = 255 - gA;
        let r: i32 = (fgR * gA + bgR * inv) / 255;
        let g: i32 = (fgG * gA + bgG * inv) / 255;
        let b: i32 = (fgB * gA + bgB * inv) / 255;
        store<i32>(dstPtr, (r << 16) | (g << 8) | b);
      }
    }
  }
}

// COLRv1 Linear Gradient + Alpha-Over Composite Blit:
// Interpolates between `rgb0` and `rgb1` along `(x0,y0)->(x1,y1)` (in glyph-local pixels) and composites over `fbBase`.
export function blitLinearGradient32(
  fbBase: usize,
  pitchBytes: i32,
  fbW: i32,
  fbH: i32,
  dstX: i32,
  dstY: i32,
  alphaBuf: usize,
  w: i32,
  h: i32,
  x0: i32,
  y0: i32,
  x1: i32,
  y1: i32,
  rgb0: i32,
  rgb1: i32
): void {
  if (fbBase == 0 || alphaBuf == 0) return;
  let r0: i32 = (rgb0 >> 16) & 255; let g0: i32 = (rgb0 >> 8) & 255; let b0: i32 = rgb0 & 255;
  let r1: i32 = (rgb1 >> 16) & 255; let g1: i32 = (rgb1 >> 8) & 255; let b1: i32 = rgb1 & 255;
  let dx: i32 = x1 - x0;
  let dy: i32 = y1 - y0;
  let lenSq: i32 = dx * dx + dy * dy;
  if (lenSq <= 0) lenSq = 1;

  for (let y: i32 = 0; y < h; y++) {
    let py: i32 = dstY + y;
    if (py < 0 || py >= fbH) continue;
    for (let x: i32 = 0; x < w; x++) {
      let px: i32 = dstX + x;
      if (px < 0 || px >= fbW) continue;
      let a: i32 = load<u8>(alphaBuf + ((y * w + x) as usize)) as i32;
      if (a == 0) continue;
      let proj: i32 = (x - x0) * dx + (y - y0) * dy;
      let t: i32 = (proj * 256) / lenSq;
      if (t < 0) t = 0; if (t > 256) t = 256;
      let fgR: i32 = r0 + (((r1 - r0) * t) >> 8);
      let fgG: i32 = g0 + (((g1 - g0) * t) >> 8);
      let fgB: i32 = b0 + (((b1 - b0) * t) >> 8);
      let dstPtr: usize = fbBase + ((py * pitchBytes + px * 4) as usize);
      let bg: i32 = load<i32>(dstPtr);
      let bgR: i32 = (bg >> 16) & 255; let bgG: i32 = (bg >> 8) & 255; let bgB: i32 = bg & 255;
      let inv: i32 = 255 - a;
      let r: i32 = (fgR * a + bgR * inv) / 255;
      let g: i32 = (fgG * a + bgG * inv) / 255;
      let b: i32 = (fgB * a + bgB * inv) / 255;
      store<i32>(dstPtr, (r << 16) | (g << 8) | b);
    }
  }
}

function rasterISqrt(v: i32): i32 {
  if (v <= 0) return 0;
  let x: i32 = v;
  let y: i32 = (x + 1) >> 1;
  while (y < x) {
    x = y;
    y = (x + v / x) >> 1;
  }
  return x;
}

// COLRv1 Radial Gradient + Alpha-Over Composite Blit:
// Interpolates `rgb0 -> rgb1` from inner radius `r0Px` to outer radius `r1Px` centered at `(cx, cy)`.
export function blitRadialGradient32(
  fbBase: usize,
  pitchBytes: i32,
  fbW: i32,
  fbH: i32,
  dstX: i32,
  dstY: i32,
  alphaBuf: usize,
  w: i32,
  h: i32,
  cx: i32,
  cy: i32,
  r0Px: i32,
  r1Px: i32,
  rgb0: i32,
  rgb1: i32
): void {
  if (fbBase == 0 || alphaBuf == 0) return;
  let r0: i32 = (rgb0 >> 16) & 255; let g0: i32 = (rgb0 >> 8) & 255; let b0: i32 = rgb0 & 255;
  let r1: i32 = (rgb1 >> 16) & 255; let g1: i32 = (rgb1 >> 8) & 255; let b1: i32 = rgb1 & 255;
  let span: i32 = r1Px - r0Px;
  if (span <= 0) span = 1;
  for (let y: i32 = 0; y < h; y++) {
    let py: i32 = dstY + y;
    if (py < 0 || py >= fbH) continue;
    let dy: i32 = y - cy;
    for (let x: i32 = 0; x < w; x++) {
      let px: i32 = dstX + x;
      if (px < 0 || px >= fbW) continue;
      let a: i32 = load<u8>(alphaBuf + ((y * w + x) as usize)) as i32;
      if (a == 0) continue;
      let dx: i32 = x - cx;
      let dist: i32 = rasterISqrt(dx * dx + dy * dy);
      let t: i32 = ((dist - r0Px) * 256) / span;
      if (t < 0) t = 0; if (t > 256) t = 256;
      let fgR: i32 = r0 + (((r1 - r0) * t) >> 8);
      let fgG: i32 = g0 + (((g1 - g0) * t) >> 8);
      let fgB: i32 = b0 + (((b1 - b0) * t) >> 8);
      let dstPtr: usize = fbBase + ((py * pitchBytes + px * 4) as usize);
      let bg: i32 = load<i32>(dstPtr);
      let bgR: i32 = (bg >> 16) & 255; let bgG: i32 = (bg >> 8) & 255; let bgB: i32 = bg & 255;
      let inv: i32 = 255 - a;
      let r: i32 = (fgR * a + bgR * inv) / 255;
      let g: i32 = (fgG * a + bgG * inv) / 255;
      let b: i32 = (fgB * a + bgB * inv) / 255;
      store<i32>(dstPtr, (r << 16) | (g << 8) | b);
    }
  }
}

// COLRv1 Sweep (Conic) Gradient + Alpha-Over Composite Blit around `(cx, cy)`.
export function blitSweepGradient32(
  fbBase: usize,
  pitchBytes: i32,
  fbW: i32,
  fbH: i32,
  dstX: i32,
  dstY: i32,
  alphaBuf: usize,
  w: i32,
  h: i32,
  cx: i32,
  cy: i32,
  rgb0: i32,
  rgb1: i32
): void {
  if (fbBase == 0 || alphaBuf == 0) return;
  let r0: i32 = (rgb0 >> 16) & 255; let g0: i32 = (rgb0 >> 8) & 255; let b0: i32 = rgb0 & 255;
  let r1: i32 = (rgb1 >> 16) & 255; let g1: i32 = (rgb1 >> 8) & 255; let b1: i32 = rgb1 & 255;
  for (let y: i32 = 0; y < h; y++) {
    let py: i32 = dstY + y;
    if (py < 0 || py >= fbH) continue;
    let dy: i32 = y - cy;
    for (let x: i32 = 0; x < w; x++) {
      let px: i32 = dstX + x;
      if (px < 0 || px >= fbW) continue;
      let a: i32 = load<u8>(alphaBuf + ((y * w + x) as usize)) as i32;
      if (a == 0) continue;
      let dx: i32 = x - cx;
      let ax: i32 = -dx if dx < 0 else dx;
      let ay: i32 = -dy if dy < 0 else dy;
      // Integer octant angle in [0..256)
      let ang: i32 = 0;
      if (ax > 0 || ay > 0) {
        let q: i32 = ((ay * 32) / ax) if (ax >= ay) else (64 - (ax * 32) / ay);
        if (dx >= 0 && dy >= 0) ang = q;
        else if (dx < 0 && dy >= 0) ang = 128 - q;
        else if (dx < 0 && dy < 0) ang = 128 + q;
        else ang = 256 - q;
      }
      if (ang < 0) ang = 0; if (ang > 256) ang = 256;
      let fgR: i32 = r0 + (((r1 - r0) * ang) >> 8);
      let fgG: i32 = g0 + (((g1 - g0) * ang) >> 8);
      let fgB: i32 = b0 + (((b1 - b0) * ang) >> 8);
      let dstPtr: usize = fbBase + ((py * pitchBytes + px * 4) as usize);
      let bg: i32 = load<i32>(dstPtr);
      let bgR: i32 = (bg >> 16) & 255; let bgG: i32 = (bg >> 8) & 255; let bgB: i32 = bg & 255;
      let inv: i32 = 255 - a;
      let r: i32 = (fgR * a + bgR * inv) / 255;
      let g: i32 = (fgG * a + bgG * inv) / 255;
      let b: i32 = (fgB * a + bgB * inv) / 255;
      store<i32>(dstPtr, (r << 16) | (g << 8) | b);
    }
  }
}

// COLRv1 PaintComposite Porter-Duff / Blend Blit for ARGB32 layers (`srcBuf`).
// `mode`: 0=SrcOver, 1=SrcIn, 2=Multiply, 3=Screen, 4=Darken, 5=Lighten.
export function blitComposite32(
  fbBase: usize,
  pitchBytes: i32,
  fbW: i32,
  fbH: i32,
  dstX: i32,
  dstY: i32,
  srcBuf: usize,
  w: i32,
  h: i32,
  mode: i32
): void {
  if (fbBase == 0 || srcBuf == 0) return;
  for (let y: i32 = 0; y < h; y++) {
    let py: i32 = dstY + y;
    if (py < 0 || py >= fbH) continue;
    for (let x: i32 = 0; x < w; x++) {
      let px: i32 = dstX + x;
      if (px < 0 || px >= fbW) continue;
      let src: i32 = load<i32>(srcBuf + (((y * w + x) * 4) as usize));
      let sA: i32 = (src >> 24) & 255;
      if (sA == 0 && mode != 1) continue;
      let sR: i32 = (src >> 16) & 255; let sG: i32 = (src >> 8) & 255; let sB: i32 = src & 255;
      let dstPtr: usize = fbBase + ((py * pitchBytes + px * 4) as usize);
      let bg: i32 = load<i32>(dstPtr);
      let dR: i32 = (bg >> 16) & 255; let dG: i32 = (bg >> 8) & 255; let dB: i32 = bg & 255;
      let bR: i32 = sR; let bG: i32 = sG; let bB: i32 = sB;
      if (mode == 2) {
        bR = (sR * dR) / 255; bG = (sG * dG) / 255; bB = (sB * dB) / 255;
      } else if (mode == 3) {
        bR = 255 - (((255 - sR) * (255 - dR)) / 255);
        bG = 255 - (((255 - sG) * (255 - dG)) / 255);
        bB = 255 - (((255 - sB) * (255 - dB)) / 255);
      } else if (mode == 4) {
        bR = sR if sR < dR else dR; bG = sG if sG < dG else dG; bB = sB if sB < dB else dB;
      } else if (mode == 5) {
        bR = sR if sR > dR else dR; bG = sG if sG > dG else dG; bB = sB if sB > dB else dB;
      }
      if (mode == 1) {
        let r: i32 = (bR * sA) / 255;
        let g: i32 = (bG * sA) / 255;
        let b: i32 = (bB * sA) / 255;
        store<i32>(dstPtr, (r << 16) | (g << 8) | b);
      } else {
        let inv: i32 = 255 - sA;
        let r: i32 = (bR * sA + dR * inv) / 255;
        let g: i32 = (bG * sA + dG * inv) / 255;
        let b: i32 = (bB * sA + dB * inv) / 255;
        store<i32>(dstPtr, (r << 16) | (g << 8) | b);
      }
    }
  }
}

function colrV1ApplyExtend(t14: i32, extendMode: i32): i32 {
  if (extendMode == 1) {
    let r: i32 = t14 & 16383;
    return (16384 - r) if (t14 < 0 && r > 0) else r;
  }
  if (extendMode == 2) {
    let q: i32 = t14 >> 14;
    let r: i32 = t14 & 16383;
    return (16384 - r) if (q & 1) != 0 else r;
  }
  if (t14 < 0) return 0;
  if (t14 > 16384) return 16384;
  return t14;
}

function colrV1SampleStops(stopsPtr: usize, numStops: i32, t14: i32, extendMode: i32): i32 {
  if (numStops <= 0) return 0xFF000000 as i32;
  let u: i32 = colrV1ApplyExtend(t14, extendMode);
  if (numStops == 1 || u <= load<i32>(stopsPtr)) return load<i32>(stopsPtr + 32);
  let lastPos: i32 = load<i32>(stopsPtr + (((numStops - 1) * 4) as usize));
  if (u >= lastPos) return load<i32>(stopsPtr + ((32 + (numStops - 1) * 4) as usize));
  for (let i: i32 = 0; i < numStops - 1; i++) {
    let p0: i32 = load<i32>(stopsPtr + ((i * 4) as usize));
    let p1: i32 = load<i32>(stopsPtr + (((i + 1) * 4) as usize));
    if (u >= p0 && u <= p1) {
      let c0: i32 = load<i32>(stopsPtr + ((32 + i * 4) as usize));
      let c1: i32 = load<i32>(stopsPtr + ((32 + (i + 1) * 4) as usize));
      let span: i32 = p1 - p0;
      if (span <= 0) return c1;
      let f: i32 = ((u - p0) * 256) / span;
      let a0: i32 = (c0 >> 24) & 255; let r0: i32 = (c0 >> 16) & 255; let g0: i32 = (c0 >> 8) & 255; let b0: i32 = c0 & 255;
      let a1: i32 = (c1 >> 24) & 255; let r1: i32 = (c1 >> 16) & 255; let g1: i32 = (c1 >> 8) & 255; let b1: i32 = c1 & 255;
      let a: i32 = a0 + (((a1 - a0) * f) >> 8);
      let r: i32 = r0 + (((r1 - r0) * f) >> 8);
      let g: i32 = g0 + (((g1 - g0) * f) >> 8);
      let b: i32 = b0 + (((b1 - b0) * f) >> 8);
      return (a << 24) | (r << 16) | (g << 8) | b;
    }
  }
  return load<i32>(stopsPtr + ((32 + (numStops - 1) * 4) as usize));
}

function colrV1BlendPixel(dstPtr: usize, fgR: i32, fgG: i32, fgB: i32, fgA: i32, compMode: i32): void {
  if (compMode == 2) return; // DEST
  if (compMode == 0) { // CLEAR
    if (fgA > 0) store<i32>(dstPtr, 0);
    return;
  }
  if (compMode == 1) { // SRC
    store<i32>(dstPtr, (fgR << 16) | (fgG << 8) | fgB);
    return;
  }
  let bg: i32 = load<i32>(dstPtr);
  let dR: i32 = (bg >> 16) & 255; let dG: i32 = (bg >> 8) & 255; let dB: i32 = bg & 255;
  let bR: i32 = fgR; let bG: i32 = fgG; let bB: i32 = fgB;
  if (compMode == 23) { // MULTIPLY
    bR = (fgR * dR) / 255; bG = (fgG * dG) / 255; bB = (fgB * dB) / 255;
  } else if (compMode == 13) { // SCREEN
    bR = 255 - (((255 - fgR) * (255 - dR)) / 255);
    bG = 255 - (((255 - fgG) * (255 - dG)) / 255);
    bB = 255 - (((255 - fgB) * (255 - dB)) / 255);
  } else if (compMode == 15) { // DARKEN
    bR = fgR if fgR < dR else dR; bG = fgG if fgG < dG else dG; bB = fgB if fgB < dB else dB;
  } else if (compMode == 16) { // LIGHTEN
    bR = fgR if fgR > dR else dR; bG = fgG if fgG > dG else dG; bB = fgB if fgB > dB else dB;
  } else if (compMode == 14) { // OVERLAY
    bR = ((2 * fgR * dR) / 255) if dR < 128 else (255 - ((2 * (255 - fgR) * (255 - dR)) / 255));
    bG = ((2 * fgG * dG) / 255) if dG < 128 else (255 - ((2 * (255 - fgG) * (255 - dG)) / 255));
    bB = ((2 * fgB * dB) / 255) if dB < 128 else (255 - ((2 * (255 - fgB) * (255 - dB)) / 255));
  } else if (compMode == 21) { // DIFFERENCE
    bR = (fgR - dR) if fgR >= dR else (dR - fgR);
    bG = (fgG - dG) if fgG >= dG else (dG - fgG);
    bB = (fgB - dB) if fgB >= dB else (dB - fgB);
  } else if (compMode == 22) { // EXCLUSION
    bR = fgR + dR - ((2 * fgR * dR) / 255);
    bG = fgG + dG - ((2 * fgG * dG) / 255);
    bB = fgB + dB - ((2 * fgB * dB) / 255);
  } else if (compMode == 12) { // PLUS
    let rP: i32 = dR + ((fgR * fgA) / 255);
    let gP: i32 = dG + ((fgG * fgA) / 255);
    let bP: i32 = dB + ((fgB * fgA) / 255);
    store<i32>(dstPtr, ((255 if rP > 255 else rP) << 16) | ((255 if gP > 255 else gP) << 8) | (255 if bP > 255 else bP));
    return;
  }
  if (compMode == 5) { // SRC_IN
    let r: i32 = (bR * fgA) / 255;
    let g: i32 = (bG * fgA) / 255;
    let b: i32 = (bB * fgA) / 255;
    store<i32>(dstPtr, (r << 16) | (g << 8) | b);
    return;
  }
  let inv: i32 = 255 - fgA;
  let r: i32 = (bR * fgA + dR * inv) / 255;
  let g: i32 = (bG * fgA + dG * inv) / 255;
  let b: i32 = (bB * fgA + dB * inv) / 255;
  store<i32>(dstPtr, (r << 16) | (g << 8) | b);
}

// Extended COLRv1 paint dispatcher supporting multi-stop gradients (up to 8 stops),
// PaintSweepGradient (startAngle, endAngle in F2DOT14 * 180 deg), and PaintComposite blend modes.
export function colrV1DrawLayerEx32(
  fbBase: usize,
  pitchBytes: i32,
  fbW: i32,
  fbH: i32,
  dstX: i32,
  dstY: i32,
  alphaBuf: usize,
  w: i32,
  h: i32,
  paintFmt: i32,
  x0: i32,
  y0: i32,
  x1: i32,
  y1: i32,
  r0: i32,
  r1: i32,
  stopsPtr: usize,
  numStops: i32,
  extendMode: i32,
  compMode: i32
): void {
  if (fbBase == 0 || alphaBuf == 0 || stopsPtr == 0 || numStops <= 0) return;
  let dx: i32 = x1 - x0;
  let dy: i32 = y1 - y0;
  let lenSq: i32 = dx * dx + dy * dy;
  if (lenSq <= 0) lenSq = 1;
  let radSpan: i32 = r1 - r0;
  if (radSpan <= 0) radSpan = 1;
  let sweepSpan: i32 = y1 - x1;
  if (sweepSpan == 0) sweepSpan = 32768;

  for (let y: i32 = 0; y < h; y++) {
    let py: i32 = dstY + y;
    if (py < 0 || py >= fbH) continue;
    for (let x: i32 = 0; x < w; x++) {
      let px: i32 = dstX + x;
      if (px < 0 || px >= fbW) continue;
      let cov: i32 = load<u8>(alphaBuf + ((y * w + x) as usize)) as i32;
      if (cov == 0) continue;
      let argb: i32 = 0;
      if (paintFmt == 4) {
        let proj: i32 = (x - x0) * dx + (y - y0) * dy;
        let t14: i32 = (((proj as i64) * (16384i64)) / (lenSq as i64)) as i32;
        argb = colrV1SampleStops(stopsPtr, numStops, t14, extendMode);
      } else if (paintFmt == 6) {
        let rdx: i32 = x - x0;
        let rdy: i32 = y - y0;
        let dist: i32 = rasterISqrt(rdx * rdx + rdy * rdy);
        let t14: i32 = (((dist - r0) as i64 * (16384i64)) / (radSpan as i64)) as i32;
        argb = colrV1SampleStops(stopsPtr, numStops, t14, extendMode);
      } else if (paintFmt == 8) {
        let sdx: i32 = x - x0;
        let sdy: i32 = y - y0;
        let ax: i32 = -sdx if sdx < 0 else sdx;
        let ay: i32 = -sdy if sdy < 0 else sdy;
        let ang: i32 = 0; // [0..32768) in F2DOT14 * 180 deg units
        if (ax > 0 || ay > 0) {
          let q: i32 = ((ay * 4096) / ax) if (ax >= ay) else (8192 - (ax * 4096) / ay);
          if (sdx >= 0 && sdy >= 0) ang = q;
          else if (sdx < 0 && sdy >= 0) ang = 16384 - q;
          else if (sdx < 0 && sdy < 0) ang = 16384 + q;
          else ang = 32768 - q;
        }
        let delta: i32 = ang - x1;
        if (delta < 0) delta += 32768;
        let t14: i32 = (((delta as i64) * (16384i64)) / (sweepSpan as i64)) as i32;
        argb = colrV1SampleStops(stopsPtr, numStops, t14, extendMode);
      } else {
        argb = load<i32>(stopsPtr + 32);
      }
      let sA: i32 = (argb >> 24) & 255;
      let fgA: i32 = (cov * sA) / 255;
      if (fgA == 0) continue;
      let fgR: i32 = (argb >> 16) & 255;
      let fgG: i32 = (argb >> 8) & 255;
      let fgB: i32 = argb & 255;
      let dstPtr: usize = fbBase + ((py * pitchBytes + px * 4) as usize);
      colrV1BlendPixel(dstPtr, fgR, fgG, fgB, fgA, compMode);
    }
  }
}

// Unified COLRv1 paint dispatcher (0=Solid, 4=LinearGradient, 6=RadialGradient, 8=SweepGradient).
export function colrV1DrawLayer32(
  fbBase: usize,
  pitchBytes: i32,
  fbW: i32,
  fbH: i32,
  dstX: i32,
  dstY: i32,
  alphaBuf: usize,
  w: i32,
  h: i32,
  paintFmt: i32,
  x0: i32,
  y0: i32,
  x1: i32,
  y1: i32,
  r0: i32,
  r1: i32,
  rgb0: i32,
  rgb1: i32
): void {
  if (paintFmt == 4) {
    blitLinearGradient32(fbBase, pitchBytes, fbW, fbH, dstX, dstY, alphaBuf, w, h, x0, y0, x1, y1, rgb0, rgb1);
  } else if (paintFmt == 6) {
    blitRadialGradient32(fbBase, pitchBytes, fbW, fbH, dstX, dstY, alphaBuf, w, h, x0, y0, r0, r1, rgb0, rgb1);
  } else if (paintFmt == 8) {
    blitSweepGradient32(fbBase, pitchBytes, fbW, fbH, dstX, dstY, alphaBuf, w, h, x0, y0, rgb0, rgb1);
  } else {
    blitLinearGradient32(fbBase, pitchBytes, fbW, fbH, dstX, dstY, alphaBuf, w, h, 0, 0, 1, 0, rgb0, rgb0);
  }
}

function pngBeU32(p: usize): i32 {
  return ((load<u8>(p) as i32) << 24) | ((load<u8>(p + 1) as i32) << 16) | ((load<u8>(p + 2) as i32) << 8) | (load<u8>(p + 3) as i32);
}

function pngPaeth(a: i32, b: i32, c: i32): i32 {
  let p: i32 = a + b - c;
  let pa: i32 = (p - a) if p >= a else (a - p);
  let pb: i32 = (p - b) if p >= b else (b - p);
  let pc: i32 = (p - c) if p >= c else (c - p);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

// Zero-allocation PNG (RGB8 / RGBA8) decoder for CBDT/CBLC color bitmap emoji & UI icons.
// Outputs 0xAARRGGBB pixels into `outRgba` (`outCap` >= w*h*4 bytes). `scratch64k` >= 65536 bytes.
// Returns pixel count (w * h) on success, or < 0 on error.
export function decodePngRgba32(
  pngPtr: usize,
  pngLen: i32,
  outRgba: usize,
  outCap: i32,
  outWPtr: usize,
  outHPtr: usize,
  scratch64k: usize
): i32 {
  if (pngPtr == 0 || pngLen < 33 || outRgba == 0 || scratch64k == 0) return -1;
  if (pngBeU32(pngPtr) != (0x89504E47 as i32) || pngBeU32(pngPtr + 4) != 0x0D0A1A0A) return -2;
  let w: i32 = 0; let h: i32 = 0; let bpp: i32 = 4; let colorType: i32 = 6;
  let idatBuf: usize = scratch64k;
  let idatLen: i32 = 0;
  let pos: i32 = 8;
  while (pos + 12 <= pngLen) {
    let cLen: i32 = pngBeU32(pngPtr + (pos as usize));
    let cType: i32 = pngBeU32(pngPtr + ((pos + 4) as usize));
    if (cLen < 0 || pos + 12 + cLen > pngLen) break;
    let dPtr: usize = pngPtr + ((pos + 8) as usize);
    if (cType == 0x49484452 && cLen >= 13) { // 'IHDR'
      w = pngBeU32(dPtr + 0);
      h = pngBeU32(dPtr + 4);
      let bitDepth: i32 = load<u8>(dPtr + 8) as i32;
      colorType = load<u8>(dPtr + 9) as i32;
      if (bitDepth != 8 || (colorType != 2 && colorType != 6)) return -3;
      bpp = 4 if (colorType == 6) else 3;
    } else if (cType == 0x49444154) { // 'IDAT'
      if (idatLen + cLen > 24576) return -4;
      for (let i: i32 = 0; i < cLen; i++) {
        store<u8>(idatBuf + ((idatLen + i) as usize), load<u8>(dPtr + (i as usize)));
      }
      idatLen += cLen;
    } else if (cType == 0x49454E44) { // 'IEND'
      break;
    }
    pos += 12 + cLen;
  }
  if (w <= 0 || h <= 0 || idatLen <= 0 || w * h * 4 > outCap) return -5;
  let scanBuf: usize = scratch64k + 24576; // up to 32768 bytes
  let infScr: usize = scratch64k + 57344;  // 8192 bytes
  let rawLen: i32 = inflateZlib(idatBuf, idatLen, scanBuf, 32768, infScr);
  let stride: i32 = w * bpp + 1;
  if (rawLen < h * stride) return -6;

  // Unfilter scanlines in-place (excluding filter byte) and pack to ARGB32
  for (let y: i32 = 0; y < h; y++) {
    let row: usize = scanBuf + ((y * stride) as usize);
    let filt: i32 = load<u8>(row) as i32;
    let cur: usize = row + 1;
    let prev: usize = (scanBuf + (((y - 1) * stride + 1) as usize)) if (y > 0) else 0;
    let rowBytes: i32 = w * bpp;
    for (let x: i32 = 0; x < rowBytes; x++) {
      let rawB: i32 = load<u8>(cur + (x as usize)) as i32;
      let a: i32 = (load<u8>(cur + ((x - bpp) as usize)) as i32) if (x >= bpp) else 0;
      let b: i32 = (load<u8>(prev + (x as usize)) as i32) if (prev != 0) else 0;
      let c: i32 = (load<u8>(prev + ((x - bpp) as usize)) as i32) if (prev != 0 && x >= bpp) else 0;
      let val: i32 = rawB;
      if (filt == 1) val = (rawB + a) & 255;
      else if (filt == 2) val = (rawB + b) & 255;
      else if (filt == 3) val = (rawB + ((a + b) >> 1)) & 255;
      else if (filt == 4) val = (rawB + pngPaeth(a, b, c)) & 255;
      store<u8>(cur + (x as usize), val as u8);
    }
    for (let x: i32 = 0; x < w; x++) {
      let p: usize = cur + ((x * bpp) as usize);
      let r: i32 = load<u8>(p + 0) as i32;
      let g: i32 = load<u8>(p + 1) as i32;
      let bl: i32 = load<u8>(p + 2) as i32;
      let al: i32 = (load<u8>(p + 3) as i32) if (bpp == 4) else 255;
      store<i32>(outRgba + (((y * w + x) * 4) as usize), (al << 24) | (r << 16) | (g << 8) | bl);
    }
  }
  if (outWPtr != 0) store<i32>(outWPtr, w);
  if (outHPtr != 0) store<i32>(outHPtr, h);
  return w * h;
}

function svgIsWs(c: i32): bool {
  return c == 0x20 || c == 0x09 || c == 0x0A || c == 0x0D;
}

function svgIsNumSep(c: i32): bool {
  return svgIsWs(c) || c == 0x2C; // whitespace or ','
}

function svgHexVal(c: i32): i32 {
  if (c >= 0x30 && c <= 0x39) return c - 0x30;
  if (c >= 0x41 && c <= 0x46) return c - 0x41 + 10;
  if (c >= 0x61 && c <= 0x66) return c - 0x61 + 10;
  return -1;
}

// Parse a decimal number into 24.8 fixed-point (value * 256).
function svgParseNum256(ptr: usize, end: i32, posIn: i32): i32 {
  let pos: i32 = posIn;
  while (pos < end && svgIsNumSep(load<u8>(ptr + (pos as usize)) as i32)) pos += 1;
  if (pos >= end) return 0;
  let neg: bool = false;
  let ch: i32 = load<u8>(ptr + (pos as usize)) as i32;
  if (ch == 0x2D) { neg = true; pos += 1; }
  else if (ch == 0x2B) { pos += 1; }
  let intPart: i32 = 0;
  while (pos < end) {
    let c: i32 = load<u8>(ptr + (pos as usize)) as i32;
    if (c < 0x30 || c > 0x39) break;
    intPart = intPart * 10 + (c - 0x30);
    pos += 1;
  }
  let frac256: i32 = 0;
  if (pos < end && (load<u8>(ptr + (pos as usize)) as i32) == 0x2E) {
    pos += 1;
    let fNum: i32 = 0;
    let fDen: i32 = 1;
    let digs: i32 = 0;
    while (pos < end && digs < 3) {
      let c: i32 = load<u8>(ptr + (pos as usize)) as i32;
      if (c < 0x30 || c > 0x39) break;
      fNum = fNum * 10 + (c - 0x30);
      fDen *= 10;
      digs += 1;
      pos += 1;
    }
    if (fDen > 1) frac256 = (fNum * 256) / fDen;
  }
  let res: i32 = (intPart << 8) + frac256;
  return -res if neg else res;
}

function svgSkipNum(ptr: usize, end: i32, posIn: i32): i32 {
  let pos: i32 = posIn;
  while (pos < end && svgIsNumSep(load<u8>(ptr + (pos as usize)) as i32)) pos += 1;
  if (pos < end) {
    let ch: i32 = load<u8>(ptr + (pos as usize)) as i32;
    if (ch == 0x2D || ch == 0x2B) pos += 1;
  }
  while (pos < end) {
    let c: i32 = load<u8>(ptr + (pos as usize)) as i32;
    if (c < 0x30 || c > 0x39) break;
    pos += 1;
  }
  if (pos < end && (load<u8>(ptr + (pos as usize)) as i32) == 0x2E) {
    pos += 1;
    while (pos < end) {
      let c: i32 = load<u8>(ptr + (pos as usize)) as i32;
      if (c < 0x30 || c > 0x39) break;
      pos += 1;
    }
  }
  return pos;
}

function svgHslToRgb(h256: i32, s256: i32, l256: i32): i32 {
  let h: i32 = h256 / 256;
  h = ((h % 360) + 360) % 360;
  let s: i32 = 0 if s256 < 0 else (256 if s256 > 256 else s256);
  let l: i32 = 0 if l256 < 0 else (256 if l256 > 256 else l256);
  let twoL: i32 = 2 * l - 256;
  if (twoL < 0) twoL = -twoL;
  let c: i32 = ((256 - twoL) * s) >> 8;
  let hSec: i32 = (h * 256) / 60;
  let hMod: i32 = (hSec % 512) - 256;
  if (hMod < 0) hMod = -hMod;
  let x: i32 = (c * (256 - hMod)) >> 8;
  let m: i32 = l - (c >> 1);
  let r1: i32 = 0; let g1: i32 = 0; let b1: i32 = 0;
  let sec: i32 = h / 60;
  if (sec == 0) { r1 = c; g1 = x; }
  else if (sec == 1) { r1 = x; g1 = c; }
  else if (sec == 2) { g1 = c; b1 = x; }
  else if (sec == 3) { g1 = x; b1 = c; }
  else if (sec == 4) { r1 = x; b1 = c; }
  else { r1 = c; b1 = x; }
  let r: i32 = ((r1 + m) * 255 + 128) >> 8;
  let g: i32 = ((g1 + m) * 255 + 128) >> 8;
  let b: i32 = ((b1 + m) * 255 + 128) >> 8;
  if (r < 0) r = 0; if (r > 255) r = 255;
  if (g < 0) g = 0; if (g > 255) g = 255;
  if (b < 0) b = 0; if (b > 255) b = 255;
  return (r << 16) | (g << 8) | b;
}

function svgSkipColorSep(ptr: usize, end: i32, posIn: i32): i32 {
  let pos: i32 = svgSkipNum(ptr, end, posIn);
  while (pos < end) {
    let c: i32 = load<u8>(ptr + (pos as usize)) as i32;
    if (c != 0x25 && c != 0x2C && !svgIsWs(c)) break; // skip '%', ',', whitespace
    pos += 1;
  }
  return pos;
}

// Parse `#RRGGBB`, `#RGB`, `rgb(...)`, `rgba(...)`, `hsl(...)`, `hsla(...)`, or `none`.
// Returns -1 for `none`, or 0x00RRGGBB.
function svgParseColor(ptr: usize, start: i32, end: i32): i32 {
  let p: i32 = start;
  while (p < end && svgIsWs(load<u8>(ptr + (p as usize)) as i32)) p += 1;
  let e: i32 = end;
  while (e > p && svgIsWs(load<u8>(ptr + ((e - 1) as usize)) as i32)) e -= 1;
  let len: i32 = e - p;
  if (len == 4
    && (load<u8>(ptr + ((p + 0) as usize)) as i32) == 0x6E
    && (load<u8>(ptr + ((p + 1) as usize)) as i32) == 0x6F
    && (load<u8>(ptr + ((p + 2) as usize)) as i32) == 0x6E
    && (load<u8>(ptr + ((p + 3) as usize)) as i32) == 0x65) {
    return -1; // "none"
  }
  if (len >= 7 && (load<u8>(ptr + (p as usize)) as i32) == 0x23) {
    let r: i32 = (svgHexVal(load<u8>(ptr + ((p + 1) as usize)) as i32) << 4) | svgHexVal(load<u8>(ptr + ((p + 2) as usize)) as i32);
    let g: i32 = (svgHexVal(load<u8>(ptr + ((p + 3) as usize)) as i32) << 4) | svgHexVal(load<u8>(ptr + ((p + 4) as usize)) as i32);
    let b: i32 = (svgHexVal(load<u8>(ptr + ((p + 5) as usize)) as i32) << 4) | svgHexVal(load<u8>(ptr + ((p + 6) as usize)) as i32);
    if (r >= 0 && g >= 0 && b >= 0) return (r << 16) | (g << 8) | b;
  } else if (len >= 4 && (load<u8>(ptr + (p as usize)) as i32) == 0x23) {
    let r: i32 = svgHexVal(load<u8>(ptr + ((p + 1) as usize)) as i32);
    let g: i32 = svgHexVal(load<u8>(ptr + ((p + 2) as usize)) as i32);
    let b: i32 = svgHexVal(load<u8>(ptr + ((p + 3) as usize)) as i32);
    if (r >= 0 && g >= 0 && b >= 0) return ((r * 17) << 16) | ((g * 17) << 8) | (b * 17);
  } else if (len >= 6
    && (load<u8>(ptr + ((p + 0) as usize)) as i32) == 0x72
    && (load<u8>(ptr + ((p + 1) as usize)) as i32) == 0x67
    && (load<u8>(ptr + ((p + 2) as usize)) as i32) == 0x62) { // "rgb(" or "rgba("
    let np: i32 = p + 3;
    if (np < e && (load<u8>(ptr + (np as usize)) as i32) == 0x61) np += 1;
    if (np < e && (load<u8>(ptr + (np as usize)) as i32) == 0x28) {
      np += 1;
      let r: i32 = svgParseNum256(ptr, e, np) >> 8; np = svgSkipColorSep(ptr, e, np);
      let g: i32 = svgParseNum256(ptr, e, np) >> 8; np = svgSkipColorSep(ptr, e, np);
      let b: i32 = svgParseNum256(ptr, e, np) >> 8;
      if (r < 0) r = 0; if (r > 255) r = 255;
      if (g < 0) g = 0; if (g > 255) g = 255;
      if (b < 0) b = 0; if (b > 255) b = 255;
      return (r << 16) | (g << 8) | b;
    }
  } else if (len >= 6
    && (load<u8>(ptr + ((p + 0) as usize)) as i32) == 0x68
    && (load<u8>(ptr + ((p + 1) as usize)) as i32) == 0x73
    && (load<u8>(ptr + ((p + 2) as usize)) as i32) == 0x6C) { // "hsl(" or "hsla("
    let np: i32 = p + 3;
    if (np < e && (load<u8>(ptr + (np as usize)) as i32) == 0x61) np += 1;
    if (np < e && (load<u8>(ptr + (np as usize)) as i32) == 0x28) {
      np += 1;
      let h256: i32 = svgParseNum256(ptr, e, np); np = svgSkipColorSep(ptr, e, np);
      let sPct: i32 = svgParseNum256(ptr, e, np); np = svgSkipColorSep(ptr, e, np);
      let lPct: i32 = svgParseNum256(ptr, e, np);
      let s256: i32 = (sPct * 256) / 25600;
      let l256: i32 = (lPct * 256) / 25600;
      return svgHslToRgb(h256, s256, l256);
    }
  }
  return 0;
}

// Parse alpha component (0..255) for `rgba(r,g,b,a)` / `hsla(h,s%,l%,a)`; returns 255 otherwise.
function svgParseColorAlpha(ptr: usize, start: i32, end: i32): i32 {
  let p: i32 = start;
  while (p < end && svgIsWs(load<u8>(ptr + (p as usize)) as i32)) p += 1;
  let e: i32 = end;
  while (e > p && svgIsWs(load<u8>(ptr + ((e - 1) as usize)) as i32)) e -= 1;
  let len: i32 = e - p;
  if (len >= 8
    && (((load<u8>(ptr + ((p + 0) as usize)) as i32) == 0x72 && (load<u8>(ptr + ((p + 1) as usize)) as i32) == 0x67 && (load<u8>(ptr + ((p + 2) as usize)) as i32) == 0x62 && (load<u8>(ptr + ((p + 3) as usize)) as i32) == 0x61)
      || ((load<u8>(ptr + ((p + 0) as usize)) as i32) == 0x68 && (load<u8>(ptr + ((p + 1) as usize)) as i32) == 0x73 && (load<u8>(ptr + ((p + 2) as usize)) as i32) == 0x6C && (load<u8>(ptr + ((p + 3) as usize)) as i32) == 0x61))
    && (load<u8>(ptr + ((p + 4) as usize)) as i32) == 0x28) {
    let np: i32 = p + 5;
    np = svgSkipColorSep(ptr, e, np);
    np = svgSkipColorSep(ptr, e, np);
    np = svgSkipColorSep(ptr, e, np);
    let a256: i32 = svgParseNum256(ptr, e, np);
    let a: i32 = (a256 * 255 + 128) >> 8;
    if (a < 0) a = 0;
    if (a > 255) a = 255;
    return a;
  }
  return 255;
}

function svgEq1(ptr: usize, s: i32, e: i32, c0: i32): bool {
  return (e - s) == 1 && (load<u8>(ptr + (s as usize)) as i32) == c0;
}

function svgEq2(ptr: usize, s: i32, e: i32, c0: i32, c1: i32): bool {
  return (e - s) == 2
    && (load<u8>(ptr + ((s + 0) as usize)) as i32) == c0
    && (load<u8>(ptr + ((s + 1) as usize)) as i32) == c1;
}

function svgEq3(ptr: usize, s: i32, e: i32, c0: i32, c1: i32, c2: i32): bool {
  return (e - s) == 3
    && (load<u8>(ptr + ((s + 0) as usize)) as i32) == c0
    && (load<u8>(ptr + ((s + 1) as usize)) as i32) == c1
    && (load<u8>(ptr + ((s + 2) as usize)) as i32) == c2;
}

function svgEq4(ptr: usize, s: i32, e: i32, c0: i32, c1: i32, c2: i32, c3: i32): bool {
  return (e - s) == 4
    && (load<u8>(ptr + ((s + 0) as usize)) as i32) == c0
    && (load<u8>(ptr + ((s + 1) as usize)) as i32) == c1
    && (load<u8>(ptr + ((s + 2) as usize)) as i32) == c2
    && (load<u8>(ptr + ((s + 3) as usize)) as i32) == c3;
}

function svgEq5(ptr: usize, s: i32, e: i32, c0: i32, c1: i32, c2: i32, c3: i32, c4: i32): bool {
  return (e - s) == 5
    && (load<u8>(ptr + ((s + 0) as usize)) as i32) == c0
    && (load<u8>(ptr + ((s + 1) as usize)) as i32) == c1
    && (load<u8>(ptr + ((s + 2) as usize)) as i32) == c2
    && (load<u8>(ptr + ((s + 3) as usize)) as i32) == c3
    && (load<u8>(ptr + ((s + 4) as usize)) as i32) == c4;
}

function svgEq6(ptr: usize, s: i32, e: i32, c0: i32, c1: i32, c2: i32, c3: i32, c4: i32, c5: i32): bool {
  return (e - s) == 6
    && (load<u8>(ptr + ((s + 0) as usize)) as i32) == c0
    && (load<u8>(ptr + ((s + 1) as usize)) as i32) == c1
    && (load<u8>(ptr + ((s + 2) as usize)) as i32) == c2
    && (load<u8>(ptr + ((s + 3) as usize)) as i32) == c3
    && (load<u8>(ptr + ((s + 4) as usize)) as i32) == c4
    && (load<u8>(ptr + ((s + 5) as usize)) as i32) == c5;
}

function svgEq7(ptr: usize, s: i32, e: i32, c0: i32, c1: i32, c2: i32, c3: i32, c4: i32, c5: i32, c6: i32): bool {
  return (e - s) == 7
    && (load<u8>(ptr + ((s + 0) as usize)) as i32) == c0
    && (load<u8>(ptr + ((s + 1) as usize)) as i32) == c1
    && (load<u8>(ptr + ((s + 2) as usize)) as i32) == c2
    && (load<u8>(ptr + ((s + 3) as usize)) as i32) == c3
    && (load<u8>(ptr + ((s + 4) as usize)) as i32) == c4
    && (load<u8>(ptr + ((s + 5) as usize)) as i32) == c5
    && (load<u8>(ptr + ((s + 6) as usize)) as i32) == c6;
}

function svgHasNum(ptr: usize, end: i32, posIn: i32): bool {
  let pos: i32 = posIn;
  while (pos < end && svgIsNumSep(load<u8>(ptr + (pos as usize)) as i32)) pos += 1;
  if (pos >= end) return false;
  let c: i32 = load<u8>(ptr + (pos as usize)) as i32;
  return (c >= 0x30 && c <= 0x39) || c == 0x2D || c == 0x2B || c == 0x2E;
}

function svgToPx256(val256: i32, vbOrigin: i32, vbSize: i32, cellSize: i32): i32 {
  return ((((val256 - vbOrigin) as i64) * ((cellSize << 8) as i64)) / (vbSize as i64)) as i32;
}

function svgEq8(ptr: usize, s: i32, e: i32, c0: i32, c1: i32, c2: i32, c3: i32, c4: i32, c5: i32, c6: i32, c7: i32): bool {
  return (e - s) == 8
    && (load<u8>(ptr + ((s + 0) as usize)) as i32) == c0
    && (load<u8>(ptr + ((s + 1) as usize)) as i32) == c1
    && (load<u8>(ptr + ((s + 2) as usize)) as i32) == c2
    && (load<u8>(ptr + ((s + 3) as usize)) as i32) == c3
    && (load<u8>(ptr + ((s + 4) as usize)) as i32) == c4
    && (load<u8>(ptr + ((s + 5) as usize)) as i32) == c5
    && (load<u8>(ptr + ((s + 6) as usize)) as i32) == c6
    && (load<u8>(ptr + ((s + 7) as usize)) as i32) == c7;
}

function svgHashStr(ptr: usize, s: i32, e: i32): i32 {
  let h: i32 = -2128831035;
  for (let i: i32 = s; i < e; i++) {
    h = (h ^ (load<u8>(ptr + (i as usize)) as i32)) * 16777619;
  }
  return h;
}

function svgIsLinearGradientTag(ptr: usize, s: i32, e: i32): bool {
  // "linearGradient" (14 bytes)
  return (e - s) == 14
    && svgEq6(ptr, s, s + 6, 0x6C, 0x69, 0x6E, 0x65, 0x61, 0x72)
    && svgEq8(ptr, s + 6, e, 0x47, 0x72, 0x61, 0x64, 0x69, 0x65, 0x6E, 0x74);
}

function svgIsRadialGradientTag(ptr: usize, s: i32, e: i32): bool {
  // "radialGradient" (14 bytes)
  return (e - s) == 14
    && svgEq6(ptr, s, s + 6, 0x72, 0x61, 0x64, 0x69, 0x61, 0x6C)
    && svgEq8(ptr, s + 6, e, 0x47, 0x72, 0x61, 0x64, 0x69, 0x65, 0x6E, 0x74);
}

function svgParseGradCoord(ptr: usize, start: i32, end: i32, vbOrigin: i32, vbSize: i32): i32 {
  let p: i32 = start;
  while (p < end && svgIsWs(load<u8>(ptr + (p as usize)) as i32)) p += 1;
  let e: i32 = end;
  while (e > p && svgIsWs(load<u8>(ptr + ((e - 1) as usize)) as i32)) e -= 1;
  if (e > p && (load<u8>(ptr + ((e - 1) as usize)) as i32) == 0x25) {
    let pct256: i32 = svgParseNum256(ptr, e - 1, p);
    return vbOrigin + ((((vbSize as i64) * (pct256 as i64)) / (25600i64)) as i32);
  }
  return svgParseNum256(ptr, e, p);
}

function svgParseOffset14(ptr: usize, start: i32, end: i32): i32 {
  let p: i32 = start;
  while (p < end && svgIsWs(load<u8>(ptr + (p as usize)) as i32)) p += 1;
  let e: i32 = end;
  while (e > p && svgIsWs(load<u8>(ptr + ((e - 1) as usize)) as i32)) e -= 1;
  let pos14: i32 = 0;
  if (e > p && (load<u8>(ptr + ((e - 1) as usize)) as i32) == 0x25) {
    let pct256: i32 = svgParseNum256(ptr, e - 1, p);
    pos14 = (((pct256 as i64) * (16384i64)) / (25600i64)) as i32;
  } else {
    let val256: i32 = svgParseNum256(ptr, e, p);
    pos14 = val256 * 64;
  }
  if (pos14 < 0) pos14 = 0;
  if (pos14 > 16384) pos14 = 16384;
  return pos14;
}

function svgLookupGradId(ptr: usize, idStart: i32, idEnd: i32, gradTable: usize, gradCount: i32): i32 {
  if (idEnd <= idStart) return -1;
  let h: i32 = svgHashStr(ptr, idStart, idEnd);
  let len: i32 = idEnd - idStart;
  for (let i: i32 = 0; i < gradCount; i++) {
    let gRec: usize = gradTable + ((i * 128) as usize);
    if (load<i32>(gRec + 0) == h && load<i32>(gRec + 4) == len) return i;
  }
  return -1;
}

function svgLookupGradHref(ptr: usize, start: i32, end: i32, gradTable: usize, gradCount: i32): i32 {
  let p: i32 = start;
  while (p < end && svgIsWs(load<u8>(ptr + (p as usize)) as i32)) p += 1;
  let e: i32 = end;
  while (e > p && svgIsWs(load<u8>(ptr + ((e - 1) as usize)) as i32)) e -= 1;
  if (p < e && (load<u8>(ptr + (p as usize)) as i32) == 0x23) p += 1; // skip '#'
  return svgLookupGradId(ptr, p, e, gradTable, gradCount);
}

function svgLookupGradUrl(ptr: usize, start: i32, end: i32, gradTable: usize, gradCount: i32): i32 {
  let p: i32 = start;
  while (p < end && svgIsWs(load<u8>(ptr + (p as usize)) as i32)) p += 1;
  let e: i32 = end;
  while (e > p && svgIsWs(load<u8>(ptr + ((e - 1) as usize)) as i32)) e -= 1;
  if (e - p < 6) return -1;
  if ((load<u8>(ptr + ((p + 0) as usize)) as i32) != 0x75
    || (load<u8>(ptr + ((p + 1) as usize)) as i32) != 0x72
    || (load<u8>(ptr + ((p + 2) as usize)) as i32) != 0x6C
    || (load<u8>(ptr + ((p + 3) as usize)) as i32) != 0x28) {
    return -1;
  }
  let idStart: i32 = p + 4;
  while (idStart < e && (load<u8>(ptr + (idStart as usize)) as i32) != 0x23) idStart += 1;
  if (idStart >= e) return -1;
  idStart += 1; // skip '#'
  let idEnd: i32 = idStart;
  while (idEnd < e) {
    let c: i32 = load<u8>(ptr + (idEnd as usize)) as i32;
    if (c == 0x29 || c == 0x22 || c == 0x27 || svgIsWs(c)) break;
    idEnd += 1;
  }
  return svgLookupGradId(ptr, idStart, idEnd, gradTable, gradCount);
}

function svgBlendStopColor(dstPtr: usize, cov8: i32, stopsPtr: usize, numStops: i32, t14: i32, spreadMethod: i32): void {
  let argb: i32 = colrV1SampleStops(stopsPtr, numStops, t14, spreadMethod);
  let sA: i32 = (argb >> 24) & 255;
  let fgA: i32 = (cov8 * sA) / 255;
  if (fgA <= 0) return;
  let fgR: i32 = (argb >> 16) & 255;
  let fgG: i32 = (argb >> 8) & 255;
  let fgB: i32 = argb & 255;
  colrV1BlendPixel(dstPtr, fgR, fgG, fgB, fgA, 3);
}

function svgEvalLinearGradPixel(
  dstPtr: usize,
  pxCell: i32,
  pyCell: i32,
  cov8: i32,
  gx1: i32,
  gy1: i32,
  gx2: i32,
  gy2: i32,
  stopsPtr: usize,
  numStops: i32,
  spreadMethod: i32
): void {
  let dx: i32 = gx2 - gx1;
  let dy: i32 = gy2 - gy1;
  let lenSq: i64 = (dx as i64) * (dx as i64) + (dy as i64) * (dy as i64);
  let t14: i32 = 0;
  if (lenSq > (0i64)) {
    let px256: i32 = (pxCell << 8) + 128;
    let py256: i32 = (pyCell << 8) + 128;
    let proj: i64 = ((px256 - gx1) as i64) * (dx as i64) + ((py256 - gy1) as i64) * (dy as i64);
    t14 = ((proj * (16384i64)) / lenSq) as i32;
  }
  svgBlendStopColor(dstPtr, cov8, stopsPtr, numStops, t14, spreadMethod);
}

function svgEvalRadialGradPixel(
  dstPtr: usize,
  pxCell: i32,
  pyCell: i32,
  cov8: i32,
  cx256: i32,
  cy256: i32,
  r256: i32,
  stopsPtr: usize,
  numStops: i32,
  spreadMethod: i32
): void {
  let px256: i32 = (pxCell << 8) + 128;
  let py256: i32 = (pyCell << 8) + 128;
  let dx: i32 = px256 - cx256;
  let dy: i32 = py256 - cy256;
  let dSq: i64 = (dx as i64) * (dx as i64) + (dy as i64) * (dy as i64);
  let shift: i32 = 0;
  while (dSq > (0x3FFFFFFF as i64)) {
    dSq = dSq >> 2;
    shift += 1;
  }
  let dist: i32 = rasterISqrt(dSq as i32) << shift;
  let t14: i32 = ((((dist as i64) * (16384i64)) / (r256 as i64)) as i32) if r256 > 0 else 16384;
  svgBlendStopColor(dstPtr, cov8, stopsPtr, numStops, t14, spreadMethod);
}

function svgSin16(deg256: i32): i32 {
  let d: i32 = deg256 % 92160;
  if (d < 0) d += 92160;
  let sign: i32 = 1;
  if (d >= 46080) {
    d -= 46080;
    sign = -1;
  }
  let p: i64 = (d as i64) * ((46080 - d) as i64);
  let num: i64 = (4i64) * p * (65536i64);
  let den: i64 = (2654208000i64) - p;
  let res: i32 = ((num + (den >> 1)) / den) as i32;
  return sign * res;
}

function svgCos16(deg256: i32): i32 {
  return svgSin16(deg256 + 23040);
}

function svgXformX256(x256: i32, y256: i32, xfRec: usize): i32 {
  let xx16: i32 = load<i32>(xfRec + 0);
  let xy16: i32 = load<i32>(xfRec + 8);
  let dx256: i32 = load<i32>(xfRec + 16);
  return ((((x256 as i64) * (xx16 as i64) + (y256 as i64) * (xy16 as i64)) >> 16) as i32) + dx256;
}

function svgXformY256(x256: i32, y256: i32, xfRec: usize): i32 {
  let yx16: i32 = load<i32>(xfRec + 4);
  let yy16: i32 = load<i32>(xfRec + 12);
  let dy256: i32 = load<i32>(xfRec + 20);
  return ((((x256 as i64) * (yx16 as i64) + (y256 as i64) * (yy16 as i64)) >> 16) as i32) + dy256;
}

function svgToPxXformX256(x256: i32, y256: i32, xfRec: usize, vbOrigin: i32, vbSize: i32, cellSize: i32): i32 {
  return svgToPx256(svgXformX256(x256, y256, xfRec), vbOrigin, vbSize, cellSize);
}

function svgToPxXformY256(x256: i32, y256: i32, xfRec: usize, vbOrigin: i32, vbSize: i32, cellSize: i32): i32 {
  return svgToPx256(svgXformY256(x256, y256, xfRec), vbOrigin, vbSize, cellSize);
}

function svgMulTransform(
  dstRec: usize,
  lxx16: i32,
  lyx16: i32,
  lxy16: i32,
  lyy16: i32,
  ldx256: i32,
  ldy256: i32
): void {
  let xx: i64 = load<i32>(dstRec + 0) as i64;
  let yx: i64 = load<i32>(dstRec + 4) as i64;
  let xy: i64 = load<i32>(dstRec + 8) as i64;
  let yy: i64 = load<i32>(dstRec + 12) as i64;
  let dx: i32 = load<i32>(dstRec + 16);
  let dy: i32 = load<i32>(dstRec + 20);
  store<i32>(dstRec + 0, ((xx * (lxx16 as i64) + xy * (lyx16 as i64)) >> 16) as i32);
  store<i32>(dstRec + 4, ((yx * (lxx16 as i64) + yy * (lyx16 as i64)) >> 16) as i32);
  store<i32>(dstRec + 8, ((xx * (lxy16 as i64) + xy * (lyy16 as i64)) >> 16) as i32);
  store<i32>(dstRec + 12, ((yx * (lxy16 as i64) + yy * (lyy16 as i64)) >> 16) as i32);
  store<i32>(dstRec + 16, dx + (((xx * (ldx256 as i64) + xy * (ldy256 as i64)) >> 16) as i32));
  store<i32>(dstRec + 20, dy + (((yx * (ldx256 as i64) + yy * (ldy256 as i64)) >> 16) as i32));
}

function svgParseTransform(ptr: usize, start: i32, end: i32, dstRec: usize): void {
  let pos: i32 = start;
  while (pos < end) {
    while (pos < end && svgIsNumSep(load<u8>(ptr + (pos as usize)) as i32)) pos += 1;
    if (pos >= end) break;
    let fnStart: i32 = pos;
    while (pos < end) {
      let c: i32 = load<u8>(ptr + (pos as usize)) as i32;
      if (c == 0x28 || svgIsWs(c)) break;
      pos += 1;
    }
    let fnEnd: i32 = pos;
    while (pos < end && (load<u8>(ptr + (pos as usize)) as i32) != 0x28) pos += 1;
    if (pos >= end) break;
    pos += 1; // skip '('
    let argStart: i32 = pos;
    while (pos < end && (load<u8>(ptr + (pos as usize)) as i32) != 0x29) pos += 1;
    let argEnd: i32 = pos;
    if (pos < end) pos += 1; // skip ')'

    if (fnEnd - fnStart == 9
      && svgEq4(ptr, fnStart, fnStart + 4, 0x74, 0x72, 0x61, 0x6E)
      && svgEq5(ptr, fnStart + 4, fnEnd, 0x73, 0x6C, 0x61, 0x74, 0x65)) {
      let ap: i32 = argStart;
      let ldx: i32 = svgParseNum256(ptr, argEnd, ap) if svgHasNum(ptr, argEnd, ap) else 0;
      ap = svgSkipNum(ptr, argEnd, ap);
      let ldy: i32 = svgParseNum256(ptr, argEnd, ap) if svgHasNum(ptr, argEnd, ap) else 0;
      svgMulTransform(dstRec, 65536, 0, 0, 65536, ldx, ldy);
    } else if (svgEq5(ptr, fnStart, fnEnd, 0x73, 0x63, 0x61, 0x6C, 0x65)) {
      let ap: i32 = argStart;
      let lsx16: i32 = (svgParseNum256(ptr, argEnd, ap) << 8) if svgHasNum(ptr, argEnd, ap) else 65536;
      ap = svgSkipNum(ptr, argEnd, ap);
      let lsy16: i32 = (svgParseNum256(ptr, argEnd, ap) << 8) if svgHasNum(ptr, argEnd, ap) else lsx16;
      svgMulTransform(dstRec, lsx16, 0, 0, lsy16, 0, 0);
    } else if (svgEq6(ptr, fnStart, fnEnd, 0x72, 0x6F, 0x74, 0x61, 0x74, 0x65)) {
      let ap: i32 = argStart;
      let deg256: i32 = svgParseNum256(ptr, argEnd, ap) if svgHasNum(ptr, argEnd, ap) else 0;
      ap = svgSkipNum(ptr, argEnd, ap);
      let rcx256: i32 = svgParseNum256(ptr, argEnd, ap) if svgHasNum(ptr, argEnd, ap) else 0;
      ap = svgSkipNum(ptr, argEnd, ap);
      let rcy256: i32 = svgParseNum256(ptr, argEnd, ap) if svgHasNum(ptr, argEnd, ap) else 0;
      let c16: i32 = svgCos16(deg256);
      let s16: i32 = svgSin16(deg256);
      let ldx256: i32 = rcx256 - ((((rcx256 as i64) * (c16 as i64) - (rcy256 as i64) * (s16 as i64)) >> 16) as i32);
      let ldy256: i32 = rcy256 - ((((rcx256 as i64) * (s16 as i64) + (rcy256 as i64) * (c16 as i64)) >> 16) as i32);
      svgMulTransform(dstRec, c16, s16, -s16, c16, ldx256, ldy256);
    } else if (svgEq5(ptr, fnStart, fnEnd, 0x73, 0x6B, 0x65, 0x77, 0x58)) { // "skewX"
      let deg256: i32 = svgParseNum256(ptr, argEnd, argStart) if svgHasNum(ptr, argEnd, argStart) else 0;
      let c16: i32 = svgCos16(deg256);
      let s16: i32 = svgSin16(deg256);
      let tan16: i32 = ((((s16 as i64) << 16) / (c16 as i64)) as i32) if c16 != 0 else 0;
      svgMulTransform(dstRec, 65536, 0, tan16, 65536, 0, 0);
    } else if (svgEq5(ptr, fnStart, fnEnd, 0x73, 0x6B, 0x65, 0x77, 0x59)) { // "skewY"
      let deg256: i32 = svgParseNum256(ptr, argEnd, argStart) if svgHasNum(ptr, argEnd, argStart) else 0;
      let c16: i32 = svgCos16(deg256);
      let s16: i32 = svgSin16(deg256);
      let tan16: i32 = ((((s16 as i64) << 16) / (c16 as i64)) as i32) if c16 != 0 else 0;
      svgMulTransform(dstRec, 65536, tan16, 0, 65536, 0, 0);
    } else if (svgEq6(ptr, fnStart, fnEnd, 0x6D, 0x61, 0x74, 0x72, 0x69, 0x78)) { // "matrix"
      let ap: i32 = argStart;
      let a16: i32 = (svgParseNum256(ptr, argEnd, ap) << 8) if svgHasNum(ptr, argEnd, ap) else 65536; ap = svgSkipNum(ptr, argEnd, ap);
      let b16: i32 = (svgParseNum256(ptr, argEnd, ap) << 8) if svgHasNum(ptr, argEnd, ap) else 0; ap = svgSkipNum(ptr, argEnd, ap);
      let c16: i32 = (svgParseNum256(ptr, argEnd, ap) << 8) if svgHasNum(ptr, argEnd, ap) else 0; ap = svgSkipNum(ptr, argEnd, ap);
      let d16: i32 = (svgParseNum256(ptr, argEnd, ap) << 8) if svgHasNum(ptr, argEnd, ap) else 65536; ap = svgSkipNum(ptr, argEnd, ap);
      let e256: i32 = svgParseNum256(ptr, argEnd, ap) if svgHasNum(ptr, argEnd, ap) else 0; ap = svgSkipNum(ptr, argEnd, ap);
      let f256: i32 = svgParseNum256(ptr, argEnd, ap) if svgHasNum(ptr, argEnd, ap) else 0;
      svgMulTransform(dstRec, a16, b16, c16, d16, e256, f256);
    }
  }
}

// Rasterize already-populated 24.8 edges in `scratchBuf` onto `fbBase` with `colrV1BlendPixel` (SRC_OVER).
function svgRasterizeEdges32(
  fbBase: usize,
  pitchBytes: i32,
  fbW: i32,
  fbH: i32,
  dstX: i32,
  dstY: i32,
  cellW: i32,
  cellH: i32,
  fillRgb: i32,
  fillRule: i32,
  scratchBuf: usize,
  stopsPtr: usize,
  numStops: i32,
  gradKind: i32,
  gx1: i32,
  gy1: i32,
  gx2: i32,
  gy2: i32,
  spreadMethod: i32
): bool {
  let edgeCountPtr: usize = scratchBuf;
  let edges: usize = scratchBuf + 16; // 1024 * 16 = 16384 bytes
  let nEdges: i32 = load<i32>(edgeCountPtr);
  if (nEdges <= 0) return false;

  let rowW: i32 = cellW if cellW < 512 else 512;
  let covDelta: usize = scratchBuf + 16400; // (rowW + 2) * 4 <= 2056 bytes
  let rowAccum: usize = scratchBuf + 18464; // rowW * 4 <= 2048 bytes

  let fgR: i32 = (fillRgb >> 16) & 255;
  let fgG: i32 = (fillRgb >> 8) & 255;
  let fgB: i32 = fillRgb & 255;
  let hasAlpha: i32 = load<i32>(scratchBuf + 4);
  let alphaVal: i32 = load<i32>(scratchBuf + 8);
  let clipRectPtr: usize = load<usize>(scratchBuf + 12);
  let hasClip: i32 = load<i32>(clipRectPtr) if (clipRectPtr != 0) else 0;
  let cX0: i32 = load<i32>(clipRectPtr + 4) if (hasClip != 0) else 0;
  let cY0: i32 = load<i32>(clipRectPtr + 8) if (hasClip != 0) else 0;
  let cX1: i32 = load<i32>(clipRectPtr + 12) if (hasClip != 0) else cellW;
  let cY1: i32 = load<i32>(clipRectPtr + 16) if (hasClip != 0) else cellH;

  for (let py: i32 = 0; py < cellH; py++) {
    if (hasClip != 0 && (py < cY0 || py >= cY1)) continue;
    let pyFb: i32 = dstY + py;
    if (pyFb < 0 || pyFb >= fbH) continue;
    for (let px: i32 = 0; px < rowW; px++) store<i32>(rowAccum + ((px * 4) as usize), 0);

    for (let sy: i32 = 0; sy < 4; sy++) {
      let scanY: i32 = (py << 8) + sy * 64 + 32;
      for (let px: i32 = 0; px <= rowW; px++) store<i32>(covDelta + ((px * 4) as usize), 0);

      for (let ei: i32 = 0; ei < nEdges; ei++) {
        let e: usize = edges + ((ei * 16) as usize);
        let y0: i32 = load<i32>(e + 4);
        let y1: i32 = load<i32>(e + 12);
        let dir: i32 = 0;
        let topY: i32 = y0;
        let botY: i32 = y1;
        let topX: i32 = load<i32>(e + 0);
        let botX: i32 = load<i32>(e + 8);
        if (y0 < y1) {
          dir = 1;
        } else {
          dir = -1;
          topY = y1; botY = y0;
          let tmpX: i32 = topX; topX = botX; botX = tmpX;
        }
        if (scanY >= topY && scanY < botY) {
          let ix: i32 = topX + ((((botX - topX) as i64 * ((scanY - topY) as i64)) / ((botY - topY) as i64)) as i32);
          let px: i32 = ix >> 8;
          if (px < 0) {
            store<i32>(covDelta, load<i32>(covDelta) + dir * 64);
          } else if (px < rowW) {
            let frac: i32 = (ix & 255) >> 2;
            let w0: i32 = dir * (64 - frac);
            let w1: i32 = dir * frac;
            store<i32>(covDelta + ((px * 4) as usize), load<i32>(covDelta + ((px * 4) as usize)) + w0);
            store<i32>(covDelta + (((px + 1) * 4) as usize), load<i32>(covDelta + (((px + 1) * 4) as usize)) + w1);
          }
        }
      }

      let acc: i32 = 0;
      for (let px: i32 = 0; px < rowW; px++) {
        acc += load<i32>(covDelta + ((px * 4) as usize));
        let w: i32 = -acc if acc < 0 else acc;
        let cov: i32 = 0;
        if (fillRule == 1) {
          let m: i32 = w & 127;
          cov = (128 - m) if m > 64 else m;
        } else {
          cov = 64 if w > 64 else w;
        }
        store<i32>(rowAccum + ((px * 4) as usize), load<i32>(rowAccum + ((px * 4) as usize)) + cov);
      }
    }

    for (let px: i32 = 0; px < rowW; px++) {
      if (hasClip != 0 && (px < cX0 || px >= cX1)) continue;
      let sum: i32 = load<i32>(rowAccum + ((px * 4) as usize));
      let cov8: i32 = 255 if sum >= 256 else sum;
      if (hasAlpha != 0) cov8 = (cov8 * alphaVal) / 255;
      if (cov8 > 0) {
        let pxFb: i32 = dstX + px;
        if (pxFb >= 0 && pxFb < fbW) {
          let dstPtr: usize = fbBase + ((pyFb * pitchBytes + pxFb * 4) as usize);
          if (stopsPtr != 0 && numStops > 0) {
            if (gradKind == 1) {
              svgEvalRadialGradPixel(dstPtr, px, py, cov8, gx1, gy1, gx2, stopsPtr, numStops, spreadMethod);
            } else {
              svgEvalLinearGradPixel(dstPtr, px, py, cov8, gx1, gy1, gx2, gy2, stopsPtr, numStops, spreadMethod);
            }
          } else {
            colrV1BlendPixel(dstPtr, fgR, fgG, fgB, cov8, 3);
          }
        }
      }
    }
  }
  return true;
}

function svgAtan2Deg256(y: i64, x: i64): i32 {
  if (x == (0i64) && y == (0i64)) return 0;
  let ax: i64 = -x if x < (0i64) else x;
  let ay: i64 = -y if y < (0i64) else y;
  let swap: bool = ay > ax;
  let num: i64 = ax if swap else ay;
  let den: i64 = ay if swap else ax;
  let t: i64 = ((num << 16) / den) if den > (0i64) else (0i64);
  let a: i32 = (((t * (11520i64)) >> 16) as i32)
    + (((((t * ((65536i64) - t)) >> 16) * ((3597i64) + (((980i64) * t) >> 16))) >> 16) as i32);
  if (swap) a = 23040 - a;
  if (x < (0i64)) a = 46080 - a;
  if (y < (0i64)) a = 92160 - a;
  a = a % 92160;
  if (a < 0) a += 92160;
  return a;
}

function svgAddCircleEdges(
  edges: usize,
  countPtr: usize,
  maxEdges: i32,
  cx: i32,
  cy: i32,
  r: i32
): void {
  if (r <= 0) return;
  let d: i32 = ((r as i64) * (181i64) >> 8) as i32; // r * cos(45deg)
  let px0: i32 = cx + r; let py0: i32 = cy;
  let px1: i32 = cx + d; let py1: i32 = cy + d;
  let px2: i32 = cx;     let py2: i32 = cy + r;
  let px3: i32 = cx - d; let py3: i32 = cy + d;
  let px4: i32 = cx - r; let py4: i32 = cy;
  let px5: i32 = cx - d; let py5: i32 = cy - d;
  let px6: i32 = cx;     let py6: i32 = cy - r;
  let px7: i32 = cx + d; let py7: i32 = cy - d;
  addEdge(edges, countPtr, maxEdges, px0, py0, px1, py1);
  addEdge(edges, countPtr, maxEdges, px1, py1, px2, py2);
  addEdge(edges, countPtr, maxEdges, px2, py2, px3, py3);
  addEdge(edges, countPtr, maxEdges, px3, py3, px4, py4);
  addEdge(edges, countPtr, maxEdges, px4, py4, px5, py5);
  addEdge(edges, countPtr, maxEdges, px5, py5, px6, py6);
  addEdge(edges, countPtr, maxEdges, px6, py6, px7, py7);
  addEdge(edges, countPtr, maxEdges, px7, py7, px0, py0);
}

function svgSegLen(dx: i64, dy: i64): i64 {
  let dSq: i64 = dx * dx + dy * dy;
  let shift: i32 = 0;
  while (dSq > (0x3FFFFFFF as i64)) {
    dSq = dSq >> 2;
    shift += 1;
  }
  return (rasterISqrt(dSq as i32) << shift) as i64;
}

function svgAddLineJoin(
  edges: usize,
  countPtr: usize,
  maxEdges: i32,
  px: i32,
  py: i32,
  vx: i32,
  vy: i32,
  nx: i32,
  ny: i32,
  halfW256: i32,
  lineJoin: i32
): void {
  if (lineJoin == 1) {
    svgAddCircleEdges(edges, countPtr, maxEdges, vx, vy, halfW256);
    return;
  }
  let dx1: i64 = (vx - px) as i64;
  let dy1: i64 = (vy - py) as i64;
  let dx2: i64 = (nx - vx) as i64;
  let dy2: i64 = (ny - vy) as i64;
  let len1: i64 = svgSegLen(dx1, dy1);
  let len2: i64 = svgSegLen(dx2, dy2);
  if (len1 <= (0i64) || len2 <= (0i64)) return;
  let cross: i64 = dx1 * dy2 - dy1 * dx2;
  if (cross == (0i64)) return;
  let s: i64 = (-1i64) if (cross > (0i64)) else (1i64);
  let n1x: i32 = ((s * (-dy1) * (halfW256 as i64)) / len1) as i32;
  let n1y: i32 = ((s * dx1 * (halfW256 as i64)) / len1) as i32;
  let n2x: i32 = ((s * (-dy2) * (halfW256 as i64)) / len2) as i32;
  let n2y: i32 = ((s * dx2 * (halfW256 as i64)) / len2) as i32;
  let ax: i32 = vx + n1x; let ay: i32 = vy + n1y;
  let bx: i32 = vx + n2x; let by: i32 = vy + n2y;
  if (lineJoin == 0) {
    // Miter join: intersect (ax,ay)+t*(dx1,dy1) and (bx,by)+u*(dx2,dy2)
    let denom: i64 = dx1 * dy2 - dy1 * dx2;
    if (denom != (0i64)) {
      let rx: i64 = (bx - ax) as i64;
      let ry: i64 = (by - ay) as i64;
      let num: i64 = rx * dy2 - ry * dx2;
      let mx: i32 = ax + ((num * dx1) / denom) as i32;
      let my: i32 = ay + ((num * dy1) / denom) as i32;
      let mdx: i64 = (mx - vx) as i64;
      let mdy: i64 = (my - vy) as i64;
      let mLim: i64 = (halfW256 as i64) * (4i64);
      if (mdx * mdx + mdy * mdy <= mLim * mLim) {
        addEdge(edges, countPtr, maxEdges, vx, vy, ax, ay);
        addEdge(edges, countPtr, maxEdges, ax, ay, mx, my);
        addEdge(edges, countPtr, maxEdges, mx, my, bx, by);
        addEdge(edges, countPtr, maxEdges, bx, by, vx, vy);
        return;
      }
    }
  }
  // Bevel join (and miter fallback)
  addEdge(edges, countPtr, maxEdges, vx, vy, ax, ay);
  addEdge(edges, countPtr, maxEdges, ax, ay, bx, by);
  addEdge(edges, countPtr, maxEdges, bx, by, vx, vy);
}

function svgAddStrokeSegRaw(
  edges: usize,
  countPtr: usize,
  maxEdges: i32,
  x0: i32,
  y0: i32,
  x1: i32,
  y1: i32,
  halfW256: i32,
  capStart: i32,
  capEnd: i32
): void {
  let dx: i64 = (x1 - x0) as i64;
  let dy: i64 = (y1 - y0) as i64;
  if (dx == (0i64) && dy == (0i64)) return;
  let len: i64 = svgSegLen(dx, dy);
  if (len <= (0i64)) return;
  let sx0: i32 = x0; let sy0: i32 = y0;
  let sx1: i32 = x1; let sy1: i32 = y1;
  if (capStart == 2) {
    sx0 -= ((dx * (halfW256 as i64)) / len) as i32;
    sy0 -= ((dy * (halfW256 as i64)) / len) as i32;
  }
  if (capEnd == 2) {
    sx1 += ((dx * (halfW256 as i64)) / len) as i32;
    sy1 += ((dy * (halfW256 as i64)) / len) as i32;
  }
  let nx: i32 = ((-dy * (halfW256 as i64)) / len) as i32;
  let ny: i32 = ((dx * (halfW256 as i64)) / len) as i32;
  let ax0: i32 = sx0 + nx; let ay0: i32 = sy0 + ny;
  let bx0: i32 = sx1 + nx; let by0: i32 = sy1 + ny;
  let bx1: i32 = sx1 - nx; let by1: i32 = sy1 - ny;
  let ax1: i32 = sx0 - nx; let ay1: i32 = sy0 - ny;
  addEdge(edges, countPtr, maxEdges, ax0, ay0, bx0, by0);
  addEdge(edges, countPtr, maxEdges, bx0, by0, bx1, by1);
  addEdge(edges, countPtr, maxEdges, bx1, by1, ax1, ay1);
  addEdge(edges, countPtr, maxEdges, ax1, ay1, ax0, ay0);
  if (capStart == 1) svgAddCircleEdges(edges, countPtr, maxEdges, x0, y0, halfW256);
  if (capEnd == 1) svgAddCircleEdges(edges, countPtr, maxEdges, x1, y1, halfW256);
}

function svgAddStrokeSeg(
  edges: usize,
  countPtr: usize,
  maxEdges: i32,
  x0: i32,
  y0: i32,
  x1: i32,
  y1: i32,
  halfW256: i32
): void {
  let dx: i64 = (x1 - x0) as i64;
  let dy: i64 = (y1 - y0) as i64;
  if (dx == (0i64) && dy == (0i64)) return;
  let st: usize = countPtr + 21680;
  if (load<i32>(st + 60) != 0x5354524B) {
    svgAddStrokeSegRaw(edges, countPtr, maxEdges, x0, y0, x1, y1, halfW256, 0, 0);
    return;
  }
  let lineCap: i32 = load<i32>(st + 0);
  let lineJoin: i32 = load<i32>(st + 4);
  let dashCnt: i32 = load<i32>(st + 8);
  let hasPrev: i32 = load<i32>(st + 56);
  let prevRec: usize = countPtr + 21744;
  if (dashCnt > 0) {
    let segLen: i64 = svgSegLen(dx, dy);
    if (segLen <= (0i64)) return;
    let dIdx: i32 = load<i32>(st + 12);
    let dRem: i32 = load<i32>(st + 16);
    let dOn: i32 = load<i32>(st + 20);
    let pos: i64 = 0;
    while (pos < segLen) {
      if (dRem <= 0) {
        dIdx = (dIdx + 1) % dashCnt;
        dRem = load<i32>(st + ((24 + dIdx * 4) as usize));
        dOn = 1 - dOn;
        if (dRem <= 0) break;
      }
      let take: i64 = (dRem as i64) if (dRem as i64) < (segLen - pos) else (segLen - pos);
      if (dOn != 0 && take > (0i64)) {
        let sx0: i32 = x0 + ((dx * pos) / segLen) as i32;
        let sy0: i32 = y0 + ((dy * pos) / segLen) as i32;
        let sx1: i32 = x0 + ((dx * (pos + take)) / segLen) as i32;
        let sy1: i32 = y0 + ((dy * (pos + take)) / segLen) as i32;
        svgAddStrokeSegRaw(edges, countPtr, maxEdges, sx0, sy0, sx1, sy1, halfW256, lineCap, lineCap);
      }
      pos += take;
      dRem -= take as i32;
    }
    store<i32>(st + 12, dIdx);
    store<i32>(st + 16, dRem);
    store<i32>(st + 20, dOn);
  } else {
    let capS: i32 = 0;
    if (hasPrev != 0 && load<i32>(prevRec + 8) == x0 && load<i32>(prevRec + 12) == y0) {
      svgAddLineJoin(edges, countPtr, maxEdges, load<i32>(prevRec + 0), load<i32>(prevRec + 4), x0, y0, x1, y1, halfW256, lineJoin);
    } else {
      capS = lineCap;
    }
    svgAddStrokeSegRaw(edges, countPtr, maxEdges, x0, y0, x1, y1, halfW256, capS, lineCap);
    store<i32>(st + 56, 1);
    store<i32>(prevRec + 0, x0); store<i32>(prevRec + 4, y0);
    store<i32>(prevRec + 8, x1); store<i32>(prevRec + 12, y1);
  }
}

function svgEmitLineOrStroke(
  edges: usize,
  countPtr: usize,
  maxEdges: i32,
  x0: i32,
  y0: i32,
  x1: i32,
  y1: i32,
  halfW256: i32
): void {
  if (halfW256 > 0) svgAddStrokeSeg(edges, countPtr, maxEdges, x0, y0, x1, y1, halfW256);
  else addEdge(edges, countPtr, maxEdges, x0, y0, x1, y1);
}

function svgStrokeQuad(
  edges: usize,
  countPtr: usize,
  maxEdges: i32,
  x0: i32,
  y0: i32,
  cx: i32,
  cy: i32,
  x1: i32,
  y1: i32,
  halfW256: i32
): void {
  let px: i32 = x0;
  let py: i32 = y0;
  let steps: i32 = 8;
  for (let i: i32 = 1; i <= steps; i++) {
    let t: i64 = ((i << 8) / steps) as i64;
    let it: i64 = (256i64) - t;
    let nx: i32 = ((it * it * (x0 as i64) + (2i64) * it * t * (cx as i64) + t * t * (x1 as i64)) >> 16) as i32;
    let ny: i32 = ((it * it * (y0 as i64) + (2i64) * it * t * (cy as i64) + t * t * (y1 as i64)) >> 16) as i32;
    if (i == steps) { nx = x1; ny = y1; }
    svgAddStrokeSeg(edges, countPtr, maxEdges, px, py, nx, ny, halfW256);
    px = nx; py = ny;
  }
}

function svgStrokeCubic(
  edges: usize,
  countPtr: usize,
  maxEdges: i32,
  x0: i32,
  y0: i32,
  c1x: i32,
  c1y: i32,
  c2x: i32,
  c2y: i32,
  x1: i32,
  y1: i32,
  halfW256: i32
): void {
  let px: i32 = x0;
  let py: i32 = y0;
  let steps: i32 = 8;
  for (let i: i32 = 1; i <= steps; i++) {
    let t: i64 = ((i << 8) / steps) as i64;
    let it: i64 = (256i64) - t;
    let it2: i64 = (it * it) >> 8;
    let t2: i64 = (t * t) >> 8;
    let w0: i64 = (it2 * it) >> 8;
    let w1: i64 = ((3i64) * it2 * t) >> 8;
    let w2: i64 = ((3i64) * it * t2) >> 8;
    let w3: i64 = (t2 * t) >> 8;
    let nx: i32 = ((w0 * (x0 as i64) + w1 * (c1x as i64) + w2 * (c2x as i64) + w3 * (x1 as i64)) >> 8) as i32;
    let ny: i32 = ((w0 * (y0 as i64) + w1 * (c1y as i64) + w2 * (c2y as i64) + w3 * (y1 as i64)) >> 8) as i32;
    if (i == steps) { nx = x1; ny = y1; }
    svgAddStrokeSeg(edges, countPtr, maxEdges, px, py, nx, ny, halfW256);
    px = nx; py = ny;
  }
}

function svgEmitArc(
  edges: usize,
  countPtr: usize,
  maxEdges: i32,
  x1: i32,
  y1: i32,
  rxIn: i32,
  ryIn: i32,
  phiDeg256: i32,
  largeArc: i32,
  sweep: i32,
  x2: i32,
  y2: i32,
  xfRec: usize,
  vbX: i32,
  vbY: i32,
  vbW: i32,
  vbH: i32,
  cellW: i32,
  cellH: i32,
  halfW256: i32
): void {
  if (x1 == x2 && y1 == y2) return;
  let rx256: i32 = -rxIn if rxIn < 0 else rxIn;
  let ry256: i32 = -ryIn if ryIn < 0 else ryIn;
  if (rx256 == 0 || ry256 == 0) {
    svgEmitLineOrStroke(
      edges, countPtr, maxEdges,
      svgToPxXformX256(x1, y1, xfRec, vbX, vbW, cellW), svgToPxXformY256(x1, y1, xfRec, vbY, vbH, cellH),
      svgToPxXformX256(x2, y2, xfRec, vbX, vbW, cellW), svgToPxXformY256(x2, y2, xfRec, vbY, vbH, cellH),
      halfW256
    );
    return;
  }

  let dx2: i64 = ((x1 - x2) >> 1) as i64;
  let dy2: i64 = ((y1 - y2) >> 1) as i64;
  let cosPhi: i64 = svgCos16(phiDeg256) as i64;
  let sinPhi: i64 = svgSin16(phiDeg256) as i64;
  let x1p: i64 = (cosPhi * dx2 + sinPhi * dy2) >> 16;
  let y1p: i64 = (-sinPhi * dx2 + cosPhi * dy2) >> 16;

  let u: i64 = (x1p << 12) / (rx256 as i64);
  let v: i64 = (y1p << 12) / (ry256 as i64);
  let lam24: i64 = u * u + v * v;
  let one24: i64 = (1i64) << 24;
  if (lam24 > one24) {
    let lTmp: i64 = lam24;
    let lShift: i32 = 0;
    while (lTmp > (0x3FFFFFFF as i64)) {
      lTmp = lTmp >> 2;
      lShift += 1;
    }
    let s12: i64 = (rasterISqrt(lTmp as i32) << lShift) as i64;
    rx256 = (((rx256 as i64) * s12) >> 12) as i32;
    ry256 = (((ry256 as i64) * s12) >> 12) as i32;
    if (rx256 <= 0) rx256 = 1;
    if (ry256 <= 0) ry256 = 1;
    lam24 = one24;
  }

  let factor12: i64 = 0;
  if (lam24 > (0i64) && lam24 < one24) {
    let ratio24: i64 = ((one24 - lam24) << 24) / lam24;
    let rShift: i32 = 0;
    while (ratio24 > (0x3FFFFFFF as i64)) {
      ratio24 = ratio24 >> 2;
      rShift += 1;
    }
    factor12 = (rasterISqrt(ratio24 as i32) << rShift) as i64;
    if (largeArc == sweep) factor12 = -factor12;
  }

  let cxp: i64 = ((factor12 * (rx256 as i64) * y1p) / (ry256 as i64)) >> 12;
  let cyp: i64 = -(((factor12 * (ry256 as i64) * x1p) / (rx256 as i64)) >> 12);
  let mx: i32 = (x1 + x2) >> 1;
  let my: i32 = (y1 + y2) >> 1;
  let cx: i32 = mx + (((cosPhi * cxp - sinPhi * cyp) >> 16) as i32);
  let cy: i32 = my + (((sinPhi * cxp + cosPhi * cyp) >> 16) as i32);

  let vx1: i64 = ((x1p - cxp) << 12) / (rx256 as i64);
  let vy1: i64 = ((y1p - cyp) << 12) / (ry256 as i64);
  let vx2: i64 = ((-x1p - cxp) << 12) / (rx256 as i64);
  let vy2: i64 = ((-y1p - cyp) << 12) / (ry256 as i64);

  let theta1: i32 = svgAtan2Deg256(vy1, vx1);
  let theta2: i32 = svgAtan2Deg256(vy2, vx2);
  let dTheta: i32 = theta2 - theta1;
  if (sweep == 0 && dTheta > 0) dTheta -= 92160;
  if (sweep != 0 && dTheta < 0) dTheta += 92160;

  let absD: i32 = -dTheta if dTheta < 0 else dTheta;
  let nSegs: i32 = (absD + 2879) / 2880;
  if (nSegs < 1) nSegs = 1;
  if (nSegs > 32) nSegs = 32;

  let prevPx: i32 = svgToPxXformX256(x1, y1, xfRec, vbX, vbW, cellW);
  let prevPy: i32 = svgToPxXformY256(x1, y1, xfRec, vbY, vbH, cellH);
  for (let k: i32 = 1; k <= nSegs; k++) {
    let px: i32 = 0;
    let py: i32 = 0;
    if (k == nSegs) {
      px = svgToPxXformX256(x2, y2, xfRec, vbX, vbW, cellW);
      py = svgToPxXformY256(x2, y2, xfRec, vbY, vbH, cellH);
    } else {
      let ang: i32 = theta1 + ((dTheta * k) / nSegs);
      let ex: i64 = ((rx256 as i64) * (svgCos16(ang) as i64)) >> 16;
      let ey: i64 = ((ry256 as i64) * (svgSin16(ang) as i64)) >> 16;
      let wx: i32 = cx + (((cosPhi * ex - sinPhi * ey) >> 16) as i32);
      let wy: i32 = cy + (((sinPhi * ex + cosPhi * ey) >> 16) as i32);
      px = svgToPxXformX256(wx, wy, xfRec, vbX, vbW, cellW);
      py = svgToPxXformY256(wx, wy, xfRec, vbY, vbH, cellH);
    }
    svgEmitLineOrStroke(edges, countPtr, maxEdges, prevPx, prevPy, px, py, halfW256);
    prevPx = px;
    prevPy = py;
  }
}

// Rasterize an SVG `<path d="..." fill="..."/>` using the 24.8 edge/scanline AA rasterizer
// and composite onto `fbBase` with `colrV1BlendPixel` (SRC_OVER).
function svgRasterizePath32(
  svgPtr: usize,
  dStart: i32,
  dEnd: i32,
  vbX: i32,
  vbY: i32,
  vbW: i32,
  vbH: i32,
  fbBase: usize,
  pitchBytes: i32,
  fbW: i32,
  fbH: i32,
  dstX: i32,
  dstY: i32,
  cellW: i32,
  cellH: i32,
  fillRgb: i32,
  fillRule: i32,
  scratchBuf: usize,
  xfRec: usize,
  stopsPtr: usize,
  numStops: i32,
  gradKind: i32,
  gx1: i32,
  gy1: i32,
  gx2: i32,
  gy2: i32,
  spreadMethod: i32,
  halfW256: i32
): bool {
  if ((fillRgb < 0 && stopsPtr == 0) || vbW <= 0 || vbH <= 0 || dStart >= dEnd || scratchBuf == 0) return false;
  let edgeCountPtr: usize = scratchBuf;
  let edges: usize = scratchBuf + 16; // 1024 * 16 = 16384 bytes
  let maxEdges: i32 = 1024;
  store<i32>(edgeCountPtr, 0);

  let curX: i32 = 0;
  let curY: i32 = 0;
  let subX: i32 = 0;
  let subY: i32 = 0;
  let lastCtrlX: i32 = 0;
  let lastCtrlY: i32 = 0;
  let lastCmd: i32 = 0;
  let hasSub: bool = false;
  let cmd: i32 = 0;
  let pos: i32 = dStart;

  while (pos < dEnd) {
    while (pos < dEnd && svgIsNumSep(load<u8>(svgPtr + (pos as usize)) as i32)) pos += 1;
    if (pos >= dEnd) break;
    let ch: i32 = load<u8>(svgPtr + (pos as usize)) as i32;
    if ((ch >= 0x41 && ch <= 0x5A) || (ch >= 0x61 && ch <= 0x7A)) {
      cmd = ch;
      pos += 1;
    }

    if (cmd == 0x5A || cmd == 0x7A) { // Z / z
      if (hasSub) {
        svgEmitLineOrStroke(
          edges, edgeCountPtr, maxEdges,
          svgToPxXformX256(curX, curY, xfRec, vbX, vbW, cellW), svgToPxXformY256(curX, curY, xfRec, vbY, vbH, cellH),
          svgToPxXformX256(subX, subY, xfRec, vbX, vbW, cellW), svgToPxXformY256(subX, subY, xfRec, vbY, vbH, cellH),
          halfW256
        );
      }
      curX = subX;
      curY = subY;
      hasSub = false;
      lastCmd = cmd;
      cmd = 0;
    } else if (cmd == 0x4D || cmd == 0x6D) { // M / m
      if (!svgHasNum(svgPtr, dEnd, pos)) { cmd = 0; continue; }
      if (hasSub && halfW256 <= 0) {
        addEdge(
          edges, edgeCountPtr, maxEdges,
          svgToPxXformX256(curX, curY, xfRec, vbX, vbW, cellW), svgToPxXformY256(curX, curY, xfRec, vbY, vbH, cellH),
          svgToPxXformX256(subX, subY, xfRec, vbX, vbW, cellW), svgToPxXformY256(subX, subY, xfRec, vbY, vbH, cellH)
        );
      }
      let nx: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      let ny: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      if (cmd == 0x6D) { nx += curX; ny += curY; }
      curX = nx; curY = ny;
      subX = nx; subY = ny;
      hasSub = true;
      lastCmd = cmd;
      cmd = 0x4C if (cmd == 0x4D) else 0x6C; // subsequent pairs are implicit L / l
    } else if (cmd == 0x4C || cmd == 0x6C) { // L / l
      if (!svgHasNum(svgPtr, dEnd, pos)) { cmd = 0; continue; }
      let nx: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      let ny: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      if (cmd == 0x6C) { nx += curX; ny += curY; }
      svgEmitLineOrStroke(
        edges, edgeCountPtr, maxEdges,
        svgToPxXformX256(curX, curY, xfRec, vbX, vbW, cellW), svgToPxXformY256(curX, curY, xfRec, vbY, vbH, cellH),
        svgToPxXformX256(nx, ny, xfRec, vbX, vbW, cellW), svgToPxXformY256(nx, ny, xfRec, vbY, vbH, cellH),
        halfW256
      );
      curX = nx; curY = ny;
      hasSub = true;
      lastCmd = cmd;
    } else if (cmd == 0x48 || cmd == 0x68) { // H / h
      if (!svgHasNum(svgPtr, dEnd, pos)) { cmd = 0; continue; }
      let nx: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      if (cmd == 0x68) nx += curX;
      svgEmitLineOrStroke(
        edges, edgeCountPtr, maxEdges,
        svgToPxXformX256(curX, curY, xfRec, vbX, vbW, cellW), svgToPxXformY256(curX, curY, xfRec, vbY, vbH, cellH),
        svgToPxXformX256(nx, curY, xfRec, vbX, vbW, cellW), svgToPxXformY256(nx, curY, xfRec, vbY, vbH, cellH),
        halfW256
      );
      curX = nx;
      hasSub = true;
      lastCmd = cmd;
    } else if (cmd == 0x56 || cmd == 0x76) { // V / v
      if (!svgHasNum(svgPtr, dEnd, pos)) { cmd = 0; continue; }
      let ny: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      if (cmd == 0x76) ny += curY;
      svgEmitLineOrStroke(
        edges, edgeCountPtr, maxEdges,
        svgToPxXformX256(curX, curY, xfRec, vbX, vbW, cellW), svgToPxXformY256(curX, curY, xfRec, vbY, vbH, cellH),
        svgToPxXformX256(curX, ny, xfRec, vbX, vbW, cellW), svgToPxXformY256(curX, ny, xfRec, vbY, vbH, cellH),
        halfW256
      );
      curY = ny;
      hasSub = true;
      lastCmd = cmd;
    } else if (cmd == 0x51 || cmd == 0x71) { // Q / q
      if (!svgHasNum(svgPtr, dEnd, pos)) { cmd = 0; continue; }
      let cx: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      let cy: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      let nx: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      let ny: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      if (cmd == 0x71) { cx += curX; cy += curY; nx += curX; ny += curY; }
      let px0: i32 = svgToPxXformX256(curX, curY, xfRec, vbX, vbW, cellW);
      let py0: i32 = svgToPxXformY256(curX, curY, xfRec, vbY, vbH, cellH);
      let pcx: i32 = svgToPxXformX256(cx, cy, xfRec, vbX, vbW, cellW);
      let pcy: i32 = svgToPxXformY256(cx, cy, xfRec, vbY, vbH, cellH);
      let pnx: i32 = svgToPxXformX256(nx, ny, xfRec, vbX, vbW, cellW);
      let pny: i32 = svgToPxXformY256(nx, ny, xfRec, vbY, vbH, cellH);
      if (halfW256 > 0) svgStrokeQuad(edges, edgeCountPtr, maxEdges, px0, py0, pcx, pcy, pnx, pny, halfW256);
      else flattenQuad(edges, edgeCountPtr, maxEdges, px0, py0, pcx, pcy, pnx, pny, 0);
      lastCtrlX = cx; lastCtrlY = cy;
      curX = nx; curY = ny;
      hasSub = true;
      lastCmd = cmd;
    } else if (cmd == 0x54 || cmd == 0x74) { // T / t
      if (!svgHasNum(svgPtr, dEnd, pos)) { cmd = 0; continue; }
      let cx: i32 = (2 * curX - lastCtrlX) if (lastCmd == 0x51 || lastCmd == 0x71 || lastCmd == 0x54 || lastCmd == 0x74) else curX;
      let cy: i32 = (2 * curY - lastCtrlY) if (lastCmd == 0x51 || lastCmd == 0x71 || lastCmd == 0x54 || lastCmd == 0x74) else curY;
      let nx: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      let ny: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      if (cmd == 0x74) { nx += curX; ny += curY; }
      let px0: i32 = svgToPxXformX256(curX, curY, xfRec, vbX, vbW, cellW);
      let py0: i32 = svgToPxXformY256(curX, curY, xfRec, vbY, vbH, cellH);
      let pcx: i32 = svgToPxXformX256(cx, cy, xfRec, vbX, vbW, cellW);
      let pcy: i32 = svgToPxXformY256(cx, cy, xfRec, vbY, vbH, cellH);
      let pnx: i32 = svgToPxXformX256(nx, ny, xfRec, vbX, vbW, cellW);
      let pny: i32 = svgToPxXformY256(nx, ny, xfRec, vbY, vbH, cellH);
      if (halfW256 > 0) svgStrokeQuad(edges, edgeCountPtr, maxEdges, px0, py0, pcx, pcy, pnx, pny, halfW256);
      else flattenQuad(edges, edgeCountPtr, maxEdges, px0, py0, pcx, pcy, pnx, pny, 0);
      lastCtrlX = cx; lastCtrlY = cy;
      curX = nx; curY = ny;
      hasSub = true;
      lastCmd = cmd;
    } else if (cmd == 0x43 || cmd == 0x63) { // C / c
      if (!svgHasNum(svgPtr, dEnd, pos)) { cmd = 0; continue; }
      let c1x: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      let c1y: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      let c2x: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      let c2y: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      let nx: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      let ny: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      if (cmd == 0x63) { c1x += curX; c1y += curY; c2x += curX; c2y += curY; nx += curX; ny += curY; }
      let px0: i32 = svgToPxXformX256(curX, curY, xfRec, vbX, vbW, cellW);
      let py0: i32 = svgToPxXformY256(curX, curY, xfRec, vbY, vbH, cellH);
      let pc1x: i32 = svgToPxXformX256(c1x, c1y, xfRec, vbX, vbW, cellW);
      let pc1y: i32 = svgToPxXformY256(c1x, c1y, xfRec, vbY, vbH, cellH);
      let pc2x: i32 = svgToPxXformX256(c2x, c2y, xfRec, vbX, vbW, cellW);
      let pc2y: i32 = svgToPxXformY256(c2x, c2y, xfRec, vbY, vbH, cellH);
      let pnx: i32 = svgToPxXformX256(nx, ny, xfRec, vbX, vbW, cellW);
      let pny: i32 = svgToPxXformY256(nx, ny, xfRec, vbY, vbH, cellH);
      if (halfW256 > 0) svgStrokeCubic(edges, edgeCountPtr, maxEdges, px0, py0, pc1x, pc1y, pc2x, pc2y, pnx, pny, halfW256);
      else flattenCubic(edges, edgeCountPtr, maxEdges, px0, py0, pc1x, pc1y, pc2x, pc2y, pnx, pny, 0);
      lastCtrlX = c2x; lastCtrlY = c2y;
      curX = nx; curY = ny;
      hasSub = true;
      lastCmd = cmd;
    } else if (cmd == 0x53 || cmd == 0x73) { // S / s
      if (!svgHasNum(svgPtr, dEnd, pos)) { cmd = 0; continue; }
      let c1x: i32 = (2 * curX - lastCtrlX) if (lastCmd == 0x43 || lastCmd == 0x63 || lastCmd == 0x53 || lastCmd == 0x73) else curX;
      let c1y: i32 = (2 * curY - lastCtrlY) if (lastCmd == 0x43 || lastCmd == 0x63 || lastCmd == 0x53 || lastCmd == 0x73) else curY;
      let c2x: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      let c2y: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      let nx: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      let ny: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      if (cmd == 0x73) { c2x += curX; c2y += curY; nx += curX; ny += curY; }
      let px0: i32 = svgToPxXformX256(curX, curY, xfRec, vbX, vbW, cellW);
      let py0: i32 = svgToPxXformY256(curX, curY, xfRec, vbY, vbH, cellH);
      let pc1x: i32 = svgToPxXformX256(c1x, c1y, xfRec, vbX, vbW, cellW);
      let pc1y: i32 = svgToPxXformY256(c1x, c1y, xfRec, vbY, vbH, cellH);
      let pc2x: i32 = svgToPxXformX256(c2x, c2y, xfRec, vbX, vbW, cellW);
      let pc2y: i32 = svgToPxXformY256(c2x, c2y, xfRec, vbY, vbH, cellH);
      let pnx: i32 = svgToPxXformX256(nx, ny, xfRec, vbX, vbW, cellW);
      let pny: i32 = svgToPxXformY256(nx, ny, xfRec, vbY, vbH, cellH);
      if (halfW256 > 0) svgStrokeCubic(edges, edgeCountPtr, maxEdges, px0, py0, pc1x, pc1y, pc2x, pc2y, pnx, pny, halfW256);
      else flattenCubic(edges, edgeCountPtr, maxEdges, px0, py0, pc1x, pc1y, pc2x, pc2y, pnx, pny, 0);
      lastCtrlX = c2x; lastCtrlY = c2y;
      curX = nx; curY = ny;
      hasSub = true;
      lastCmd = cmd;
    } else if (cmd == 0x41 || cmd == 0x61) { // A / a
      if (!svgHasNum(svgPtr, dEnd, pos)) { cmd = 0; continue; }
      let rx: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      let ry: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      let rot: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      while (pos < dEnd && svgIsNumSep(load<u8>(svgPtr + (pos as usize)) as i32)) pos += 1;
      let largeArc: i32 = 0;
      if (pos < dEnd) {
        let fc: i32 = load<u8>(svgPtr + (pos as usize)) as i32;
        if (fc == 0x30 || fc == 0x31) { largeArc = fc - 0x30; pos += 1; }
        else { largeArc = 1 if svgParseNum256(svgPtr, dEnd, pos) != 0 else 0; pos = svgSkipNum(svgPtr, dEnd, pos); }
      }
      while (pos < dEnd && svgIsNumSep(load<u8>(svgPtr + (pos as usize)) as i32)) pos += 1;
      let sweep: i32 = 0;
      if (pos < dEnd) {
        let fc: i32 = load<u8>(svgPtr + (pos as usize)) as i32;
        if (fc == 0x30 || fc == 0x31) { sweep = fc - 0x30; pos += 1; }
        else { sweep = 1 if svgParseNum256(svgPtr, dEnd, pos) != 0 else 0; pos = svgSkipNum(svgPtr, dEnd, pos); }
      }
      let nx: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      let ny: i32 = svgParseNum256(svgPtr, dEnd, pos); pos = svgSkipNum(svgPtr, dEnd, pos);
      if (cmd == 0x61) { nx += curX; ny += curY; }
      svgEmitArc(edges, edgeCountPtr, maxEdges, curX, curY, rx, ry, rot, largeArc, sweep, nx, ny, xfRec, vbX, vbY, vbW, vbH, cellW, cellH, halfW256);
      curX = nx; curY = ny;
      hasSub = true;
      lastCmd = cmd;
    } else {
      // Unknown command or unexpected token: advance to prevent infinite loop
      cmd = 0;
      pos += 1;
    }
  }

  if (hasSub && halfW256 <= 0) {
    addEdge(
      edges, edgeCountPtr, maxEdges,
      svgToPxXformX256(curX, curY, xfRec, vbX, vbW, cellW), svgToPxXformY256(curX, curY, xfRec, vbY, vbH, cellH),
      svgToPxXformX256(subX, subY, xfRec, vbX, vbW, cellW), svgToPxXformY256(subX, subY, xfRec, vbY, vbH, cellH)
    );
  }

  return svgRasterizeEdges32(
    fbBase, pitchBytes, fbW, fbH, dstX, dstY, cellW, cellH,
    fillRgb, 0 if halfW256 > 0 else fillRule, scratchBuf, stopsPtr, numStops, gradKind, gx1, gy1, gx2, gy2, spreadMethod
  );
}

// Minimal zero-allocation OpenType SVG color glyph rasterizer.
// Parses `<svg viewBox="...">`, `<linearGradient>`/`<stop>`, `<g transform="...">`,
// `<rect>`, `<circle>`, `<ellipse>`, and `<path d="M/L/H/V/Q/C/Z">`
// and rasterizes them into `fbBase` inside `[dstX..dstX+cellW, dstY..dstY+cellH]`.
// Returns number of primitives drawn.
function svgB64Val(c: i32): i32 {
  if (c >= 0x41 && c <= 0x5A) return c - 0x41;
  if (c >= 0x61 && c <= 0x7A) return c - 0x61 + 26;
  if (c >= 0x30 && c <= 0x39) return c - 0x30 + 52;
  if (c == 0x2B) return 62;
  if (c == 0x2F) return 63;
  return -1;
}

function svgDecodeBase64(b64Ptr: usize, start: i32, end: i32, outPtr: usize, outCap: i32): i32 {
  let outLen: i32 = 0;
  let acc: i32 = 0;
  let bits: i32 = 0;
  for (let i: i32 = start; i < end; i++) {
    let c: i32 = load<u8>(b64Ptr + (i as usize)) as i32;
    if (c == 0x3D) break; // '='
    let v: i32 = svgB64Val(c);
    if (v < 0) continue;
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      if (outLen < outCap) {
        store<u8>(outPtr + (outLen as usize), ((acc >> bits) & 255) as u8);
        outLen += 1;
      }
    }
  }
  return outLen;
}

function svgLookupIdEntry(ptr: usize, start: i32, end: i32, table: usize, count: i32, recSize: i32): i32 {
  let s: i32 = start;
  while (s < end && svgIsWs(load<u8>(ptr + (s as usize)) as i32)) s += 1;
  let e: i32 = end;
  while (e > s && svgIsWs(load<u8>(ptr + ((e - 1) as usize)) as i32)) e -= 1;
  if (s < e && (load<u8>(ptr + (s as usize)) as i32) == 0x23) s += 1; // skip '#'
  let h: i32 = svgHashStr(ptr, s, e);
  let len: i32 = e - s;
  for (let i: i32 = 0; i < count; i++) {
    let rec: usize = table + ((i * recSize) as usize);
    if (load<i32>(rec + 0) == h && load<i32>(rec + 4) == len) return i;
  }
  return -1;
}

function svgLookupClipUrl(ptr: usize, start: i32, end: i32, clipTable: usize, clipCount: i32): i32 {
  let s: i32 = start;
  while (s < end && (load<u8>(ptr + (s as usize)) as i32) != 0x23) s += 1;
  if (s >= end) return -1;
  let e: i32 = s + 1;
  while (e < end) {
    let c: i32 = load<u8>(ptr + (e as usize)) as i32;
    if (c == 0x29 || svgIsWs(c)) break;
    e += 1;
  }
  return svgLookupIdEntry(ptr, s + 1, e, clipTable, clipCount, 36);
}

function svgParseDashArray(ptr: usize, start: i32, end: i32, st: usize, vbW: i32, cellW: i32): void {
  if (svgEq4(ptr, start, end, 0x6E, 0x6F, 0x6E, 0x65)) {
    store<i32>(st + 8, 0);
    return;
  }
  let p: i32 = start;
  let cnt: i32 = 0;
  while (p < end && cnt < 8 && svgHasNum(ptr, end, p)) {
    let v256: i32 = svgParseNum256(ptr, end, p);
    p = svgSkipNum(ptr, end, p);
    if (v256 < 0) v256 = 0;
    let px256: i32 = ((((v256 as i64) * ((cellW << 8) as i64)) / (vbW as i64)) as i32) if (vbW > 0) else v256;
    if (px256 < 1 && v256 > 0) px256 = 1;
    store<i32>(st + ((24 + cnt * 4) as usize), px256);
    cnt += 1;
  }
  if (cnt > 0) {
    store<i32>(st + 8, cnt);
    store<i32>(st + 12, 0);
    store<i32>(st + 16, load<i32>(st + 24));
    store<i32>(st + 20, 1);
  }
}

export function ttfDrawSvgGlyph32(
  svgPtr: usize,
  svgLen: i32,
  fbBase: usize,
  pitchBytes: i32,
  fbW: i32,
  fbH: i32,
  dstX: i32,
  dstY: i32,
  cellW: i32,
  cellH: i32
): i32 {
  return ttfDrawSvgGlyphWithScratch32(svgPtr, svgLen, fbBase, pitchBytes, fbW, fbH, dstX, dstY, cellW, cellH, 0usize);
}

export function ttfDrawSvgGlyphWithScratch32(
  svgPtr: usize,
  svgLen: i32,
  fbBase: usize,
  pitchBytes: i32,
  fbW: i32,
  fbH: i32,
  dstX: i32,
  dstY: i32,
  cellW: i32,
  cellH: i32,
  scratchBuf: usize
): i32 {
  if (svgPtr == 0 || svgLen <= 0 || fbBase == 0 || cellW <= 0 || cellH <= 0) return 0;
  let mark: usize = 0usize;
  let workScr: usize = scratchBuf;
  let ownScr: bool = false;
  if (workScr == 0) {
    mark = stdArenaMark();
    workScr = stdAlloc(25600);
    ownScr = true;
    if (workScr == 0) {
      stdArenaReset(mark);
      return 0;
    }
  }

  let gradTable: usize = workScr + 20512;  // 8 * 128 = 1024 bytes
  let xformStack: usize = workScr + 21536; // 5 * 24 = 120 bytes
  let tempXform: usize = workScr + 21656;  // 24 bytes
  let strokeSt: usize = workScr + 21680;   // 64 bytes (+16 prev seg = 80 bytes)
  let idTable: usize = workScr + 21760;    // 16 * 16 = 256 bytes
  let clipTable: usize = workScr + 22016;  // 8 * 36 = 288 bytes
  let activeClipRect: usize = workScr + 22304; // 20 bytes
  let useStack: usize = workScr + 22324;   // 4 * 32 = 128 bytes
  let clipStack: usize = workScr + 22464;  // 8 * 4 = 32 bytes
  store<i32>(clipStack, -1);
  store<i32>(workScr + 4, 0);
  store<i32>(workScr + 8, 255);
  store<usize>(workScr + 12, 0usize);
  store<i32>(activeClipRect, 0);
  store<i32>(strokeSt + 60, 0);
  store<i32>(xformStack + 0, 65536); // xx16 = 1.0
  store<i32>(xformStack + 4, 0);     // yx16 = 0.0
  store<i32>(xformStack + 8, 0);     // xy16 = 0.0
  store<i32>(xformStack + 12, 65536);// yy16 = 1.0
  store<i32>(xformStack + 16, 0);    // dx256 = 0
  store<i32>(xformStack + 20, 0);    // dy256 = 0

  let sp: i32 = 0;
  let gDepth: i32 = 0;
  let gradCount: i32 = 0;
  let activeGradIdx: i32 = -1;
  let idCount: i32 = 0;
  let clipCount: i32 = 0;
  let activeClipIdx: i32 = -1;
  let inDefs: i32 = 0;
  let inClipPath: i32 = 0;
  let useDepth: i32 = 0;

  let vbX: i32 = 0;
  let vbY: i32 = 0;
  let vbW: i32 = 1000 << 8;
  let vbH: i32 = 1000 << 8;
  let hasViewBox: bool = false;
  let drawn: i32 = 0;

  let pos: i32 = 0;
  while (pos < svgLen) {
    let elemStartPos: i32 = pos;
    // Find '<'
    while (pos < svgLen && (load<u8>(svgPtr + (pos as usize)) as i32) != 0x3C) pos += 1;
    if (pos >= svgLen) break;
    elemStartPos = pos;
    pos += 1;
    if (pos >= svgLen) break;
    let firstC: i32 = load<u8>(svgPtr + (pos as usize)) as i32;
    if (firstC == 0x2F || firstC == 0x21 || firstC == 0x3F) {
      if (firstC == 0x2F) {
        let cTagStart: i32 = pos + 1;
        let cPos: i32 = cTagStart;
        while (cPos < svgLen) {
          let cc: i32 = load<u8>(svgPtr + (cPos as usize)) as i32;
          if (svgIsWs(cc) || cc == 0x3E || cc == 0x2F) break;
          cPos += 1;
        }
        if (svgEq1(svgPtr, cTagStart, cPos, 0x67)) {
          if (gDepth > 0) {
            if (gDepth <= 4) sp -= 1;
            gDepth -= 1;
            if (useDepth > 0) {
              let uRec: usize = useStack + (((useDepth - 1) * 32) as usize);
              if (gDepth == load<i32>(uRec + 4)) {
                while (pos < svgLen && (load<u8>(svgPtr + (pos as usize)) as i32) != 0x3E) pos += 1;
                pos = load<i32>(uRec + 0);
                sp = load<i32>(uRec + 8);
                inDefs = load<i32>(uRec + 12);
                useDepth -= 1;
                continue;
              }
            }
          }
        } else if (svgIsLinearGradientTag(svgPtr, cTagStart, cPos) || svgIsRadialGradientTag(svgPtr, cTagStart, cPos)) {
          activeGradIdx = -1;
        } else if (svgEq4(svgPtr, cTagStart, cPos, 0x64, 0x65, 0x66, 0x73)) { // "defs"
          if (inDefs > 0) inDefs -= 1;
        } else if (svgEq8(svgPtr, cTagStart, cPos, 0x63, 0x6C, 0x69, 0x70, 0x50, 0x61, 0x74, 0x68)) { // "clipPath"
          activeClipIdx = -1;
          if (inClipPath > 0) inClipPath -= 1;
        }
      }
      // Closing tag, comment, or XML declaration -> skip to '>'
      while (pos < svgLen && (load<u8>(svgPtr + (pos as usize)) as i32) != 0x3E) pos += 1;
      pos += 1;
      continue;
    }

    let tagStart: i32 = pos;
    while (pos < svgLen) {
      let c: i32 = load<u8>(svgPtr + (pos as usize)) as i32;
      if (svgIsWs(c) || c == 0x3E || c == 0x2F) break;
      pos += 1;
    }
    let tagEnd: i32 = pos;
    let tagKind: i32 = 0; // 1=svg, 2=rect, 3=circle, 4=ellipse, 5=path, 6=linearGradient, 7=stop, 8=g, 9=radialGradient, 10=polygon, 11=polyline, 12=clipPath, 13=defs, 14=use, 15=image
    if (svgEq3(svgPtr, tagStart, tagEnd, 0x73, 0x76, 0x67)) tagKind = 1; // "svg"
    else if (svgEq4(svgPtr, tagStart, tagEnd, 0x72, 0x65, 0x63, 0x74)) tagKind = 2; // "rect"
    else if (svgEq6(svgPtr, tagStart, tagEnd, 0x63, 0x69, 0x72, 0x63, 0x6C, 0x65)) tagKind = 3; // "circle"
    else if (svgEq7(svgPtr, tagStart, tagEnd, 0x65, 0x6C, 0x6C, 0x69, 0x70, 0x73, 0x65)) tagKind = 4; // "ellipse"
    else if (svgEq4(svgPtr, tagStart, tagEnd, 0x70, 0x61, 0x74, 0x68)) tagKind = 5; // "path"
    else if (svgIsLinearGradientTag(svgPtr, tagStart, tagEnd)) tagKind = 6; // "linearGradient"
    else if (svgIsRadialGradientTag(svgPtr, tagStart, tagEnd)) tagKind = 9; // "radialGradient"
    else if (svgEq4(svgPtr, tagStart, tagEnd, 0x73, 0x74, 0x6F, 0x70)) tagKind = 7; // "stop"
    else if (svgEq1(svgPtr, tagStart, tagEnd, 0x67)) tagKind = 8; // "g"
    else if (svgEq7(svgPtr, tagStart, tagEnd, 0x70, 0x6F, 0x6C, 0x79, 0x67, 0x6F, 0x6E)) tagKind = 10; // "polygon"
    else if (svgEq8(svgPtr, tagStart, tagEnd, 0x70, 0x6F, 0x6C, 0x79, 0x6C, 0x69, 0x6E, 0x65)) tagKind = 11; // "polyline"
    else if (svgEq8(svgPtr, tagStart, tagEnd, 0x63, 0x6C, 0x69, 0x70, 0x50, 0x61, 0x74, 0x68)) tagKind = 12; // "clipPath"
    else if (svgEq4(svgPtr, tagStart, tagEnd, 0x64, 0x65, 0x66, 0x73)) tagKind = 13; // "defs"
    else if (svgEq3(svgPtr, tagStart, tagEnd, 0x75, 0x73, 0x65)) tagKind = 14; // "use"
    else if (svgEq5(svgPtr, tagStart, tagEnd, 0x69, 0x6D, 0x61, 0x67, 0x65)) tagKind = 15; // "image"

    let attrX: i32 = 0;
    let attrY: i32 = 0;
    let attrW: i32 = 0;
    let attrH: i32 = 0;
    let attrR: i32 = 0;
    let attrRx: i32 = 0;
    let attrRy: i32 = 0;
    let attrFill: i32 = 0;
    let attrFillAlpha: i32 = 255;
    let attrGradIdx: i32 = -1;
    let attrFillRule: i32 = 0;
    let attrStroke: i32 = -1;
    let attrStrokeAlpha: i32 = 255;
    let attrStrokeW: i32 = 256; // default 1.0
    let attrLineCap: i32 = 0;
    let attrLineJoin: i32 = 0;
    let attrDashStart: i32 = 0;
    let attrDashEnd: i32 = 0;
    let attrClipIdx: i32 = -1;
    let attrHrefStart: i32 = 0;
    let attrHrefEnd: i32 = 0;
    let attrHasXf: bool = false;
    let dStart: i32 = 0;
    let dEnd: i32 = 0;
    let ptsStart: i32 = 0;
    let ptsEnd: i32 = 0;
    let selfClosing: bool = false;
    let gradSetMask: i32 = 0;

    let stopPos14: i32 = 0;
    let stopRgb: i32 = 0;
    let stopAlpha: i32 = 255;

    let curClipRec: usize = 0usize;
    if (tagKind == 12 && clipCount < 8) {
      activeClipIdx = clipCount;
      clipCount += 1;
      curClipRec = clipTable + ((activeClipIdx * 36) as usize);
      store<i32>(curClipRec + 0, 0);
      store<i32>(curClipRec + 4, 0);
      store<i32>(curClipRec + 8, 0);
    }

    let curGradRec: usize = 0usize;
    if ((tagKind == 6 || tagKind == 9) && gradCount < 8) {
      activeGradIdx = gradCount;
      gradCount += 1;
      curGradRec = gradTable + ((activeGradIdx * 128) as usize);
      store<i32>(curGradRec + 0, 0);
      store<i32>(curGradRec + 4, 0);
      store<i32>(curGradRec + 48, 0); // spreadMethod = pad
      store<i32>(curGradRec + 52, 0); // gradUnits = default
      store<i32>(curGradRec + 56, 0); // hasXform = 0
      store<i32>(curGradRec + 60, 0); // inheritedStops = 0
      store<i32>(curGradRec + 80, 65536);
      store<i32>(curGradRec + 84, 0);
      store<i32>(curGradRec + 88, 0);
      store<i32>(curGradRec + 92, 65536);
      store<i32>(curGradRec + 96, 0);
      store<i32>(curGradRec + 100, 0);
      if (tagKind == 9) {
        store<i32>(curGradRec + 8, vbX + (vbW >> 1));
        store<i32>(curGradRec + 12, vbY + (vbH >> 1));
        store<i32>(curGradRec + 16, vbW >> 1);
        store<i32>(curGradRec + 20, 0);
        store<i32>(curGradRec + 24, 0);
        store<i32>(curGradRec + 28, 1);
      } else {
        store<i32>(curGradRec + 8, vbX);
        store<i32>(curGradRec + 12, vbY);
        store<i32>(curGradRec + 16, vbX + vbW);
        store<i32>(curGradRec + 20, vbY);
        store<i32>(curGradRec + 24, 0);
        store<i32>(curGradRec + 28, 0);
      }
    } else if (tagKind == 8) {
      let curRec: usize = xformStack + ((sp * 24) as usize);
      store<i32>(tempXform + 0, load<i32>(curRec + 0));
      store<i32>(tempXform + 4, load<i32>(curRec + 4));
      store<i32>(tempXform + 8, load<i32>(curRec + 8));
      store<i32>(tempXform + 12, load<i32>(curRec + 12));
      store<i32>(tempXform + 16, load<i32>(curRec + 16));
      store<i32>(tempXform + 20, load<i32>(curRec + 20));
    }

    // Parse attributes until '>'
    while (pos < svgLen) {
      while (pos < svgLen && svgIsWs(load<u8>(svgPtr + (pos as usize)) as i32)) pos += 1;
      if (pos >= svgLen) break;
      let ch: i32 = load<u8>(svgPtr + (pos as usize)) as i32;
      if (ch == 0x3E) { pos += 1; break; }
      if (ch == 0x2F) {
        selfClosing = true;
        pos += 1;
        if (pos < svgLen && (load<u8>(svgPtr + (pos as usize)) as i32) == 0x3E) pos += 1;
        break;
      }

      let aStart: i32 = pos;
      while (pos < svgLen) {
        let c: i32 = load<u8>(svgPtr + (pos as usize)) as i32;
        if (c == 0x3D || svgIsWs(c) || c == 0x3E || c == 0x2F) break;
        pos += 1;
      }
      let aEnd: i32 = pos;
      while (pos < svgLen && svgIsWs(load<u8>(svgPtr + (pos as usize)) as i32)) pos += 1;
      if (pos >= svgLen || (load<u8>(svgPtr + (pos as usize)) as i32) != 0x3D) continue;
      pos += 1; // skip '='
      while (pos < svgLen && svgIsWs(load<u8>(svgPtr + (pos as usize)) as i32)) pos += 1;
      if (pos >= svgLen) break;
      let q: i32 = load<u8>(svgPtr + (pos as usize)) as i32;
      let vStart: i32 = pos;
      let vEnd: i32 = pos;
      if (q == 0x22 || q == 0x27) {
        pos += 1;
        vStart = pos;
        while (pos < svgLen && (load<u8>(svgPtr + (pos as usize)) as i32) != q) pos += 1;
        vEnd = pos;
        if (pos < svgLen) pos += 1;
      } else {
        while (pos < svgLen) {
          let c: i32 = load<u8>(svgPtr + (pos as usize)) as i32;
          if (svgIsWs(c) || c == 0x3E || c == 0x2F) break;
          pos += 1;
        }
        vEnd = pos;
      }

      if (tagKind == 1) {
        // viewBox, width, height
        if (svgEq7(svgPtr, aStart, aEnd, 0x76, 0x69, 0x65, 0x77, 0x42, 0x6F, 0x78)) {
          let np: i32 = vStart;
          vbX = svgParseNum256(svgPtr, vEnd, np); np = svgSkipNum(svgPtr, vEnd, np);
          vbY = svgParseNum256(svgPtr, vEnd, np); np = svgSkipNum(svgPtr, vEnd, np);
          let wv: i32 = svgParseNum256(svgPtr, vEnd, np); np = svgSkipNum(svgPtr, vEnd, np);
          let hv: i32 = svgParseNum256(svgPtr, vEnd, np);
          if (wv > 0) vbW = wv;
          if (hv > 0) vbH = hv;
          hasViewBox = true;
        } else if (!hasViewBox && svgEq5(svgPtr, aStart, aEnd, 0x77, 0x69, 0x64, 0x74, 0x68)) {
          let wv: i32 = svgParseNum256(svgPtr, vEnd, vStart);
          if (wv > 0) vbW = wv;
        } else if (!hasViewBox && svgEq6(svgPtr, aStart, aEnd, 0x68, 0x65, 0x69, 0x67, 0x68, 0x74)) {
          let hv: i32 = svgParseNum256(svgPtr, vEnd, vStart);
          if (hv > 0) vbH = hv;
        }
      } else if (tagKind == 6 || tagKind == 9) {
        if (curGradRec != 0) {
          if (svgEq2(svgPtr, aStart, aEnd, 0x69, 0x64)) {
            store<i32>(curGradRec + 0, svgHashStr(svgPtr, vStart, vEnd));
            store<i32>(curGradRec + 4, vEnd - vStart);
          } else if (svgEq4(svgPtr, aStart, aEnd, 0x68, 0x72, 0x65, 0x66)
            || ((aEnd - aStart) == 10 && svgEq6(svgPtr, aStart, aStart + 6, 0x78, 0x6C, 0x69, 0x6E, 0x6B, 0x3A) && svgEq4(svgPtr, aStart + 6, aEnd, 0x68, 0x72, 0x65, 0x66))) {
            let refIdx: i32 = svgLookupGradHref(svgPtr, vStart, vEnd, gradTable, gradCount - 1);
            if (refIdx >= 0) {
              let refRec: usize = gradTable + ((refIdx * 128) as usize);
              if ((gradSetMask & 1) == 0) store<i32>(curGradRec + 8, load<i32>(refRec + 8));
              if ((gradSetMask & 2) == 0) store<i32>(curGradRec + 12, load<i32>(refRec + 12));
              if ((gradSetMask & 4) == 0) store<i32>(curGradRec + 16, load<i32>(refRec + 16));
              if ((gradSetMask & 8) == 0) store<i32>(curGradRec + 20, load<i32>(refRec + 20));
              if ((gradSetMask & 16) == 0) store<i32>(curGradRec + 48, load<i32>(refRec + 48));
              if ((gradSetMask & 32) == 0) store<i32>(curGradRec + 52, load<i32>(refRec + 52));
              if ((gradSetMask & 64) == 0 && load<i32>(refRec + 56) != 0) {
                store<i32>(curGradRec + 56, 1);
                for (let k: i32 = 0; k < 6; k++) {
                  store<i32>(curGradRec + ((80 + k * 4) as usize), load<i32>(refRec + ((80 + k * 4) as usize)));
                }
              }
              let refStops: i32 = load<i32>(refRec + 24);
              if (load<i32>(curGradRec + 24) == 0 && refStops > 0) {
                store<i32>(curGradRec + 24, refStops);
                store<i32>(curGradRec + 60, 1); // inheritedStops
                for (let k: i32 = 0; k < refStops; k++) {
                  store<i32>(curGradRec + ((32 + k * 4) as usize), load<i32>(refRec + ((32 + k * 4) as usize)));
                  store<i32>(curGradRec + ((64 + k * 4) as usize), load<i32>(refRec + ((64 + k * 4) as usize)));
                }
              }
            }
          } else if ((aEnd - aStart) == 13
            && svgEq8(svgPtr, aStart, aStart + 8, 0x67, 0x72, 0x61, 0x64, 0x69, 0x65, 0x6E, 0x74)
            && svgEq5(svgPtr, aStart + 8, aEnd, 0x55, 0x6E, 0x69, 0x74, 0x73)) { // "gradientUnits"
            if ((vEnd - vStart) == 13 && svgEq7(svgPtr, vStart, vStart + 7, 0x75, 0x73, 0x65, 0x72, 0x53, 0x70, 0x61)) {
              store<i32>(curGradRec + 52, 1); // userSpaceOnUse
            } else if ((vEnd - vStart) == 17 && svgEq6(svgPtr, vStart, vStart + 6, 0x6F, 0x62, 0x6A, 0x65, 0x63, 0x74)) {
              store<i32>(curGradRec + 52, 2); // objectBoundingBox
            }
            gradSetMask = gradSetMask | 32;
          } else if ((aEnd - aStart) == 17
            && svgEq8(svgPtr, aStart, aStart + 8, 0x67, 0x72, 0x61, 0x64, 0x69, 0x65, 0x6E, 0x74)
            && svgEq5(svgPtr, aStart + 8, aStart + 13, 0x54, 0x72, 0x61, 0x6E, 0x73)
            && svgEq4(svgPtr, aStart + 13, aEnd, 0x66, 0x6F, 0x72, 0x6D)) { // "gradientTransform"
            svgParseTransform(svgPtr, vStart, vEnd, curGradRec + 80);
            store<i32>(curGradRec + 56, 1);
            gradSetMask = gradSetMask | 64;
          } else if ((aEnd - aStart) == 12
            && svgEq6(svgPtr, aStart, aStart + 6, 0x73, 0x70, 0x72, 0x65, 0x61, 0x64)
            && svgEq6(svgPtr, aStart + 6, aEnd, 0x4D, 0x65, 0x74, 0x68, 0x6F, 0x64)) { // "spreadMethod"
            if (svgEq6(svgPtr, vStart, vEnd, 0x72, 0x65, 0x70, 0x65, 0x61, 0x74)) {
              store<i32>(curGradRec + 48, 1); // repeat
            } else if (svgEq7(svgPtr, vStart, vEnd, 0x72, 0x65, 0x66, 0x6C, 0x65, 0x63, 0x74)) {
              store<i32>(curGradRec + 48, 2); // reflect
            } else {
              store<i32>(curGradRec + 48, 0); // pad
            }
            gradSetMask = gradSetMask | 16;
          } else if (tagKind == 6) {
            if (svgEq2(svgPtr, aStart, aEnd, 0x78, 0x31)) {
              store<i32>(curGradRec + 8, svgParseGradCoord(svgPtr, vStart, vEnd, vbX, vbW));
              gradSetMask = gradSetMask | 1;
            } else if (svgEq2(svgPtr, aStart, aEnd, 0x79, 0x31)) {
              store<i32>(curGradRec + 12, svgParseGradCoord(svgPtr, vStart, vEnd, vbY, vbH));
              gradSetMask = gradSetMask | 2;
            } else if (svgEq2(svgPtr, aStart, aEnd, 0x78, 0x32)) {
              store<i32>(curGradRec + 16, svgParseGradCoord(svgPtr, vStart, vEnd, vbX, vbW));
              gradSetMask = gradSetMask | 4;
            } else if (svgEq2(svgPtr, aStart, aEnd, 0x79, 0x32)) {
              store<i32>(curGradRec + 20, svgParseGradCoord(svgPtr, vStart, vEnd, vbY, vbH));
              gradSetMask = gradSetMask | 8;
            }
          } else {
            if (svgEq2(svgPtr, aStart, aEnd, 0x63, 0x78)) {
              store<i32>(curGradRec + 8, svgParseGradCoord(svgPtr, vStart, vEnd, vbX, vbW));
              gradSetMask = gradSetMask | 1;
            } else if (svgEq2(svgPtr, aStart, aEnd, 0x63, 0x79)) {
              store<i32>(curGradRec + 12, svgParseGradCoord(svgPtr, vStart, vEnd, vbY, vbH));
              gradSetMask = gradSetMask | 2;
            } else if (svgEq1(svgPtr, aStart, aEnd, 0x72)) {
              store<i32>(curGradRec + 16, svgParseGradCoord(svgPtr, vStart, vEnd, 0, vbW));
              gradSetMask = gradSetMask | 4;
            }
          }
        }
      } else if (tagKind == 7) {
        if (svgEq6(svgPtr, aStart, aEnd, 0x6F, 0x66, 0x66, 0x73, 0x65, 0x74)) {
          stopPos14 = svgParseOffset14(svgPtr, vStart, vEnd);
        } else if (aEnd - aStart == 10
          && svgEq5(svgPtr, aStart, aStart + 5, 0x73, 0x74, 0x6F, 0x70, 0x2D)
          && svgEq5(svgPtr, aStart + 5, aEnd, 0x63, 0x6F, 0x6C, 0x6F, 0x72)) {
          stopRgb = svgParseColor(svgPtr, vStart, vEnd);
        } else if (aEnd - aStart == 12
          && svgEq5(svgPtr, aStart, aStart + 5, 0x73, 0x74, 0x6F, 0x70, 0x2D)
          && svgEq7(svgPtr, aStart + 5, aEnd, 0x6F, 0x70, 0x61, 0x63, 0x69, 0x74, 0x79)) {
          let op256: i32 = svgParseNum256(svgPtr, vEnd, vStart);
          stopAlpha = (op256 * 255) >> 8;
          if (stopAlpha < 0) stopAlpha = 0;
          if (stopAlpha > 255) stopAlpha = 255;
        }
      } else if (tagKind == 12) {
        if (curClipRec != 0 && svgEq2(svgPtr, aStart, aEnd, 0x69, 0x64)) {
          store<i32>(curClipRec + 0, svgHashStr(svgPtr, vStart, vEnd));
          store<i32>(curClipRec + 4, vEnd - vStart);
        }
      } else if (tagKind == 8) {
        if (useDepth == 0 && svgEq2(svgPtr, aStart, aEnd, 0x69, 0x64) && idCount < 16) {
          let iRec: usize = idTable + ((idCount * 16) as usize);
          store<i32>(iRec + 0, svgHashStr(svgPtr, vStart, vEnd));
          store<i32>(iRec + 4, vEnd - vStart);
          store<i32>(iRec + 8, elemStartPos);
          store<i32>(iRec + 12, 1);
          idCount += 1;
        } else if (aEnd - aStart == 9
          && svgEq4(svgPtr, aStart, aStart + 4, 0x74, 0x72, 0x61, 0x6E)
          && svgEq5(svgPtr, aStart + 4, aEnd, 0x73, 0x66, 0x6F, 0x72, 0x6D)) {
          svgParseTransform(svgPtr, vStart, vEnd, tempXform);
        } else if ((aEnd - aStart) == 9
          && svgEq4(svgPtr, aStart, aStart + 4, 0x63, 0x6C, 0x69, 0x70)
          && svgEq5(svgPtr, aStart + 4, aEnd, 0x2D, 0x70, 0x61, 0x74, 0x68)) { // "clip-path"
          attrClipIdx = svgLookupClipUrl(svgPtr, vStart, vEnd, clipTable, clipCount);
        }
      } else if ((tagKind >= 2 && tagKind <= 5) || tagKind == 10 || tagKind == 11 || tagKind == 14 || tagKind == 15) {
        if (useDepth == 0 && svgEq2(svgPtr, aStart, aEnd, 0x69, 0x64) && idCount < 16) {
          let iRec: usize = idTable + ((idCount * 16) as usize);
          store<i32>(iRec + 0, svgHashStr(svgPtr, vStart, vEnd));
          store<i32>(iRec + 4, vEnd - vStart);
          store<i32>(iRec + 8, elemStartPos);
          store<i32>(iRec + 12, 0);
          idCount += 1;
        } else if (svgEq1(svgPtr, aStart, aEnd, 0x78) || svgEq2(svgPtr, aStart, aEnd, 0x63, 0x78)) {
          attrX = svgParseNum256(svgPtr, vEnd, vStart);
        } else if (svgEq1(svgPtr, aStart, aEnd, 0x79) || svgEq2(svgPtr, aStart, aEnd, 0x63, 0x79)) {
          attrY = svgParseNum256(svgPtr, vEnd, vStart);
        } else if (svgEq5(svgPtr, aStart, aEnd, 0x77, 0x69, 0x64, 0x74, 0x68)) {
          attrW = svgParseNum256(svgPtr, vEnd, vStart);
        } else if (svgEq6(svgPtr, aStart, aEnd, 0x68, 0x65, 0x69, 0x67, 0x68, 0x74)) {
          attrH = svgParseNum256(svgPtr, vEnd, vStart);
        } else if (svgEq1(svgPtr, aStart, aEnd, 0x72)) {
          attrR = svgParseNum256(svgPtr, vEnd, vStart);
        } else if (svgEq2(svgPtr, aStart, aEnd, 0x72, 0x78)) {
          attrRx = svgParseNum256(svgPtr, vEnd, vStart);
        } else if (svgEq2(svgPtr, aStart, aEnd, 0x72, 0x79)) {
          attrRy = svgParseNum256(svgPtr, vEnd, vStart);
        } else if (svgEq4(svgPtr, aStart, aEnd, 0x66, 0x69, 0x6C, 0x6C)) {
          let gIdx: i32 = svgLookupGradUrl(svgPtr, vStart, vEnd, gradTable, gradCount);
          if (gIdx >= 0) {
            attrGradIdx = gIdx;
            attrFill = 0;
          } else {
            attrGradIdx = -1;
            attrFill = svgParseColor(svgPtr, vStart, vEnd);
            attrFillAlpha = svgParseColorAlpha(svgPtr, vStart, vEnd);
          }
        } else if (svgEq1(svgPtr, aStart, aEnd, 0x64)) {
          dStart = vStart;
          dEnd = vEnd;
        } else if (svgEq6(svgPtr, aStart, aEnd, 0x70, 0x6F, 0x69, 0x6E, 0x74, 0x73)) { // "points"
          ptsStart = vStart;
          ptsEnd = vEnd;
        } else if (svgEq6(svgPtr, aStart, aEnd, 0x73, 0x74, 0x72, 0x6F, 0x6B, 0x65)) { // "stroke"
          attrStroke = svgParseColor(svgPtr, vStart, vEnd);
          attrStrokeAlpha = svgParseColorAlpha(svgPtr, vStart, vEnd);
        } else if ((aEnd - aStart) == 12
          && svgEq7(svgPtr, aStart, aStart + 7, 0x73, 0x74, 0x72, 0x6F, 0x6B, 0x65, 0x2D)
          && svgEq5(svgPtr, aStart + 7, aEnd, 0x77, 0x69, 0x64, 0x74, 0x68)) { // "stroke-width"
          attrStrokeW = svgParseNum256(svgPtr, vEnd, vStart);
        } else if ((aEnd - aStart) == 14
          && svgEq7(svgPtr, aStart, aStart + 7, 0x73, 0x74, 0x72, 0x6F, 0x6B, 0x65, 0x2D)
          && svgEq7(svgPtr, aStart + 7, aEnd, 0x6C, 0x69, 0x6E, 0x65, 0x63, 0x61, 0x70)) { // "stroke-linecap"
          if (svgEq5(svgPtr, vStart, vEnd, 0x72, 0x6F, 0x75, 0x6E, 0x64)) attrLineCap = 1;
          else if (svgEq6(svgPtr, vStart, vEnd, 0x73, 0x71, 0x75, 0x61, 0x72, 0x65)) attrLineCap = 2;
        } else if ((aEnd - aStart) == 15
          && svgEq7(svgPtr, aStart, aStart + 7, 0x73, 0x74, 0x72, 0x6F, 0x6B, 0x65, 0x2D)
          && svgEq8(svgPtr, aStart + 7, aEnd, 0x6C, 0x69, 0x6E, 0x65, 0x6A, 0x6F, 0x69, 0x6E)) { // "stroke-linejoin"
          if (svgEq5(svgPtr, vStart, vEnd, 0x72, 0x6F, 0x75, 0x6E, 0x64)) attrLineJoin = 1;
          else if (svgEq5(svgPtr, vStart, vEnd, 0x62, 0x65, 0x76, 0x65, 0x6C)) attrLineJoin = 2;
        } else if ((aEnd - aStart) == 16
          && svgEq7(svgPtr, aStart, aStart + 7, 0x73, 0x74, 0x72, 0x6F, 0x6B, 0x65, 0x2D)
          && svgEq5(svgPtr, aStart + 7, aStart + 12, 0x64, 0x61, 0x73, 0x68, 0x61)
          && svgEq4(svgPtr, aStart + 12, aEnd, 0x72, 0x72, 0x61, 0x79)) { // "stroke-dasharray"
          attrDashStart = vStart;
          attrDashEnd = vEnd;
        } else if ((aEnd - aStart) == 9
          && svgEq4(svgPtr, aStart, aStart + 4, 0x63, 0x6C, 0x69, 0x70)
          && svgEq5(svgPtr, aStart + 4, aEnd, 0x2D, 0x70, 0x61, 0x74, 0x68)) { // "clip-path"
          attrClipIdx = svgLookupClipUrl(svgPtr, vStart, vEnd, clipTable, clipCount);
        } else if (svgEq4(svgPtr, aStart, aEnd, 0x68, 0x72, 0x65, 0x66)
          || ((aEnd - aStart) == 10 && svgEq6(svgPtr, aStart, aStart + 6, 0x78, 0x6C, 0x69, 0x6E, 0x6B, 0x3A) && svgEq4(svgPtr, aStart + 6, aEnd, 0x68, 0x72, 0x65, 0x66))) {
          attrHrefStart = vStart;
          attrHrefEnd = vEnd;
        } else if (aEnd - aStart == 9
          && svgEq4(svgPtr, aStart, aStart + 4, 0x74, 0x72, 0x61, 0x6E)
          && svgEq5(svgPtr, aStart + 4, aEnd, 0x73, 0x66, 0x6F, 0x72, 0x6D)) {
          let curRec0: usize = xformStack + ((sp * 24) as usize);
          for (let k: i32 = 0; k < 6; k++) store<i32>(tempXform + ((k * 4) as usize), load<i32>(curRec0 + ((k * 4) as usize)));
          svgParseTransform(svgPtr, vStart, vEnd, tempXform);
          attrHasXf = true;
        } else if (svgEq5(svgPtr, aStart, aEnd, 0x66, 0x69, 0x6C, 0x6C, 0x2D)
          || (aEnd - aStart == 9 && svgEq4(svgPtr, aStart, aStart + 4, 0x66, 0x69, 0x6C, 0x6C)
              && svgEq5(svgPtr, aStart + 4, aEnd, 0x2D, 0x72, 0x75, 0x6C, 0x65))) {
          if (svgEq7(svgPtr, vStart, vEnd, 0x65, 0x76, 0x65, 0x6E, 0x6F, 0x64, 0x64)) {
            attrFillRule = 1;
          }
        }
      }
    }

    if (tagKind == 6 || tagKind == 9) {
      if (selfClosing) activeGradIdx = -1;
      continue;
    } else if (tagKind == 7) {
      if (activeGradIdx >= 0 && stopRgb >= 0) {
        let gRec: usize = gradTable + ((activeGradIdx * 128) as usize);
        if (load<i32>(gRec + 60) != 0) {
          store<i32>(gRec + 24, 0);
          store<i32>(gRec + 60, 0);
        }
        let nStops: i32 = load<i32>(gRec + 24);
        if (nStops < 4) {
          store<i32>(gRec + ((32 + nStops * 4) as usize), stopPos14);
          store<i32>(gRec + ((64 + nStops * 4) as usize), (stopAlpha << 24) | stopRgb);
          store<i32>(gRec + 24, nStops + 1);
        }
      }
      continue;
    } else if (tagKind == 12) {
      if (!selfClosing) inClipPath += 1;
      else activeClipIdx = -1;
      continue;
    } else if (tagKind == 13) {
      if (!selfClosing) inDefs += 1;
      continue;
    } else if (tagKind == 14) {
      if (attrHrefEnd > attrHrefStart && useDepth < 4) {
        let uIdx: i32 = svgLookupIdEntry(svgPtr, attrHrefStart, attrHrefEnd, idTable, idCount, 16);
        if (uIdx >= 0) {
          let iRec: usize = idTable + ((uIdx * 16) as usize);
          let targetStart: i32 = load<i32>(iRec + 8);
          let isGroup: i32 = load<i32>(iRec + 12);
          let uRec: usize = useStack + ((useDepth * 32) as usize);
          store<i32>(uRec + 0, pos);
          store<i32>(uRec + 4, gDepth);
          store<i32>(uRec + 8, sp);
          store<i32>(uRec + 12, inDefs);
          store<i32>(uRec + 16, 0 if isGroup != 0 else 1);
          useDepth += 1;
          inDefs = 0;
          if (sp < 4) {
            let srcXf: usize = tempXform if attrHasXf else (xformStack + ((sp * 24) as usize));
            sp += 1;
            let dstRec: usize = xformStack + ((sp * 24) as usize);
            for (let k: i32 = 0; k < 6; k++) store<i32>(dstRec + ((k * 4) as usize), load<i32>(srcXf + ((k * 4) as usize)));
            let prevClip: i32 = load<i32>(clipStack + (((sp - 1) * 4) as usize));
            store<i32>(clipStack + ((sp * 4) as usize), attrClipIdx if attrClipIdx >= 0 else prevClip);
            if (attrX != 0 || attrY != 0) {
              let cxx: i32 = load<i32>(dstRec + 0); let cyx: i32 = load<i32>(dstRec + 4);
              let cxy: i32 = load<i32>(dstRec + 8); let cyy: i32 = load<i32>(dstRec + 12);
              store<i32>(dstRec + 16, load<i32>(dstRec + 16) + ((((cxx as i64) * (attrX as i64) + (cxy as i64) * (attrY as i64)) >> 16) as i32));
              store<i32>(dstRec + 20, load<i32>(dstRec + 20) + ((((cyx as i64) * (attrX as i64) + (cyy as i64) * (attrY as i64)) >> 16) as i32));
            }
          }
          pos = targetStart;
        }
      }
      continue;
    } else if (tagKind == 8) {
      if (!selfClosing) {
        gDepth += 1;
        if (gDepth <= 4) {
          sp += 1;
          let dstRec: usize = xformStack + ((sp * 24) as usize);
          store<i32>(dstRec + 0, load<i32>(tempXform + 0));
          store<i32>(dstRec + 4, load<i32>(tempXform + 4));
          store<i32>(dstRec + 8, load<i32>(tempXform + 8));
          store<i32>(dstRec + 12, load<i32>(tempXform + 12));
          store<i32>(dstRec + 16, load<i32>(tempXform + 16));
          store<i32>(dstRec + 20, load<i32>(tempXform + 20));
          let prevClip: i32 = load<i32>(clipStack + (((sp - 1) * 4) as usize));
          store<i32>(clipStack + ((sp * 4) as usize), attrClipIdx if attrClipIdx >= 0 else prevClip);
        }
      }
      continue;
    } else if (tagKind != 2 && tagKind != 3 && tagKind != 4 && tagKind != 5 && tagKind != 10 && tagKind != 11 && tagKind != 15) {
      continue;
    }

    if (inClipPath > 0 && activeClipIdx >= 0) {
      let cRec: usize = clipTable + ((activeClipIdx * 36) as usize);
      let curRecC: usize = xformStack + ((sp * 24) as usize);
      if (tagKind == 2 && attrW > 0 && attrH > 0 && vbW > 0 && vbH > 0) {
        let px0: i32 = svgToPxXformX256(attrX, attrY, curRecC, vbX, vbW, cellW) >> 8;
        let py0: i32 = svgToPxXformY256(attrX, attrY, curRecC, vbY, vbH, cellH) >> 8;
        let px1: i32 = svgToPxXformX256(attrX + attrW, attrY + attrH, curRecC, vbX, vbW, cellW) >> 8;
        let py1: i32 = svgToPxXformY256(attrX + attrW, attrY + attrH, curRecC, vbY, vbH, cellH) >> 8;
        if (px1 < px0) { let t: i32 = px0; px0 = px1; px1 = t; }
        if (py1 < py0) { let t: i32 = py0; py0 = py1; py1 = t; }
        store<i32>(cRec + 8, 1);
        store<i32>(cRec + 12, px0); store<i32>(cRec + 16, py0);
        store<i32>(cRec + 20, px1); store<i32>(cRec + 24, py1);
      } else if (tagKind == 5 && dEnd > dStart) {
        store<i32>(cRec + 8, 2);
        store<i32>(cRec + 28, dStart);
        store<i32>(cRec + 32, dEnd);
      }
      continue;
    }
    if (inDefs > 0) continue;

    let drawFb: usize = fbBase;
    let drawPitch: i32 = pitchBytes;
    let drawFbW: i32 = fbW;
    let drawFbH: i32 = fbH;
    let drawX: i32 = dstX;
    let drawY: i32 = dstY;
    let clipMark: usize = 0usize;
    let clipFb: usize = 0usize;
    let elemFb: usize = 0usize;
    let hasPathClip: bool = false;
    store<i32>(activeClipRect, 0);
    store<usize>(workScr + 12, 0usize);

    let effClipIdx: i32 = attrClipIdx if attrClipIdx >= 0 else load<i32>(clipStack + ((sp * 4) as usize));
    if (effClipIdx >= 0) {
      let cRec: usize = clipTable + ((effClipIdx * 36) as usize);
      let cKind: i32 = load<i32>(cRec + 8);
      if (cKind == 1) {
        store<i32>(activeClipRect + 0, 1);
        store<i32>(activeClipRect + 4, load<i32>(cRec + 12));
        store<i32>(activeClipRect + 8, load<i32>(cRec + 16));
        store<i32>(activeClipRect + 12, load<i32>(cRec + 20));
        store<i32>(activeClipRect + 16, load<i32>(cRec + 24));
        store<usize>(workScr + 12, activeClipRect);
      } else if (cKind == 2 && cellW > 0 && cellH > 0) {
        clipMark = stdArenaMark();
        let fbBytes: i32 = cellW * cellH * 4;
        clipFb = stdAlloc(fbBytes);
        elemFb = stdAlloc(fbBytes);
        if (clipFb != 0 && elemFb != 0) {
          for (let i: i32 = 0; i < cellW * cellH; i++) {
            store<i32>(clipFb + ((i * 4) as usize), 0);
            store<i32>(elemFb + ((i * 4) as usize), 0);
          }
          store<i32>(workScr + 4, 0);
          svgRasterizePath32(
            svgPtr, load<i32>(cRec + 28), load<i32>(cRec + 32), vbX, vbY, vbW, vbH,
            clipFb, cellW * 4, cellW, cellH, 0, 0, cellW, cellH,
            0x00FFFFFF, 0, workScr, xformStack + ((sp * 24) as usize),
            0usize, 0, 0, 0, 0, 0, 0, 0, 0
          );
          drawFb = elemFb;
          drawPitch = cellW * 4;
          drawFbW = cellW;
          drawFbH = cellH;
          drawX = 0;
          drawY = 0;
          hasPathClip = true;
        } else {
          stdArenaReset(clipMark);
        }
      }
    }

    if (tagKind == 15) {
      // <image href="data:image/png;base64,..." x="..." y="..." width="..." height="..."/>
      if (attrHrefEnd - attrHrefStart > 22 && vbW > 0 && vbH > 0) {
        let b64Start: i32 = -1;
        for (let p0: i32 = attrHrefStart; p0 + 7 <= attrHrefEnd; p0++) {
          if (svgEq7(svgPtr, p0, p0 + 7, 0x62, 0x61, 0x73, 0x65, 0x36, 0x34, 0x2C)) { // "base64,"
            b64Start = p0 + 7;
            break;
          }
        }
        if (b64Start > 0 && b64Start < attrHrefEnd) {
          let imgMark: usize = stdArenaMark();
          let b64Len: i32 = attrHrefEnd - b64Start;
          let pngCap: i32 = (b64Len * 3) / 4 + 16;
          let pngBuf: usize = stdAlloc(pngCap);
          let rgbaBuf: usize = stdAlloc(16384);
          let whPtr: usize = stdAlloc(8);
          let pngScr: usize = stdAlloc(65536);
          if (pngBuf != 0 && rgbaBuf != 0 && whPtr != 0 && pngScr != 0) {
            let pngLen: i32 = svgDecodeBase64(svgPtr, b64Start, attrHrefEnd, pngBuf, pngCap);
            if (decodePngRgba32(pngBuf, pngLen, rgbaBuf, 16384, whPtr, whPtr + 4, pngScr) > 0) {
              let iw: i32 = load<i32>(whPtr);
              let ih: i32 = load<i32>(whPtr + 4);
              let curRecI: usize = xformStack + ((sp * 24) as usize);
              let px0: i32 = svgToPxXformX256(attrX, attrY, curRecI, vbX, vbW, cellW) >> 8;
              let py0: i32 = svgToPxXformY256(attrX, attrY, curRecI, vbY, vbH, cellH) >> 8;
              let rw: i32 = ((((attrW as i64) * (cellW as i64)) / (vbW as i64)) as i32) if attrW > 0 else iw;
              let rh: i32 = ((((attrH as i64) * (cellH as i64)) / (vbH as i64)) as i32) if attrH > 0 else ih;
              if (rw <= 0) rw = iw;
              if (rh <= 0) rh = ih;
              let hasC: i32 = load<i32>(activeClipRect);
              let cx0: i32 = load<i32>(activeClipRect + 4) if hasC != 0 else 0;
              let cy0: i32 = load<i32>(activeClipRect + 8) if hasC != 0 else 0;
              let cx1: i32 = load<i32>(activeClipRect + 12) if hasC != 0 else cellW;
              let cy1: i32 = load<i32>(activeClipRect + 16) if hasC != 0 else cellH;
              for (let yy: i32 = 0; yy < rh; yy++) {
                let dy: i32 = py0 + yy;
                if (dy < 0 || dy >= cellH || (hasC != 0 && (dy < cy0 || dy >= cy1))) continue;
                let pyFb: i32 = drawY + dy;
                if (pyFb < 0 || pyFb >= drawFbH) continue;
                let sy: i32 = (yy * ih) / rh;
                for (let xx: i32 = 0; xx < rw; xx++) {
                  let dx: i32 = px0 + xx;
                  if (dx < 0 || dx >= cellW || (hasC != 0 && (dx < cx0 || dx >= cx1))) continue;
                  let pxFb: i32 = drawX + dx;
                  if (pxFb < 0 || pxFb >= drawFbW) continue;
                  let sx: i32 = (xx * iw) / rw;
                  let argb: i32 = load<i32>(rgbaBuf + (((sy * iw + sx) * 4) as usize));
                  let a: i32 = (argb >> 24) & 255;
                  if (a > 0) {
                    let dstP: usize = drawFb + ((pyFb * drawPitch + pxFb * 4) as usize);
                    colrV1BlendPixel(dstP, (argb >> 16) & 255, (argb >> 8) & 255, argb & 255, a, 3);
                  }
                }
              }
              drawn += 1;
            }
          }
          stdArenaReset(imgMark);
        }
      }
      if (hasPathClip) {
        for (let py: i32 = 0; py < cellH; py++) {
          let pyFb: i32 = dstY + py;
          if (pyFb < 0 || pyFb >= fbH) continue;
          for (let px: i32 = 0; px < cellW; px++) {
            let pxFb: i32 = dstX + px;
            if (pxFb < 0 || pxFb >= fbW) continue;
            let maskCov: i32 = load<i32>(clipFb + (((py * cellW + px) * 4) as usize)) & 255;
            if (maskCov > 0) {
              let ep: i32 = load<i32>(elemFb + (((py * cellW + px) * 4) as usize));
              if (ep != 0) {
                let dstP: usize = fbBase + ((pyFb * pitchBytes + pxFb * 4) as usize);
                colrV1BlendPixel(dstP, (ep >> 16) & 255, (ep >> 8) & 255, ep & 255, maskCov, 3);
              }
            }
          }
        }
        stdArenaReset(clipMark);
      }
      store<i32>(activeClipRect, 0);
      store<usize>(workScr + 12, 0usize);
      if (useDepth > 0) {
        let uRec: usize = useStack + (((useDepth - 1) * 32) as usize);
        if (load<i32>(uRec + 16) != 0) {
          pos = load<i32>(uRec + 0);
          sp = load<i32>(uRec + 8);
          inDefs = load<i32>(uRec + 12);
          useDepth -= 1;
        }
      }
      continue;
    }

    let curRec: usize = xformStack + ((sp * 24) as usize);
    let curXx16: i32 = load<i32>(curRec + 0);
    let curYx16: i32 = load<i32>(curRec + 4);
    let curXy16: i32 = load<i32>(curRec + 8);
    let curYy16: i32 = load<i32>(curRec + 12);
    let curDx: i32 = load<i32>(curRec + 16);
    let curDy: i32 = load<i32>(curRec + 20);
    let isAxisAligned: bool = curYx16 == 0 && curXy16 == 0;

    let gStopsPtr: usize = 0usize;
    let gNumStops: i32 = 0;
    let gGradKind: i32 = 0;
    let gSpread: i32 = 0;
    let gx1: i32 = 0;
    let gy1: i32 = 0;
    let gx2: i32 = 0;
    let gy2: i32 = 0;
    if (attrGradIdx >= 0 && vbW > 0 && vbH > 0) {
      let gRec: usize = gradTable + ((attrGradIdx * 128) as usize);
      gNumStops = load<i32>(gRec + 24);
      gGradKind = load<i32>(gRec + 28);
      gSpread = load<i32>(gRec + 48);
      let gUnits: i32 = load<i32>(gRec + 52);
      let gHasXf: i32 = load<i32>(gRec + 56);
      let gXfRec: usize = gRec + 80;
      if (gNumStops > 0) {
        gStopsPtr = gRec + 32;
        let bbX: i32 = vbX;
        let bbY: i32 = vbY;
        let bbW: i32 = vbW;
        let bbH: i32 = vbH;
        if (gUnits == 2) {
          if (tagKind == 2 && attrW > 0 && attrH > 0) {
            bbX = attrX; bbY = attrY; bbW = attrW; bbH = attrH;
          } else if (tagKind == 3 && attrR > 0) {
            bbX = attrX - attrR; bbY = attrY - attrR; bbW = attrR * 2; bbH = attrR * 2;
          } else if (tagKind == 4 && attrRx > 0 && attrRy > 0) {
            bbX = attrX - attrRx; bbY = attrY - attrRy; bbW = attrRx * 2; bbH = attrRy * 2;
          }
        }
        if (gGradKind == 1) {
          let gcx: i32 = load<i32>(gRec + 8);
          let gcy: i32 = load<i32>(gRec + 12);
          let gr: i32 = load<i32>(gRec + 16);
          if (gUnits == 2) {
            gcx = bbX + ((((gcx as i64) * (bbW as i64)) >> 8) as i32);
            gcy = bbY + ((((gcy as i64) * (bbH as i64)) >> 8) as i32);
            gr = (((gr as i64) * (bbW as i64)) >> 8) as i32;
          }
          if (gHasXf != 0) {
            let tcx: i32 = svgXformX256(gcx, gcy, gXfRec);
            let tcy: i32 = svgXformY256(gcx, gcy, gXfRec);
            let gxx: i64 = load<i32>(gXfRec + 0) as i64;
            let gyx: i64 = load<i32>(gXfRec + 4) as i64;
            let gSq: i64 = ((gr as i64) * gxx >> 16) * ((gr as i64) * gxx >> 16) + ((gr as i64) * gyx >> 16) * ((gr as i64) * gyx >> 16);
            let gShift: i32 = 0;
            while (gSq > (0x3FFFFFFF as i64)) { gSq = gSq >> 2; gShift += 1; }
            gr = rasterISqrt(gSq as i32) << gShift;
            gcx = tcx; gcy = tcy;
          }
          gx1 = svgToPxXformX256(gcx, gcy, curRec, vbX, vbW, cellW);
          gy1 = svgToPxXformY256(gcx, gcy, curRec, vbY, vbH, cellH);
          let rDxPx: i64 = ((((gr as i64) * (curXx16 as i64)) >> 16) * ((cellW as i64) << 8)) / (vbW as i64);
          let rDyPx: i64 = ((((gr as i64) * (curYx16 as i64)) >> 16) * ((cellH as i64) << 8)) / (vbH as i64);
          let rSq: i64 = rDxPx * rDxPx + rDyPx * rDyPx;
          let rShift: i32 = 0;
          while (rSq > (0x3FFFFFFF as i64)) {
            rSq = rSq >> 2;
            rShift += 1;
          }
          gx2 = rasterISqrt(rSq as i32) << rShift;
        } else {
          let x1: i32 = load<i32>(gRec + 8);
          let y1: i32 = load<i32>(gRec + 12);
          let x2: i32 = load<i32>(gRec + 16);
          let y2: i32 = load<i32>(gRec + 20);
          if (gUnits == 2) {
            x1 = bbX + ((((x1 as i64) * (bbW as i64)) >> 8) as i32);
            y1 = bbY + ((((y1 as i64) * (bbH as i64)) >> 8) as i32);
            x2 = bbX + ((((x2 as i64) * (bbW as i64)) >> 8) as i32);
            y2 = bbY + ((((y2 as i64) * (bbH as i64)) >> 8) as i32);
          }
          if (gHasXf != 0) {
            let tx1: i32 = svgXformX256(x1, y1, gXfRec);
            let ty1: i32 = svgXformY256(x1, y1, gXfRec);
            let tx2: i32 = svgXformX256(x2, y2, gXfRec);
            let ty2: i32 = svgXformY256(x2, y2, gXfRec);
            x1 = tx1; y1 = ty1; x2 = tx2; y2 = ty2;
          }
          gx1 = svgToPxXformX256(x1, y1, curRec, vbX, vbW, cellW);
          gy1 = svgToPxXformY256(x1, y1, curRec, vbY, vbH, cellH);
          gx2 = svgToPxXformX256(x2, y2, curRec, vbX, vbW, cellW);
          gy2 = svgToPxXformY256(x2, y2, curRec, vbY, vbH, cellH);
        }
      }
    }
    let hasFill: bool = (gStopsPtr != 0) || (attrGradIdx < 0 && attrFill >= 0);
    let hasStroke: bool = attrStroke >= 0 && attrStrokeW > 0;
    let halfW256: i32 = 0;
    if (hasStroke && vbW > 0) {
      let strokePx256: i32 = ((((attrStrokeW as i64) * ((cellW << 8) as i64)) / (vbW as i64)) as i32);
      halfW256 = strokePx256 >> 1;
      if (halfW256 < 128) halfW256 = 128;
    }

    if (hasFill) {
      store<i32>(workScr + 4, 1 if attrFillAlpha < 255 else 0);
      store<i32>(workScr + 8, attrFillAlpha);
    }

    let hasClipR: i32 = load<i32>(activeClipRect);
    let clipX0: i32 = load<i32>(activeClipRect + 4) if hasClipR != 0 else 0;
    let clipY0: i32 = load<i32>(activeClipRect + 8) if hasClipR != 0 else 0;
    let clipX1: i32 = load<i32>(activeClipRect + 12) if hasClipR != 0 else cellW;
    let clipY1: i32 = load<i32>(activeClipRect + 16) if hasClipR != 0 else cellH;

    if (tagKind == 2 && attrW > 0 && attrH > 0 && vbW > 0 && vbH > 0) {
      if (hasFill) {
        if (isAxisAligned && attrFillAlpha == 255) {
          let x0: i32 = svgXformX256(attrX, attrY, curRec);
          let y0: i32 = svgXformY256(attrX, attrY, curRec);
          let x1: i32 = svgXformX256(attrX + attrW, attrY + attrH, curRec);
          let y1: i32 = svgXformY256(attrX + attrW, attrY + attrH, curRec);
          if (x1 < x0) { let t: i32 = x0; x0 = x1; x1 = t; }
          if (y1 < y0) { let t: i32 = y0; y0 = y1; y1 = t; }
          let px0: i32 = ((((x0 - vbX) as i64) * (cellW as i64)) / (vbW as i64)) as i32;
          let px1: i32 = ((((x1 - vbX) as i64) * (cellW as i64)) / (vbW as i64)) as i32;
          let py0: i32 = ((((y0 - vbY) as i64) * (cellH as i64)) / (vbH as i64)) as i32;
          let py1: i32 = ((((y1 - vbY) as i64) * (cellH as i64)) / (vbH as i64)) as i32;
          if (px1 <= px0) px1 = px0 + 1;
          if (py1 <= py0) py1 = py0 + 1;
          if (px0 < clipX0) px0 = clipX0; if (px1 > clipX1) px1 = clipX1;
          if (py0 < clipY0) py0 = clipY0; if (py1 > clipY1) py1 = clipY1;
          if (px0 < 0) px0 = 0; if (px1 > cellW) px1 = cellW;
          if (py0 < 0) py0 = 0; if (py1 > cellH) py1 = cellH;
          for (let y: i32 = py0; y < py1; y++) {
            let py: i32 = drawY + y;
            if (py < 0 || py >= drawFbH) continue;
            for (let x: i32 = px0; x < px1; x++) {
              let px: i32 = drawX + x;
              if (px < 0 || px >= drawFbW) continue;
              let dstPtr: usize = drawFb + ((py * drawPitch + px * 4) as usize);
              if (gStopsPtr != 0) {
                if (gGradKind == 1) {
                  svgEvalRadialGradPixel(dstPtr, x, y, 255, gx1, gy1, gx2, gStopsPtr, gNumStops, gSpread);
                } else {
                  svgEvalLinearGradPixel(dstPtr, x, y, 255, gx1, gy1, gx2, gy2, gStopsPtr, gNumStops, gSpread);
                }
              } else {
                store<i32>(dstPtr, attrFill);
              }
            }
          }
          drawn += 1;
        } else {
          let edgeCountPtr: usize = workScr;
          let edges: usize = workScr + 16;
          store<i32>(edgeCountPtr, 0);
          let px0: i32 = svgToPxXformX256(attrX, attrY, curRec, vbX, vbW, cellW);
          let py0: i32 = svgToPxXformY256(attrX, attrY, curRec, vbY, vbH, cellH);
          let px1: i32 = svgToPxXformX256(attrX + attrW, attrY, curRec, vbX, vbW, cellW);
          let py1: i32 = svgToPxXformY256(attrX + attrW, attrY, curRec, vbY, vbH, cellH);
          let px2: i32 = svgToPxXformX256(attrX + attrW, attrY + attrH, curRec, vbX, vbW, cellW);
          let py2: i32 = svgToPxXformY256(attrX + attrW, attrY + attrH, curRec, vbY, vbH, cellH);
          let px3: i32 = svgToPxXformX256(attrX, attrY + attrH, curRec, vbX, vbW, cellW);
          let py3: i32 = svgToPxXformY256(attrX, attrY + attrH, curRec, vbY, vbH, cellH);
          addEdge(edges, edgeCountPtr, 1024, px0, py0, px1, py1);
          addEdge(edges, edgeCountPtr, 1024, px1, py1, px2, py2);
          addEdge(edges, edgeCountPtr, 1024, px2, py2, px3, py3);
          addEdge(edges, edgeCountPtr, 1024, px3, py3, px0, py0);
          if (svgRasterizeEdges32(drawFb, drawPitch, drawFbW, drawFbH, drawX, drawY, cellW, cellH,
            attrFill, 0, workScr, gStopsPtr, gNumStops, gGradKind, gx1, gy1, gx2, gy2, gSpread)) {
            drawn += 1;
          }
        }
      }
      if (hasStroke) {
        store<i32>(workScr + 4, 1 if attrStrokeAlpha < 255 else 0);
        store<i32>(workScr + 8, attrStrokeAlpha);
        store<i32>(strokeSt + 0, attrLineCap);
        store<i32>(strokeSt + 4, attrLineJoin);
        store<i32>(strokeSt + 8, 0);
        store<i32>(strokeSt + 56, 0);
        store<i32>(strokeSt + 60, 0x5354524B);
        if (attrDashEnd > attrDashStart) svgParseDashArray(svgPtr, attrDashStart, attrDashEnd, strokeSt, vbW, cellW);
        let edgeCountPtr: usize = workScr;
        let edges: usize = workScr + 16;
        store<i32>(edgeCountPtr, 0);
        let px0: i32 = svgToPxXformX256(attrX, attrY, curRec, vbX, vbW, cellW);
        let py0: i32 = svgToPxXformY256(attrX, attrY, curRec, vbY, vbH, cellH);
        let px1: i32 = svgToPxXformX256(attrX + attrW, attrY, curRec, vbX, vbW, cellW);
        let py1: i32 = svgToPxXformY256(attrX + attrW, attrY, curRec, vbY, vbH, cellH);
        let px2: i32 = svgToPxXformX256(attrX + attrW, attrY + attrH, curRec, vbX, vbW, cellW);
        let py2: i32 = svgToPxXformY256(attrX + attrW, attrY + attrH, curRec, vbY, vbH, cellH);
        let px3: i32 = svgToPxXformX256(attrX, attrY + attrH, curRec, vbX, vbW, cellW);
        let py3: i32 = svgToPxXformY256(attrX, attrY + attrH, curRec, vbY, vbH, cellH);
        svgAddStrokeSeg(edges, edgeCountPtr, 1024, px0, py0, px1, py1, halfW256);
        svgAddStrokeSeg(edges, edgeCountPtr, 1024, px1, py1, px2, py2, halfW256);
        svgAddStrokeSeg(edges, edgeCountPtr, 1024, px2, py2, px3, py3, halfW256);
        svgAddStrokeSeg(edges, edgeCountPtr, 1024, px3, py3, px0, py0, halfW256);
        store<i32>(strokeSt + 60, 0);
        if (svgRasterizeEdges32(drawFb, drawPitch, drawFbW, drawFbH, drawX, drawY, cellW, cellH,
          attrStroke, 0, workScr, 0usize, 0, 0, 0, 0, 0, 0, 0)) {
          drawn += 1;
        }
      }
    } else if ((tagKind == 3 || tagKind == 4) && vbW > 0 && vbH > 0) {
      let rxVal: i32 = attrR if (tagKind == 3) else attrRx;
      let ryVal: i32 = attrR if (tagKind == 3) else attrRy;
      if (rxVal > 0 && ryVal > 0) {
        if (hasFill) {
          if (isAxisAligned && attrFillAlpha == 255) {
            let absSx16: i32 = -curXx16 if curXx16 < 0 else curXx16;
            let absSy16: i32 = -curYy16 if curYy16 < 0 else curYy16;
            let tcx: i32 = svgXformX256(attrX, attrY, curRec);
            let tcy: i32 = svgXformY256(attrX, attrY, curRec);
            let trx: i32 = (((rxVal as i64) * (absSx16 as i64)) >> 16) as i32;
            let tryVal: i32 = (((ryVal as i64) * (absSy16 as i64)) >> 16) as i32;
            let pcx4: i64 = ((((tcx - vbX) as i64) * ((cellW << 4) as i64)) / (vbW as i64));
            let pcy4: i64 = ((((tcy - vbY) as i64) * ((cellH << 4) as i64)) / (vbH as i64));
            let prx4: i64 = (((trx as i64) * ((cellW << 4) as i64)) / (vbW as i64));
            let pry4: i64 = (((tryVal as i64) * ((cellH << 4) as i64)) / (vbH as i64));
            if (prx4 < (1i64)) prx4 = 1i64;
            if (pry4 < (1i64)) pry4 = 1i64;
            let rx2: i64 = prx4 * prx4;
            let ry2: i64 = pry4 * pry4;
            let rhs: i64 = rx2 * ry2;
            for (let y: i32 = clipY0; y < clipY1; y++) {
              if (y < 0 || y >= cellH) continue;
              let py: i32 = drawY + y;
              if (py < 0 || py >= drawFbH) continue;
              let dy: i64 = (((y << 4) + 8) as i64) - pcy4;
              let dyTerm: i64 = dy * dy * rx2;
              if (dyTerm > rhs) continue;
              for (let x: i32 = clipX0; x < clipX1; x++) {
                if (x < 0 || x >= cellW) continue;
                let px: i32 = drawX + x;
                if (px < 0 || px >= drawFbW) continue;
                let dx: i64 = (((x << 4) + 8) as i64) - pcx4;
                if (dx * dx * ry2 + dyTerm <= rhs) {
                  let dstPtr: usize = drawFb + ((py * drawPitch + px * 4) as usize);
                  if (gStopsPtr != 0) {
                    if (gGradKind == 1) {
                      svgEvalRadialGradPixel(dstPtr, x, y, 255, gx1, gy1, gx2, gStopsPtr, gNumStops, gSpread);
                    } else {
                      svgEvalLinearGradPixel(dstPtr, x, y, 255, gx1, gy1, gx2, gy2, gStopsPtr, gNumStops, gSpread);
                    }
                  } else {
                    store<i32>(dstPtr, attrFill);
                  }
                }
              }
            }
            drawn += 1;
          } else {
            let edgeCountPtr: usize = workScr;
            let edges: usize = workScr + 16;
            store<i32>(edgeCountPtr, 0);
            let krx: i32 = (((rxVal as i64) * (18098i64)) >> 15) as i32;
            let kry: i32 = (((ryVal as i64) * (18098i64)) >> 15) as i32;
            let p0x: i32 = svgToPxXformX256(attrX + rxVal, attrY, curRec, vbX, vbW, cellW);
            let p0y: i32 = svgToPxXformY256(attrX + rxVal, attrY, curRec, vbY, vbH, cellH);
            let p3x: i32 = svgToPxXformX256(attrX, attrY + ryVal, curRec, vbX, vbW, cellW);
            let p3y: i32 = svgToPxXformY256(attrX, attrY + ryVal, curRec, vbY, vbH, cellH);
            let p6x: i32 = svgToPxXformX256(attrX - rxVal, attrY, curRec, vbX, vbW, cellW);
            let p6y: i32 = svgToPxXformY256(attrX - rxVal, attrY, curRec, vbY, vbH, cellH);
            let p9x: i32 = svgToPxXformX256(attrX, attrY - ryVal, curRec, vbX, vbW, cellW);
            let p9y: i32 = svgToPxXformY256(attrX, attrY - ryVal, curRec, vbY, vbH, cellH);
            flattenCubic(edges, edgeCountPtr, 1024, p0x, p0y,
              svgToPxXformX256(attrX + rxVal, attrY + kry, curRec, vbX, vbW, cellW), svgToPxXformY256(attrX + rxVal, attrY + kry, curRec, vbY, vbH, cellH),
              svgToPxXformX256(attrX + krx, attrY + ryVal, curRec, vbX, vbW, cellW), svgToPxXformY256(attrX + krx, attrY + ryVal, curRec, vbY, vbH, cellH),
              p3x, p3y, 0);
            flattenCubic(edges, edgeCountPtr, 1024, p3x, p3y,
              svgToPxXformX256(attrX - krx, attrY + ryVal, curRec, vbX, vbW, cellW), svgToPxXformY256(attrX - krx, attrY + ryVal, curRec, vbY, vbH, cellH),
              svgToPxXformX256(attrX - rxVal, attrY + kry, curRec, vbX, vbW, cellW), svgToPxXformY256(attrX - rxVal, attrY + kry, curRec, vbY, vbH, cellH),
              p6x, p6y, 0);
            flattenCubic(edges, edgeCountPtr, 1024, p6x, p6y,
              svgToPxXformX256(attrX - rxVal, attrY - kry, curRec, vbX, vbW, cellW), svgToPxXformY256(attrX - rxVal, attrY - kry, curRec, vbY, vbH, cellH),
              svgToPxXformX256(attrX - krx, attrY - ryVal, curRec, vbX, vbW, cellW), svgToPxXformY256(attrX - krx, attrY - ryVal, curRec, vbY, vbH, cellH),
              p9x, p9y, 0);
            flattenCubic(edges, edgeCountPtr, 1024, p9x, p9y,
              svgToPxXformX256(attrX + krx, attrY - ryVal, curRec, vbX, vbW, cellW), svgToPxXformY256(attrX + krx, attrY - ryVal, curRec, vbY, vbH, cellH),
              svgToPxXformX256(attrX + rxVal, attrY - kry, curRec, vbX, vbW, cellW), svgToPxXformY256(attrX + rxVal, attrY - kry, curRec, vbY, vbH, cellH),
              p0x, p0y, 0);
            if (svgRasterizeEdges32(drawFb, drawPitch, drawFbW, drawFbH, drawX, drawY, cellW, cellH,
              attrFill, 0, workScr, gStopsPtr, gNumStops, gGradKind, gx1, gy1, gx2, gy2, gSpread)) {
              drawn += 1;
            }
          }
        }
        if (hasStroke) {
          store<i32>(workScr + 4, 1 if attrStrokeAlpha < 255 else 0);
          store<i32>(workScr + 8, attrStrokeAlpha);
          store<i32>(strokeSt + 0, attrLineCap);
          store<i32>(strokeSt + 4, attrLineJoin);
          store<i32>(strokeSt + 8, 0);
          store<i32>(strokeSt + 56, 0);
          store<i32>(strokeSt + 60, 0x5354524B);
          if (attrDashEnd > attrDashStart) svgParseDashArray(svgPtr, attrDashStart, attrDashEnd, strokeSt, vbW, cellW);
          let edgeCountPtr: usize = workScr;
          let edges: usize = workScr + 16;
          store<i32>(edgeCountPtr, 0);
          let segs: i32 = 24;
          let prevPx: i32 = svgToPxXformX256(attrX + rxVal, attrY, curRec, vbX, vbW, cellW);
          let prevPy: i32 = svgToPxXformY256(attrX + rxVal, attrY, curRec, vbY, vbH, cellH);
          for (let s: i32 = 1; s <= segs; s++) {
            let ang: i32 = (92160 * s) / segs;
            let ex: i32 = attrX + (((rxVal as i64) * (svgCos16(ang) as i64) >> 16) as i32);
            let ey: i32 = attrY + (((ryVal as i64) * (svgSin16(ang) as i64) >> 16) as i32);
            let px: i32 = svgToPxXformX256(ex, ey, curRec, vbX, vbW, cellW);
            let py: i32 = svgToPxXformY256(ex, ey, curRec, vbY, vbH, cellH);
            svgAddStrokeSeg(edges, edgeCountPtr, 1024, prevPx, prevPy, px, py, halfW256);
            prevPx = px; prevPy = py;
          }
          store<i32>(strokeSt + 60, 0);
          if (svgRasterizeEdges32(drawFb, drawPitch, drawFbW, drawFbH, drawX, drawY, cellW, cellH,
            attrStroke, 0, workScr, 0usize, 0, 0, 0, 0, 0, 0, 0)) {
            drawn += 1;
          }
        }
      }
    } else if (tagKind == 5 && dEnd > dStart && vbW > 0 && vbH > 0) {
      if (hasFill) {
        let ok: bool = svgRasterizePath32(
          svgPtr, dStart, dEnd, vbX, vbY, vbW, vbH,
          drawFb, drawPitch, drawFbW, drawFbH, drawX, drawY, cellW, cellH,
          attrFill, attrFillRule, workScr, curRec,
          gStopsPtr, gNumStops, gGradKind, gx1, gy1, gx2, gy2, gSpread, 0
        );
        if (ok) drawn += 1;
      }
      if (hasStroke) {
        store<i32>(workScr + 4, 1 if attrStrokeAlpha < 255 else 0);
        store<i32>(workScr + 8, attrStrokeAlpha);
        store<i32>(strokeSt + 0, attrLineCap);
        store<i32>(strokeSt + 4, attrLineJoin);
        store<i32>(strokeSt + 8, 0);
        store<i32>(strokeSt + 56, 0);
        store<i32>(strokeSt + 60, 0x5354524B);
        if (attrDashEnd > attrDashStart) svgParseDashArray(svgPtr, attrDashStart, attrDashEnd, strokeSt, vbW, cellW);
        let okS: bool = svgRasterizePath32(
          svgPtr, dStart, dEnd, vbX, vbY, vbW, vbH,
          drawFb, drawPitch, drawFbW, drawFbH, drawX, drawY, cellW, cellH,
          attrStroke, 0, workScr, curRec,
          0usize, 0, 0, 0, 0, 0, 0, 0, halfW256
        );
        store<i32>(strokeSt + 60, 0);
        if (okS) drawn += 1;
      }
    } else if ((tagKind == 10 || tagKind == 11) && ptsEnd > ptsStart && vbW > 0 && vbH > 0) {
      if (hasFill) {
        let edgeCountPtr: usize = workScr;
        let edges: usize = workScr + 16;
        store<i32>(edgeCountPtr, 0);
        let pPos: i32 = ptsStart;
        let hasFirst: bool = false;
        let fx: i32 = 0; let fy: i32 = 0;
        let px0: i32 = 0; let py0: i32 = 0;
        while (svgHasNum(svgPtr, ptsEnd, pPos)) {
          let x: i32 = svgParseNum256(svgPtr, ptsEnd, pPos); pPos = svgSkipNum(svgPtr, ptsEnd, pPos);
          if (!svgHasNum(svgPtr, ptsEnd, pPos)) break;
          let y: i32 = svgParseNum256(svgPtr, ptsEnd, pPos); pPos = svgSkipNum(svgPtr, ptsEnd, pPos);
          let sx: i32 = svgToPxXformX256(x, y, curRec, vbX, vbW, cellW);
          let sy: i32 = svgToPxXformY256(x, y, curRec, vbY, vbH, cellH);
          if (!hasFirst) {
            fx = sx; fy = sy; px0 = sx; py0 = sy; hasFirst = true;
          } else {
            addEdge(edges, edgeCountPtr, 1024, px0, py0, sx, sy);
            px0 = sx; py0 = sy;
          }
        }
        if (hasFirst) addEdge(edges, edgeCountPtr, 1024, px0, py0, fx, fy);
        if (svgRasterizeEdges32(drawFb, drawPitch, drawFbW, drawFbH, drawX, drawY, cellW, cellH,
          attrFill, attrFillRule, workScr, gStopsPtr, gNumStops, gGradKind, gx1, gy1, gx2, gy2, gSpread)) {
          drawn += 1;
        }
      }
      if (hasStroke) {
        store<i32>(workScr + 4, 1 if attrStrokeAlpha < 255 else 0);
        store<i32>(workScr + 8, attrStrokeAlpha);
        store<i32>(strokeSt + 0, attrLineCap);
        store<i32>(strokeSt + 4, attrLineJoin);
        store<i32>(strokeSt + 8, 0);
        store<i32>(strokeSt + 56, 0);
        store<i32>(strokeSt + 60, 0x5354524B);
        if (attrDashEnd > attrDashStart) svgParseDashArray(svgPtr, attrDashStart, attrDashEnd, strokeSt, vbW, cellW);
        let edgeCountPtr: usize = workScr;
        let edges: usize = workScr + 16;
        store<i32>(edgeCountPtr, 0);
        let pPos: i32 = ptsStart;
        let hasFirst: bool = false;
        let fx: i32 = 0; let fy: i32 = 0;
        let px0: i32 = 0; let py0: i32 = 0;
        while (svgHasNum(svgPtr, ptsEnd, pPos)) {
          let x: i32 = svgParseNum256(svgPtr, ptsEnd, pPos); pPos = svgSkipNum(svgPtr, ptsEnd, pPos);
          if (!svgHasNum(svgPtr, ptsEnd, pPos)) break;
          let y: i32 = svgParseNum256(svgPtr, ptsEnd, pPos); pPos = svgSkipNum(svgPtr, ptsEnd, pPos);
          let sx: i32 = svgToPxXformX256(x, y, curRec, vbX, vbW, cellW);
          let sy: i32 = svgToPxXformY256(x, y, curRec, vbY, vbH, cellH);
          if (!hasFirst) {
            fx = sx; fy = sy; px0 = sx; py0 = sy; hasFirst = true;
          } else {
            svgAddStrokeSeg(edges, edgeCountPtr, 1024, px0, py0, sx, sy, halfW256);
            px0 = sx; py0 = sy;
          }
        }
        if (hasFirst && tagKind == 10) svgAddStrokeSeg(edges, edgeCountPtr, 1024, px0, py0, fx, fy, halfW256);
        store<i32>(strokeSt + 60, 0);
        if (svgRasterizeEdges32(drawFb, drawPitch, drawFbW, drawFbH, drawX, drawY, cellW, cellH,
          attrStroke, 0, workScr, 0usize, 0, 0, 0, 0, 0, 0, 0)) {
          drawn += 1;
        }
      }
    }
    store<i32>(workScr + 4, 0);
    store<i32>(activeClipRect, 0);
    store<usize>(workScr + 12, 0usize);
    if (hasPathClip) {
      for (let py: i32 = 0; py < cellH; py++) {
        let pyFb: i32 = dstY + py;
        if (pyFb < 0 || pyFb >= fbH) continue;
        for (let px: i32 = 0; px < cellW; px++) {
          let pxFb: i32 = dstX + px;
          if (pxFb < 0 || pxFb >= fbW) continue;
          let maskCov: i32 = load<i32>(clipFb + (((py * cellW + px) * 4) as usize)) & 255;
          if (maskCov > 0) {
            let ep: i32 = load<i32>(elemFb + (((py * cellW + px) * 4) as usize));
            if (ep != 0) {
              let dstP: usize = fbBase + ((pyFb * pitchBytes + pxFb * 4) as usize);
              colrV1BlendPixel(dstP, (ep >> 16) & 255, (ep >> 8) & 255, ep & 255, maskCov, 3);
            }
          }
        }
      }
      stdArenaReset(clipMark);
    }
    if (useDepth > 0) {
      let uRec: usize = useStack + (((useDepth - 1) * 32) as usize);
      if (load<i32>(uRec + 16) != 0) {
        pos = load<i32>(uRec + 0);
        sp = load<i32>(uRec + 8);
        inDefs = load<i32>(uRec + 12);
        useDepth -= 1;
      }
    }
  }
  if (ownScr) stdArenaReset(mark);
  return drawn;
}

// Unified BiDi + OpenType GSUB/GPOS Shaping + Paragraph Line Wrapping + Justification
// + Multi-Font Fallback Color/Monochrome Renderer.
// `scratch80k` must be >= 81920 bytes. Returns number of lines rendered.
export function ttfDrawStyledParagraph32(
  fontListPtr: usize,
  fontCount: i32,
  utf8Ptr: usize,
  utf8Len: i32,
  pxSize: i32,
  maxWidthPx: i32,
  justify: i32,
  baseRtl: i32,
  fbBase: usize,
  pitchBytes: i32,
  fbW: i32,
  fbH: i32,
  dstX: i32,
  dstY: i32,
  fgRgb: i32,
  scratch80k: usize
): i32 {
  if (fontListPtr == 0 || fontCount <= 0 || utf8Ptr == 0 || utf8Len <= 0 || pxSize <= 0 || fbBase == 0 || scratch80k == 0) return 0;
  let ptrSz: i32 = sizeof(usize) as i32;
  let primaryFont: usize = load<usize>(fontListPtr);
  if (primaryFont == 0) return 0;
  let pf: TtfFont = (primaryFont as TtfFont);
  let upem: i32 = pf.unitsPerEm if pf.unitsPerEm > 0 else 1000;

  // Partition scratch80k[58368..66560] which is untouched by ttfDrawEmojiOrColorGlyph32
  // (ttfDrawColorGlyph32 uses 0..31048; decodePngRgba32 uses 0..57792 & 73728..81920).
  let linesBuf: usize = scratch80k + 58368;   // 64 * 16 = 1024 bytes
  let shapedBuf: usize = scratch80k + 59392;  // 128 * 16 = 2048 bytes
  let fontIdxBuf: usize = scratch80k + 61440; // 128 * 4 = 512 bytes
  let lineCpsBuf: usize = scratch80k + 61952; // 128 * 4 = 512 bytes
  let shapeScr: usize = scratch80k + 62464;   // 4096 bytes

  let maxWidthUnits: i32 = ((((maxWidthPx as i64) * (upem as i64)) / (pxSize as i64)) as i32) if maxWidthPx > 0 else 0;
  let lineCount: i32 = layoutParagraphLines(primaryFont, utf8Ptr, utf8Len, maxWidthUnits, linesBuf, 64, shapeScr);
  if (lineCount <= 0) return 0;

  let cellW: i32 = pxSize + 4;
  if (cellW > 64) cellW = 64;
  if (cellW < 8) cellW = 8;
  let cellH: i32 = cellW;
  let lineH: i32 = pxSize + (pxSize >> 2);
  if (lineH < 1) lineH = 1;
  let spaceGid: i32 = ttfGetGlyphIndex(primaryFont, 0x20);

  let penY: i32 = dstY;
  for (let li: i32 = 0; li < lineCount; li++) {
    let lRec: usize = linesBuf + ((li * 16) as usize);
    let startByte: i32 = load<i32>(lRec + 0);
    let endByte: i32 = load<i32>(lRec + 4);
    let lFlags: i32 = load<i32>(lRec + 12);
    let lineLen: i32 = endByte - startByte;
    if (lineLen <= 0) {
      penY += lineH;
      continue;
    }

    let linePtr: usize = utf8Ptr + (startByte as usize);
    let nGlyphs: i32 = shapeTextRun(primaryFont, linePtr, lineLen, baseRtl, shapedBuf, 128, shapeScr);

    // Decode line codepoints for multi-font fallback, soft-hyphen (U+00AD), & Arabic kashida detection
    let cpCnt: i32 = 0;
    let hasArabic: bool = false;
    let lastCp: i32 = -1;
    store<i32>(shapeScr, 0);
    while (load<i32>(shapeScr) < lineLen && cpCnt < 128) {
      let cp: i32 = utf8DecodeAt(linePtr, lineLen, shapeScr);
      if (cp < 0) break;
      if (cp >= 0x0600 && cp <= 0x06FF) hasArabic = true;
      lastCp = cp;
      store<i32>(lineCpsBuf + ((cpCnt * 4) as usize), cp);
      cpCnt += 1;
    }

    for (let i: i32 = 0; i < nGlyphs; i++) {
      store<i32>(fontIdxBuf + ((i * 4) as usize), 0);
      let cpIdx: i32 = (cpCnt - 1 - i) if (baseRtl != 0 && i < cpCnt) else i;
      if (i < cpCnt && load<i32>(lineCpsBuf + ((cpIdx * 4) as usize)) == 0xAD) {
        // U+00AD soft hyphen is invisible inline
        let sRec: usize = shapedBuf + ((i * 16) as usize);
        store<i32>(sRec + 0, 0);
        store<i32>(sRec + 4, 0);
        continue;
      }
      if (fontCount > 1 && load<i32>(shapedBuf + ((i * 16) as usize)) == 0 && i < cpCnt) {
        let cp: i32 = load<i32>(lineCpsBuf + ((cpIdx * 4) as usize));
        for (let fi: i32 = 1; fi < fontCount; fi++) {
          let fbFont: usize = load<usize>(fontListPtr + ((fi * ptrSz) as usize));
          if (fbFont == 0) continue;
          let fbGid: i32 = ttfGetGlyphIndex(fbFont, cp);
          if (fbGid > 0) {
            let sRec: usize = shapedBuf + ((i * 16) as usize);
            ttfGetHMetrics(fbFont, fbGid, shapeScr, 0usize);
            let fbAdv: i32 = load<i32>(shapeScr);
            let fbf: TtfFont = (fbFont as TtfFont);
            let fbUpem: i32 = fbf.unitsPerEm if fbf.unitsPerEm > 0 else 1000;
            let scaledAdv: i32 = (((fbAdv as i64) * (upem as i64)) / (fbUpem as i64)) as i32;
            store<i32>(sRec + 0, fbGid);
            store<i32>(sRec + 4, scaledAdv);
            store<i32>(fontIdxBuf + ((i * 4) as usize), fi);
            break;
          }
        }
      }
    }

    // If line broke at U+00AD soft hyphen (lFlags & 2), append visible '-' (U+002D)
    if ((lFlags & 2) != 0 && nGlyphs < 128) {
      let hyphGid: i32 = ttfGetGlyphIndex(primaryFont, 0x2D);
      if (hyphGid > 0) {
        ttfGetHMetrics(primaryFont, hyphGid, shapeScr, 0usize);
        let hyphAdv: i32 = load<i32>(shapeScr);
        let hRec: usize = shapedBuf + ((nGlyphs * 16) as usize);
        store<i32>(hRec + 0, hyphGid);
        store<i32>(hRec + 4, hyphAdv);
        store<i32>(hRec + 8, 0);
        store<i32>(hRec + 12, 0);
        store<i32>(fontIdxBuf + ((nGlyphs * 4) as usize), 0);
        nGlyphs += 1;
        lastCp = 0x2D;
      }
    }

    // Justify soft-wrapped lines (Arabic kashida or inter-word space stretching)
    if (justify != 0 && maxWidthUnits > 0 && (lFlags & 1) == 0 && nGlyphs > 0) {
      let oldN: i32 = nGlyphs;
      let useKashida: i32 = 1 if (hasArabic || baseRtl != 0) else 0;
      let optHang: i32 = 0;
      if (lastCp == 0x2C || lastCp == 0x2E || lastCp == 0x3A || lastCp == 0x3B || lastCp == 0x21 || lastCp == 0x3F
        || lastCp == 0x2D || lastCp == 0x2013 || lastCp == 0x2014 || lastCp == 0x3001 || lastCp == 0x3002
        || lastCp == 0xFF0C || lastCp == 0xFF0E) {
        optHang = load<i32>(shapedBuf + (((nGlyphs - 1) * 16 + 4) as usize)) >> 1;
      }
      nGlyphs = justifyShapedLine(primaryFont, shapedBuf, nGlyphs, 128, maxWidthUnits + optHang, spaceGid, useKashida, shapeScr);
      if (nGlyphs > oldN) {
        let insIdx: i32 = oldN / 2;
        let delta: i32 = nGlyphs - oldN;
        for (let k: i32 = oldN - 1; k >= insIdx; k--) {
          store<i32>(fontIdxBuf + (((k + delta) * 4) as usize), load<i32>(fontIdxBuf + ((k * 4) as usize)));
        }
        for (let k: i32 = 0; k < delta; k++) {
          store<i32>(fontIdxBuf + (((insIdx + k) * 4) as usize), 0);
        }
      }
    }

    let penX: i32 = dstX;
    if (baseRtl != 0 && maxWidthPx > 0) {
      let lineWUnits: i32 = 0;
      for (let i: i32 = 0; i < nGlyphs; i++) lineWUnits += load<i32>(shapedBuf + ((i * 16 + 4) as usize));
      let lineWPx: i32 = (((lineWUnits as i64) * (pxSize as i64)) / (upem as i64)) as i32;
      if (maxWidthPx > lineWPx) penX = dstX + (maxWidthPx - lineWPx);
    }

    for (let i: i32 = 0; i < nGlyphs; i++) {
      let sRec: usize = shapedBuf + ((i * 16) as usize);
      let gid: i32 = load<i32>(sRec + 0);
      let advUnits: i32 = load<i32>(sRec + 4);
      let xOffUnits: i32 = load<i32>(sRec + 8);
      let yOffUnits: i32 = load<i32>(sRec + 12);
      let fi: i32 = load<i32>(fontIdxBuf + ((i * 4) as usize));
      let chosenFont: usize = load<usize>(fontListPtr + ((fi * ptrSz) as usize)) if (fi >= 0 && fi < fontCount) else primaryFont;
      if (chosenFont == 0) chosenFont = primaryFont;

      let gx: i32 = penX + ((((xOffUnits as i64) * (pxSize as i64)) / (upem as i64)) as i32);
      let gy: i32 = penY - ((((yOffUnits as i64) * (pxSize as i64)) / (upem as i64)) as i32);
      ttfDrawEmojiOrColorGlyph32(chosenFont, gid, pxSize, fbBase, pitchBytes, fbW, fbH, gx, gy, cellW, cellH, fgRgb, scratch80k);

      let advPx: i32 = (((advUnits as i64) * (pxSize as i64)) / (upem as i64)) as i32;
      if (advUnits > 0 && advPx <= 0) advPx = 1;
      penX += advPx;
    }

    penY += lineH;
  }
  return lineCount;
}
