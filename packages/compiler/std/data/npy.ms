// SPDX-License-Identifier: AGPL-3.0-or-later
import { powF64 } from "../math/elementary";

// NumPy (.npy v1.0/v2.0) & Safetensors header parsers for loading pretrained ML weights.

export struct NpyHeader {
  valid: bool;
  majorVer: i32;
  dataOffset: i32;
  dtypeBytes: i32; // 4 for f32 ('<f4'), 8 for f64 ('<f8')
  isFloat: bool;
  fortranOrder: bool;
}

function byteAt(buf: usize, idx: i32): i32 {
  return load<u8>(buf + (idx as usize)) as i32;
}

// Parse NumPy .npy binary header (`\x93NUMPY` magic + version + header_len + dict).
export function npyParseHeader(buf: ptr<u8>, len: i32, outHdr: NpyHeader): bool {
  outHdr.valid = false;
  if (len < 12) return false;
  let base: usize = buf as usize;
  // Magic: 0x93 'N' 'U' 'M' 'P' 'Y'
  if (
    byteAt(base, 0) != 0x93 ||
    byteAt(base, 1) != 78 ||
    byteAt(base, 2) != 85 ||
    byteAt(base, 3) != 77 ||
    byteAt(base, 4) != 80 ||
    byteAt(base, 5) != 89
  ) {
    return false;
  }

  let major: i32 = byteAt(base, 6);
  outHdr.majorVer = major;
  let hdrLen: i32 = 0;
  let dictStart: i32 = 10;
  if (major == 1) {
    hdrLen = byteAt(base, 8) | (byteAt(base, 9) << 8);
    dictStart = 10;
  } else if (major == 2) {
    if (len < 14) return false;
    hdrLen = byteAt(base, 8) | (byteAt(base, 9) << 8) | (byteAt(base, 10) << 16) | (byteAt(base, 11) << 24);
    dictStart = 12;
  } else {
    return false;
  }

  let dataOff: i32 = dictStart + hdrLen;
  if (dataOff > len) return false;
  outHdr.dataOffset = dataOff;
  outHdr.dtypeBytes = 4;
  outHdr.isFloat = true;
  outHdr.fortranOrder = false;

  // Scan dict for '<f4' / '<f8' / '<i4'
  for (let i: i32 = dictStart; i < dataOff - 2; i += 1) {
    let c0: i32 = byteAt(base, i);
    let c1: i32 = byteAt(base, i + 1);
    let c2: i32 = byteAt(base, i + 2);
    if ((c0 == 60 || c0 == 124) && c1 == 102 && c2 == 52) { // '<f4'
      outHdr.dtypeBytes = 4;
      outHdr.isFloat = true;
    } else if ((c0 == 60 || c0 == 124) && c1 == 102 && c2 == 56) { // '<f8'
      outHdr.dtypeBytes = 8;
      outHdr.isFloat = true;
    } else if ((c0 == 60 || c0 == 124) && c1 == 105 && c2 == 52) { // '<i4'
      outHdr.dtypeBytes = 4;
      outHdr.isFloat = false;
    }
  }
  outHdr.valid = true;
  return true;
}

// Parse Safetensors 8-byte little-endian header length prefix; returns JSON header byte length
// (data starts at `8 + headerLen`), or -1 if invalid.
export function safetensorsHeaderLen(buf: ptr<u8>, len: i32): i32 {
  if (len < 8) return -1;
  let base: usize = buf as usize;
  let hLen: i32 =
    byteAt(base, 0) |
    (byteAt(base, 1) << 8) |
    (byteAt(base, 2) << 16) |
    (byteAt(base, 3) << 24);
  if (hLen <= 0 || 8 + hLen > len) return -1;
  return hLen;
}

// Find tensor `key` in Safetensors JSON header and extract `[startByte, endByte]`
// relative to the start of the tensor data section (`8 + headerLen`).
export function safetensorsFindOffsets(
  buf: ptr<u8>,
  len: i32,
  key: ptr<u8>,
  keyLen: i32,
  outStart: ptr<i32>,
  outEnd: ptr<i32>
): bool {
  let hLen: i32 = safetensorsHeaderLen(buf, len);
  if (hLen <= 0) return false;
  let base: usize = buf as usize;
  let keyBase: usize = key as usize;
  let hdrEnd: i32 = 8 + hLen;

  // Locate `"key"` in JSON header
  let pos: i32 = -1;
  for (let i: i32 = 8; i < hdrEnd - keyLen - 2; i += 1) {
    if (byteAt(base, i) == 34) {
      let isMatch: bool = true;
      for (let k: i32 = 0; k < keyLen; k += 1) {
        if (byteAt(base, i + 1 + k) != byteAt(keyBase, k)) {
          isMatch = false;
          break;
        }
      }
      if (isMatch && byteAt(base, i + 1 + keyLen) == 34) {
        pos = i + 2 + keyLen;
        break;
      }
    }
  }
  if (pos < 0) return false;

  // Find `"data_offsets":[start,end]` after `pos`
  for (let i: i32 = pos; i < hdrEnd - 15; i += 1) {
    if (
      byteAt(base, i) == 100 && // 'd'
      byteAt(base, i + 1) == 97 && // 'a'
      byteAt(base, i + 2) == 116 && // 't'
      byteAt(base, i + 3) == 97 && // 'a'
      byteAt(base, i + 4) == 95 && // '_'
      byteAt(base, i + 5) == 111 // 'o'
    ) {
      let j: i32 = i + 12;
      while (j < hdrEnd && byteAt(base, j) != 91) j += 1; // '['
      if (j >= hdrEnd) return false;
      j += 1;
      while (j < hdrEnd && byteAt(base, j) == 32) j += 1;
      let sVal: i32 = 0;
      while (j < hdrEnd && byteAt(base, j) >= 48 && byteAt(base, j) <= 57) {
        sVal = sVal * 10 + (byteAt(base, j) - 48);
        j += 1;
      }
      while (j < hdrEnd && byteAt(base, j) != 44) j += 1; // ','
      j += 1;
      while (j < hdrEnd && byteAt(base, j) == 32) j += 1;
      let eVal: i32 = 0;
      while (j < hdrEnd && byteAt(base, j) >= 48 && byteAt(base, j) <= 57) {
        eVal = eVal * 10 + (byteAt(base, j) - 48);
        j += 1;
      }
      outStart[0] = hdrEnd + sVal;
      outEnd[0] = hdrEnd + eVal;
      return true;
    }
  }
  return false;
}

// Read up to `maxElems` f32 values from a parsed .npy buffer (supports `<f4` and `<f8`).
export function npyReadF32(buf: ptr<u8>, len: i32, hdr: NpyHeader, outF32: ptr<f32>, maxElems: i32): i32 {
  if (!hdr.valid || !hdr.isFloat) return -1;
  let availBytes: i32 = len - hdr.dataOffset;
  if (availBytes <= 0) return 0;
  let total: i32 = availBytes / hdr.dtypeBytes;
  let n: i32 = total if total < maxElems else maxElems;
  let base: usize = (buf as usize) + (hdr.dataOffset as usize);
  if (hdr.dtypeBytes == 4) {
    for (let i: i32 = 0; i < n; i += 1) {
      outF32[i] = load<f32>(base + ((i * 4) as usize));
    }
  } else if (hdr.dtypeBytes == 8) {
    for (let i: i32 = 0; i < n; i += 1) {
      outF32[i] = load<f64>(base + ((i * 8) as usize)) as f32;
    }
  }
  return n;
}

// Convert IEEE 754 binary16 (u16) to f32.
export function f16BitsToF32(h: i32): f32 {
  let sign: i32 = (h >> 15) & 1;
  let exp: i32 = (h >> 10) & 31;
  let mant: i32 = h & 1023;
  if (exp == 0) {
    if (mant == 0) return (-0.0f32) if sign != 0 else (0.0f32);
    let val: f64 = (mant as f64) * powF64(2.0, -24.0);
    return (-val if sign != 0 else val) as f32;
  }
  if (exp == 31) return 0.0f32;
  let val: f64 = (1.0 + (mant as f64) / 1024.0) * powF64(2.0, (exp - 15) as f64);
  return (-val if sign != 0 else val) as f32;
}

// Dequantize `numBlocks` GGUF Q8_0 blocks (34 bytes/block: 2B f16 scale + 32B i8 weights) -> f32.
export function ggufDequantQ8_0(src: ptr<u8>, numBlocks: i32, outF32: ptr<f32>): void {
  let base: usize = src as usize;
  for (let b: i32 = 0; b < numBlocks; b += 1) {
    let bOff: usize = base + ((b * 34) as usize);
    let hBits: i32 = (load<u8>(bOff) as i32) | ((load<u8>(bOff + (1usize)) as i32) << 8);
    let scale: f32 = f16BitsToF32(hBits);
    let outBase: i32 = b * 32;
    for (let i: i32 = 0; i < 32; i += 1) {
      let raw: i32 = load<u8>(bOff + ((2 + i) as usize)) as i32;
      let s8: i32 = (raw - 256) if raw >= 128 else raw;
      outF32[outBase + i] = scale * (s8 as f32);
    }
  }
}

// Fused Q8_0 quantized matrix-vector multiply: y[r] = dot(dequant(row r), x) without intermediate f32 buffer.
export function gemvQ8_0F32(
  rows: i32,
  blocksPerRow: i32,
  q8Weights: ptr<u8>,
  x: ptr<f32>,
  outY: ptr<f32>
): void {
  let base: usize = q8Weights as usize;
  let rowBytes: i32 = blocksPerRow * 34;
  for (let r: i32 = 0; r < rows; r += 1) {
    let rOff: usize = base + ((r * rowBytes) as usize);
    let rowAcc: f32 = 0.0f32;
    for (let b: i32 = 0; b < blocksPerRow; b += 1) {
      let bOff: usize = rOff + ((b * 34) as usize);
      let hBits: i32 = (load<u8>(bOff) as i32) | ((load<u8>(bOff + (1usize)) as i32) << 8);
      let scale: f32 = f16BitsToF32(hBits);
      let xBase: i32 = b * 32;
      let blkAcc: f32 = 0.0f32;
      for (let i: i32 = 0; i < 32; i += 1) {
        let raw: i32 = load<u8>(bOff + ((2 + i) as usize)) as i32;
        let s8: i32 = (raw - 256) if raw >= 128 else raw;
        blkAcc = blkAcc + (s8 as f32) * x[xBase + i];
      }
      rowAcc = rowAcc + scale * blkAcc;
    }
    outY[r] = rowAcc;
  }
}

// Fused Q4_0 quantized matrix-vector multiply (18 bytes/block: 2B f16 scale + 16B packed 4-bit nibbles, offset -8).
export function gemvQ4_0F32(
  rows: i32,
  blocksPerRow: i32,
  q4Weights: ptr<u8>,
  x: ptr<f32>,
  outY: ptr<f32>
): void {
  let base: usize = q4Weights as usize;
  let rowBytes: i32 = blocksPerRow * 18;
  for (let r: i32 = 0; r < rows; r += 1) {
    let rOff: usize = base + ((r * rowBytes) as usize);
    let rowAcc: f32 = 0.0f32;
    for (let b: i32 = 0; b < blocksPerRow; b += 1) {
      let bOff: usize = rOff + ((b * 18) as usize);
      let hBits: i32 = (load<u8>(bOff) as i32) | ((load<u8>(bOff + (1usize)) as i32) << 8);
      let scale: f32 = f16BitsToF32(hBits);
      let xBase: i32 = b * 32;
      let blkAcc: f32 = 0.0f32;
      for (let i: i32 = 0; i < 16; i += 1) {
        let packed: i32 = load<u8>(bOff + ((2 + i) as usize)) as i32;
        let q0: i32 = (packed & 15) - 8;
        let q1: i32 = ((packed >> 4) & 15) - 8;
        blkAcc = blkAcc + (q0 as f32) * x[xBase + i] + (q1 as f32) * x[xBase + 16 + i];
      }
      rowAcc = rowAcc + scale * blkAcc;
    }
    outY[r] = rowAcc;
  }
}
