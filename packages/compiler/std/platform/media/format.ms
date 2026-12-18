// SPDX-License-Identifier: AGPL-3.0-or-later
// Transport-Agnostic Multimedia Format Descriptors & Sysmem-Style Constraint Negotiation.
// Zero-allocation: operates strictly on caller-provided structs.

import { KERR_INVAL, KERR_OK } from "../sys/core/types";

export const MEDIA_KIND_NONE: i32 = 0;
export const MEDIA_KIND_VIDEO: i32 = 1;
export const MEDIA_KIND_AUDIO: i32 = 2;
export const MEDIA_KIND_DATA: i32 = 3;

export const PIX_FMT_RGBA8: i32 = 1;
export const PIX_FMT_BGRA8: i32 = 2;
export const PIX_FMT_NV12: i32 = 3;
export const PIX_FMT_R8: i32 = 4;

export const COLOR_SRGB: i32 = 1;
export const COLOR_BT709: i32 = 2;
export const COLOR_LINEAR: i32 = 3;

export const AUD_FMT_F32: i32 = 1;
export const AUD_FMT_S16: i32 = 2;

export struct MediaFormat {
  kind: i32;
  pixelOrAudioFmt: i32;
  colorSpace: i32;
  width: i32;
  height: i32;
  strideBytes: i32;
  sampleRate: i32;
  channels: i32;
  framesPerBuf: i32;
  alignBytes: i32;
}

export struct MediaConstraints {
  kind: i32;
  fmtMask: i32;
  minWidth: i32;
  maxWidth: i32;
  minHeight: i32;
  maxHeight: i32;
  minSampleRate: i32;
  maxSampleRate: i32;
  channels: i32;
  alignBytes: i32;
}

export function mediaFmtBit(fmt: i32): i32 {
  if (fmt <= 0 || fmt >= 31) return 0;
  return 1 << fmt;
}

export function mediaFormatBytesPerPixel(pixFmt: i32): i32 {
  if (pixFmt == PIX_FMT_RGBA8 || pixFmt == PIX_FMT_BGRA8) return 4;
  if (pixFmt == PIX_FMT_NV12 || pixFmt == PIX_FMT_R8) return 1;
  return 0;
}

export function mediaFormatStride(width: i32, pixFmt: i32, alignBytes: i32): i32 {
  if (width <= 0) return 0;
  let bpp: i32 = mediaFormatBytesPerPixel(pixFmt);
  if (bpp <= 0) return 0;
  let raw: i32 = width * bpp;
  let a: i32 = alignBytes if alignBytes > 1 else 1;
  let rem: i32 = raw % a;
  return raw if rem == 0 else (raw + (a - rem));
}

export function mediaFormatTotalBytes(fmtPtr: usize): i32 {
  if (fmtPtr == 0) return 0;
  let f: MediaFormat = (fmtPtr as MediaFormat);
  if (f.kind == MEDIA_KIND_VIDEO) {
    if (f.width <= 0 || f.height <= 0) return 0;
    let stride: i32 = f.strideBytes if f.strideBytes > 0 else mediaFormatStride(f.width, f.pixelOrAudioFmt, f.alignBytes);
    if (stride <= 0) return 0;
    if (f.pixelOrAudioFmt == PIX_FMT_NV12) {
      return (stride * f.height * 3) / 2;
    }
    return stride * f.height;
  }
  if (f.kind == MEDIA_KIND_AUDIO) {
    if (f.framesPerBuf <= 0 || f.channels <= 0) return 0;
    let bps: i32 = 4 if f.pixelOrAudioFmt == AUD_FMT_F32 else (2 if f.pixelOrAudioFmt == AUD_FMT_S16 else 0);
    if (bps <= 0) return 0;
    return f.framesPerBuf * f.channels * bps;
  }
  if (f.kind == MEDIA_KIND_DATA) {
    return f.strideBytes if f.strideBytes > 0 else 0;
  }
  return 0;
}

export function mediaConstraintsNegotiate(aPtr: usize, bPtr: usize, outFmtPtr: usize): i32 {
  if (aPtr == 0 || bPtr == 0 || outFmtPtr == 0) return KERR_INVAL;
  let a: MediaConstraints = (aPtr as MediaConstraints);
  let b: MediaConstraints = (bPtr as MediaConstraints);
  if (a.kind == MEDIA_KIND_NONE || a.kind != b.kind) return KERR_INVAL;

  let commonMask: i32 = a.fmtMask & b.fmtMask;
  if (commonMask == 0) return KERR_INVAL;

  let chosenFmt: i32 = 0;
  for (let i: i32 = 1; i < 31; i++) {
    if ((commonMask & (1 << i)) != 0) {
      chosenFmt = i;
      break;
    }
  }
  if (chosenFmt == 0) return KERR_INVAL;

  let align: i32 = a.alignBytes if a.alignBytes > b.alignBytes else b.alignBytes;
  if (align <= 0) align = 1;

  let out: MediaFormat = (outFmtPtr as MediaFormat);
  out.kind = a.kind;
  out.pixelOrAudioFmt = chosenFmt;
  out.colorSpace = COLOR_SRGB if a.kind == MEDIA_KIND_VIDEO else 0;
  out.width = 0;
  out.height = 0;
  out.strideBytes = 0;
  out.sampleRate = 0;
  out.channels = 0;
  out.framesPerBuf = 0;
  out.alignBytes = align;

  if (a.kind == MEDIA_KIND_VIDEO) {
    let minW: i32 = a.minWidth if a.minWidth > b.minWidth else b.minWidth;
    let maxW: i32 = (a.maxWidth if a.maxWidth < b.maxWidth else b.maxWidth) if (a.maxWidth > 0 && b.maxWidth > 0) else (a.maxWidth if a.maxWidth > 0 else b.maxWidth);
    let minH: i32 = a.minHeight if a.minHeight > b.minHeight else b.minHeight;
    let maxH: i32 = (a.maxHeight if a.maxHeight < b.maxHeight else b.maxHeight) if (a.maxHeight > 0 && b.maxHeight > 0) else (a.maxHeight if a.maxHeight > 0 else b.maxHeight);

    if (maxW <= 0 || maxH <= 0 || minW > maxW || minH > maxH) return KERR_INVAL;
    let w: i32 = minW if minW > 0 else maxW;
    let h: i32 = minH if minH > 0 else maxH;
    let stride: i32 = mediaFormatStride(w, chosenFmt, align);
    if (stride <= 0) return KERR_INVAL;
    out.width = w;
    out.height = h;
    out.strideBytes = stride;
    return KERR_OK;
  }

  if (a.kind == MEDIA_KIND_AUDIO) {
    let minSr: i32 = a.minSampleRate if a.minSampleRate > b.minSampleRate else b.minSampleRate;
    let maxSr: i32 = (a.maxSampleRate if a.maxSampleRate < b.maxSampleRate else b.maxSampleRate) if (a.maxSampleRate > 0 && b.maxSampleRate > 0) else (a.maxSampleRate if a.maxSampleRate > 0 else b.maxSampleRate);
    if (maxSr <= 0 || minSr > maxSr) return KERR_INVAL;

    if (a.channels > 0 && b.channels > 0 && a.channels != b.channels) return KERR_INVAL;
    let ch: i32 = a.channels if a.channels > 0 else b.channels;
    if (ch <= 0) ch = 1;

    out.sampleRate = minSr if minSr > 0 else maxSr;
    out.channels = ch;
    out.framesPerBuf = 256;
    return KERR_OK;
  }

  return KERR_OK;
}
