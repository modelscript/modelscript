// SPDX-License-Identifier: AGPL-3.0-or-later
// Pure-ModelScript 2D/3D Graphics Math: Vectors, Quaternions, 4x4 Column-Major Matrices ([0, 1] Depth), & RGBA8 Packing.

import { stdAlloc } from "../../alloc/arena";
import { clampF32, cosF32, sinF32, sqrtF32, tanF64 } from "../../math/elementary";

export struct Vec2 {
  x: f32;
  y: f32;

  add(b: Vec2): Vec2 {
    return Vec2 { x: this.x + b.x, y: this.y + b.y };
  }

  sub(b: Vec2): Vec2 {
    return Vec2 { x: this.x - b.x, y: this.y - b.y };
  }

  scale(s: f32): Vec2 {
    return Vec2 { x: this.x * s, y: this.y * s };
  }

  dot(b: Vec2): f32 {
    return this.x * b.x + this.y * b.y;
  }

  lenSq(): f32 {
    return this.x * this.x + this.y * this.y;
  }

  len(): f32 {
    return sqrtF32(this.lenSq());
  }
}

export struct Vec3 {
  x: f32;
  y: f32;
  z: f32;

  add(b: Vec3): Vec3 {
    return Vec3 { x: this.x + b.x, y: this.y + b.y, z: this.z + b.z };
  }

  sub(b: Vec3): Vec3 {
    return Vec3 { x: this.x - b.x, y: this.y - b.y, z: this.z - b.z };
  }

  scale(s: f32): Vec3 {
    return Vec3 { x: this.x * s, y: this.y * s, z: this.z * s };
  }

  dot(b: Vec3): f32 {
    return this.x * b.x + this.y * b.y + this.z * b.z;
  }

  cross(b: Vec3): Vec3 {
    return Vec3 {
      x: this.y * b.z - this.z * b.y,
      y: this.z * b.x - this.x * b.z,
      z: this.x * b.y - this.y * b.x,
    };
  }

  lenSq(): f32 {
    return this.x * this.x + this.y * this.y + this.z * this.z;
  }

  len(): f32 {
    return sqrtF32(this.lenSq());
  }

  normalize(): Vec3 {
    let l: f32 = this.len();
    if (l <= (1.0e-7 as f32)) return Vec3 { x: 0.0f32, y: 0.0f32, z: 0.0f32 };
    let inv: f32 = (1.0f32) / l;
    return this.scale(inv);
  }
}

export struct Vec4 {
  x: f32;
  y: f32;
  z: f32;
  w: f32;

  add(b: Vec4): Vec4 {
    return Vec4 { x: this.x + b.x, y: this.y + b.y, z: this.z + b.z, w: this.w + b.w };
  }

  scale(s: f32): Vec4 {
    return Vec4 { x: this.x * s, y: this.y * s, z: this.z * s, w: this.w * s };
  }

  dot(b: Vec4): f32 {
    return this.x * b.x + this.y * b.y + this.z * b.z + this.w * b.w;
  }
}

export struct Quat {
  x: f32;
  y: f32;
  z: f32;
  w: f32;

  conj(): Quat {
    return Quat { x: -this.x, y: -this.y, z: -this.z, w: this.w };
  }

  normSq(): f32 {
    return this.x * this.x + this.y * this.y + this.z * this.z + this.w * this.w;
  }

  normalize(): Quat {
    let l: f32 = sqrtF32(this.normSq());
    if (l <= (1.0e-7 as f32)) return Quat { x: 0.0f32, y: 0.0f32, z: 0.0f32, w: 1.0f32 };
    let inv: f32 = (1.0f32) / l;
    return Quat { x: this.x * inv, y: this.y * inv, z: this.z * inv, w: this.w * inv };
  }
}

// --- Mat4 (64 bytes = 16 x f32 column-major: index = col * 4 + row) ---

export function mat4New(): usize {
  let m: usize = stdAlloc(64);
  mat4Identity(m);
  return m;
}

export function mat4Identity(m: usize): void {
  if (m == 0) return;
  let z: f32 = 0.0f32;
  let o: f32 = 1.0f32;
  for (let i: i32 = 0; i < 16; i += 1) {
    store<f32>(m + ((i * 4) as usize), z);
  }
  store<f32>(m, o);
  store<f32>(m + 20, o);
  store<f32>(m + 40, o);
  store<f32>(m + 60, o);
}

export function mat4Copy(dst: usize, src: usize): void {
  if (dst == 0 || src == 0 || dst == src) return;
  for (let i: i32 = 0; i < 16; i += 1) {
    let off: usize = (i * 4) as usize;
    store<f32>(dst + off, load<f32>(src + off));
  }
}

export function mat4Mul(out: usize, a: usize, b: usize): void {
  if (out == 0 || a == 0 || b == 0) return;

  let a00: f32 = load<f32>(a);
  let a10: f32 = load<f32>(a + 4);
  let a20: f32 = load<f32>(a + 8);
  let a30: f32 = load<f32>(a + 12);
  let a01: f32 = load<f32>(a + 16);
  let a11: f32 = load<f32>(a + 20);
  let a21: f32 = load<f32>(a + 24);
  let a31: f32 = load<f32>(a + 28);
  let a02: f32 = load<f32>(a + 32);
  let a12: f32 = load<f32>(a + 36);
  let a22: f32 = load<f32>(a + 40);
  let a32: f32 = load<f32>(a + 44);
  let a03: f32 = load<f32>(a + 48);
  let a13: f32 = load<f32>(a + 52);
  let a23: f32 = load<f32>(a + 56);
  let a33: f32 = load<f32>(a + 60);

  let b00: f32 = load<f32>(b);
  let b10: f32 = load<f32>(b + 4);
  let b20: f32 = load<f32>(b + 8);
  let b30: f32 = load<f32>(b + 12);
  let b01: f32 = load<f32>(b + 16);
  let b11: f32 = load<f32>(b + 20);
  let b21: f32 = load<f32>(b + 24);
  let b31: f32 = load<f32>(b + 28);
  let b02: f32 = load<f32>(b + 32);
  let b12: f32 = load<f32>(b + 36);
  let b22: f32 = load<f32>(b + 40);
  let b32: f32 = load<f32>(b + 44);
  let b03: f32 = load<f32>(b + 48);
  let b13: f32 = load<f32>(b + 52);
  let b23: f32 = load<f32>(b + 56);
  let b33: f32 = load<f32>(b + 60);

  // Col 0
  store<f32>(out,      a00 * b00 + a01 * b10 + a02 * b20 + a03 * b30);
  store<f32>(out + 4,  a10 * b00 + a11 * b10 + a12 * b20 + a13 * b30);
  store<f32>(out + 8,  a20 * b00 + a21 * b10 + a22 * b20 + a23 * b30);
  store<f32>(out + 12, a30 * b00 + a31 * b10 + a32 * b20 + a33 * b30);

  // Col 1
  store<f32>(out + 16, a00 * b01 + a01 * b11 + a02 * b21 + a03 * b31);
  store<f32>(out + 20, a10 * b01 + a11 * b11 + a12 * b21 + a13 * b31);
  store<f32>(out + 24, a20 * b01 + a21 * b11 + a22 * b21 + a23 * b31);
  store<f32>(out + 28, a30 * b01 + a31 * b11 + a32 * b21 + a33 * b31);

  // Col 2
  store<f32>(out + 32, a00 * b02 + a01 * b12 + a02 * b22 + a03 * b32);
  store<f32>(out + 36, a10 * b02 + a11 * b12 + a12 * b22 + a13 * b32);
  store<f32>(out + 40, a20 * b02 + a21 * b12 + a22 * b22 + a23 * b32);
  store<f32>(out + 44, a30 * b02 + a31 * b12 + a32 * b22 + a33 * b32);

  // Col 3
  store<f32>(out + 48, a00 * b03 + a01 * b13 + a02 * b23 + a03 * b33);
  store<f32>(out + 52, a10 * b03 + a11 * b13 + a12 * b23 + a13 * b33);
  store<f32>(out + 56, a20 * b03 + a21 * b13 + a22 * b23 + a23 * b33);
  store<f32>(out + 60, a30 * b03 + a31 * b13 + a32 * b23 + a33 * b33);
}

export function mat4Translate(out: usize, x: f32, y: f32, z: f32): void {
  mat4Identity(out);
  store<f32>(out + 48, x);
  store<f32>(out + 52, y);
  store<f32>(out + 56, z);
}

export function mat4Scale(out: usize, x: f32, y: f32, z: f32): void {
  mat4Identity(out);
  store<f32>(out, x);
  store<f32>(out + 20, y);
  store<f32>(out + 40, z);
}

export function mat4RotateX(out: usize, rad: f32): void {
  mat4Identity(out);
  let c: f32 = cosF32(rad);
  let s: f32 = sinF32(rad);
  store<f32>(out + 20, c);
  store<f32>(out + 24, s);
  store<f32>(out + 36, -s);
  store<f32>(out + 40, c);
}

export function mat4RotateY(out: usize, rad: f32): void {
  mat4Identity(out);
  let c: f32 = cosF32(rad);
  let s: f32 = sinF32(rad);
  store<f32>(out, c);
  store<f32>(out + 8, -s);
  store<f32>(out + 32, s);
  store<f32>(out + 40, c);
}

export function mat4RotateZ(out: usize, rad: f32): void {
  mat4Identity(out);
  let c: f32 = cosF32(rad);
  let s: f32 = sinF32(rad);
  store<f32>(out, c);
  store<f32>(out + 4, s);
  store<f32>(out + 16, -s);
  store<f32>(out + 20, c);
}

// Right-handed perspective projection with Vulkan/WebGPU [0, 1] depth convention.
export function mat4Perspective(out: usize, fovYRad: f32, aspect: f32, zNear: f32, zFar: f32): void {
  if (out == 0) return;
  let z: f32 = 0.0f32;
  for (let i: i32 = 0; i < 16; i += 1) {
    store<f32>(out + ((i * 4) as usize), z);
  }
  let halfFov: f64 = (fovYRad as f64) * 0.5;
  let f: f32 = (1.0 / tanF64(halfFov)) as f32;
  let asp: f32 = aspect if aspect > (1.0e-6 as f32) else (1.0f32);
  let nf: f32 = zNear - zFar;
  store<f32>(out, f / asp);
  store<f32>(out + 20, f);
  store<f32>(out + 40, zFar / nf);
  store<f32>(out + 44, -1.0f32);
  store<f32>(out + 56, (zNear * zFar) / nf);
}

// Right-handed orthographic projection with Vulkan/WebGPU [0, 1] depth convention.
export function mat4Ortho(
  out: usize,
  left: f32,
  right: f32,
  bottom: f32,
  top: f32,
  zNear: f32,
  zFar: f32
): void {
  if (out == 0) return;
  let z: f32 = 0.0f32;
  for (let i: i32 = 0; i < 16; i += 1) {
    store<f32>(out + ((i * 4) as usize), z);
  }
  let rl: f32 = right - left;
  let tb: f32 = top - bottom;
  let farMinusNear: f32 = zFar - zNear;
  let invRl: f32 = (1.0f32) / rl if rl != z else z;
  let invTb: f32 = (1.0f32) / tb if tb != z else z;
  let invFn: f32 = (1.0f32) / farMinusNear if farMinusNear != z else z;

  store<f32>(out, (2.0f32) * invRl);
  store<f32>(out + 20, (2.0f32) * invTb);
  store<f32>(out + 40, (-1.0f32) * invFn);
  store<f32>(out + 48, -(right + left) * invRl);
  store<f32>(out + 52, -(top + bottom) * invTb);
  store<f32>(out + 56, -zNear * invFn);
  store<f32>(out + 60, 1.0f32);
}

export function mat4LookAt(
  out: usize,
  ex: f32,
  ey: f32,
  ez: f32,
  cx: f32,
  cy: f32,
  cz: f32,
  ux: f32,
  uy: f32,
  uz: f32
): void {
  if (out == 0) return;
  let fx: f32 = cx - ex;
  let fy: f32 = cy - ey;
  let fz: f32 = cz - ez;
  let fLen: f32 = sqrtF32(fx * fx + fy * fy + fz * fz);
  if (fLen > (1.0e-7 as f32)) {
    let invF: f32 = (1.0f32) / fLen;
    fx = fx * invF;
    fy = fy * invF;
    fz = fz * invF;
  } else {
    fx = 0.0f32;
    fy = 0.0f32;
    fz = -1.0f32;
  }

  // s = f x up
  let sx: f32 = fy * uz - fz * uy;
  let sy: f32 = fz * ux - fx * uz;
  let sz: f32 = fx * uy - fy * ux;
  let sLen: f32 = sqrtF32(sx * sx + sy * sy + sz * sz);
  if (sLen > (1.0e-7 as f32)) {
    let invS: f32 = (1.0f32) / sLen;
    sx = sx * invS;
    sy = sy * invS;
    sz = sz * invS;
  } else {
    sx = 1.0f32;
    sy = 0.0f32;
    sz = 0.0f32;
  }

  // u = s x f
  let uux: f32 = sy * fz - sz * fy;
  let uuy: f32 = sz * fx - sx * fz;
  let uuz: f32 = sx * fy - sy * fx;

  let zero: f32 = 0.0f32;
  store<f32>(out, sx);
  store<f32>(out + 4, uux);
  store<f32>(out + 8, -fx);
  store<f32>(out + 12, zero);

  store<f32>(out + 16, sy);
  store<f32>(out + 20, uuy);
  store<f32>(out + 24, -fy);
  store<f32>(out + 28, zero);

  store<f32>(out + 32, sz);
  store<f32>(out + 36, uuz);
  store<f32>(out + 40, -fz);
  store<f32>(out + 44, zero);

  store<f32>(out + 48, -(sx * ex + sy * ey + sz * ez));
  store<f32>(out + 52, -(uux * ex + uuy * ey + uuz * ez));
  store<f32>(out + 56, fx * ex + fy * ey + fz * ez);
  store<f32>(out + 60, 1.0f32);
}

export function mat4TransformVec4(m: usize, x: f32, y: f32, z: f32, w: f32, outPtr: usize): void {
  if (m == 0 || outPtr == 0) return;
  let rx: f32 = load<f32>(m) * x + load<f32>(m + 16) * y + load<f32>(m + 32) * z + load<f32>(m + 48) * w;
  let ry: f32 = load<f32>(m + 4) * x + load<f32>(m + 20) * y + load<f32>(m + 36) * z + load<f32>(m + 52) * w;
  let rz: f32 = load<f32>(m + 8) * x + load<f32>(m + 24) * y + load<f32>(m + 40) * z + load<f32>(m + 56) * w;
  let rw: f32 = load<f32>(m + 12) * x + load<f32>(m + 28) * y + load<f32>(m + 44) * z + load<f32>(m + 60) * w;
  store<f32>(outPtr, rx);
  store<f32>(outPtr + 4, ry);
  store<f32>(outPtr + 8, rz);
  store<f32>(outPtr + 12, rw);
}

// --- Vec3 Helpers ---

export function vec3Dot(ax: f32, ay: f32, az: f32, bx: f32, by: f32, bz: f32): f32 {
  return ax * bx + ay * by + az * bz;
}

export function vec3Cross(ax: f32, ay: f32, az: f32, bx: f32, by: f32, bz: f32, outPtr: usize): void {
  if (outPtr == 0) return;
  store<f32>(outPtr, ay * bz - az * by);
  store<f32>(outPtr + 4, az * bx - ax * bz);
  store<f32>(outPtr + 8, ax * by - ay * bx);
}

export function vec3Len(x: f32, y: f32, z: f32): f32 {
  return sqrtF32(x * x + y * y + z * z);
}

export function vec3Normalize(x: f32, y: f32, z: f32, outPtr: usize): void {
  if (outPtr == 0) return;
  let len: f32 = sqrtF32(x * x + y * y + z * z);
  if (len > (1.0e-8 as f32)) {
    let inv: f32 = (1.0f32) / len;
    store<f32>(outPtr, x * inv);
    store<f32>(outPtr + 4, y * inv);
    store<f32>(outPtr + 8, z * inv);
  } else {
    let zero: f32 = 0.0f32;
    store<f32>(outPtr, zero);
    store<f32>(outPtr + 4, zero);
    store<f32>(outPtr + 8, zero);
  }
}

// --- Color Packing (Little-endian RGBA8: R | (G << 8) | (B << 16) | (A << 24)) ---

export function packRgba8Bytes(r: i32, g: i32, b: i32, a: i32): i32 {
  let cr: i32 = 0 if r < 0 else (255 if r > 255 else r);
  let cg: i32 = 0 if g < 0 else (255 if g > 255 else g);
  let cb: i32 = 0 if b < 0 else (255 if b > 255 else b);
  let ca: i32 = 0 if a < 0 else (255 if a > 255 else a);
  return cr | (cg << 8) | (cb << 16) | (ca << 24);
}

export function packRgba8(r: f32, g: f32, b: f32, a: f32): i32 {
  let zero: f32 = 0.0f32;
  let one: f32 = 1.0f32;
  let scale: f32 = 255.0f32;
  let half: f32 = 0.5f32;
  let ri: i32 = (clampF32(r, zero, one) * scale + half) as i32;
  let gi: i32 = (clampF32(g, zero, one) * scale + half) as i32;
  let bi: i32 = (clampF32(b, zero, one) * scale + half) as i32;
  let ai: i32 = (clampF32(a, zero, one) * scale + half) as i32;
  return packRgba8Bytes(ri, gi, bi, ai);
}
