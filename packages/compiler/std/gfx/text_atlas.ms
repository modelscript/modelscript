// SPDX-License-Identifier: AGPL-3.0-or-later
// TrueType Glyph Atlas & 2D Text Renderer (ALPHA8 RHI texture + shelf packing).

import { stdAlloc } from "../alloc/arena";
import { TtfFont, ttfGetGlyphBox, ttfGetGlyphIndex, ttfGetHMetrics } from "../text/ttf";
import { ttfRasterizeGlyph } from "../text/raster";
import { GFX_FMT_ALPHA8, gfxCreateTexture, gfxTextureDataPtr } from "./rhi";
import { gfx2dDrawTexturedRect } from "./gfx2d";

export struct GfxGlyphEntry {
  codepoint: i32;
  x: i32;
  y: i32;
  w: i32;
  h: i32;
  bearingX: i32;
  bearingY: i32;
  advance: i32;
}

export struct GfxTextAtlas {
  devPtr: usize;
  fontPtr: usize;
  texId: i32;
  atlasW: i32;
  atlasH: i32;
  pxSize: i32;
  penX: i32;
  penY: i32;
  rowH: i32;
  entryListPtr: usize;
  entryCount: i32;
  entryCap: i32;
  scratchPtr: usize;
  glyphBufPtr: usize;
  glyphBufCap: i32;
  boxPtr: usize;
  advPtr: usize;
  lsbPtr: usize;
}

function scaleX24_8(x: i32, pxSize: i32, upem: i32): i32 {
  return ((x as i64 * (pxSize as i64) * (256 as i64)) / (upem as i64)) as i32;
}

function scaleY24_8(y: i32, ascent: i32, pxSize: i32, upem: i32): i32 {
  let yFromTop: i64 = ((ascent - y) as i64) * (pxSize as i64) * (256 as i64);
  return (yFromTop / (upem as i64)) as i32;
}

export fn gfxTextAtlasCreate(
  devPtr: usize,
  fontPtr: usize,
  atlasW: i32,
  atlasH: i32,
  pxSize: i32
): usize {
  if (devPtr == 0 || fontPtr == 0) return 0;
  let w: i32 = atlasW > 0 ? atlasW : 256;
  let h: i32 = atlasH > 0 ? atlasH : 256;
  let px: i32 = pxSize > 0 ? pxSize : 16;

  let texId: i32 = gfxCreateTexture(devPtr, w, h, GFX_FMT_ALPHA8);
  if (texId <= 0) return 0;

  let texData: usize = gfxTextureDataPtr(devPtr, texId);
  if (texData != 0) {
    let totalBytes: i32 = w * h;
    for (let i: i32 = 0; i < totalBytes; i += 1) {
      store<u8>(texData + (i as usize), 0 as u8);
    }
  }

  let entryCap: i32 = 256;
  let entryStride: i32 = sizeof(GfxGlyphEntry) as i32;
  let entryListPtr: usize = stdAlloc(entryCap * entryStride);

  let glyphDim: i32 = px * 2 + 16;
  if (glyphDim < 128) glyphDim = 128;
  let glyphBufCap: i32 = glyphDim * glyphDim;
  if (glyphBufCap < 16384) glyphBufCap = 16384;

  let atlasPtr: usize = stdAlloc(sizeof(GfxTextAtlas));
  let atlas: GfxTextAtlas = changetype<GfxTextAtlas>(atlasPtr);
  atlas.devPtr = devPtr;
  atlas.fontPtr = fontPtr;
  atlas.texId = texId;
  atlas.atlasW = w;
  atlas.atlasH = h;
  atlas.pxSize = px;
  atlas.penX = 0;
  atlas.penY = 0;
  atlas.rowH = 0;
  atlas.entryListPtr = entryListPtr;
  atlas.entryCount = 0;
  atlas.entryCap = entryCap;
  // ttfRasterizeGlyph requires >= 32768 bytes of scratch space.
  atlas.scratchPtr = stdAlloc(32768);
  atlas.glyphBufPtr = stdAlloc(glyphBufCap);
  atlas.glyphBufCap = glyphBufCap;
  atlas.boxPtr = stdAlloc(16);
  atlas.advPtr = stdAlloc(4);
  atlas.lsbPtr = stdAlloc(4);
  return atlasPtr;
}

export fn gfxTextAtlasGetOrRasterGlyph(atlasPtr: usize, codepoint: i32): usize {
  if (atlasPtr == 0) return 0;
  let atlas: GfxTextAtlas = changetype<GfxTextAtlas>(atlasPtr);
  let stride: i32 = sizeof(GfxGlyphEntry) as i32;

  for (let i: i32 = 0; i < atlas.entryCount; i += 1) {
    let ep: usize = atlas.entryListPtr + ((i * stride) as usize);
    let existing: GfxGlyphEntry = changetype<GfxGlyphEntry>(ep);
    if (existing.codepoint == codepoint) return ep;
  }

  if (atlas.entryCount >= atlas.entryCap) {
    let newCap: i32 = atlas.entryCap > 0 ? atlas.entryCap * 2 : 256;
    let newList: usize = stdAlloc(newCap * stride);
    let copyBytes: i32 = atlas.entryCount * stride;
    for (let i: i32 = 0; i < copyBytes; i += 1) {
      let off: usize = i as usize;
      store<u8>(newList + off, load<u8>(atlas.entryListPtr + off));
    }
    atlas.entryListPtr = newList;
    atlas.entryCap = newCap;
  }

  let font: TtfFont = changetype<TtfFont>(atlas.fontPtr);
  let upem: i32 = font.unitsPerEm > 0 ? font.unitsPerEm : 1000;
  let px: i32 = atlas.pxSize;

  let glyphId: i32 = ttfGetGlyphIndex(atlas.fontPtr, codepoint);
  ttfGetHMetrics(atlas.fontPtr, glyphId, atlas.advPtr, atlas.lsbPtr);
  let advFu: i32 = load<i32>(atlas.advPtr);
  let advancePx: i32 = (((advFu as i64) * (px as i64) + ((upem >> 1) as i64)) / (upem as i64)) as i32;
  if (advancePx <= 0 && advFu > 0) advancePx = 1;

  let gw: i32 = 0;
  let gh: i32 = 0;
  let bearingX: i32 = 0;
  let bearingY: i32 = 0;
  let ascentPx: i32 = (((font.ascent as i64) * (px as i64)) / (upem as i64)) as i32;

  let boxRc: i32 = ttfGetGlyphBox(atlas.fontPtr, glyphId, atlas.boxPtr);
  if (boxRc == 0) {
    let xMinFu: i32 = load<i32>(atlas.boxPtr + 0);
    let yMinFu: i32 = load<i32>(atlas.boxPtr + 4);
    let xMaxFu: i32 = load<i32>(atlas.boxPtr + 8);
    let yMaxFu: i32 = load<i32>(atlas.boxPtr + 12);

    let xMin24_8: i32 = scaleX24_8(xMinFu, px, upem);
    let xMax24_8: i32 = scaleX24_8(xMaxFu, px, upem);
    let yMax24_8: i32 = scaleY24_8(yMaxFu, font.ascent, px, upem);
    let yMin24_8: i32 = scaleY24_8(yMinFu, font.ascent, px, upem);

    let x0Px: i32 = xMin24_8 >> 8;
    let y0Px: i32 = yMax24_8 >> 8;
    let x1Px: i32 = (xMax24_8 >> 8) + 2;
    let y1Px: i32 = (yMin24_8 >> 8) + 1;

    gw = x1Px - x0Px;
    gh = y1Px - y0Px;
    if (gw < 1 && xMaxFu > xMinFu) gw = 1;
    if (gh < 1 && yMaxFu > yMinFu) gh = 1;
    bearingX = x0Px;
    bearingY = ascentPx - y0Px;
  } else if (font.cffOff >= 0 || font.cff2Off >= 0) {
    gw = advancePx > 0 ? advancePx + 2 : px;
    gh = px + (px >> 2);
    if (gh < 1) gh = 1;
    bearingX = 0;
    bearingY = ascentPx;
  }

  let gx: i32 = 0;
  let gy: i32 = 0;

  if (gw > 0 && gh > 0) {
    if (gw > 512) gw = 512;
    if (gw > atlas.atlasW) gw = atlas.atlasW;
    if (gh > atlas.atlasH) gh = atlas.atlasH;

    let needBytes: i32 = gw * gh;
    if (needBytes > atlas.glyphBufCap) {
      atlas.glyphBufPtr = stdAlloc(needBytes);
      atlas.glyphBufCap = needBytes;
    }

    if (atlas.penX + gw > atlas.atlasW) {
      atlas.penX = 0;
      atlas.penY += atlas.rowH;
      atlas.rowH = 0;
    }
    if (atlas.penX + gw > atlas.atlasW || atlas.penY + gh > atlas.atlasH) {
      return 0;
    }

    let rRc: i32 = ttfRasterizeGlyph(
      atlas.fontPtr,
      glyphId,
      px,
      atlas.glyphBufPtr,
      gw,
      gh,
      atlas.scratchPtr
    );
    if (rRc < 0) return 0;

    gx = atlas.penX;
    gy = atlas.penY;
    let texData: usize = gfxTextureDataPtr(atlas.devPtr, atlas.texId);
    if (texData != 0) {
      for (let row: i32 = 0; row < gh; row += 1) {
        let srcRow: usize = atlas.glyphBufPtr + ((row * gw) as usize);
        let dstRow: usize = texData + (((gy + row) * atlas.atlasW + gx) as usize);
        for (let col: i32 = 0; col < gw; col += 1) {
          store<u8>(dstRow + (col as usize), load<u8>(srcRow + (col as usize)));
        }
      }
    }

    let stepX: i32 = gw + 1;
    if (atlas.penX + stepX <= atlas.atlasW) {
      atlas.penX += stepX;
    } else {
      atlas.penX = atlas.atlasW;
    }
    let stepH: i32 = gh + 1;
    if (stepH > atlas.rowH) {
      atlas.rowH = stepH;
    }
  }

  let entryPtr: usize = atlas.entryListPtr + ((atlas.entryCount * stride) as usize);
  let entry: GfxGlyphEntry = changetype<GfxGlyphEntry>(entryPtr);
  entry.codepoint = codepoint;
  entry.x = gx;
  entry.y = gy;
  entry.w = gw;
  entry.h = gh;
  entry.bearingX = bearingX;
  entry.bearingY = bearingY;
  entry.advance = advancePx;
  atlas.entryCount += 1;
  return entryPtr;
}

export fn gfxTextAtlasDrawString(
  atlasPtr: usize,
  gfx2dPtr: usize,
  strPtr: usize,
  strLen: i32,
  x: f32,
  y: f32,
  r: f32,
  g: f32,
  b: f32,
  a: f32
): i32 {
  if (atlasPtr == 0 || gfx2dPtr == 0 || strPtr == 0 || strLen <= 0) return 0;
  let atlas: GfxTextAtlas = changetype<GfxTextAtlas>(atlasPtr);
  if (atlas.atlasW <= 0 || atlas.atlasH <= 0 || atlas.texId <= 0) return 0;

  let invW: f32 = (1.0 as f32) / (atlas.atlasW as f32);
  let invH: f32 = (1.0 as f32) / (atlas.atlasH as f32);
  let penX: f32 = x;
  let penY: f32 = y;
  let drawn: i32 = 0;
  let i: i32 = 0;

  while (i < strLen) {
    let b0: i32 = load<u8>(strPtr + (i as usize)) as i32;
    let cp: i32 = b0;
    if ((b0 & 0x80) == 0) {
      i += 1;
    } else if ((b0 & 0xE0) == 0xC0 && i + 1 < strLen) {
      let b1: i32 = load<u8>(strPtr + ((i + 1) as usize)) as i32;
      cp = ((b0 & 0x1F) << 6) | (b1 & 0x3F);
      i += 2;
    } else if ((b0 & 0xF0) == 0xE0 && i + 2 < strLen) {
      let b1: i32 = load<u8>(strPtr + ((i + 1) as usize)) as i32;
      let b2: i32 = load<u8>(strPtr + ((i + 2) as usize)) as i32;
      cp = ((b0 & 0x0F) << 12) | ((b1 & 0x3F) << 6) | (b2 & 0x3F);
      i += 3;
    } else if ((b0 & 0xF8) == 0xF0 && i + 3 < strLen) {
      let b1: i32 = load<u8>(strPtr + ((i + 1) as usize)) as i32;
      let b2: i32 = load<u8>(strPtr + ((i + 2) as usize)) as i32;
      let b3: i32 = load<u8>(strPtr + ((i + 3) as usize)) as i32;
      cp = ((b0 & 0x07) << 18) | ((b1 & 0x3F) << 12) | ((b2 & 0x3F) << 6) | (b3 & 0x3F);
      i += 4;
    } else {
      cp = 0xFFFD;
      i += 1;
    }

    if (cp == 13) continue;
    if (cp == 10) {
      penX = x;
      penY = penY + (atlas.pxSize as f32);
      continue;
    }

    let entryPtr: usize = gfxTextAtlasGetOrRasterGlyph(atlasPtr, cp);
    if (entryPtr == 0) continue;
    let entry: GfxGlyphEntry = changetype<GfxGlyphEntry>(entryPtr);

    if (entry.w > 0 && entry.h > 0) {
      let drawX: f32 = penX + (entry.bearingX as f32);
      let drawY: f32 = penY - (entry.bearingY as f32);
      let u0: f32 = (entry.x as f32) * invW;
      let v0: f32 = (entry.y as f32) * invH;
      let u1: f32 = ((entry.x + entry.w) as f32) * invW;
      let v1: f32 = ((entry.y + entry.h) as f32) * invH;

      gfx2dDrawTexturedRect(
        gfx2dPtr,
        atlas.texId,
        drawX,
        drawY,
        entry.w as f32,
        entry.h as f32,
        u0,
        v0,
        u1,
        v1,
        r,
        g,
        b,
        a
      );
      drawn += 1;
    }
    penX = penX + (entry.advance as f32);
  }
  return drawn;
}
