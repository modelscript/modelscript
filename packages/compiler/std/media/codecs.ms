// SPDX-License-Identifier: AGPL-3.0-or-later
// Zero-Allocation Media Codecs (QOI RGBA8, WAV RIFF/WAVE), Linear F32 Resampler,
// and MediaGraph Callback Nodes (Resampler + VirtIO-Sound Sink).

import { KERR_INVAL, KERR_NOSPC, KERR_OK, memZero } from "../sys/core/types";
import { virtioSndSubmitPcm } from "../sys/drv/virtio_snd";
import { AUD_FMT_F32, AUD_FMT_S16 } from "./format";
import { MediaNode, MediaNodeCallArgs } from "./graph";

const QOI_HEADER_SIZE: i32 = 14;
const QOI_END_SIZE: i32 = 8;
const WAV_HEADER_SIZE: i32 = 44;

// 256-byte QOI running pixel table (64 x i32) stored flat without heap allocation.
export struct QoiTable {
  w0: i64; w1: i64; w2: i64; w3: i64; w4: i64; w5: i64; w6: i64; w7: i64;
  w8: i64; w9: i64; w10: i64; w11: i64; w12: i64; w13: i64; w14: i64; w15: i64;
  w16: i64; w17: i64; w18: i64; w19: i64; w20: i64; w21: i64; w22: i64; w23: i64;
  w24: i64; w25: i64; w26: i64; w27: i64; w28: i64; w29: i64; w30: i64; w31: i64;
}

function writeU32Be(p: usize, v: i32): void {
  store<u8>(p + (0 as usize), ((v >> 24) & 255) as u8);
  store<u8>(p + (1 as usize), ((v >> 16) & 255) as u8);
  store<u8>(p + (2 as usize), ((v >> 8) & 255) as u8);
  store<u8>(p + (3 as usize), (v & 255) as u8);
}

function readU32Be(p: usize): i32 {
  return (
    ((load<u8>(p + (0 as usize)) as i32) << 24) |
    ((load<u8>(p + (1 as usize)) as i32) << 16) |
    ((load<u8>(p + (2 as usize)) as i32) << 8) |
    (load<u8>(p + (3 as usize)) as i32)
  );
}

function qoiHash(r: i32, g: i32, b: i32, a: i32): i32 {
  return (r * 3 + g * 5 + b * 7 + a * 11) & 63;
}

export fn mediaQoiEncode(
  rgbaPtr: usize,
  width: i32,
  height: i32,
  outPtr: usize,
  outCap: i32
): i32 {
  if (rgbaPtr == 0 || outPtr == 0 || width <= 0 || height <= 0) return KERR_INVAL;
  if (outCap < QOI_HEADER_SIZE + QOI_END_SIZE) return KERR_NOSPC;

  // Header: "qoif", width (BE), height (BE), channels=4, colorspace=0
  store<u8>(outPtr + (0 as usize), 0x71 as u8);
  store<u8>(outPtr + (1 as usize), 0x6F as u8);
  store<u8>(outPtr + (2 as usize), 0x69 as u8);
  store<u8>(outPtr + (3 as usize), 0x66 as u8);
  writeU32Be(outPtr + (4 as usize), width);
  writeU32Be(outPtr + (8 as usize), height);
  store<u8>(outPtr + (12 as usize), 4 as u8);
  store<u8>(outPtr + (13 as usize), 0 as u8);

  let tbl: QoiTable = QoiTable {};
  let tblPtr: usize = (&tbl.w0) as usize;
  memZero(tblPtr, 256);

  let pos: i32 = QOI_HEADER_SIZE;
  let totalPixels: i32 = width * height;
  let prevPx: i32 = 255 << 24; // r=0, g=0, b=0, a=255
  let run: i32 = 0;

  for (let i: i32 = 0; i < totalPixels; i++) {
    let px: i32 = load<i32>(rgbaPtr + ((i * 4) as usize));
    if (px == prevPx) {
      run += 1;
      if (run == 62 || i == totalPixels - 1) {
        if (pos >= outCap - QOI_END_SIZE) return KERR_NOSPC;
        store<u8>(outPtr + (pos as usize), (0xC0 | (run - 1)) as u8);
        pos += 1;
        run = 0;
      }
      continue;
    }

    if (run > 0) {
      if (pos >= outCap - QOI_END_SIZE) return KERR_NOSPC;
      store<u8>(outPtr + (pos as usize), (0xC0 | (run - 1)) as u8);
      pos += 1;
      run = 0;
    }

    let r: i32 = px & 255;
    let g: i32 = (px >> 8) & 255;
    let b: i32 = (px >> 16) & 255;
    let a: i32 = (px >> 24) & 255;
    let hIdx: i32 = qoiHash(r, g, b, a);
    let hOff: usize = (hIdx * 4) as usize;

    if (load<i32>(tblPtr + hOff) == px) {
      if (pos >= outCap - QOI_END_SIZE) return KERR_NOSPC;
      store<u8>(outPtr + (pos as usize), hIdx as u8);
      pos += 1;
    } else {
      store<i32>(tblPtr + hOff, px);
      let pr: i32 = prevPx & 255;
      let pg: i32 = (prevPx >> 8) & 255;
      let pb: i32 = (prevPx >> 16) & 255;
      let pa: i32 = (prevPx >> 24) & 255;
      if (a == pa) {
        let vr: i32 = r - pr;
        let vg: i32 = g - pg;
        let vb: i32 = b - pb;
        if (vr >= -2 && vr <= 1 && vg >= -2 && vg <= 1 && vb >= -2 && vb <= 1) {
          if (pos >= outCap - QOI_END_SIZE) return KERR_NOSPC;
          store<u8>(
            outPtr + (pos as usize),
            (0x40 | ((vr + 2) << 4) | ((vg + 2) << 2) | (vb + 2)) as u8
          );
          pos += 1;
        } else {
          if (pos + 4 > outCap - QOI_END_SIZE) return KERR_NOSPC;
          store<u8>(outPtr + (pos as usize), 0xFE as u8);
          store<u8>(outPtr + ((pos + 1) as usize), r as u8);
          store<u8>(outPtr + ((pos + 2) as usize), g as u8);
          store<u8>(outPtr + ((pos + 3) as usize), b as u8);
          pos += 4;
        }
      } else {
        if (pos + 5 > outCap - QOI_END_SIZE) return KERR_NOSPC;
        store<u8>(outPtr + (pos as usize), 0xFF as u8);
        store<u8>(outPtr + ((pos + 1) as usize), r as u8);
        store<u8>(outPtr + ((pos + 2) as usize), g as u8);
        store<u8>(outPtr + ((pos + 3) as usize), b as u8);
        store<u8>(outPtr + ((pos + 4) as usize), a as u8);
        pos += 5;
      }
    }
    prevPx = px;
  }

  if (pos + QOI_END_SIZE > outCap) return KERR_NOSPC;
  for (let i: i32 = 0; i < 7; i++) {
    store<u8>(outPtr + ((pos + i) as usize), 0 as u8);
  }
  store<u8>(outPtr + ((pos + 7) as usize), 1 as u8);
  return pos + QOI_END_SIZE;
}

export fn mediaQoiDecode(
  inPtr: usize,
  inBytes: i32,
  outRgbaPtr: usize,
  outCap: i32,
  outWidth: ptr<i32>,
  outHeight: ptr<i32>
): i32 {
  if (inPtr == 0 || outRgbaPtr == 0 || inBytes < QOI_HEADER_SIZE + QOI_END_SIZE) return KERR_INVAL;
  if (
    load<u8>(inPtr + (0 as usize)) != (0x71 as u8) ||
    load<u8>(inPtr + (1 as usize)) != (0x6F as u8) ||
    load<u8>(inPtr + (2 as usize)) != (0x69 as u8) ||
    load<u8>(inPtr + (3 as usize)) != (0x66 as u8)
  ) {
    return KERR_INVAL;
  }

  let w: i32 = readU32Be(inPtr + (4 as usize));
  let h: i32 = readU32Be(inPtr + (8 as usize));
  if (w <= 0 || h <= 0) return KERR_INVAL;
  let totalPixels: i32 = w * h;
  let totalBytes: i32 = totalPixels * 4;
  if (outCap < totalBytes) return KERR_NOSPC;

  if ((outWidth as usize) != 0) outWidth[0] = w;
  if ((outHeight as usize) != 0) outHeight[0] = h;

  let tbl: QoiTable = QoiTable {};
  let tblPtr: usize = (&tbl.w0) as usize;
  memZero(tblPtr, 256);

  let pos: i32 = QOI_HEADER_SIZE;
  let limit: i32 = inBytes - QOI_END_SIZE;
  let r: i32 = 0;
  let g: i32 = 0;
  let b: i32 = 0;
  let a: i32 = 255;
  let px: i32 = 255 << 24;
  let run: i32 = 0;

  for (let i: i32 = 0; i < totalPixels; i++) {
    if (run > 0) {
      run -= 1;
    } else if (pos < limit) {
      let b1: i32 = load<u8>(inPtr + (pos as usize)) as i32;
      pos += 1;
      if (b1 == 0xFE) {
        if (pos + 3 > limit) return KERR_INVAL;
        r = load<u8>(inPtr + (pos as usize)) as i32;
        g = load<u8>(inPtr + ((pos + 1) as usize)) as i32;
        b = load<u8>(inPtr + ((pos + 2) as usize)) as i32;
        pos += 3;
      } else if (b1 == 0xFF) {
        if (pos + 4 > limit) return KERR_INVAL;
        r = load<u8>(inPtr + (pos as usize)) as i32;
        g = load<u8>(inPtr + ((pos + 1) as usize)) as i32;
        b = load<u8>(inPtr + ((pos + 2) as usize)) as i32;
        a = load<u8>(inPtr + ((pos + 3) as usize)) as i32;
        pos += 4;
      } else if ((b1 & 0xC0) == 0x00) {
        let idxPx: i32 = load<i32>(tblPtr + (((b1 & 63) * 4) as usize));
        r = idxPx & 255;
        g = (idxPx >> 8) & 255;
        b = (idxPx >> 16) & 255;
        a = (idxPx >> 24) & 255;
      } else if ((b1 & 0xC0) == 0x40) {
        r = (r + ((b1 >> 4) & 3) - 2) & 255;
        g = (g + ((b1 >> 2) & 3) - 2) & 255;
        b = (b + (b1 & 3) - 2) & 255;
      } else if ((b1 & 0xC0) == 0x80) {
        if (pos >= limit) return KERR_INVAL;
        let b2: i32 = load<u8>(inPtr + (pos as usize)) as i32;
        pos += 1;
        let vg: i32 = (b1 & 0x3F) - 32;
        r = (r + vg - 8 + ((b2 >> 4) & 15)) & 255;
        g = (g + vg) & 255;
        b = (b + vg - 8 + (b2 & 15)) & 255;
      } else {
        run = b1 & 0x3F;
      }
      px = r | (g << 8) | (b << 16) | (a << 24);
      store<i32>(tblPtr + ((qoiHash(r, g, b, a) * 4) as usize), px);
    }
    store<i32>(outRgbaPtr + ((i * 4) as usize), px);
  }
  return totalBytes;
}

function writeU16Le(p: usize, v: i32): void {
  store<u8>(p + (0 as usize), (v & 255) as u8);
  store<u8>(p + (1 as usize), ((v >> 8) & 255) as u8);
}

export fn mediaWavWriteHeader(
  outPtr: usize,
  outCap: i32,
  sampleRate: i32,
  channels: i32,
  isFloat: i32,
  dataBytes: i32
): i32 {
  if (outPtr == 0 || sampleRate <= 0 || channels <= 0 || dataBytes < 0) return KERR_INVAL;
  if (outCap < WAV_HEADER_SIZE) return KERR_NOSPC;

  let bitsPerSample: i32 = isFloat != 0 ? 32 : 16;
  let blockAlign: i32 = (channels * bitsPerSample) >> 3;
  let byteRate: i32 = sampleRate * blockAlign;
  let audioFmtTag: i32 = isFloat != 0 ? 3 : 1; // IEEE_FLOAT=3, PCM=1

  // "RIFF"
  store<i32>(outPtr + (0 as usize), 0x46464952);
  store<i32>(outPtr + (4 as usize), 36 + dataBytes);
  // "WAVE"
  store<i32>(outPtr + (8 as usize), 0x45564157);
  // "fmt "
  store<i32>(outPtr + (12 as usize), 0x20746D66);
  store<i32>(outPtr + (16 as usize), 16);
  writeU16Le(outPtr + (20 as usize), audioFmtTag);
  writeU16Le(outPtr + (22 as usize), channels);
  store<i32>(outPtr + (24 as usize), sampleRate);
  store<i32>(outPtr + (28 as usize), byteRate);
  writeU16Le(outPtr + (32 as usize), blockAlign);
  writeU16Le(outPtr + (34 as usize), bitsPerSample);
  // "data"
  store<i32>(outPtr + (36 as usize), 0x61746164);
  store<i32>(outPtr + (40 as usize), dataBytes);
  return WAV_HEADER_SIZE;
}

export fn mediaWavParseHeader(
  inPtr: usize,
  inBytes: i32,
  outSampleRate: ptr<i32>,
  outChannels: ptr<i32>,
  outAudioFmt: ptr<i32>,
  outDataBytes: ptr<i32>
): i32 {
  if (inPtr == 0 || inBytes < WAV_HEADER_SIZE) return KERR_INVAL;
  if (load<i32>(inPtr + (0 as usize)) != 0x46464952) return KERR_INVAL; // "RIFF"
  if (load<i32>(inPtr + (8 as usize)) != 0x45564157) return KERR_INVAL; // "WAVE"
  if (load<i32>(inPtr + (12 as usize)) != 0x20746D66) return KERR_INVAL; // "fmt "
  if (load<i32>(inPtr + (36 as usize)) != 0x61746164) return KERR_INVAL; // "data"

  let fmtTag: i32 = (load<u8>(inPtr + (20 as usize)) as i32) |
    ((load<u8>(inPtr + (21 as usize)) as i32) << 8);
  let ch: i32 = (load<u8>(inPtr + (22 as usize)) as i32) |
    ((load<u8>(inPtr + (23 as usize)) as i32) << 8);
  let sr: i32 = load<i32>(inPtr + (24 as usize));
  let bps: i32 = (load<u8>(inPtr + (34 as usize)) as i32) |
    ((load<u8>(inPtr + (35 as usize)) as i32) << 8);
  let dataBytes: i32 = load<i32>(inPtr + (40 as usize));

  let audFmt: i32 = 0;
  if (fmtTag == 3 && bps == 32) audFmt = AUD_FMT_F32;
  else if (fmtTag == 1 && bps == 16) audFmt = AUD_FMT_S16;
  else return KERR_INVAL;

  if ((outSampleRate as usize) != 0) outSampleRate[0] = sr;
  if ((outChannels as usize) != 0) outChannels[0] = ch;
  if ((outAudioFmt as usize) != 0) outAudioFmt[0] = audFmt;
  if ((outDataBytes as usize) != 0) outDataBytes[0] = dataBytes;
  return WAV_HEADER_SIZE;
}

export fn mediaAudioResampleF32(
  srcPtr: usize,
  srcSamples: i32,
  dstPtr: usize,
  dstSamples: i32
): i32 {
  if (srcPtr == 0 || dstPtr == 0 || srcSamples <= 0 || dstSamples <= 0) return KERR_INVAL;
  if (dstSamples == 1 || srcSamples == 1) {
    let v0: f32 = load<f32>(srcPtr);
    for (let i: i32 = 0; i < dstSamples; i++) {
      store<f32>(dstPtr + ((i * 4) as usize), v0);
    }
    return dstSamples;
  }

  let scale: f32 = ((srcSamples - 1) as f32) / ((dstSamples - 1) as f32);
  for (let i: i32 = 0; i < dstSamples; i++) {
    let pos: f32 = (i as f32) * scale;
    let idx0: i32 = pos as i32;
    if (idx0 >= srcSamples - 1) {
      store<f32>(dstPtr + ((i * 4) as usize), load<f32>(srcPtr + (((srcSamples - 1) * 4) as usize)));
    } else {
      let frac: f32 = pos - (idx0 as f32);
      let s0: f32 = load<f32>(srcPtr + ((idx0 * 4) as usize));
      let s1: f32 = load<f32>(srcPtr + (((idx0 + 1) * 4) as usize));
      store<f32>(dstPtr + ((i * 4) as usize), s0 + (s1 - s0) * frac);
    }
  }
  return dstSamples;
}

export fn mediaNodeResampleCallback(argsPtr: usize): i32 {
  if (argsPtr == 0) return KERR_INVAL;
  let a: MediaNodeCallArgs = changetype<MediaNodeCallArgs>(argsPtr);
  if (a.in0Ptr == 0 || a.outPtr == 0 || a.in0Bytes <= 0 || a.outBytes <= 0) return KERR_INVAL;
  let srcSamples: i32 = a.in0Bytes >> 2;
  let dstSamples: i32 = a.outBytes >> 2;
  let rc: i32 = mediaAudioResampleF32(a.in0Ptr, srcSamples, a.outPtr, dstSamples);
  return rc < 0 ? rc : KERR_OK;
}

export fn mediaNodeVirtioSndSinkCallback(argsPtr: usize): i32 {
  if (argsPtr == 0) return KERR_INVAL;
  let a: MediaNodeCallArgs = changetype<MediaNodeCallArgs>(argsPtr);
  if (a.nodePtr == 0 || a.in0Ptr == 0 || a.in0Bytes <= 0) return KERR_INVAL;
  let n: MediaNode = changetype<MediaNode>(a.nodePtr);
  if (n.userDataPtr == 0) return KERR_INVAL;
  return virtioSndSubmitPcm(n.userDataPtr, n.paramI32, a.in0Ptr, a.in0Bytes, a.nowNs);
}

export fn mediaAudioRemixF32(
  srcPtr: usize,
  frames: i32,
  srcCh: i32,
  dstPtr: usize,
  dstCh: i32
): i32 {
  if (srcPtr == 0 || dstPtr == 0 || frames <= 0 || srcCh <= 0 || dstCh <= 0) return KERR_INVAL;
  let zeroF: f32 = 0.0 as f32;
  let invSrcCh: f32 = (1.0 as f32) / (srcCh as f32);

  for (let f: i32 = 0; f < frames; f++) {
    let sBase: usize = ((f * srcCh) * 4) as usize;
    let dBase: usize = ((f * dstCh) * 4) as usize;
    if (srcCh == 1) {
      let mono: f32 = load<f32>(srcPtr + sBase);
      for (let c: i32 = 0; c < dstCh; c++) {
        store<f32>(dstPtr + dBase + ((c * 4) as usize), mono);
      }
    } else if (dstCh == 1) {
      let sum: f32 = zeroF;
      for (let c: i32 = 0; c < srcCh; c++) {
        sum = sum + load<f32>(srcPtr + sBase + ((c * 4) as usize));
      }
      store<f32>(dstPtr + dBase, sum * invSrcCh);
    } else {
      for (let c: i32 = 0; c < dstCh; c++) {
        let v: f32 = c < srcCh ? load<f32>(srcPtr + sBase + ((c * 4) as usize)) : zeroF;
        store<f32>(dstPtr + dBase + ((c * 4) as usize), v);
      }
    }
  }
  return frames;
}

function readS16Le(p: usize): i32 {
  let lo: i32 = load<u8>(p) as i32;
  let hi: i32 = load<u8>(p + (1 as usize)) as i32;
  let v: i32 = lo | (hi << 8);
  return (v & 0x8000) != 0 ? (v - 65536) : v;
}

function writeS16Le(p: usize, v: i32): void {
  store<u8>(p, (v & 255) as u8);
  store<u8>(p + (1 as usize), ((v >> 8) & 255) as u8);
}

function clampS16(v: i32): i32 {
  return v < -32768 ? -32768 : (v > 32767 ? 32767 : v);
}

function imaStep(idx: i32): i32 {
  if (idx <= 0) return 7;
  if (idx == 1) return 8;
  if (idx == 2) return 9;
  if (idx == 3) return 10;
  if (idx == 4) return 11;
  if (idx == 5) return 12;
  if (idx == 6) return 13;
  if (idx == 7) return 14;
  if (idx == 8) return 16;
  if (idx == 9) return 17;
  if (idx == 10) return 19;
  if (idx == 11) return 21;
  if (idx == 12) return 23;
  if (idx == 13) return 25;
  if (idx == 14) return 28;
  if (idx == 15) return 31;
  if (idx == 16) return 34;
  if (idx == 17) return 37;
  if (idx == 18) return 41;
  if (idx == 19) return 45;
  if (idx == 20) return 50;
  if (idx == 21) return 55;
  if (idx == 22) return 60;
  if (idx == 23) return 66;
  if (idx == 24) return 73;
  if (idx == 25) return 80;
  if (idx == 26) return 88;
  if (idx == 27) return 97;
  if (idx == 28) return 107;
  if (idx == 29) return 118;
  if (idx == 30) return 130;
  if (idx == 31) return 143;
  if (idx == 32) return 157;
  if (idx == 33) return 173;
  if (idx == 34) return 190;
  if (idx == 35) return 209;
  if (idx == 36) return 230;
  if (idx == 37) return 253;
  if (idx == 38) return 279;
  if (idx == 39) return 307;
  if (idx == 40) return 337;
  if (idx == 41) return 371;
  if (idx == 42) return 408;
  if (idx == 43) return 449;
  if (idx == 44) return 494;
  if (idx == 45) return 544;
  if (idx == 46) return 598;
  if (idx == 47) return 658;
  if (idx == 48) return 724;
  if (idx == 49) return 796;
  if (idx == 50) return 876;
  if (idx == 51) return 963;
  if (idx == 52) return 1060;
  if (idx == 53) return 1166;
  if (idx == 54) return 1282;
  if (idx == 55) return 1411;
  if (idx == 56) return 1552;
  if (idx == 57) return 1707;
  if (idx == 58) return 1878;
  if (idx == 59) return 2066;
  if (idx == 60) return 2272;
  if (idx == 61) return 2499;
  if (idx == 62) return 2749;
  if (idx == 63) return 3024;
  if (idx == 64) return 3327;
  if (idx == 65) return 3660;
  if (idx == 66) return 4026;
  if (idx == 67) return 4428;
  if (idx == 68) return 4871;
  if (idx == 69) return 5358;
  if (idx == 70) return 5894;
  if (idx == 71) return 6484;
  if (idx == 72) return 7132;
  if (idx == 73) return 7845;
  if (idx == 74) return 8630;
  if (idx == 75) return 9493;
  if (idx == 76) return 10442;
  if (idx == 77) return 11487;
  if (idx == 78) return 12635;
  if (idx == 79) return 13899;
  if (idx == 80) return 15289;
  if (idx == 81) return 16818;
  if (idx == 82) return 18500;
  if (idx == 83) return 20350;
  if (idx == 84) return 22385;
  if (idx == 85) return 24623;
  if (idx == 86) return 27086;
  if (idx == 87) return 29794;
  return 32767;
}

function imaIndexAdj(nibble: i32): i32 {
  let m: i32 = nibble & 7;
  if (m < 4) return -1;
  if (m == 4) return 2;
  if (m == 5) return 4;
  if (m == 6) return 6;
  return 8;
}

function clampStepIdx(idx: i32): i32 {
  return idx < 0 ? 0 : (idx > 88 ? 88 : idx);
}

export fn mediaAdpcmEncode(
  pcmS16Ptr: usize,
  sampleCount: i32,
  outPtr: usize,
  outCap: i32
): i32 {
  if (pcmS16Ptr == 0 || outPtr == 0 || sampleCount <= 0) return KERR_INVAL;
  let nibbleCount: i32 = sampleCount - 1;
  let needBytes: i32 = 4 + ((nibbleCount + 1) >> 1);
  if (outCap < needBytes) return KERR_NOSPC;

  let pred: i32 = readS16Le(pcmS16Ptr);
  let stepIdx: i32 = 0;
  writeS16Le(outPtr, pred);
  store<u8>(outPtr + (2 as usize), stepIdx as u8);
  store<u8>(outPtr + (3 as usize), (nibbleCount & 1) as u8);

  let outPos: i32 = 4;
  let curByte: i32 = 0;
  let highHalf: i32 = 0;

  for (let i: i32 = 1; i < sampleCount; i++) {
    let s: i32 = readS16Le(pcmS16Ptr + ((i * 2) as usize));
    let step: i32 = imaStep(stepIdx);
    let diff: i32 = s - pred;
    let nibble: i32 = 0;
    if (diff < 0) {
      nibble = 8;
      diff = -diff;
    }

    let vpDiff: i32 = step >> 3;
    if (diff >= step) {
      nibble = nibble | 4;
      diff -= step;
      vpDiff += step;
    }
    step = step >> 1;
    if (diff >= step) {
      nibble = nibble | 2;
      diff -= step;
      vpDiff += step;
    }
    step = step >> 1;
    if (diff >= step) {
      nibble = nibble | 1;
      vpDiff += step;
    }

    if ((nibble & 8) != 0) pred -= vpDiff;
    else pred += vpDiff;
    pred = clampS16(pred);
    stepIdx = clampStepIdx(stepIdx + imaIndexAdj(nibble));

    if (highHalf == 0) {
      curByte = nibble & 15;
      highHalf = 1;
    } else {
      curByte = curByte | ((nibble & 15) << 4);
      store<u8>(outPtr + (outPos as usize), curByte as u8);
      outPos += 1;
      highHalf = 0;
    }
  }

  if (highHalf != 0) {
    store<u8>(outPtr + (outPos as usize), curByte as u8);
    outPos += 1;
  }
  return outPos;
}

export fn mediaAdpcmDecode(
  inPtr: usize,
  inBytes: i32,
  outPcmS16Ptr: usize,
  outCapSamples: i32
): i32 {
  if (inPtr == 0 || outPcmS16Ptr == 0 || inBytes < 4 || outCapSamples <= 0) return KERR_INVAL;
  let pred: i32 = readS16Le(inPtr);
  let stepIdx: i32 = clampStepIdx(load<u8>(inPtr + (2 as usize)) as i32);
  let oddTail: i32 = (load<u8>(inPtr + (3 as usize)) as i32) & 1;

  let dataBytes: i32 = inBytes - 4;
  let totalSamples: i32 = 1 + dataBytes * 2 - (dataBytes > 0 ? oddTail : 0);
  if (outCapSamples < totalSamples) return KERR_NOSPC;

  writeS16Le(outPcmS16Ptr, pred);
  let outIdx: i32 = 1;

  for (let bIdx: i32 = 0; bIdx < dataBytes; bIdx++) {
    let b: i32 = load<u8>(inPtr + ((4 + bIdx) as usize)) as i32;
    let halves: i32 = (bIdx == dataBytes - 1 && oddTail != 0) ? 1 : 2;
    for (let h: i32 = 0; h < halves; h++) {
      let nibble: i32 = h == 0 ? (b & 15) : ((b >> 4) & 15);
      let step: i32 = imaStep(stepIdx);
      let vpDiff: i32 = step >> 3;
      if ((nibble & 4) != 0) vpDiff += step;
      if ((nibble & 2) != 0) vpDiff += step >> 1;
      if ((nibble & 1) != 0) vpDiff += step >> 2;
      if ((nibble & 8) != 0) pred -= vpDiff;
      else pred += vpDiff;
      pred = clampS16(pred);
      stepIdx = clampStepIdx(stepIdx + imaIndexAdj(nibble));
      writeS16Le(outPcmS16Ptr + ((outIdx * 2) as usize), pred);
      outIdx += 1;
    }
  }
  return outIdx;
}

export fn mediaDeltaVideoEncode(
  prevRgbaPtr: usize,
  curRgbaPtr: usize,
  pixelCount: i32,
  outPtr: usize,
  outCap: i32
): i32 {
  if (prevRgbaPtr == 0 || curRgbaPtr == 0 || outPtr == 0 || pixelCount <= 0) return KERR_INVAL;
  let i: i32 = 0;
  let pos: i32 = 0;

  while (i < pixelCount) {
    let off: usize = (i * 4) as usize;
    let same: bool = load<i32>(prevRgbaPtr + off) == load<i32>(curRgbaPtr + off);
    let run: i32 = 1;
    while (i + run < pixelCount && run < 128) {
      let rOff: usize = ((i + run) * 4) as usize;
      let nextSame: bool = load<i32>(prevRgbaPtr + rOff) == load<i32>(curRgbaPtr + rOff);
      if (nextSame != same) break;
      run += 1;
    }

    if (same) {
      if (pos >= outCap) return KERR_NOSPC;
      store<u8>(outPtr + (pos as usize), (run - 1) as u8);
      pos += 1;
    } else {
      if (pos + 1 + run * 4 > outCap) return KERR_NOSPC;
      store<u8>(outPtr + (pos as usize), (0x80 | (run - 1)) as u8);
      pos += 1;
      for (let k: i32 = 0; k < run; k++) {
        let pOff: usize = ((i + k) * 4) as usize;
        let xored: i32 = load<i32>(prevRgbaPtr + pOff) ^ load<i32>(curRgbaPtr + pOff);
        store<i32>(outPtr + (pos as usize), xored);
        pos += 4;
      }
    }
    i += run;
  }
  return pos;
}

export fn mediaDeltaVideoDecode(
  prevRgbaPtr: usize,
  deltaPtr: usize,
  deltaBytes: i32,
  outRgbaPtr: usize,
  pixelCount: i32
): i32 {
  if (prevRgbaPtr == 0 || deltaPtr == 0 || outRgbaPtr == 0 || deltaBytes <= 0 || pixelCount <= 0) {
    return KERR_INVAL;
  }
  let pos: i32 = 0;
  let pIdx: i32 = 0;

  while (pos < deltaBytes && pIdx < pixelCount) {
    let tag: i32 = load<u8>(deltaPtr + (pos as usize)) as i32;
    pos += 1;
    let run: i32 = (tag & 0x7F) + 1;
    if (pIdx + run > pixelCount) return KERR_INVAL;

    if ((tag & 0x80) == 0) {
      for (let k: i32 = 0; k < run; k++) {
        let off: usize = ((pIdx + k) * 4) as usize;
        store<i32>(outRgbaPtr + off, load<i32>(prevRgbaPtr + off));
      }
    } else {
      if (pos + run * 4 > deltaBytes) return KERR_INVAL;
      for (let k: i32 = 0; k < run; k++) {
        let off: usize = ((pIdx + k) * 4) as usize;
        let xored: i32 = load<i32>(deltaPtr + (pos as usize));
        store<i32>(outRgbaPtr + off, load<i32>(prevRgbaPtr + off) ^ xored);
        pos += 4;
      }
    }
    pIdx += run;
  }
  return pIdx == pixelCount ? (pIdx * 4) : KERR_INVAL;
}
