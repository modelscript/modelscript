// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cad — Shared 4×4 matrix and quaternion math helpers.
 */

import type { Mat4, Vec3 } from "../types.js";

/** Mutable quaternion represented as `[x, y, z, w]`. */
export type Quat = [number, number, number, number];

/** Readonly quaternion tuple `[x, y, z, w]`. */
export type Quat4 = readonly [number, number, number, number];

/** The 4×4 column-major identity matrix. */
export const IDENTITY: Mat4 = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];

/** The identity quaternion `[0, 0, 0, 1]`. */
export const QUAT_IDENTITY: Quat = [0, 0, 0, 1];

// ── 4×4 Matrix Helpers ─────────────────────────────────────────────────────

/** Multiply two 4×4 column-major matrices: `result = a · b`. */
export function mat4Multiply(a: Mat4, b: Mat4): Mat4 {
  const r = new Array<number>(16);
  for (let col = 0; col < 4; col++) {
    for (let row = 0; row < 4; row++) {
      r[col * 4 + row] =
        (a[0 * 4 + row] as number) * (b[col * 4 + 0] as number) +
        (a[1 * 4 + row] as number) * (b[col * 4 + 1] as number) +
        (a[2 * 4 + row] as number) * (b[col * 4 + 2] as number) +
        (a[3 * 4 + row] as number) * (b[col * 4 + 3] as number);
    }
  }
  return r as unknown as Mat4;
}

/** Build a translation matrix. */
export function translationMatrix(offset: Vec3): Mat4 {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, offset[0], offset[1], offset[2], 1];
}

/** Build a rotation matrix around an arbitrary axis (angle in radians). */
export function rotationMatrix(axis: Vec3, angle: number): Mat4 {
  const len = Math.sqrt(axis[0] ** 2 + axis[1] ** 2 + axis[2] ** 2);
  if (len < 1e-12) return [...IDENTITY] as Mat4;
  const x = axis[0] / len,
    y = axis[1] / len,
    z = axis[2] / len;
  const c = Math.cos(angle),
    s = Math.sin(angle),
    t = 1 - c;
  return [
    t * x * x + c,
    t * x * y + s * z,
    t * x * z - s * y,
    0,
    t * x * y - s * z,
    t * y * y + c,
    t * y * z + s * x,
    0,
    t * x * z + s * y,
    t * y * z - s * x,
    t * z * z + c,
    0,
    0,
    0,
    0,
    1,
  ];
}

/** Build a uniform or non-uniform scale matrix. */
export function scaleMatrix(factor: Vec3 | number): Mat4 {
  const [sx, sy, sz] = typeof factor === "number" ? [factor, factor, factor] : factor;
  return [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, 0, 0, 0, 1];
}

/** Build a mirror matrix across a plane defined by its normal. */
export function mirrorMatrix(planeNormal: Vec3): Mat4 {
  const len = Math.sqrt(planeNormal[0] ** 2 + planeNormal[1] ** 2 + planeNormal[2] ** 2);
  if (len < 1e-12) return [...IDENTITY] as Mat4;
  const nx = planeNormal[0] / len,
    ny = planeNormal[1] / len,
    nz = planeNormal[2] / len;
  return [
    1 - 2 * nx * nx,
    -2 * nx * ny,
    -2 * nx * nz,
    0,
    -2 * nx * ny,
    1 - 2 * ny * ny,
    -2 * ny * nz,
    0,
    -2 * nx * nz,
    -2 * ny * nz,
    1 - 2 * nz * nz,
    0,
    0,
    0,
    0,
    1,
  ];
}

// ── Quaternion Math ────────────────────────────────────────────────────────

/**
 * Construct a quaternion from a 3×3 rotation matrix.
 *
 * Supports both standard rotation matrices and Modelica Mechanics.MultiBody
 * orientation objects where `R.T` represents the TRANSPOSE of the direction cosine matrix.
 *
 * @param r - 9-element array `[r11, r12, r13, r21, r22, r23, r31, r32, r33]`
 * @param isTranspose - If true, treats input as `R.T` (Modelica convention)
 */
export function quaternionFromMatrix3x3(r: number[] | Float64Array | Float32Array, isTranspose = true): Quat {
  if (r.length < 9) return [...QUAT_IDENTITY];

  const m00 = r[0]!;
  const m01 = isTranspose ? r[3]! : r[1]!;
  const m02 = isTranspose ? r[6]! : r[2]!;

  const m10 = isTranspose ? r[1]! : r[3]!;
  const m11 = r[4]!;
  const m12 = isTranspose ? r[7]! : r[5]!;

  const m20 = isTranspose ? r[2]! : r[6]!;
  const m21 = isTranspose ? r[5]! : r[7]!;
  const m22 = r[8]!;

  // A valid rotation matrix has Frobenius norm² = 3 (orthonormal rows). An all-zero / non-finite matrix means the
  // orientation was never bound (e.g. `Frames.Orientation R` with no equations): treat it as "no rotation" instead
  // of letting the degenerate branch below return a 180° flip about Z.
  const frobSq =
    m00 * m00 + m01 * m01 + m02 * m02 + m10 * m10 + m11 * m11 + m12 * m12 + m20 * m20 + m21 * m21 + m22 * m22;
  if (!Number.isFinite(frobSq) || frobSq < 0.5) return [...QUAT_IDENTITY];

  const trace = m00 + m11 + m22;
  let qx = 0,
    qy = 0,
    qz = 0,
    qw = 1;

  if (trace > 0) {
    const s = 0.5 / Math.sqrt(trace + 1.0);
    qw = 0.25 / s;
    qx = (m21 - m12) * s;
    qy = (m02 - m20) * s;
    qz = (m10 - m01) * s;
  } else if (m00 > m11 && m00 > m22) {
    const s = 2.0 * Math.sqrt(1.0 + m00 - m11 - m22);
    qw = (m21 - m12) / s;
    qx = 0.25 * s;
    qy = (m01 + m10) / s;
    qz = (m02 + m20) / s;
  } else if (m11 > m22) {
    const s = 2.0 * Math.sqrt(1.0 + m11 - m00 - m22);
    qw = (m02 - m20) / s;
    qx = (m01 + m10) / s;
    qy = 0.25 * s;
    qz = (m12 + m21) / s;
  } else {
    const s = 2.0 * Math.sqrt(1.0 + m22 - m00 - m11);
    qw = (m10 - m01) / s;
    qx = (m02 + m20) / s;
    qy = (m12 + m21) / s;
    qz = 0.25 * s;
  }

  const len = Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw) || 1.0;
  return [qx / len, qy / len, qz / len, qw / len];
}

/**
 * Construct a quaternion from intrinsic Euler angles (order: `"XYZ"`, `"ZYX"`, etc.).
 */
export function quaternionFromEuler(x: number, y: number, z: number, order = "XYZ", inDegrees = true): Quat {
  const toRad = inDegrees ? Math.PI / 180 : 1;
  const ex = (x * toRad) / 2;
  const ey = (y * toRad) / 2;
  const ez = (z * toRad) / 2;

  const c1 = Math.cos(ex);
  const c2 = Math.cos(ey);
  const c3 = Math.cos(ez);
  const s1 = Math.sin(ex);
  const s2 = Math.sin(ey);
  const s3 = Math.sin(ez);

  let qx = 0,
    qy = 0,
    qz = 0,
    qw = 1;

  switch (order) {
    case "XYZ":
      qx = s1 * c2 * c3 + c1 * s2 * s3;
      qy = c1 * s2 * c3 - s1 * c2 * s3;
      qz = c1 * c2 * s3 + s1 * s2 * c3;
      qw = c1 * c2 * c3 - s1 * s2 * s3;
      break;
    case "YXZ":
      qx = s1 * c2 * c3 + c1 * s2 * s3;
      qy = c1 * s2 * c3 - s1 * c2 * s3;
      qz = c1 * c2 * s3 - s1 * s2 * c3;
      qw = c1 * c2 * c3 + s1 * s2 * s3;
      break;
    case "ZXY":
      qx = s1 * c2 * c3 - c1 * s2 * s3;
      qy = c1 * s2 * c3 + s1 * c2 * s3;
      qz = c1 * c2 * s3 + s1 * s2 * c3;
      qw = c1 * c2 * c3 - s1 * s2 * s3;
      break;
    case "ZYX":
      qx = s1 * c2 * c3 - c1 * s2 * s3;
      qy = c1 * s2 * c3 + s1 * c2 * s3;
      qz = c1 * c2 * s3 - s1 * s2 * c3;
      qw = c1 * c2 * c3 + s1 * s2 * s3;
      break;
    case "YZX":
      qx = s1 * c2 * c3 + c1 * s2 * s3;
      qy = c1 * s2 * c3 + s1 * c2 * s3;
      qz = c1 * c2 * s3 - s1 * s2 * c3;
      qw = c1 * c2 * c3 - s1 * s2 * s3;
      break;
    case "XZY":
      qx = s1 * c2 * c3 - c1 * s2 * s3;
      qy = c1 * s2 * c3 - s1 * c2 * s3;
      qz = c1 * c2 * s3 + s1 * s2 * c3;
      qw = c1 * c2 * c3 + s1 * s2 * s3;
      break;
    default:
      qx = s1 * c2 * c3 + c1 * s2 * s3;
      qy = c1 * s2 * c3 - s1 * c2 * s3;
      qz = c1 * c2 * s3 + s1 * s2 * c3;
      qw = c1 * c2 * c3 - s1 * s2 * s3;
      break;
  }

  const len = Math.sqrt(qx * qx + qy * qy + qz * qz + qw * qw) || 1.0;
  return [qx / len, qy / len, qz / len, qw / len];
}

/**
 * Construct a quaternion from an axis and rotation angle.
 */
export function quaternionFromAxisAngle(axis: Vec3, angle: number, inDegrees = false): Quat {
  const rad = inDegrees ? (angle * Math.PI) / 180 : angle;
  const halfAngle = rad / 2;
  const s = Math.sin(halfAngle);
  const len = Math.sqrt(axis[0] ** 2 + axis[1] ** 2 + axis[2] ** 2) || 1.0;

  return [(axis[0] / len) * s, (axis[1] / len) * s, (axis[2] / len) * s, Math.cos(halfAngle)];
}

/**
 * Unit quaternion for a yaw rotation `rotRad` in the XZ plane matching local
 * `U = (cos(rotRad), 0, sin(rotRad))`, `W = (-sin(rotRad), 0, cos(rotRad))`.
 */
export function quatFromYaw(rotRad: number): Quat {
  const q = quaternionFromAxisAngle([0, 1, 0], -rotRad, false);
  return [q[0] || 0, q[1] || 0, q[2] || 0, q[3] || 0];
}

/**
 * Multiply two quaternions: `result = a · b`.
 */
export function quaternionMultiply(a: Quat4, b: Quat4): Quat {
  const [x1, y1, z1, w1] = a;
  const [x2, y2, z2, w2] = b;

  return [
    w1 * x2 + x1 * w2 + y1 * z2 - z1 * y2,
    w1 * y2 - x1 * z2 + y1 * w2 + z1 * x2,
    w1 * z2 + x1 * y2 - y1 * x2 + z1 * w2,
    w1 * w2 - x1 * x2 - y1 * y2 - z1 * z2,
  ];
}

/**
 * Rotate a 3D vector by a unit quaternion: `v' = q * v * q^-1`.
 */
export function rotateVectorByQuaternion(v: Vec3, q: Quat4): Vec3 {
  const [vx, vy, vz] = v;
  const [qx, qy, qz, qw] = q;

  // t = 2 * cross(q.xyz, v)
  const tx = 2 * (qy * vz - qz * vy);
  const ty = 2 * (qz * vx - qx * vz);
  const tz = 2 * (qx * vy - qy * vx);

  // v' = v + qw * t + cross(q.xyz, t)
  return [vx + qw * tx + (qy * tz - qz * ty), vy + qw * ty + (qz * tx - qx * tz), vz + qw * tz + (qx * ty - qy * tx)];
}

/**
 * Construct a quaternion from Modelica MultiBody `lengthDirection` (local +X axis)
 * and `widthDirection` (local +Y reference plane), following MSL `Frames.Internal` conventions.
 */
export function quaternionFromDirections(lengthDirection: Vec3, widthDirection: Vec3 = [0, 1, 0]): Quat {
  const lx = lengthDirection[0];
  const ly = lengthDirection[1];
  const lz = lengthDirection[2];
  const lLen = Math.hypot(lx, ly, lz);
  if (lLen < 1e-12) {
    return [...QUAT_IDENTITY];
  }

  const ex0 = lx / lLen;
  const ex1 = ly / lLen;
  const ex2 = lz / lLen;

  let wx = widthDirection[0];
  let wy = widthDirection[1];
  let wz = widthDirection[2];
  const wLen = Math.hypot(wx, wy, wz);
  if (wLen < 1e-12) {
    wx = 0;
    wy = 1;
    wz = 0;
  } else {
    wx /= wLen;
    wy /= wLen;
    wz /= wLen;
  }

  // ez = normalize(ex × widthDirection)
  let ez0 = ex1 * wz - ex2 * wy;
  let ez1 = ex2 * wx - ex0 * wz;
  let ez2 = ex0 * wy - ex1 * wx;
  let ezLen = Math.hypot(ez0, ez1, ez2);

  // Fallback if widthDirection is parallel to lengthDirection
  if (ezLen < 1e-7) {
    const fx = Math.abs(ex0) < 0.9 ? 1 : 0;
    const fy = Math.abs(ex0) < 0.9 ? 0 : 1;
    const fz = 0;
    ez0 = ex1 * fz - ex2 * fy;
    ez1 = ex2 * fx - ex0 * fz;
    ez2 = ex0 * fy - ex1 * fx;
    ezLen = Math.hypot(ez0, ez1, ez2) || 1;
  }
  ez0 /= ezLen;
  ez1 /= ezLen;
  ez2 /= ezLen;

  // ey = ez × ex (guaranteed unit length and right-handed)
  const ey0 = ez1 * ex2 - ez2 * ex1;
  const ey1 = ez2 * ex0 - ez0 * ex2;
  const ey2 = ez0 * ex1 - ez1 * ex0;

  // Columns of rotation matrix are ex, ey, ez (row-major array for quaternionFromMatrix3x3(..., false))
  return quaternionFromMatrix3x3([ex0, ey0, ez0, ex1, ey1, ez1, ex2, ey2, ez2], false);
}

/**
 * Spherical linear interpolation between two quaternions.
 */
export function quaternionSlerp(qa: Quat4, qb: Quat4, t: number): Quat {
  let [bx, by, bz, bw] = qb;
  let cosHalfTheta = qa[0] * bx + qa[1] * by + qa[2] * bz + qa[3] * bw;

  // Shortest path
  if (cosHalfTheta < 0) {
    bw = -bw;
    bx = -bx;
    by = -by;
    bz = -bz;
    cosHalfTheta = -cosHalfTheta;
  }

  if (Math.abs(cosHalfTheta) >= 1.0) {
    return [qa[0], qa[1], qa[2], qa[3]];
  }

  const halfTheta = Math.acos(cosHalfTheta);
  const sinHalfTheta = Math.sqrt(1.0 - cosHalfTheta * cosHalfTheta);

  if (Math.abs(sinHalfTheta) < 0.001) {
    const rx = qa[0] * (1 - t) + bx * t;
    const ry = qa[1] * (1 - t) + by * t;
    const rz = qa[2] * (1 - t) + bz * t;
    const rw = qa[3] * (1 - t) + bw * t;
    const len = Math.hypot(rx, ry, rz, rw) || 1.0;
    return [rx / len, ry / len, rz / len, rw / len];
  }

  const ratioA = Math.sin((1 - t) * halfTheta) / sinHalfTheta;
  const ratioB = Math.sin(t * halfTheta) / sinHalfTheta;

  return [
    qa[0] * ratioA + bx * ratioB,
    qa[1] * ratioA + by * ratioB,
    qa[2] * ratioA + bz * ratioB,
    qa[3] * ratioA + bw * ratioB,
  ];
}

/**
 * Convert quaternion to Euler angles (in degrees or radians).
 */
export function quaternionToEuler(q: Quat4, order = "XYZ", inDegrees = true): [number, number, number] {
  const [x, y, z, w] = q;
  const sqx = x * x;
  const sqy = y * y;
  const sqz = z * z;

  const m00 = 1 - 2 * (sqy + sqz);
  const m01 = 2 * (x * y - w * z);
  const m02 = 2 * (x * z + w * y);
  const m10 = 2 * (x * y + w * z);
  const m11 = 1 - 2 * (sqx + sqz);
  const m12 = 2 * (y * z - w * x);
  const m20 = 2 * (x * z - w * y);
  const m21 = 2 * (y * z + w * x);
  const m22 = 1 - 2 * (sqx + sqy);

  const clamp = (v: number) => Math.max(-1, Math.min(1, v));

  let ex = 0,
    ey = 0,
    ez = 0;

  switch (order) {
    case "XYZ":
      ey = Math.asin(clamp(m02));
      if (Math.abs(m02) < 0.9999999) {
        ex = Math.atan2(-m12, m22);
        ez = Math.atan2(-m01, m00);
      } else {
        ex = Math.atan2(m21, m11);
        ez = 0;
      }
      break;
    case "YXZ":
      ex = Math.asin(-clamp(m12));
      if (Math.abs(m12) < 0.9999999) {
        ey = Math.atan2(m02, m22);
        ez = Math.atan2(m10, m11);
      } else {
        ey = Math.atan2(-m20, m00);
        ez = 0;
      }
      break;
    case "ZXY":
      ex = Math.asin(clamp(m21));
      if (Math.abs(m21) < 0.9999999) {
        ey = Math.atan2(-m20, m22);
        ez = Math.atan2(-m01, m11);
      } else {
        ey = 0;
        ez = Math.atan2(m10, m00);
      }
      break;
    case "ZYX":
      ey = Math.asin(-clamp(m20));
      if (Math.abs(m20) < 0.9999999) {
        ex = Math.atan2(m21, m22);
        ez = Math.atan2(m10, m00);
      } else {
        ex = 0;
        ez = Math.atan2(-m01, m11);
      }
      break;
    case "YZX":
      ez = Math.asin(clamp(m10));
      if (Math.abs(m10) < 0.9999999) {
        ex = Math.atan2(-m12, m11);
        ey = Math.atan2(-m20, m00);
      } else {
        ex = 0;
        ey = Math.atan2(m02, m22);
      }
      break;
    case "XZY":
      ez = Math.asin(-clamp(m01));
      if (Math.abs(m01) < 0.9999999) {
        ex = Math.atan2(m21, m11);
        ey = Math.atan2(m02, m00);
      } else {
        ex = Math.atan2(-m12, m22);
        ey = 0;
      }
      break;
    default:
      ey = Math.asin(clamp(m02));
      ex = Math.atan2(-m12, m22);
      ez = Math.atan2(-m01, m00);
      break;
  }

  const factor = inDegrees ? 180 / Math.PI : 1;
  return [ex * factor, ey * factor, ez * factor];
}

/**
 * Convert position, quaternion, and scale into a 4×4 column-major transformation matrix.
 */
export function composeTransformMatrix(position: Vec3, quaternion: Quat4, scale: Vec3 = [1, 1, 1]): Mat4 {
  const [x, y, z, w] = quaternion;
  const [sx, sy, sz] = scale;

  const x2 = x + x,
    y2 = y + y,
    z2 = z + z;
  const xx = x * x2,
    xy = x * y2,
    xz = x * z2;
  const yy = y * y2,
    yz = y * z2,
    zz = z * z2;
  const wx = w * x2,
    wy = w * y2,
    wz = w * z2;

  return [
    (1 - (yy + zz)) * sx,
    (xy + wz) * sx,
    (xz - wy) * sx,
    0,

    (xy - wz) * sy,
    (1 - (xx + zz)) * sy,
    (yz + wx) * sy,
    0,

    (xz + wy) * sz,
    (yz - wx) * sz,
    (1 - (xx + yy)) * sz,
    0,

    position[0],
    position[1],
    position[2],
    1,
  ];
}
