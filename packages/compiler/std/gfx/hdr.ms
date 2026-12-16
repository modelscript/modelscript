// SPDX-License-Identifier: AGPL-3.0-or-later
// Radiance RGBE (.hdr) Decoder & Procedural Equirectangular Sky Texture Generator.

import {
  MATH_PI,
  clampF32,
  cosF32,
  powF32,
  sinF32,
  sqrtF32,
} from "../math/elementary";
import { packRgba8, packRgba8Bytes } from "./math";
import {
  GFX_FMT_RGBA8,
  GFX_TEX_FILTER_LINEAR,
  gfxCreateTexture,
  gfxTextureDataPtr,
} from "./rhi";

function exp2Signed(e: i32): f64 {
  let res: f64 = 1.0;
  let base: f64 = e >= 0 ? 2.0 : 0.5;
  let n: i32 = e >= 0 ? e : -e;
  while (n > 0) {
    if ((n & 1) != 0) res = res * base;
    base = base * base;
    n = n >> 1;
  }
  return res;
}

function toneMapToByte(linearVal: f32): i32 {
  if (linearVal <= (0.0 as f32)) return 0;
  let mapped: f32 = linearVal / ((1.0 as f32) + linearVal);
  let gamma: f32 = powF32(mapped, (1.0 / 2.2) as f32);
  let clamped: f32 = clampF32(gamma, 0.0 as f32, 1.0 as f32);
  let b: i32 = (clamped * (255.0 as f32) + (0.5 as f32)) as i32;
  if (b < 0) return 0;
  if (b > 255) return 255;
  return b;
}

export fn hdrDecodeRgbeToRgba8(
  rgbePtr: usize,
  pixelCount: i32,
  outRgbaPtr: usize
): i32 {
  if (rgbePtr == 0 || outRgbaPtr == 0 || pixelCount < 0) return -1;
  for (let i: i32 = 0; i < pixelCount; i += 1) {
    let off: usize = (i * 4) as usize;
    let rm: i32 = load<u8>(rgbePtr + off) as i32;
    let gm: i32 = load<u8>(rgbePtr + off + 1) as i32;
    let bm: i32 = load<u8>(rgbePtr + off + 2) as i32;
    let expByte: i32 = load<u8>(rgbePtr + off + 3) as i32;

    if (expByte == 0) {
      store<i32>(outRgbaPtr + off, packRgba8Bytes(0, 0, 0, 255));
    } else {
      let scale: f64 = exp2Signed(expByte - 136);
      let rf: f32 = ((rm as f64) * scale) as f32;
      let gf: f32 = ((gm as f64) * scale) as f32;
      let bf: f32 = ((bm as f64) * scale) as f32;
      let ro: i32 = toneMapToByte(rf);
      let go: i32 = toneMapToByte(gf);
      let bo: i32 = toneMapToByte(bf);
      store<i32>(outRgbaPtr + off, packRgba8Bytes(ro, go, bo, 255));
    }
  }
  return 0;
}

export fn hdrGenerateSkyTexture(devPtr: usize, w: i32, h: i32): i32 {
  if (devPtr == 0) return 0;
  let width: i32 = w > 0 ? w : 1;
  let height: i32 = h > 0 ? h : 1;
  let texId: i32 = gfxCreateTexture(devPtr, width, height, GFX_FMT_RGBA8 | GFX_TEX_FILTER_LINEAR);
  if (texId <= 0) return 0;
  let dataPtr: usize = gfxTextureDataPtr(devPtr, texId);
  if (dataPtr == 0) return 0;

  // Normalized sun direction
  let sxRaw: f32 = 0.45 as f32;
  let syRaw: f32 = 0.55 as f32;
  let szRaw: f32 = 0.70 as f32;
  let sInv: f32 = (1.0 as f32) / sqrtF32(sxRaw * sxRaw + syRaw * syRaw + szRaw * szRaw);
  let sunX: f32 = sxRaw * sInv;
  let sunY: f32 = syRaw * sInv;
  let sunZ: f32 = szRaw * sInv;

  let twoPi: f64 = 2.0 * MATH_PI;
  let zero: f32 = 0.0 as f32;
  let one: f32 = 1.0 as f32;
  let half: f32 = 0.5 as f32;

  for (let y: i32 = 0; y < height; y += 1) {
    let vCoord: f32 = ((y as f32) + half) / (height as f32);
    let theta: f32 = ((0.5 - (vCoord as f64)) * MATH_PI) as f32;
    let cosTheta: f32 = cosF32(theta);
    let dy: f32 = sinF32(theta);

    for (let x: i32 = 0; x < width; x += 1) {
      let uCoord: f32 = ((x as f32) + half) / (width as f32);
      let phi: f32 = (((uCoord as f64) - 0.5) * twoPi) as f32;
      let dx: f32 = cosTheta * cosF32(phi);
      let dz: f32 = cosTheta * sinF32(phi);

      let cr: f32 = zero;
      let cg: f32 = zero;
      let cb: f32 = zero;

      if (dy >= zero) {
        let t: f32 = sqrtF32(clampF32(dy, zero, one));
        // Horizon (#b8d6f5) -> Zenith (#245cc7)
        cr = (0.72 as f32) * (one - t) + (0.14 as f32) * t;
        cg = (0.84 as f32) * (one - t) + (0.36 as f32) * t;
        cb = (0.96 as f32) * (one - t) + (0.78 as f32) * t;

        let sunDot: f32 = dx * sunX + dy * sunY + dz * sunZ;
        if (sunDot > zero) {
          let d2: f32 = sunDot * sunDot;
          let d4: f32 = d2 * d2;
          let d16: f32 = d4 * d4 * d4 * d4;
          let halo: f32 = d16 * (0.45 as f32);
          let d64: f32 = d16 * d16 * d16 * d16;
          let disc: f32 = d64 * d64 * (1.8 as f32);
          cr = cr + halo + disc;
          cg = cg + halo * (0.92 as f32) + disc * (0.95 as f32);
          cb = cb + halo * (0.72 as f32) + disc * (0.82 as f32);
        }
      } else {
        let gT: f32 = clampF32((-dy) * (3.0 as f32), zero, one);
        // Horizon haze -> ground tone
        cr = (0.62 as f32) * (one - gT) + (0.22 as f32) * gT;
        cg = (0.66 as f32) * (one - gT) + (0.24 as f32) * gT;
        cb = (0.70 as f32) * (one - gT) + (0.27 as f32) * gT;
      }

      // Soft Reinhard compression so sky + sun disc remain well-behaved in RGBA8
      let outR: f32 = cr / (one + cr * (0.35 as f32));
      let outG: f32 = cg / (one + cg * (0.35 as f32));
      let outB: f32 = cb / (one + cb * (0.35 as f32));

      let rgba: i32 = packRgba8(outR, outG, outB, one);
      store<i32>(dataPtr + (((y * width + x) * 4) as usize), rgba);
    }
  }

  return texId;
}
