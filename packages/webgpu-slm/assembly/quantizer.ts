// SPDX-License-Identifier: AGPL-3.0-or-later

// IEEE-754 F16, ggml Q8_0 (34B/32 elems), ggml Q4_0 (18B/32 elems) quantization & LoRA merge.

export function f32_to_f16_bits(val: f32): u32 {
  const bits: u32 = reinterpret<u32>(val);
  const sign: u32 = (bits >>> 16) & 0x8000;
  let exp: i32 = ((bits >>> 23) & 0xFF) as i32;
  let mant: u32 = bits & 0x7FFFFF;

  if (exp == 255) {
    if (mant != 0) return sign | 0x7E00 | (mant >>> 13);
    return sign | 0x7C00;
  }

  exp = exp - 127 + 15;
  if (exp >= 31) {
    return sign | 0x7C00;
  }

  if (exp <= 0) {
    if (exp < -10) return sign;
    mant = mant | 0x800000;
    const shift: u32 = (14 - exp) as u32;
    const roundBit: u32 = (mant >>> (shift - 1)) & 1;
    const stickyMask: u32 = (1 << (shift - 1)) - 1;
    let halfMant: u32 = mant >>> shift;
    if (roundBit != 0 && ((mant & stickyMask) != 0 || (halfMant & 1) != 0)) {
      halfMant++;
    }
    return sign | halfMant;
  }

  const roundBit: u32 = (mant >>> 12) & 1;
  const sticky: u32 = mant & 0xFFF;
  let res: u32 = sign | ((exp as u32) << 10) | (mant >>> 13);
  if (roundBit != 0 && (sticky != 0 || (res & 1) != 0)) {
    res++;
  }
  return res;
}

export function f16_bits_to_f32(h: u32): f32 {
  const sign: u32 = (h & 0x8000) << 16;
  const exp: u32 = (h >>> 10) & 0x1F;
  let mant: u32 = h & 0x3FF;

  if (exp == 0) {
    if (mant == 0) return reinterpret<f32>(sign);
    let e: i32 = 127 - 15 + 1;
    while ((mant & 0x400) == 0) {
      mant <<= 1;
      e--;
    }
    mant &= 0x3FF;
    return reinterpret<f32>(sign | ((e as u32) << 23) | (mant << 13));
  }

  if (exp == 31) {
    return reinterpret<f32>(sign | 0x7F800000 | (mant << 13));
  }

  return reinterpret<f32>(sign | ((exp + 112) << 23) | (mant << 13));
}

export function quantize_f32_to_f16(srcPtr: usize, dstPtr: usize, count: i32): void {
  for (let i: i32 = 0; i < count; i++) {
    const val: f32 = load<f32>(srcPtr + ((i as usize) << 2));
    store<u16>(dstPtr + ((i as usize) << 1), f32_to_f16_bits(val) as u16);
  }
}

export function dequantize_f16_to_f32(srcPtr: usize, dstPtr: usize, count: i32): void {
  for (let i: i32 = 0; i < count; i++) {
    const h: u32 = load<u16>(srcPtr + ((i as usize) << 1)) as u32;
    store<f32>(dstPtr + ((i as usize) << 2), f16_bits_to_f32(h));
  }
}

/**
 * Quantizes `count` f32 values into ggml Q8_0 blocks (34 bytes per 32 elements: 2B f16 scale + 32x i8).
 * Returns total bytes written.
 */
export function quantize_f32_to_q8_0(srcPtr: usize, dstPtr: usize, count: i32): i32 {
  if (count <= 0) return 0;
  const nBlocks: i32 = (count + 31) >> 5;

  for (let b: i32 = 0; b < nBlocks; b++) {
    const baseIdx: i32 = b << 5;
    let amax: f32 = 0.0;

    for (let j: i32 = 0; j < 32; j++) {
      const idx: i32 = baseIdx + j;
      if (idx < count) {
        const a: f32 = Mathf.abs(load<f32>(srcPtr + ((idx as usize) << 2)));
        if (a > amax) amax = a;
      }
    }

    const d: f32 = amax / (127.0 as f32);
    const id: f32 = d != 0.0 ? (1.0 as f32) / d : 0.0;
    const blkPtr: usize = dstPtr + ((b * 34) as usize);
    store<u16>(blkPtr, f32_to_f16_bits(d) as u16);

    for (let j: i32 = 0; j < 32; j++) {
      const idx: i32 = baseIdx + j;
      const x: f32 = idx < count ? load<f32>(srcPtr + ((idx as usize) << 2)) : 0.0;
      let q: i32 = Mathf.round(x * id) as i32;
      if (q > 127) q = 127;
      if (q < -127) q = -127;
      store<i8>(blkPtr + 2 + (j as usize), q as i8);
    }
  }

  return nBlocks * 34;
}

export function dequantize_q8_0_to_f32(srcPtr: usize, dstPtr: usize, count: i32): void {
  if (count <= 0) return;
  const nBlocks: i32 = (count + 31) >> 5;

  for (let b: i32 = 0; b < nBlocks; b++) {
    const baseIdx: i32 = b << 5;
    const blkPtr: usize = srcPtr + ((b * 34) as usize);
    const d: f32 = f16_bits_to_f32(load<u16>(blkPtr) as u32);

    for (let j: i32 = 0; j < 32; j++) {
      const idx: i32 = baseIdx + j;
      if (idx >= count) break;
      const q: i32 = load<i8>(blkPtr + 2 + (j as usize)) as i32;
      store<f32>(dstPtr + ((idx as usize) << 2), (q as f32) * d);
    }
  }
}

/**
 * Quantizes `count` f32 values into ggml Q4_0 blocks (18 bytes per 32 elements: 2B f16 scale + 16 packed bytes).
 * Low nibble = idx j (0..15) with -8 offset; high nibble = idx j+16 with -8 offset.
 * Returns total bytes written.
 */
export function quantize_f32_to_q4_0(srcPtr: usize, dstPtr: usize, count: i32): i32 {
  if (count <= 0) return 0;
  const nBlocks: i32 = (count + 31) >> 5;

  for (let b: i32 = 0; b < nBlocks; b++) {
    const baseIdx: i32 = b << 5;
    let amax: f32 = 0.0;

    for (let j: i32 = 0; j < 32; j++) {
      const idx: i32 = baseIdx + j;
      if (idx < count) {
        const a: f32 = Mathf.abs(load<f32>(srcPtr + ((idx as usize) << 2)));
        if (a > amax) amax = a;
      }
    }

    const d: f32 = amax / (7.0 as f32);
    const id: f32 = d != 0.0 ? (1.0 as f32) / d : 0.0;
    const blkPtr: usize = dstPtr + ((b * 18) as usize);
    store<u16>(blkPtr, f32_to_f16_bits(d) as u16);

    for (let j: i32 = 0; j < 16; j++) {
      const idx0: i32 = baseIdx + j;
      const idx1: i32 = baseIdx + j + 16;
      const x0: f32 = idx0 < count ? load<f32>(srcPtr + ((idx0 as usize) << 2)) : 0.0;
      const x1: f32 = idx1 < count ? load<f32>(srcPtr + ((idx1 as usize) << 2)) : 0.0;

      let q0: i32 = (Mathf.round(x0 * id) as i32) + 8;
      if (q0 < 0) q0 = 0;
      if (q0 > 15) q0 = 15;

      let q1: i32 = (Mathf.round(x1 * id) as i32) + 8;
      if (q1 < 0) q1 = 0;
      if (q1 > 15) q1 = 15;

      store<u8>(blkPtr + 2 + (j as usize), ((q0 & 0x0F) | ((q1 & 0x0F) << 4)) as u8);
    }
  }

  return nBlocks * 18;
}

export function dequantize_q4_0_to_f32(srcPtr: usize, dstPtr: usize, count: i32): void {
  if (count <= 0) return;
  const nBlocks: i32 = (count + 31) >> 5;

  for (let b: i32 = 0; b < nBlocks; b++) {
    const baseIdx: i32 = b << 5;
    const blkPtr: usize = srcPtr + ((b * 18) as usize);
    const d: f32 = f16_bits_to_f32(load<u16>(blkPtr) as u32);

    for (let j: i32 = 0; j < 16; j++) {
      const packed: u32 = load<u8>(blkPtr + 2 + (j as usize)) as u32;
      const q0: i32 = ((packed & 0x0F) as i32) - 8;
      const q1: i32 = (((packed >>> 4) & 0x0F) as i32) - 8;

      const idx0: i32 = baseIdx + j;
      if (idx0 < count) {
        store<f32>(dstPtr + ((idx0 as usize) << 2), (q0 as f32) * d);
      }
      const idx1: i32 = baseIdx + j + 16;
      if (idx1 < count) {
        store<f32>(dstPtr + ((idx1 as usize) << 2), (q1 as f32) * d);
      }
    }
  }
}

/**
 * Merges LoRA adapters into base weight in-place:
 *   base[outDim, inDim] += (alpha / rank) * (B[outDim, rank] @ A[rank, inDim])
 */
export function lora_merge_f32(
  basePtr: usize,
  aPtr: usize,
  bPtr: usize,
  outDim: i32,
  inDim: i32,
  rank: i32,
  alpha: f32
): void {
  if (outDim <= 0 || inDim <= 0 || rank <= 0) return;
  const scale: f32 = alpha / (rank as f32);

  for (let r: i32 = 0; r < outDim; r++) {
    const bRow: usize = bPtr + (((r * rank) as usize) << 2);
    const wRow: usize = basePtr + (((r * inDim) as usize) << 2);
    for (let c: i32 = 0; c < inDim; c++) {
      let acc: f32 = 0.0;
      for (let k: i32 = 0; k < rank; k++) {
        const bVal: f32 = load<f32>(bRow + ((k as usize) << 2));
        const aVal: f32 = load<f32>(aPtr + (((k * inDim + c) as usize) << 2));
        acc += bVal * aVal;
      }
      const wOff: usize = wRow + ((c as usize) << 2);
      store<f32>(wOff, load<f32>(wOff) + scale * acc);
    }
  }
}
