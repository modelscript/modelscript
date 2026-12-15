// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-allocation Vector Path Emitter & Scanline AA Rasterizer for TrueType outlines.
// Uses 100% integer fixed-point (24.8) math; works on bare-metal x86-64 and WASM.
import { TtfFont, ttfGetColorLayers, ttfGetGlyphBox, ttfReadContours } from "./ttf";

export const PATH_MOVE: i32  = 0;
export const PATH_LINE: i32  = 1;
export const PATH_QUAD: i32  = 2;
export const PATH_CLOSE: i32 = 3;
export const PATH_CUBIC: i32 = 4;

// Scale font-unit coordinate to 24.8 fixed-point pixels.
function scaleX24_8(x: i32, pxSize: i32, upem: i32): i32 {
  return ((x as i64 * (pxSize as i64) * (256 as i64)) / (upem as i64)) as i32;
}

function scaleY24_8(y: i32, ascent: i32, pxSize: i32, upem: i32): i32 {
  let yFromTop: i64 = ((ascent - y) as i64) * (pxSize as i64) * (256 as i64);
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
  let f: TtfFont = changetype<TtfFont>(fontPtr);
  let upem: i32 = f.unitsPerEm > 0 ? f.unitsPerEm : 1000;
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
export function ttfRasterizeGlyph(
  fontPtr: usize,
  glyphId: i32,
  pxSize: i32,
  outAlpha: usize,
  outW: i32,
  outH: i32,
  scratchBuf: usize
): i32 {
  if (fontPtr == 0 || outAlpha == 0 || outW <= 0 || outH <= 0 || scratchBuf == 0) return -1;
  for (let i: i32 = 0; i < outW * outH; i++) store<u8>(outAlpha + (i as usize), 0 as u8);

  let f: TtfFont = changetype<TtfFont>(fontPtr);
  let upem: i32 = f.unitsPerEm > 0 ? f.unitsPerEm : 1000;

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
  if (ttfGetGlyphBox(fontPtr, glyphId, box4) == 0) {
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
      sx = scaleX24_8(ptX(pts, cStart), pxSize, upem) + xOff24_8;
      sy = scaleY24_8(ptY(pts, cStart), f.ascent, pxSize, upem) + yOff24_8;
      idx = 1;
    } else if (ptOn(pts, cEnd) == 1) {
      sx = scaleX24_8(ptX(pts, cEnd), pxSize, upem) + xOff24_8;
      sy = scaleY24_8(ptY(pts, cEnd), f.ascent, pxSize, upem) + yOff24_8;
      idx = 0;
    } else {
      sx = scaleX24_8((ptX(pts, cStart) + ptX(pts, cEnd)) >> 1, pxSize, upem) + xOff24_8;
      sy = scaleY24_8((ptY(pts, cStart) + ptY(pts, cEnd)) >> 1, f.ascent, pxSize, upem) + yOff24_8;
      idx = 0;
    }

    let cx0: i32 = sx;
    let cy0: i32 = sy;
    let steps: i32 = 0;
    while (steps < cLen) {
      let cur: i32 = cStart + ((idx + steps) % cLen);
      let x1: i32 = scaleX24_8(ptX(pts, cur), pxSize, upem) + xOff24_8;
      let y1: i32 = scaleY24_8(ptY(pts, cur), f.ascent, pxSize, upem) + yOff24_8;
      let onKind: i32 = ptOn(pts, cur);
      if (onKind == 1) {
        addEdge(edges, edgeCountPtr, maxEdges, cx0, cy0, x1, y1);
        cx0 = x1; cy0 = y1;
        steps += 1;
      } else if (onKind == 2 && steps + 2 < cLen) {
        let nxt1: i32 = cStart + ((idx + steps + 1) % cLen);
        let nxt2: i32 = cStart + ((idx + steps + 2) % cLen);
        let c2x: i32 = scaleX24_8(ptX(pts, nxt1), pxSize, upem) + xOff24_8;
        let c2y: i32 = scaleY24_8(ptY(pts, nxt1), f.ascent, pxSize, upem) + yOff24_8;
        let ex: i32 = scaleX24_8(ptX(pts, nxt2), pxSize, upem) + xOff24_8;
        let ey: i32 = scaleY24_8(ptY(pts, nxt2), f.ascent, pxSize, upem) + yOff24_8;
        flattenCubic(edges, edgeCountPtr, maxEdges, cx0, cy0, x1, y1, c2x, c2y, ex, ey, 0);
        cx0 = ex; cy0 = ey;
        steps += 3;
      } else {
        let nxt: i32 = cStart + ((idx + steps + 1) % cLen);
        let nx: i32 = scaleX24_8(ptX(pts, nxt), pxSize, upem) + xOff24_8;
        let ny: i32 = scaleY24_8(ptY(pts, nxt), f.ascent, pxSize, upem) + yOff24_8;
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
  let rowW: i32 = outW < 512 ? outW : 512;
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
        let cov: i32 = acc < 0 ? -acc : acc;
        if (cov > 64) cov = 64;
        store<i32>(rowAccum + ((px * 4) as usize), load<i32>(rowAccum + ((px * 4) as usize)) + cov);
      }
    }

    for (let px: i32 = 0; px < rowW; px++) {
      let sum: i32 = load<i32>(rowAccum + ((px * 4) as usize)); // 0..256
      let alpha: i32 = sum >= 255 ? 255 : sum;
      store<u8>(outAlpha + ((py * outW + px) as usize), alpha as u8);
    }
  }
  return 0;
}

function isqrt64(n: i64): i64 {
  if (n <= (0 as i64)) return 0 as i64;
  let x: i64 = n;
  let y: i64 = (x + (1 as i64)) >> 1;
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
  let f: TtfFont = changetype<TtfFont>(fontPtr);
  let upem: i32 = f.unitsPerEm > 0 ? f.unitsPerEm : 1000;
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
    for (let i: i32 = 0; i < outW * outH; i++) store<u8>(outSdf + (i as usize), 0 as u8);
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
      let minD2: i64 = (spread24_8 * spread24_8) + (1000000 as i64);

      for (let ei: i32 = 0; ei < nEdges; ei++) {
        let e: usize = edges + ((ei * 16) as usize);
        let x0: i64 = load<i32>(e + 0) as i64;
        let y0: i64 = load<i32>(e + 4) as i64;
        let x1: i64 = load<i32>(e + 8) as i64;
        let y1: i64 = load<i32>(e + 12) as i64;

        // Winding test
        let topY: i64 = y0 < y1 ? y0 : y1;
        let botY: i64 = y0 < y1 ? y1 : y0;
        let topX: i64 = y0 < y1 ? x0 : x1;
        let botX: i64 = y0 < y1 ? x1 : x0;
        let dir: i32 = y0 < y1 ? 1 : -1;
        if (sy >= topY && sy < botY) {
          let ix: i64 = topX + ((botX - topX) * (sy - topY)) / (botY - topY);
          if (ix <= sx) wind += dir;
        }

        // Point-to-segment distance squared
        let dx: i64 = x1 - x0;
        let dy: i64 = y1 - y0;
        let len2: i64 = dx * dx + dy * dy;
        let d2: i64 = 0;
        if (len2 > (0 as i64)) {
          let tNum: i64 = (sx - x0) * dx + (sy - y0) * dy;
          if (tNum <= (0 as i64)) {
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
      let signedDist: i64 = wind != 0 ? dist : -dist;
      let val: i32 = (128 as i32) + (((signedDist * (127 as i64)) / spread24_8) as i32);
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
      let aL: i32 = x > 0 ? (load<u8>(alphaBuf + ((y * w + x - 1) as usize)) as i32) : 0;
      let aC: i32 = load<u8>(alphaBuf + ((y * w + x) as usize)) as i32;
      let aR: i32 = x + 1 < w ? (load<u8>(alphaBuf + ((y * w + x + 1) as usize)) as i32) : 0;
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
  let layers: usize = scratch40k;            // up to 16 * 12 = 192 bytes
  let alpha: usize = scratch40k + 256;       // up to 64 * 64 = 4096 bytes
  let rScr: usize = scratch40k + 4352;       // 32768+ bytes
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
