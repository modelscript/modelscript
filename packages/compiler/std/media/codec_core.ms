// SPDX-License-Identifier: AGPL-3.0-or-later
// Video Codec Core Building Blocks: Exp-Golomb BitReader, H.264 4x4 Integer IDCT, & Motion Compensation.
// Zero-allocation: operates strictly on caller-provided bitstream, i32 coefficient, and plane buffers.

import { KERR_INVAL, KERR_OK } from "../sys/core/types";

export struct BitReader {
  bufPtr: usize;
  byteLen: i32;
  bitPos: i32;
}

@no_alloc
export fn bitReaderInit(brPtr: usize, bufPtr: usize, byteLen: i32): i32 {
  if (brPtr == 0 || bufPtr == 0 || byteLen <= 0) return KERR_INVAL;
  let br: BitReader = changetype<BitReader>(brPtr);
  br.bufPtr = bufPtr;
  br.byteLen = byteLen;
  br.bitPos = 0;
  return KERR_OK;
}

@no_alloc
export fn bitReadBits(brPtr: usize, nBits: i32): i32 {
  if (brPtr == 0 || nBits < 0 || nBits > 30) return -1;
  if (nBits == 0) return 0;
  let br: BitReader = changetype<BitReader>(brPtr);
  let totalBits: i32 = br.byteLen * 8;
  if (br.bitPos + nBits > totalBits) return -1;

  let acc: i32 = 0;
  for (let i: i32 = 0; i < nBits; i++) {
    let byteIdx: i32 = br.bitPos >> 3;
    let bitIdx: i32 = 7 - (br.bitPos & 7);
    let b: i32 = load<u8>(br.bufPtr + (byteIdx as usize)) as i32;
    acc = (acc << 1) | ((b >> bitIdx) & 1);
    br.bitPos = br.bitPos + 1;
  }
  return acc;
}

// Unsigned Exp-Golomb ue(v): leadingZeros, then read (leadingZeros) suffix bits -> (1 << k) - 1 + suffix
@no_alloc
export fn bitReadExpGolombUe(brPtr: usize): i32 {
  if (brPtr == 0) return -1;
  let leadingZeros: i32 = 0;
  while (leadingZeros < 24) {
    let bit: i32 = bitReadBits(brPtr, 1);
    if (bit < 0) return -1;
    if (bit == 1) break;
    leadingZeros = leadingZeros + 1;
  }
  if (leadingZeros >= 24) return -1;
  if (leadingZeros == 0) return 0;
  let suffix: i32 = bitReadBits(brPtr, leadingZeros);
  if (suffix < 0) return -1;
  return ((1 << leadingZeros) - 1) + suffix;
}

// Signed Exp-Golomb se(v): maps k -> (-1)^(k+1) * ceil(k/2)
@no_alloc
export fn bitReadExpGolombSe(brPtr: usize): i32 {
  let codeNum: i32 = bitReadExpGolombUe(brPtr);
  if (codeNum < 0) return 0;
  if (codeNum == 0) return 0;
  let mag: i32 = (codeNum + 1) >> 1;
  return (codeNum & 1) != 0 ? mag : -mag;
}

// H.264 ISO/IEC 14496-10 4x4 Integer Inverse Transform (two-pass in-place into 16 x i32 outResidPtr)
@no_alloc
export fn codecIdct4x4(coeffPtr: usize, outResidPtr: usize): i32 {
  if (coeffPtr == 0 || outResidPtr == 0) return KERR_INVAL;

  // Horizontal pass: coeffPtr -> outResidPtr
  for (let r: i32 = 0; r < 4; r++) {
    let base: usize = coeffPtr + ((r * 16) as usize);
    let c0: i32 = load<i32>(base + (0 as usize));
    let c1: i32 = load<i32>(base + (4 as usize));
    let c2: i32 = load<i32>(base + (8 as usize));
    let c3: i32 = load<i32>(base + (12 as usize));

    let e0: i32 = c0 + c2;
    let e1: i32 = c0 - c2;
    let e2: i32 = (c1 >> 1) - c3;
    let e3: i32 = c1 + (c3 >> 1);

    let outRow: usize = outResidPtr + ((r * 16) as usize);
    store<i32>(outRow + (0 as usize), e0 + e3);
    store<i32>(outRow + (4 as usize), e1 + e2);
    store<i32>(outRow + (8 as usize), e1 - e2);
    store<i32>(outRow + (12 as usize), e0 - e3);
  }

  // Vertical pass: outResidPtr -> outResidPtr with (+32) >> 6 normalization
  for (let c: i32 = 0; c < 4; c++) {
    let off0: usize = (c * 4) as usize;
    let off1: usize = (16 + c * 4) as usize;
    let off2: usize = (32 + c * 4) as usize;
    let off3: usize = (48 + c * 4) as usize;

    let t0: i32 = load<i32>(outResidPtr + off0);
    let t1: i32 = load<i32>(outResidPtr + off1);
    let t2: i32 = load<i32>(outResidPtr + off2);
    let t3: i32 = load<i32>(outResidPtr + off3);

    let f0: i32 = t0 + t2;
    let f1: i32 = t0 - t2;
    let f2: i32 = (t1 >> 1) - t3;
    let f3: i32 = t1 + (t3 >> 1);

    store<i32>(outResidPtr + off0, (f0 + f3 + 32) >> 6);
    store<i32>(outResidPtr + off1, (f1 + f2 + 32) >> 6);
    store<i32>(outResidPtr + off2, (f1 - f2 + 32) >> 6);
    store<i32>(outResidPtr + off3, (f0 - f3 + 32) >> 6);
  }
  return KERR_OK;
}

@no_alloc
export fn codecMotionComp4x4(
  refPlanePtr: usize,
  refStride: i32,
  mvX: i32,
  mvY: i32,
  residPtr: usize,
  dstPlanePtr: usize,
  dstStride: i32
): i32 {
  if (refPlanePtr == 0 || residPtr == 0 || dstPlanePtr == 0 || refStride <= 0 || dstStride <= 0) {
    return KERR_INVAL;
  }
  for (let y: i32 = 0; y < 4; y++) {
    for (let x: i32 = 0; x < 4; x++) {
      let refOff: usize = (((y + mvY) * refStride) + (x + mvX)) as usize;
      let pred: i32 = load<u8>(refPlanePtr + refOff) as i32;
      let res: i32 = load<i32>(residPtr + (((y * 4 + x) * 4) as usize));
      let val: i32 = pred + res;
      if (val < 0) val = 0;
      if (val > 255) val = 255;
      store<u8>(dstPlanePtr + (((y * dstStride) + x) as usize), val as u8);
    }
  }
  return KERR_OK;
}
