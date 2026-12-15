// SPDX-License-Identifier: AGPL-3.0-or-later
// Fixed-memory Glyph Atlas Cache + High-level 32bpp Text Renderer.
// Works identically on bare-metal VBE framebuffers and WASM/host pixel buffers.
import { TtfFont } from "./ttf";
import { ttfBlitAlpha32, ttfRasterizeGlyph } from "./raster";
import { shapeTextRun } from "./shaper";

export struct GlyphAtlas {
  fontPtr: usize;
  pxSize: i32;
  cellW: i32;
  cellH: i32;
  capacity: i32;
  nextSlot: i32;
  slotKeys: usize;
  bitmapPool: usize;
  scratchBuf: usize;
  hits: i32;
  misses: i32;
}

export function glyphAtlasInit(
  atlasPtr: usize,
  fontPtr: usize,
  pxSize: i32,
  cellW: i32,
  cellH: i32,
  capacity: i32,
  slotKeys: usize,
  bitmapPool: usize,
  scratch32k: usize
): void {
  if (atlasPtr == 0) return;
  let a: GlyphAtlas = changetype<GlyphAtlas>(atlasPtr);
  a.fontPtr = fontPtr;
  a.pxSize = pxSize;
  a.cellW = cellW;
  a.cellH = cellH;
  a.capacity = capacity;
  a.nextSlot = 0;
  a.slotKeys = slotKeys;
  a.bitmapPool = bitmapPool;
  a.scratchBuf = scratch32k;
  a.hits = 0;
  a.misses = 0;
  for (let i: i32 = 0; i < capacity; i++) {
    store<i32>(slotKeys + ((i * 4) as usize), -1);
  }
}

export function glyphAtlasSetPxSize(atlasPtr: usize, pxSize: i32): void {
  if (atlasPtr == 0 || pxSize <= 0) return;
  changetype<GlyphAtlas>(atlasPtr).pxSize = pxSize;
}

export function glyphAtlasGetSub(atlasPtr: usize, glyphId: i32, subX: i32): usize {
  if (atlasPtr == 0 || glyphId < 0) return 0;
  let a: GlyphAtlas = changetype<GlyphAtlas>(atlasPtr);
  if (a.capacity <= 0 || a.slotKeys == 0 || a.bitmapPool == 0) return 0;

  let key: i32 = (glyphId << 10) | ((a.pxSize & 0xFF) << 2) | (subX & 3);
  for (let i: i32 = 0; i < a.capacity; i++) {
    if (load<i32>(a.slotKeys + ((i * 4) as usize)) == key) {
      a.hits += 1;
      return a.bitmapPool + ((i * a.cellW * a.cellH) as usize);
    }
  }

  // Cache miss -> rasterize into ring slot
  a.misses += 1;
  let slot: i32 = a.nextSlot;
  a.nextSlot = (slot + 1) % a.capacity;
  store<i32>(a.slotKeys + ((slot * 4) as usize), key);
  let bmp: usize = a.bitmapPool + ((slot * a.cellW * a.cellH) as usize);
  ttfRasterizeGlyph(a.fontPtr, glyphId, a.pxSize, bmp, a.cellW, a.cellH, a.scratchBuf);
  return bmp;
}

export function glyphAtlasGet(atlasPtr: usize, glyphId: i32): usize {
  return glyphAtlasGetSub(atlasPtr, glyphId, 0);
}

// Shape, BiDi-reorder, cache, and alpha-blend a UTF-8 string onto any 32bpp framebuffer.
// `scratch8k` must be >= 8192 bytes. Returns final pen X coordinate.
export function ttfDrawText32(
  atlasPtr: usize,
  fbBase: usize,
  pitchBytes: i32,
  fbW: i32,
  fbH: i32,
  startX: i32,
  startY: i32,
  utf8Ptr: usize,
  utf8Len: i32,
  rtlBase: i32,
  fgRgb: i32,
  scratch8k: usize
): i32 {
  if (atlasPtr == 0 || fbBase == 0 || utf8Ptr == 0 || utf8Len <= 0 || scratch8k == 0) return startX;
  let a: GlyphAtlas = changetype<GlyphAtlas>(atlasPtr);
  let f: TtfFont = changetype<TtfFont>(a.fontPtr);
  let upem: i32 = f.unitsPerEm > 0 ? f.unitsPerEm : 1000;

  let shapedOut: usize = scratch8k;         // up to 256 ShapedGlyph * 16 = 4096 bytes
  let shapeScratch: usize = scratch8k + 4096; // 4096 bytes
  let nGlyphs: i32 = shapeTextRun(a.fontPtr, utf8Ptr, utf8Len, rtlBase, shapedOut, 256, shapeScratch);

  let penX: i32 = startX;
  for (let i: i32 = 0; i < nGlyphs; i++) {
    let rec: usize = shapedOut + ((i * 16) as usize);
    let gid: i32 = load<i32>(rec + 0);
    let xAdvFu: i32 = load<i32>(rec + 4);
    let xOffFu: i32 = load<i32>(rec + 8);
    let yOffFu: i32 = load<i32>(rec + 12);

    let bmp: usize = glyphAtlasGet(atlasPtr, gid);
    if (bmp != 0) {
      let gx: i32 = penX + ((xOffFu * a.pxSize) / upem);
      let gy: i32 = startY - ((yOffFu * a.pxSize) / upem);
      ttfBlitAlpha32(fbBase, pitchBytes, fbW, fbH, gx, gy, bmp, a.cellW, a.cellH, fgRgb);
    }
    let advPx: i32 = (xAdvFu * a.pxSize) / upem;
    if (advPx <= 0 && xAdvFu > 0) advPx = 1;
    penX += advPx;
  }
  return penX;
}

// UAX #14 word-wrapping + per-line UAX #9 BiDi shaping & 32bpp rendering.
// Breaks lines at '\n', spaces, or hyphens when exceeding `maxWidthPx`.
// Returns total number of lines rendered.
export function ttfDrawWrappedText32(
  atlasPtr: usize,
  fbBase: usize,
  pitchBytes: i32,
  fbW: i32,
  fbH: i32,
  startX: i32,
  startY: i32,
  maxWidthPx: i32,
  lineHeightPx: i32,
  utf8Ptr: usize,
  utf8Len: i32,
  rtlBase: i32,
  fgRgb: i32,
  scratch8k: usize
): i32 {
  if (atlasPtr == 0 || fbBase == 0 || utf8Ptr == 0 || utf8Len <= 0 || scratch8k == 0) return 0;
  let a: GlyphAtlas = changetype<GlyphAtlas>(atlasPtr);
  let f: TtfFont = changetype<TtfFont>(a.fontPtr);
  let upem: i32 = f.unitsPerEm > 0 ? f.unitsPerEm : 1000;
  let approxAdvPx: i32 = (a.pxSize * 3) / 5;
  if (approxAdvPx <= 0) approxAdvPx = 1;

  let lines: i32 = 0;
  let lineStart: i32 = 0;
  let curY: i32 = startY;
  let lastBreak: i32 = -1;
  let curW: i32 = 0;
  let i: i32 = 0;

  while (i <= utf8Len) {
    let isEnd: bool = i == utf8Len;
    let b: i32 = isEnd ? 10 : (load<u8>(utf8Ptr + (i as usize)) as i32);
    if (!isEnd && (b == 32 || b == 45)) lastBreak = i + 1;

    if (!isEnd && b != 10 && b != 13) {
      // Advance UTF-8 character
      let seqLen: i32 = 1;
      if ((b & 0xE0) == 0xC0) seqLen = 2;
      else if ((b & 0xF0) == 0xE0) seqLen = 3;
      else if ((b & 0xF8) == 0xF0) seqLen = 4;
      curW += approxAdvPx;
      if (maxWidthPx > 0 && curW > maxWidthPx && lastBreak > lineStart) {
        let segLen: i32 = lastBreak - lineStart;
        ttfDrawText32(atlasPtr, fbBase, pitchBytes, fbW, fbH, startX, curY, utf8Ptr + (lineStart as usize), segLen, rtlBase, fgRgb, scratch8k);
        lines += 1;
        curY += lineHeightPx;
        lineStart = lastBreak;
        i = lastBreak;
        lastBreak = -1;
        curW = 0;
        continue;
      }
      i += seqLen;
      continue;
    }

    if (isEnd || b == 10) {
      let segLen: i32 = i - lineStart;
      if (segLen > 0) {
        ttfDrawText32(atlasPtr, fbBase, pitchBytes, fbW, fbH, startX, curY, utf8Ptr + (lineStart as usize), segLen, rtlBase, fgRgb, scratch8k);
        lines += 1;
        curY += lineHeightPx;
      }
      lineStart = i + 1;
      lastBreak = -1;
      curW = 0;
    }
    i += 1;
  }
  return lines;
}

// Interactive hit-testing: map pixel `targetX` to logical UTF-8 byte offset.
export function ttfHitTestText(
  fontPtr: usize,
  utf8Ptr: usize,
  utf8Len: i32,
  pxSize: i32,
  rtlBase: i32,
  targetX: i32,
  scratch8k: usize
): i32 {
  if (fontPtr == 0 || utf8Ptr == 0 || utf8Len <= 0 || scratch8k == 0 || targetX <= 0) return 0;
  let f: TtfFont = changetype<TtfFont>(fontPtr);
  let upem: i32 = f.unitsPerEm > 0 ? f.unitsPerEm : 1000;
  let shapedOut: usize = scratch8k;
  let shapeScratch: usize = scratch8k + 4096;
  let nGlyphs: i32 = shapeTextRun(fontPtr, utf8Ptr, utf8Len, rtlBase, shapedOut, 256, shapeScratch);
  if (nGlyphs <= 0) return 0;

  let penX: i32 = 0;
  let bestIdx: i32 = nGlyphs;
  for (let i: i32 = 0; i < nGlyphs; i++) {
    let advFu: i32 = load<i32>(shapedOut + ((i * 16 + 4) as usize));
    let advPx: i32 = (advFu * pxSize) / upem;
    if (advPx <= 0 && advFu > 0) advPx = 1;
    if (targetX < penX + (advPx >> 1)) {
      bestIdx = i;
      break;
    }
    penX += advPx;
  }
  let targetG: i32 = rtlBase != 0 ? (nGlyphs - bestIdx) : bestIdx;
  if (targetG < 0) targetG = 0;
  // Walk UTF-8 character boundaries up to targetG
  let bOff: i32 = 0;
  let g: i32 = 0;
  while (bOff < utf8Len && g < targetG) {
    let b: i32 = load<u8>(utf8Ptr + (bOff as usize)) as i32;
    let sl: i32 = 1;
    if ((b & 0xE0) == 0xC0) sl = 2;
    else if ((b & 0xF0) == 0xE0) sl = 3;
    else if ((b & 0xF8) == 0xF0) sl = 4;
    bOff += sl;
    g += 1;
  }
  return bOff;
}

// Compute visual caret X pixel coordinate for a logical UTF-8 `byteOffset`.
export function ttfCaretX(
  fontPtr: usize,
  utf8Ptr: usize,
  utf8Len: i32,
  pxSize: i32,
  rtlBase: i32,
  byteOffset: i32,
  scratch8k: usize
): i32 {
  if (fontPtr == 0 || utf8Ptr == 0 || utf8Len <= 0 || scratch8k == 0) return 0;
  let f: TtfFont = changetype<TtfFont>(fontPtr);
  let upem: i32 = f.unitsPerEm > 0 ? f.unitsPerEm : 1000;
  let shapedOut: usize = scratch8k;
  let shapeScratch: usize = scratch8k + 4096;
  let nGlyphs: i32 = shapeTextRun(fontPtr, utf8Ptr, utf8Len, rtlBase, shapedOut, 256, shapeScratch);

  let charIdx: i32 = 0;
  let off: i32 = 0;
  let limit: i32 = byteOffset < utf8Len ? byteOffset : utf8Len;
  while (off < limit) {
    let b: i32 = load<u8>(utf8Ptr + (off as usize)) as i32;
    let sl: i32 = 1;
    if ((b & 0xE0) == 0xC0) sl = 2;
    else if ((b & 0xF0) == 0xE0) sl = 3;
    else if ((b & 0xF8) == 0xF0) sl = 4;
    off += sl;
    charIdx += 1;
  }
  let visualIdx: i32 = rtlBase != 0 ? (nGlyphs - charIdx) : charIdx;
  if (visualIdx < 0) visualIdx = 0;
  if (visualIdx > nGlyphs) visualIdx = nGlyphs;
  let penX: i32 = 0;
  for (let i: i32 = 0; i < visualIdx; i++) {
    let advFu: i32 = load<i32>(shapedOut + ((i * 16 + 4) as usize));
    let advPx: i32 = (advFu * pxSize) / upem;
    if (advPx <= 0 && advFu > 0) advPx = 1;
    penX += advPx;
  }
  return penX;
}
