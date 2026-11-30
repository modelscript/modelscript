// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/usd — OpenUSD (.usda) 3D Scenegraph Tessellator for Editor & CAD Viewers.
 *
 * Converts parsed UsdStage prims (Mesh, Cube, Sphere, Cylinder, Cone, Capsule, Plane,
 * PointInstancer, Xform) with UsdShade/UsdPreviewSurface PBR materials and in-stage
 * composition (`over` overrides and `variantSets`) into browser-ready triangulated
 * ProceduralMeshData + CadComponent descriptors.
 */

import {
  extractUsdzArchive,
  isUsdzBuffer,
  parseUsd,
  resolveUsdComposition,
  resolveUsdzAsset,
  type UsdAssetResolver,
} from "./parser/index.js";
import type { UsdAttribute, UsdPrim, UsdStage, UsdValue } from "./types.js";

export interface UsdPbrMaterial {
  materialPath?: string | undefined;
  diffuseColor: [number, number, number];
  diffuseTexture?: string | undefined;
  opacity: number;
  metallic: number;
  roughness: number;
}

export interface UsdProceduralMeshData {
  vertices: number[];
  indices: number[];
  normals: number[];
  uvs?: number[] | undefined;
  color?: [number, number, number, number] | undefined;
  metallic?: number | undefined;
  roughness?: number | undefined;
  opacity?: number | undefined;
  material?: UsdPbrMaterial | undefined;
}

export interface ExtractUsdCadOptions {
  resolveAsset?: UsdAssetResolver | undefined;
  timeCode?: number | undefined;
}

export interface UsdTimelineInfo {
  hasTimeSamples: boolean;
  startTimeCode: number;
  endTimeCode: number;
  timeCodesPerSecond: number;
  animatedPrimPaths: string[];
}

export interface UsdCadComponent {
  name: string;
  cad: {
    uri: string;
    position?: [number, number, number] | undefined;
    rotation?: [number, number, number] | undefined;
    scale?: [number, number, number] | undefined;
  };
  proceduralMesh: UsdProceduralMeshData;
  shapeType: string;
}

// ── Row-major 4x4 matrix helpers (USD row-vector convention: p' = p * M) ─────

type Mat4 = [
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
  number,
];

function mat4Identity(): Mat4 {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function mat4Mul(a: Mat4, b: Mat4): Mat4 {
  const out = new Array<number>(16).fill(0) as Mat4;
  for (let r = 0; r < 4; r++) {
    for (let c = 0; c < 4; c++) {
      out[r * 4 + c] =
        a[r * 4 + 0]! * b[0 * 4 + c]! +
        a[r * 4 + 1]! * b[1 * 4 + c]! +
        a[r * 4 + 2]! * b[2 * 4 + c]! +
        a[r * 4 + 3]! * b[3 * 4 + c]!;
    }
  }
  return out;
}

function mat4Translate(tx: number, ty: number, tz: number): Mat4 {
  return [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, tx, ty, tz, 1];
}

function mat4Scale(sx: number, sy: number, sz: number): Mat4 {
  return [sx, 0, 0, 0, 0, sy, 0, 0, 0, 0, sz, 0, 0, 0, 0, 1];
}

function mat4RotateX(deg: number): Mat4 {
  const rad = (deg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [1, 0, 0, 0, 0, c, s, 0, 0, -s, c, 0, 0, 0, 0, 1];
}

function mat4RotateY(deg: number): Mat4 {
  const rad = (deg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, 0, 0, 0, 1];
}

function mat4RotateZ(deg: number): Mat4 {
  const rad = (deg * Math.PI) / 180;
  const c = Math.cos(rad);
  const s = Math.sin(rad);
  return [c, s, 0, 0, -s, c, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
}

function mat4FromQuat(w: number, x: number, y: number, z: number): Mat4 {
  const len = Math.hypot(w, x, y, z) || 1;
  const nw = w / len;
  const nx = x / len;
  const ny = y / len;
  const nz = z / len;

  const xx = nx * nx;
  const yy = ny * ny;
  const zz = nz * nz;
  const xy = nx * ny;
  const xz = nx * nz;
  const yz = ny * nz;
  const wx = nw * nx;
  const wy = nw * ny;
  const wz = nw * nz;

  // Row-vector convention (transpose of column-vector rotation matrix)
  return [
    1 - 2 * (yy + zz),
    2 * (xy + wz),
    2 * (xz - wy),
    0,
    2 * (xy - wz),
    1 - 2 * (xx + zz),
    2 * (yz + wx),
    0,
    2 * (xz + wy),
    2 * (yz - wx),
    1 - 2 * (xx + yy),
    0,
    0,
    0,
    0,
    1,
  ];
}

function transformPoint(m: Mat4, x: number, y: number, z: number): [number, number, number] {
  return [
    x * m[0] + y * m[4] + z * m[8] + m[12],
    x * m[1] + y * m[5] + z * m[9] + m[13],
    x * m[2] + y * m[6] + z * m[10] + m[14],
  ];
}

function transformDir(m: Mat4, x: number, y: number, z: number): [number, number, number] {
  const nx = x * m[0] + y * m[4] + z * m[8];
  const ny = x * m[1] + y * m[5] + z * m[9];
  const nz = x * m[2] + y * m[6] + z * m[10];
  const len = Math.hypot(nx, ny, nz) || 1;
  return [nx / len, ny / len, nz / len];
}

function computeNormalMatrix3x3(
  m: Mat4,
): [number, number, number, number, number, number, number, number, number] | null {
  const a00 = m[0],
    a01 = m[1],
    a02 = m[2];
  const a10 = m[4],
    a11 = m[5],
    a12 = m[6];
  const a20 = m[8],
    a21 = m[9],
    a22 = m[10];

  const c00 = a11 * a22 - a12 * a21;
  const c01 = -(a10 * a22 - a12 * a20);
  const c02 = a10 * a21 - a11 * a20;
  const det = a00 * c00 + a01 * c01 + a02 * c02;
  if (Math.abs(det) < 1e-12) return null;
  const invDet = 1 / det;

  const c10 = -(a01 * a22 - a02 * a21);
  const c11 = a00 * a22 - a02 * a20;
  const c12 = -(a00 * a21 - a01 * a20);
  const c20 = a01 * a12 - a02 * a11;
  const c21 = -(a00 * a12 - a02 * a10);
  const c22 = a00 * a11 - a01 * a10;

  // Row-vector normal transform uses (M^-1)^T; since cofactor matrix transposed is M^-1 * det,
  // multiplying a row vector by cofactor rows transforms normals accurately under non-uniform scale.
  return [
    c00 * invDet,
    c01 * invDet,
    c02 * invDet,
    c10 * invDet,
    c11 * invDet,
    c12 * invDet,
    c20 * invDet,
    c21 * invDet,
    c22 * invDet,
  ];
}

function transformNormal(
  normalMat: [number, number, number, number, number, number, number, number, number] | null,
  worldMat: Mat4,
  x: number,
  y: number,
  z: number,
): [number, number, number] {
  if (!normalMat) return transformDir(worldMat, x, y, z);
  const nx = x * normalMat[0] + y * normalMat[3] + z * normalMat[6];
  const ny = x * normalMat[1] + y * normalMat[4] + z * normalMat[7];
  const nz = x * normalMat[2] + y * normalMat[5] + z * normalMat[8];
  const len = Math.hypot(nx, ny, nz) || 1;
  return [nx / len, ny / len, nz / len];
}

// ── Attribute Value Helpers ──────────────────────────────────────────────────

function interpolateUsdValues(v0: UsdValue, v1: UsdValue, alpha: number): UsdValue {
  if (typeof v0 === "number" && typeof v1 === "number") {
    return v0 + (v1 - v0) * alpha;
  }
  if (Array.isArray(v0) && Array.isArray(v1) && v0.length === v1.length) {
    const out: UsdValue[] = new Array(v0.length);
    for (let i = 0; i < v0.length; i++) {
      const a = v0[i];
      const b = v1[i];
      if (typeof a === "number" && typeof b === "number") {
        out[i] = a + (b - a) * alpha;
      } else {
        out[i] = alpha < 0.5 ? a : b;
      }
    }
    return out;
  }
  return alpha < 0.5 ? v0 : v1;
}

function resolveAttrValue(attr: UsdAttribute | undefined, timeCode = 0): UsdValue {
  if (!attr) return undefined;
  if (attr.timeSamples && attr.timeSamples.size > 0) {
    if (attr.timeSamples.has(timeCode)) return attr.timeSamples.get(timeCode);
    const times = Array.from(attr.timeSamples.keys()).sort((a, b) => a - b);
    if (times.length === 1) return attr.timeSamples.get(times[0]!);
    if (timeCode <= times[0]!) return attr.timeSamples.get(times[0]!);
    const lastTime = times[times.length - 1]!;
    if (timeCode >= lastTime) return attr.timeSamples.get(lastTime);
    for (let i = 0; i < times.length - 1; i++) {
      const t0 = times[i]!;
      const t1 = times[i + 1]!;
      if (timeCode >= t0 && timeCode <= t1) {
        const dt = t1 - t0;
        const alpha = dt > 1e-12 ? (timeCode - t0) / dt : 0;
        return interpolateUsdValues(attr.timeSamples.get(t0), attr.timeSamples.get(t1), alpha);
      }
    }
  }
  if (attr.value !== undefined && attr.value !== null) return attr.value;
  return undefined;
}

function toVec3(val: UsdValue, fallback: [number, number, number]): [number, number, number] {
  if (!Array.isArray(val) || val.length < 3) return fallback;
  const x = Number(val[0]);
  const y = Number(val[1]);
  const z = Number(val[2]);
  return [
    Number.isFinite(x) ? x : fallback[0],
    Number.isFinite(y) ? y : fallback[1],
    Number.isFinite(z) ? z : fallback[2],
  ];
}

function toVec4(val: UsdValue, fallback: [number, number, number, number]): [number, number, number, number] {
  if (!Array.isArray(val) || val.length < 4) return fallback;
  const w = Number(val[0]);
  const x = Number(val[1]);
  const y = Number(val[2]);
  const z = Number(val[3]);
  return [
    Number.isFinite(w) ? w : fallback[0],
    Number.isFinite(x) ? x : fallback[1],
    Number.isFinite(y) ? y : fallback[2],
    Number.isFinite(z) ? z : fallback[3],
  ];
}

function toNum(val: UsdValue, fallback: number): number {
  if (typeof val === "number" && Number.isFinite(val)) return val;
  if (typeof val === "string") {
    const n = Number(val);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}

function mat4InverseAffine(m: Mat4): Mat4 {
  const a = [
    [m[0], m[1], m[2], m[3], 1, 0, 0, 0],
    [m[4], m[5], m[6], m[7], 0, 1, 0, 0],
    [m[8], m[9], m[10], m[11], 0, 0, 1, 0],
    [m[12], m[13], m[14], m[15], 0, 0, 0, 1],
  ];
  for (let col = 0; col < 4; col++) {
    let pivot = col;
    for (let r = col + 1; r < 4; r++) {
      if (Math.abs(a[r]![col]!) > Math.abs(a[pivot]![col]!)) pivot = r;
    }
    if (Math.abs(a[pivot]![col]!) < 1e-12) return mat4Identity();
    if (pivot !== col) {
      const tmp = a[col]!;
      a[col] = a[pivot]!;
      a[pivot] = tmp;
    }
    const div = a[col]![col]!;
    for (let j = 0; j < 8; j++) a[col]![j]! /= div;
    for (let r = 0; r < 4; r++) {
      if (r === col) continue;
      const factor = a[r]![col]!;
      for (let j = 0; j < 8; j++) a[r]![j]! -= factor * a[col]![j]!;
    }
  }
  return [
    a[0]![4]!,
    a[0]![5]!,
    a[0]![6]!,
    a[0]![7]!,
    a[1]![4]!,
    a[1]![5]!,
    a[1]![6]!,
    a[1]![7]!,
    a[2]![4]!,
    a[2]![5]!,
    a[2]![6]!,
    a[2]![7]!,
    a[3]![4]!,
    a[3]![5]!,
    a[3]![6]!,
    a[3]![7]!,
  ];
}

function mat4RotateOrder(order: string, rx: number, ry: number, rz: number): Mat4 {
  const byAxis = (ch: string): Mat4 => (ch === "X" ? mat4RotateX(rx) : ch === "Y" ? mat4RotateY(ry) : mat4RotateZ(rz));
  return mat4Mul(mat4Mul(byAxis(order[0]!), byAxis(order[1]!)), byAxis(order[2]!));
}

function computeLocalMatrix(prim: UsdPrim, startTimeCode: number): { mat: Mat4; resetsStack: boolean } {
  const orderAttr = prim.attributes.get("xformOpOrder");
  const orderVal = resolveAttrValue(orderAttr, startTimeCode);
  let opNames: string[] = [];
  if (Array.isArray(orderVal)) {
    opNames = orderVal.filter((v): v is string => typeof v === "string");
  } else {
    for (const key of [
      "xformOp:translate",
      "xformOp:orient",
      "xformOp:rotateXYZ",
      "xformOp:rotateXZY",
      "xformOp:rotateYXZ",
      "xformOp:rotateYZX",
      "xformOp:rotateZXY",
      "xformOp:rotateZYX",
      "xformOp:rotateX",
      "xformOp:rotateY",
      "xformOp:rotateZ",
      "xformOp:scale",
      "xformOp:transform",
    ]) {
      if (prim.attributes.has(key)) opNames.push(key);
    }
  }

  let resetsStack = false;
  // In row-vector convention, xformOpOrder = [op0, op1, ...] means p_out = p_in * M_last * ... * M_1 * M_0
  let mat = mat4Identity();
  for (let i = opNames.length - 1; i >= 0; i--) {
    const rawOp = opNames[i]!;
    if (rawOp === "!resetXformStack!") {
      resetsStack = true;
      continue;
    }
    const isInverted = rawOp.startsWith("!invert!");
    const opName = isInverted ? rawOp.slice("!invert!".length) : rawOp;
    const attr = prim.attributes.get(opName);
    const val = resolveAttrValue(attr, startTimeCode);
    if (val === undefined || val === null) continue;

    let opMat: Mat4 | null = null;
    if (opName.startsWith("xformOp:translate")) {
      const [tx, ty, tz] = toVec3(val, [0, 0, 0]);
      opMat = mat4Translate(tx, ty, tz);
    } else if (opName.startsWith("xformOp:scale")) {
      const [sx, sy, sz] = toVec3(val, [1, 1, 1]);
      opMat = mat4Scale(sx, sy, sz);
    } else if (opName.startsWith("xformOp:orient")) {
      const [w, x, y, z] = toVec4(val, [1, 0, 0, 0]);
      opMat = mat4FromQuat(w, x, y, z);
    } else if (/^xformOp:rotate([XYZ]{3})/.test(opName)) {
      const order = /^xformOp:rotate([XYZ]{3})/.exec(opName)![1]!;
      const [rx, ry, rz] = toVec3(val, [0, 0, 0]);
      opMat = mat4RotateOrder(order, rx, ry, rz);
    } else if (opName.startsWith("xformOp:rotateX")) {
      opMat = mat4RotateX(toNum(val, 0));
    } else if (opName.startsWith("xformOp:rotateY")) {
      opMat = mat4RotateY(toNum(val, 0));
    } else if (opName.startsWith("xformOp:rotateZ")) {
      opMat = mat4RotateZ(toNum(val, 0));
    } else if (opName.startsWith("xformOp:transform") && Array.isArray(val) && val.length >= 4) {
      const rows = val as UsdValue[];
      if (rows.every((r) => Array.isArray(r) && r.length >= 4)) {
        const r0 = rows[0] as number[];
        const r1 = rows[1] as number[];
        const r2 = rows[2] as number[];
        const r3 = rows[3] as number[];
        opMat = [
          Number(r0[0]) || 0,
          Number(r0[1]) || 0,
          Number(r0[2]) || 0,
          Number(r0[3]) || 0,
          Number(r1[0]) || 0,
          Number(r1[1]) || 0,
          Number(r1[2]) || 0,
          Number(r1[3]) || 0,
          Number(r2[0]) || 0,
          Number(r2[1]) || 0,
          Number(r2[2]) || 0,
          Number(r2[3]) || 0,
          Number(r3[0]) || 0,
          Number(r3[1]) || 0,
          Number(r3[2]) || 0,
          Number(r3[3]) || 0,
        ];
      }
    }

    if (opMat) {
      if (isInverted) opMat = mat4InverseAffine(opMat);
      mat = mat4Mul(mat, opMat);
    }
  }
  return { mat, resetsStack };
}

function clamp01(n: number): number {
  return Math.max(0, Math.min(1, n));
}

function extractOwnDisplayColor(prim: UsdPrim, startTimeCode: number): [number, number, number, number] | null {
  const attr = prim.attributes.get("primvars:displayColor") ?? prim.attributes.get("displayColor");
  const val = resolveAttrValue(attr, startTimeCode);
  if (Array.isArray(val) && val.length > 0) {
    const first = Array.isArray(val[0]) ? val[0] : val;
    if (Array.isArray(first) && first.length >= 3) {
      const r = Number(first[0]);
      const g = Number(first[1]);
      const b = Number(first[2]);
      if (Number.isFinite(r) && Number.isFinite(g) && Number.isFinite(b)) {
        const opAttr = prim.attributes.get("primvars:displayOpacity") ?? prim.attributes.get("displayOpacity");
        const opVal = resolveAttrValue(opAttr, startTimeCode);
        const rawOp = Array.isArray(opVal) ? opVal[0] : opVal;
        const a = rawOp !== undefined && rawOp !== null ? clamp01(toNum(rawOp, 1.0)) : 1.0;
        return [r, g, b, a];
      }
    }
  }
  return null;
}

function stripPropertySuffix(pathRef: string): string {
  const cleaned = pathRef.replace(/[<>]/g, "").trim();
  const dotIdx = cleaned.indexOf(".");
  return dotIdx >= 0 ? cleaned.slice(0, dotIdx) : cleaned;
}

function resolveShaderPrim(matPrim: UsdPrim, prims: Map<string, UsdPrim>): UsdPrim | null {
  // 1. Check outputs:surface.connect attribute (standard UsdShade Material -> Shader connection)
  const surfConnect =
    matPrim.attributes.get("outputs:surface.connect") ??
    matPrim.attributes.get("outputs:usd:surface.connect") ??
    matPrim.attributes.get("outputs:surface");
  if (surfConnect && typeof surfConnect.value === "string") {
    const shaderPath = stripPropertySuffix(surfConnect.value);
    const found = prims.get(shaderPath);
    if (found) return found;
  }

  // 2. Check relationship fallback
  const surfRel = matPrim.relationships.get("outputs:surface");
  if (surfRel && surfRel.targets[0]) {
    const found = prims.get(stripPropertySuffix(surfRel.targets[0]));
    if (found) return found;
  }

  // 3. Fallback: direct child Shader prim with info:id == "UsdPreviewSurface" (or first Shader child)
  let fallbackShader: UsdPrim | null = null;
  for (const child of matPrim.children.values()) {
    if (child.typeName === "Shader") {
      const infoId = String(child.attributes.get("info:id")?.value ?? "");
      if (infoId === "UsdPreviewSurface") return child;
      if (!fallbackShader) fallbackShader = child;
    }
  }
  return fallbackShader;
}

function cleanAssetString(raw: UsdValue): string | undefined {
  if (typeof raw !== "string") return undefined;
  const cleaned = raw.trim().replace(/^@|@$/g, "").trim();
  return cleaned.length > 0 ? cleaned : undefined;
}

function extractTextureAssetFromShader(
  texPrim: UsdPrim,
  startTimeCode: number,
): { file?: string | undefined; fallback?: [number, number, number] | undefined } {
  const fileVal = resolveAttrValue(texPrim.attributes.get("inputs:file"), startTimeCode);
  const file = cleanAssetString(fileVal);
  const fallbackVal = resolveAttrValue(texPrim.attributes.get("inputs:fallback"), startTimeCode);
  const fallback = Array.isArray(fallbackVal) && fallbackVal.length >= 3 ? toVec3(fallbackVal, [1, 1, 1]) : undefined;
  return { file, fallback };
}

function resolveBoundMaterial(
  prim: UsdPrim,
  prims: Map<string, UsdPrim>,
  startTimeCode: number,
): UsdPbrMaterial | null {
  const bindingRel =
    prim.relationships.get("material:binding") ??
    prim.relationships.get("material:binding:preview") ??
    prim.relationships.get("material:binding:full");
  if (!bindingRel || bindingRel.targets.length === 0) return null;

  const matPath = stripPropertySuffix(bindingRel.targets[0]!);
  const matPrim = prims.get(matPath);
  if (!matPrim) return null;

  const shader = matPrim.typeName === "Shader" ? matPrim : resolveShaderPrim(matPrim, prims);
  if (!shader) return null;

  const diffuseAttr = shader.attributes.get("inputs:diffuseColor");
  const diffuseVal = resolveAttrValue(diffuseAttr, startTimeCode);
  const diffuseConnectAttr = shader.attributes.get("inputs:diffuseColor.connect");
  const diffuseConnectRel = shader.relationships.get("inputs:diffuseColor");

  let diffuseTexture: string | undefined;
  let texFallback: [number, number, number] | undefined;

  let texTargetPath: string | undefined;
  if (diffuseConnectAttr && typeof diffuseConnectAttr.value === "string") {
    texTargetPath = stripPropertySuffix(diffuseConnectAttr.value);
  } else if (diffuseConnectRel && diffuseConnectRel.targets[0]) {
    texTargetPath = stripPropertySuffix(diffuseConnectRel.targets[0]);
  } else if (typeof diffuseVal === "string") {
    const trimmed = diffuseVal.trim();
    if (trimmed.startsWith("<") && trimmed.endsWith(">")) {
      texTargetPath = stripPropertySuffix(trimmed);
    } else {
      diffuseTexture = cleanAssetString(trimmed);
    }
  }

  if (texTargetPath) {
    const texPrim = prims.get(texTargetPath);
    if (texPrim) {
      const extracted = extractTextureAssetFromShader(texPrim, startTimeCode);
      if (extracted.file) diffuseTexture = extracted.file;
      if (extracted.fallback) texFallback = extracted.fallback;
    }
  } else if (!diffuseTexture && (!Array.isArray(diffuseVal) || diffuseVal.length < 3)) {
    // Fallback: look for a UsdUVTexture child inside the Material prim
    const uvTexChildren: UsdPrim[] = [];
    for (const child of matPrim.children.values()) {
      if (child.typeName === "Shader" && String(child.attributes.get("info:id")?.value ?? "") === "UsdUVTexture") {
        uvTexChildren.push(child);
      }
    }
    const namedDiffuse = uvTexChildren.find((c) => /diffuse|albedo|basecolor|color/i.test(c.name));
    const chosenTex = namedDiffuse ?? (uvTexChildren.length === 1 ? uvTexChildren[0] : undefined);
    if (chosenTex) {
      const extracted = extractTextureAssetFromShader(chosenTex, startTimeCode);
      if (extracted.file) diffuseTexture = extracted.file;
      if (extracted.fallback) texFallback = extracted.fallback;
    }
  }

  const opacityVal = resolveAttrValue(shader.attributes.get("inputs:opacity"), startTimeCode);
  const metallicVal = resolveAttrValue(shader.attributes.get("inputs:metallic"), startTimeCode);
  const roughnessVal = resolveAttrValue(shader.attributes.get("inputs:roughness"), startTimeCode);

  const hasLiteralDiffuse = Array.isArray(diffuseVal) && diffuseVal.length >= 3;
  const diffuseColor = hasLiteralDiffuse
    ? toVec3(diffuseVal, [0.18, 0.18, 0.18])
    : (texFallback ?? (diffuseTexture ? [1.0, 1.0, 1.0] : [0.18, 0.18, 0.18]));
  const opacity = opacityVal !== undefined && opacityVal !== null ? clamp01(toNum(opacityVal, 1.0)) : 1.0;
  const metallic = metallicVal !== undefined && metallicVal !== null ? clamp01(toNum(metallicVal, 0.0)) : 0.0;
  const roughness = roughnessVal !== undefined && roughnessVal !== null ? clamp01(toNum(roughnessVal, 0.5)) : 0.5;

  return {
    materialPath: matPrim.path,
    diffuseColor,
    ...(diffuseTexture ? { diffuseTexture } : {}),
    opacity,
    metallic,
    roughness,
  };
}

// ── Primitive Mesh Generators (local USD space) ──────────────────────────────

interface RawGeometry {
  positions: number[];
  normals: number[];
  uvs?: number[] | undefined;
  indices: number[];
}

function addTriangle(
  geo: RawGeometry,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
): void {
  const ux = bx - ax,
    uy = by - ay,
    uz = bz - az;
  const vx = cx - ax,
    vy = cy - ay,
    vz = cz - az;
  let nx = uy * vz - uz * vy;
  let ny = uz * vx - ux * vz;
  let nz = ux * vy - uy * vx;
  const len = Math.hypot(nx, ny, nz) || 1;
  nx /= len;
  ny /= len;
  nz /= len;

  const base = geo.positions.length / 3;
  geo.positions.push(ax, ay, az, bx, by, bz, cx, cy, cz);
  geo.normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
  geo.indices.push(base, base + 1, base + 2);
}

function addQuad(
  geo: RawGeometry,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
  cx: number,
  cy: number,
  cz: number,
  dx: number,
  dy: number,
  dz: number,
): void {
  addTriangle(geo, ax, ay, az, bx, by, bz, cx, cy, cz);
  addTriangle(geo, ax, ay, az, cx, cy, cz, dx, dy, dz);
}

function buildCubeGeometry(size: number): RawGeometry {
  const h = size / 2;
  const geo: RawGeometry = { positions: [], normals: [], indices: [] };
  // +Z
  addQuad(geo, -h, -h, h, h, -h, h, h, h, h, -h, h, h);
  // -Z
  addQuad(geo, h, -h, -h, -h, -h, -h, -h, h, -h, h, h, -h);
  // +Y
  addQuad(geo, -h, h, h, h, h, h, h, h, -h, -h, h, -h);
  // -Y
  addQuad(geo, -h, -h, -h, h, -h, -h, h, -h, h, -h, -h, h);
  // +X
  addQuad(geo, h, -h, h, h, -h, -h, h, h, -h, h, h, h);
  // -X
  addQuad(geo, -h, -h, -h, -h, -h, h, -h, h, h, -h, h, -h);
  return geo;
}

function buildSphereGeometry(radius: number, segs = 24, rings = 16): RawGeometry {
  const geo: RawGeometry = { positions: [], normals: [], indices: [] };
  for (let r = 0; r <= rings; r++) {
    const phi = (r / rings) * Math.PI;
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);
    for (let s = 0; s <= segs; s++) {
      const theta = (s / segs) * Math.PI * 2;
      const nx = sinPhi * Math.cos(theta);
      const ny = sinPhi * Math.sin(theta);
      const nz = cosPhi;
      geo.positions.push(radius * nx, radius * ny, radius * nz);
      geo.normals.push(nx, ny, nz);
    }
  }
  const stride = segs + 1;
  for (let r = 0; r < rings; r++) {
    for (let s = 0; s < segs; s++) {
      const a = r * stride + s;
      const b = a + stride;
      const c = b + 1;
      const d = a + 1;
      if (r !== 0) geo.indices.push(a, b, d);
      if (r !== rings - 1) geo.indices.push(b, c, d);
    }
  }
  return geo;
}

function axisSwizzle(x: number, y: number, z: number, axis: string): [number, number, number] {
  if (axis === "X") return [z, x, y];
  if (axis === "Y") return [x, z, -y];
  return [x, y, z]; // Z (default in USD)
}

function buildCylinderGeometry(radius: number, height: number, axis: string, segs = 24): RawGeometry {
  const geo: RawGeometry = { positions: [], normals: [], indices: [] };
  const hh = height / 2;
  for (let i = 0; i < segs; i++) {
    const a0 = (i / segs) * Math.PI * 2;
    const a1 = ((i + 1) / segs) * Math.PI * 2;
    const x0 = radius * Math.cos(a0),
      y0 = radius * Math.sin(a0);
    const x1 = radius * Math.cos(a1),
      y1 = radius * Math.sin(a1);

    const p0b = axisSwizzle(x0, y0, -hh, axis);
    const p1b = axisSwizzle(x1, y1, -hh, axis);
    const p1t = axisSwizzle(x1, y1, hh, axis);
    const p0t = axisSwizzle(x0, y0, hh, axis);
    addQuad(geo, p0b[0], p0b[1], p0b[2], p1b[0], p1b[1], p1b[2], p1t[0], p1t[1], p1t[2], p0t[0], p0t[1], p0t[2]);

    const ct = axisSwizzle(0, 0, hh, axis);
    addTriangle(geo, ct[0], ct[1], ct[2], p0t[0], p0t[1], p0t[2], p1t[0], p1t[1], p1t[2]);

    const cb = axisSwizzle(0, 0, -hh, axis);
    addTriangle(geo, cb[0], cb[1], cb[2], p1b[0], p1b[1], p1b[2], p0b[0], p0b[1], p0b[2]);
  }
  return geo;
}

function buildConeGeometry(radius: number, height: number, axis: string, segs = 24): RawGeometry {
  const geo: RawGeometry = { positions: [], normals: [], indices: [] };
  const hh = height / 2;
  const apex = axisSwizzle(0, 0, hh, axis);
  const cb = axisSwizzle(0, 0, -hh, axis);
  for (let i = 0; i < segs; i++) {
    const a0 = (i / segs) * Math.PI * 2;
    const a1 = ((i + 1) / segs) * Math.PI * 2;
    const p0b = axisSwizzle(radius * Math.cos(a0), radius * Math.sin(a0), -hh, axis);
    const p1b = axisSwizzle(radius * Math.cos(a1), radius * Math.sin(a1), -hh, axis);
    addTriangle(geo, p0b[0], p0b[1], p0b[2], p1b[0], p1b[1], p1b[2], apex[0], apex[1], apex[2]);
    addTriangle(geo, cb[0], cb[1], cb[2], p1b[0], p1b[1], p1b[2], p0b[0], p0b[1], p0b[2]);
  }
  return geo;
}

interface MeshCorner {
  pos: [number, number, number];
  normal?: [number, number, number] | undefined;
  uv?: [number, number] | undefined;
}

function addMeshTriangle(geo: RawGeometry, c0: MeshCorner, c1: MeshCorner, c2: MeshCorner, includeUvs: boolean): void {
  const ux = c1.pos[0] - c0.pos[0],
    uy = c1.pos[1] - c0.pos[1],
    uz = c1.pos[2] - c0.pos[2];
  const vx = c2.pos[0] - c0.pos[0],
    vy = c2.pos[1] - c0.pos[1],
    vz = c2.pos[2] - c0.pos[2];
  let gnx = uy * vz - uz * vy;
  let gny = uz * vx - ux * vz;
  let gnz = ux * vy - uy * vx;
  const len = Math.hypot(gnx, gny, gnz) || 1;
  gnx /= len;
  gny /= len;
  gnz /= len;

  const base = geo.positions.length / 3;
  for (const c of [c0, c1, c2]) {
    geo.positions.push(c.pos[0], c.pos[1], c.pos[2]);
    const n = c.normal;
    if (n) {
      geo.normals.push(n[0], n[1], n[2]);
    } else {
      geo.normals.push(gnx, gny, gnz);
    }
    if (includeUvs) {
      const uv = c.uv ?? [0, 0];
      geo.uvs!.push(uv[0], uv[1]);
    }
  }
  geo.indices.push(base, base + 1, base + 2);
}

type PrimvarInterp = "vertex" | "faceVarying" | "uniform" | "constant";

function resolvePrimvarInterp(
  attr: UsdAttribute | undefined,
  dataLen: number,
  pointCount: number,
  faceVertexCount: number,
  faceCount: number,
): PrimvarInterp {
  const raw = attr?.metadata?.["interpolation"];
  if (typeof raw === "string") {
    if (raw === "faceVarying") return "faceVarying";
    if (raw === "uniform") return "uniform";
    if (raw === "constant") return "constant";
    if (raw === "vertex" || raw === "varying") return "vertex";
  }
  if (dataLen === faceVertexCount && dataLen !== pointCount) return "faceVarying";
  if (dataLen >= pointCount) return "vertex";
  if (dataLen === faceCount) return "uniform";
  if (dataLen === 1) return "constant";
  return "vertex";
}

function buildMeshGeometry(prim: UsdPrim, startTimeCode: number): RawGeometry | null {
  const pointsVal = resolveAttrValue(prim.attributes.get("points"), startTimeCode);
  const countsVal = resolveAttrValue(prim.attributes.get("faceVertexCounts"), startTimeCode);
  const indicesVal = resolveAttrValue(prim.attributes.get("faceVertexIndices"), startTimeCode);

  if (!Array.isArray(pointsVal) || !Array.isArray(countsVal) || !Array.isArray(indicesVal)) {
    return null;
  }

  const pts: [number, number, number][] = [];
  for (const p of pointsVal) {
    if (Array.isArray(p) && p.length >= 3) {
      pts.push([Number(p[0]) || 0, Number(p[1]) || 0, Number(p[2]) || 0]);
    }
  }
  if (pts.length === 0) return null;

  // Parse authored normals when present
  const normalsAttr = prim.attributes.get("normals");
  const normalsVal = resolveAttrValue(normalsAttr, startTimeCode);
  let authoredNormals: Array<[number, number, number]> | null = null;
  if (Array.isArray(normalsVal) && normalsVal.length > 0) {
    const parsed: Array<[number, number, number]> = [];
    for (const n of normalsVal) {
      if (Array.isArray(n) && n.length >= 3) {
        const nx = Number(n[0]) || 0;
        const ny = Number(n[1]) || 0;
        const nz = Number(n[2]) || 0;
        const nLen = Math.hypot(nx, ny, nz);
        parsed.push(nLen > 1e-12 ? [nx / nLen, ny / nLen, nz / nLen] : [0, 0, 1]);
      }
    }
    if (parsed.length > 0) authoredNormals = parsed;
  }
  const normalInterp: PrimvarInterp = authoredNormals
    ? resolvePrimvarInterp(normalsAttr, authoredNormals.length, pts.length, indicesVal.length, countsVal.length)
    : "vertex";

  // Parse authored primvars:st (or primvars:uv) UVs when present
  const stAttr = prim.attributes.get("primvars:st") ?? prim.attributes.get("primvars:uv") ?? prim.attributes.get("st");
  const stVal = resolveAttrValue(stAttr, startTimeCode);
  const stIndicesAttr = prim.attributes.get("primvars:st:indices") ?? prim.attributes.get("primvars:uv:indices");
  const stIndicesVal = resolveAttrValue(stIndicesAttr, startTimeCode);

  let authoredUvs: Array<[number, number]> | null = null;
  if (Array.isArray(stVal) && stVal.length > 0) {
    const parsed: Array<[number, number]> = [];
    for (const uv of stVal) {
      if (Array.isArray(uv) && uv.length >= 2) {
        parsed.push([Number(uv[0]) || 0, Number(uv[1]) || 0]);
      }
    }
    if (parsed.length > 0) authoredUvs = parsed;
  }
  const uvIndexArray = Array.isArray(stIndicesVal) ? stIndicesVal.map((v) => Number(v)) : null;
  const uvInterp: PrimvarInterp = authoredUvs
    ? resolvePrimvarInterp(
        stAttr,
        uvIndexArray ? uvIndexArray.length : authoredUvs.length,
        pts.length,
        indicesVal.length,
        countsVal.length,
      )
    : "vertex";

  const includeUvs = authoredUvs !== null;
  const geo: RawGeometry = {
    positions: [],
    normals: [],
    ...(includeUvs ? { uvs: [] } : {}),
    indices: [],
  };

  let cursor = 0;
  for (let faceIdx = 0; faceIdx < countsVal.length; faceIdx++) {
    const count = Number(countsVal[faceIdx]);
    if (!Number.isFinite(count) || count < 3) {
      cursor += Number.isFinite(count) && count > 0 ? count : 0;
      continue;
    }

    const poly: MeshCorner[] = [];
    for (let k = 0; k < count; k++) {
      const fvSlot = cursor + k;
      const pointIdx = Number(indicesVal[fvSlot]);
      const pt = pts[pointIdx];
      if (!pt) continue;

      let normal: [number, number, number] | undefined;
      if (authoredNormals) {
        const nIdx =
          normalInterp === "faceVarying"
            ? fvSlot
            : normalInterp === "uniform"
              ? faceIdx
              : normalInterp === "constant"
                ? 0
                : pointIdx;
        normal = authoredNormals[nIdx];
      }

      let uv: [number, number] | undefined;
      if (authoredUvs) {
        const rawSlot =
          uvInterp === "faceVarying"
            ? fvSlot
            : uvInterp === "uniform"
              ? faceIdx
              : uvInterp === "constant"
                ? 0
                : pointIdx;
        const uvIdx = uvIndexArray ? uvIndexArray[rawSlot] : rawSlot;
        if (uvIdx !== undefined && Number.isFinite(uvIdx)) {
          uv = authoredUvs[uvIdx];
        }
      }

      poly.push({ pos: pt, normal, uv });
    }

    if (poly.length === 3) {
      addMeshTriangle(geo, poly[0]!, poly[1]!, poly[2]!, includeUvs);
    } else if (poly.length > 3) {
      // Newell normal + 2D dominant-axis projection + ear clipping (handles concave n-gons)
      let nx = 0;
      let ny = 0;
      let nz = 0;
      for (let k = 0; k < poly.length; k++) {
        const a = poly[k]!.pos;
        const b = poly[(k + 1) % poly.length]!.pos;
        nx += (a[1] - b[1]) * (a[2] + b[2]);
        ny += (a[2] - b[2]) * (a[0] + b[0]);
        nz += (a[0] - b[0]) * (a[1] + b[1]);
      }
      const ax = Math.abs(nx);
      const ay = Math.abs(ny);
      const az = Math.abs(nz);
      const drop = ax >= ay && ax >= az ? 0 : ay >= az ? 1 : 2;
      const uIdx = drop === 0 ? 1 : 0;
      const vIdx = drop === 2 ? 1 : 2;
      const proj = poly.map((c) => [c.pos[uIdx]!, c.pos[vIdx]!] as [number, number]);
      let area2 = 0;
      for (let k = 0; k < proj.length; k++) {
        const a = proj[k]!;
        const b = proj[(k + 1) % proj.length]!;
        area2 += a[0] * b[1] - b[0] * a[1];
      }
      const sign = area2 >= 0 ? 1 : -1;
      const remaining = poly.map((_, idx) => idx);
      let guard = remaining.length * remaining.length;
      while (remaining.length > 3 && guard-- > 0) {
        let clipped = false;
        for (let k = 0; k < remaining.length; k++) {
          const iPrev = remaining[(k - 1 + remaining.length) % remaining.length]!;
          const iCurr = remaining[k]!;
          const iNext = remaining[(k + 1) % remaining.length]!;
          const a = proj[iPrev]!;
          const b = proj[iCurr]!;
          const c = proj[iNext]!;
          const cross = (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
          if (cross * sign <= 1e-12) continue;
          let containsOther = false;
          for (const idx of remaining) {
            if (idx === iPrev || idx === iCurr || idx === iNext) continue;
            const p = proj[idx]!;
            const c1 = ((b[0] - a[0]) * (p[1] - a[1]) - (b[1] - a[1]) * (p[0] - a[0])) * sign;
            const c2 = ((c[0] - b[0]) * (p[1] - b[1]) - (c[1] - b[1]) * (p[0] - b[0])) * sign;
            const c3 = ((a[0] - c[0]) * (p[1] - c[1]) - (a[1] - c[1]) * (p[0] - c[0])) * sign;
            if (c1 >= -1e-12 && c2 >= -1e-12 && c3 >= -1e-12) {
              containsOther = true;
              break;
            }
          }
          if (!containsOther) {
            addMeshTriangle(geo, poly[iPrev]!, poly[iCurr]!, poly[iNext]!, includeUvs);
            remaining.splice(k, 1);
            clipped = true;
            break;
          }
        }
        if (!clipped) break;
      }
      if (remaining.length >= 3) {
        const c0 = poly[remaining[0]!]!;
        for (let k = 1; k + 1 < remaining.length; k++) {
          addMeshTriangle(geo, c0, poly[remaining[k]!]!, poly[remaining[k + 1]!]!, includeUvs);
        }
      }
    }
    cursor += count;
  }

  return geo.positions.length > 0 ? geo : null;
}

function buildCapsuleGeometry(radius: number, height: number, axis: string): RawGeometry {
  const geo: RawGeometry = { positions: [], normals: [], indices: [] };
  const segs = 20;
  const rings = 8;
  const halfH = Math.max(0, height / 2);
  const orient = (x: number, y: number, z: number): [number, number, number] => {
    if (axis === "X") return [z, y, -x];
    if (axis === "Y") return [x, z, -y];
    return [x, y, z];
  };
  // Cylinder body + two hemispherical end caps along Z, oriented to `axis`
  const latPoints: Array<{ r: number; z: number }> = [];
  for (let i = 0; i <= rings; i++) {
    const phi = -Math.PI / 2 + (i / rings) * (Math.PI / 2);
    latPoints.push({ r: radius * Math.cos(phi), z: -halfH + radius * Math.sin(phi) });
  }
  for (let i = 0; i <= rings; i++) {
    const phi = (i / rings) * (Math.PI / 2);
    latPoints.push({ r: radius * Math.cos(phi), z: halfH + radius * Math.sin(phi) });
  }
  for (let lat = 0; lat < latPoints.length - 1; lat++) {
    const a = latPoints[lat]!;
    const b = latPoints[lat + 1]!;
    for (let lon = 0; lon < segs; lon++) {
      const t0 = (lon / segs) * Math.PI * 2;
      const t1 = ((lon + 1) / segs) * Math.PI * 2;
      const p00 = orient(a.r * Math.cos(t0), a.r * Math.sin(t0), a.z);
      const p10 = orient(a.r * Math.cos(t1), a.r * Math.sin(t1), a.z);
      const p01 = orient(b.r * Math.cos(t0), b.r * Math.sin(t0), b.z);
      const p11 = orient(b.r * Math.cos(t1), b.r * Math.sin(t1), b.z);
      if (a.r > 1e-6) {
        addTriangle(geo, p00[0], p00[1], p00[2], p10[0], p10[1], p10[2], p11[0], p11[1], p11[2]);
      }
      if (b.r > 1e-6) {
        addTriangle(geo, p00[0], p00[1], p00[2], p11[0], p11[1], p11[2], p01[0], p01[1], p01[2]);
      }
    }
  }
  return geo;
}

function buildPlaneGeometry(width: number, length: number, axis: string): RawGeometry {
  const geo: RawGeometry = { positions: [], normals: [], indices: [] };
  const hw = width / 2;
  const hl = length / 2;
  const p0 = axisSwizzle(-hw, -hl, 0, axis);
  const p1 = axisSwizzle(hw, -hl, 0, axis);
  const p2 = axisSwizzle(hw, hl, 0, axis);
  const p3 = axisSwizzle(-hw, hl, 0, axis);
  addQuad(geo, p0[0], p0[1], p0[2], p1[0], p1[1], p1[2], p2[0], p2[1], p2[2], p3[0], p3[1], p3[2]);
  return geo;
}

function buildGeometryForPrim(prim: UsdPrim, startTimeCode: number): RawGeometry | null {
  switch (prim.typeName) {
    case "Mesh":
      return buildMeshGeometry(prim, startTimeCode);
    case "Cube": {
      const size = toNum(resolveAttrValue(prim.attributes.get("size"), startTimeCode), 2.0);
      return buildCubeGeometry(size);
    }
    case "Sphere": {
      const radius = toNum(resolveAttrValue(prim.attributes.get("radius"), startTimeCode), 1.0);
      return buildSphereGeometry(radius);
    }
    case "Cylinder": {
      const radius = toNum(resolveAttrValue(prim.attributes.get("radius"), startTimeCode), 1.0);
      const height = toNum(resolveAttrValue(prim.attributes.get("height"), startTimeCode), 2.0);
      const axis = String(resolveAttrValue(prim.attributes.get("axis"), startTimeCode) ?? "Z");
      return buildCylinderGeometry(radius, height, axis);
    }
    case "Cone": {
      const radius = toNum(resolveAttrValue(prim.attributes.get("radius"), startTimeCode), 1.0);
      const height = toNum(resolveAttrValue(prim.attributes.get("height"), startTimeCode), 2.0);
      const axis = String(resolveAttrValue(prim.attributes.get("axis"), startTimeCode) ?? "Z");
      return buildConeGeometry(radius, height, axis);
    }
    case "Capsule": {
      const radius = toNum(resolveAttrValue(prim.attributes.get("radius"), startTimeCode), 0.5);
      const height = toNum(resolveAttrValue(prim.attributes.get("height"), startTimeCode), 1.0);
      const axis = String(resolveAttrValue(prim.attributes.get("axis"), startTimeCode) ?? "Z");
      return buildCapsuleGeometry(radius, height, axis);
    }
    case "Plane": {
      const width = toNum(resolveAttrValue(prim.attributes.get("width"), startTimeCode), 2.0);
      const length = toNum(resolveAttrValue(prim.attributes.get("length"), startTimeCode), 2.0);
      const axis = String(resolveAttrValue(prim.attributes.get("axis"), startTimeCode) ?? "Z");
      return buildPlaneGeometry(width, length, axis);
    }
    default:
      return null;
  }
}

/**
 * Parse an OpenUSD (.usda, .usdc, or .usdz) document and resolve LIVRPS composition.
 * Returns null if the input is empty or fails to parse.
 */
export function parseUsdComposedStage(content: string | Uint8Array, options?: ExtractUsdCadOptions): UsdStage | null {
  if (typeof content === "string") {
    if (!content.trim()) return null;
  } else if (content.length === 0) {
    return null;
  }

  let effectiveResolver = options?.resolveAsset;
  if (content instanceof Uint8Array && isUsdzBuffer(content)) {
    const archive = extractUsdzArchive(content);
    const userResolver = options?.resolveAsset;
    effectiveResolver = (assetPath: string) => userResolver?.(assetPath) ?? resolveUsdzAsset(archive, assetPath);
  }

  try {
    const rawStage = parseUsd(content);
    return resolveUsdComposition(rawStage, effectiveResolver);
  } catch {
    return null;
  }
}

/**
 * Inspect a parsed/composed UsdStage (or raw USD content) for animated `timeSamples`
 * and return its effective timeline bounds and playback rate.
 */
export function extractUsdTimelineInfo(
  stageOrContent: UsdStage | string | Uint8Array,
  options?: ExtractUsdCadOptions,
): UsdTimelineInfo {
  const composed =
    typeof stageOrContent === "string" || stageOrContent instanceof Uint8Array
      ? parseUsdComposedStage(stageOrContent, options)
      : stageOrContent;

  if (!composed) {
    return {
      hasTimeSamples: false,
      startTimeCode: 0,
      endTimeCode: 0,
      timeCodesPerSecond: 1,
      animatedPrimPaths: [],
    };
  }

  const animatedPrimPaths: string[] = [];
  let minSample = Infinity;
  let maxSample = -Infinity;

  for (const prim of composed.prims.values()) {
    let primAnimated = false;
    for (const attr of prim.attributes.values()) {
      if (attr.timeSamples && attr.timeSamples.size >= 2) {
        primAnimated = true;
        for (const t of attr.timeSamples.keys()) {
          if (Number.isFinite(t)) {
            if (t < minSample) minSample = t;
            if (t > maxSample) maxSample = t;
          }
        }
      }
    }
    if (primAnimated) {
      animatedPrimPaths.push(prim.path);
    }
  }

  const hasTimeSamples = animatedPrimPaths.length > 0 && Number.isFinite(minSample) && maxSample > minSample;
  const startTimeCode =
    typeof composed.metadata.startTimeCode === "number" && Number.isFinite(composed.metadata.startTimeCode)
      ? composed.metadata.startTimeCode
      : hasTimeSamples
        ? minSample
        : 0;
  const endTimeCode =
    typeof composed.metadata.endTimeCode === "number" && Number.isFinite(composed.metadata.endTimeCode)
      ? composed.metadata.endTimeCode
      : hasTimeSamples
        ? maxSample
        : startTimeCode;
  const span = Math.max(0, endTimeCode - startTimeCode);
  const explicitTps = composed.metadata.timeCodesPerSecond;
  const timeCodesPerSecond =
    typeof explicitTps === "number" && Number.isFinite(explicitTps) && explicitTps > 0
      ? explicitTps
      : span <= 10
        ? 1
        : 24;

  return {
    hasTimeSamples: hasTimeSamples && endTimeCode > startTimeCode,
    startTimeCode,
    endTimeCode,
    timeCodesPerSecond,
    animatedPrimPaths,
  };
}

/**
 * Tessellate a pre-composed UsdStage at a specific `timeCode` into CadComponent descriptors.
 * Avoids re-parsing USD source text on every animation frame.
 */
export function extractUsdCadComponentsFromStage(composed: UsdStage, timeCode?: number): UsdCadComponent[] {
  const startTimeCode =
    typeof timeCode === "number" && Number.isFinite(timeCode) ? timeCode : (composed.metadata.startTimeCode ?? 0);
  const metersPerUnit =
    typeof composed.metadata.metersPerUnit === "number" && Number.isFinite(composed.metadata.metersPerUnit)
      ? composed.metadata.metersPerUnit
      : 1.0;
  const isZUp = composed.metadata.upAxis === "Z";

  // Root transform: scale to meters, and convert Z-up to Three.js Y-up if needed
  let rootMat = mat4Scale(metersPerUnit, metersPerUnit, metersPerUnit);
  if (isZUp) {
    // (x, y, z)_Zup -> (x, z, -y)_Yup
    const zUpToYUp: Mat4 = [1, 0, 0, 0, 0, 0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1];
    rootMat = mat4Mul(rootMat, zUpToYUp);
  }

  const components: UsdCadComponent[] = [];
  const DEFAULT_COLOR: [number, number, number, number] = [0.27, 0.56, 0.85, 1.0];

  function emitMesh(
    componentPath: string,
    shapeType: string,
    rawGeo: RawGeometry,
    worldMat: Mat4,
    color: [number, number, number, number],
    material?: UsdPbrMaterial,
  ): void {
    const vertices: number[] = new Array(rawGeo.positions.length);
    const normals: number[] = new Array(rawGeo.normals.length);
    const normalMat = computeNormalMatrix3x3(worldMat);

    for (let i = 0; i < rawGeo.positions.length; i += 3) {
      const [wx, wy, wz] = transformPoint(
        worldMat,
        rawGeo.positions[i]!,
        rawGeo.positions[i + 1]!,
        rawGeo.positions[i + 2]!,
      );
      vertices[i] = wx;
      vertices[i + 1] = wy;
      vertices[i + 2] = wz;

      const [nx, ny, nz] = transformNormal(
        normalMat,
        worldMat,
        rawGeo.normals[i]!,
        rawGeo.normals[i + 1]!,
        rawGeo.normals[i + 2]!,
      );
      normals[i] = nx;
      normals[i + 1] = ny;
      normals[i + 2] = nz;
    }

    components.push({
      name: componentPath,
      cad: {
        uri: `usd://${componentPath}`,
        position: [0, 0, 0],
      },
      proceduralMesh: {
        vertices,
        indices: rawGeo.indices,
        normals,
        ...(rawGeo.uvs && rawGeo.uvs.length > 0 ? { uvs: rawGeo.uvs } : {}),
        color,
        ...(material
          ? {
              metallic: material.metallic,
              roughness: material.roughness,
              opacity: material.opacity,
              material,
            }
          : {}),
      },
      shapeType,
    });
  }

  function resolveEffectiveAppearance(
    prim: UsdPrim,
    inheritedColor?: [number, number, number, number],
    inheritedMaterial?: UsdPbrMaterial,
  ): { color: [number, number, number, number]; material?: UsdPbrMaterial | undefined } {
    const directMaterial = resolveBoundMaterial(prim, composed.prims, startTimeCode);
    if (directMaterial) {
      return {
        color: [
          directMaterial.diffuseColor[0],
          directMaterial.diffuseColor[1],
          directMaterial.diffuseColor[2],
          directMaterial.opacity,
        ],
        material: directMaterial,
      };
    }

    const ownDisplayColor = extractOwnDisplayColor(prim, startTimeCode);
    if (ownDisplayColor) {
      return { color: ownDisplayColor, material: inheritedMaterial };
    }

    if (inheritedMaterial) {
      return {
        color: [
          inheritedMaterial.diffuseColor[0],
          inheritedMaterial.diffuseColor[1],
          inheritedMaterial.diffuseColor[2],
          inheritedMaterial.opacity,
        ],
        material: inheritedMaterial,
      };
    }

    return { color: inheritedColor ?? DEFAULT_COLOR, material: undefined };
  }

  function isNonRenderablePrim(prim: UsdPrim): boolean {
    if (prim.specifier === "class" || prim.specifier === "over") return true;
    const vis = resolveAttrValue(prim.attributes.get("visibility"), startTimeCode);
    if (vis === "invisible") return true;
    if (prim.typeName === "Skeleton" || prim.typeName === "SkelAnimation" || prim.typeName === "BlendShape") {
      return true;
    }
    return false;
  }

  function visitPrototype(
    protoPrim: UsdPrim,
    parentWorldMat: Mat4,
    instancePrefix: string,
    inheritedColor?: [number, number, number, number],
    inheritedMaterial?: UsdPbrMaterial,
  ): void {
    if (isNonRenderablePrim(protoPrim)) return;
    const { mat: localMat } = computeLocalMatrix(protoPrim, startTimeCode);
    const worldMat = mat4Mul(localMat, parentWorldMat);
    const { color, material } = resolveEffectiveAppearance(protoPrim, inheritedColor, inheritedMaterial);

    const rawGeo = buildGeometryForPrim(protoPrim, startTimeCode);
    if (rawGeo && rawGeo.positions.length > 0) {
      emitMesh(instancePrefix, protoPrim.typeName.toLowerCase(), rawGeo, worldMat, color, material);
    }

    for (const child of protoPrim.children.values()) {
      visitPrototype(child, worldMat, `${instancePrefix}/${child.name}`, color, material);
    }
  }

  function visit(
    prim: UsdPrim,
    parentWorldMat: Mat4,
    inheritedColor?: [number, number, number, number],
    inheritedMaterial?: UsdPbrMaterial,
  ): void {
    if (isNonRenderablePrim(prim)) return;

    const { mat: localMat, resetsStack } = computeLocalMatrix(prim, startTimeCode);
    const worldMat = mat4Mul(localMat, resetsStack ? rootMat : parentWorldMat);
    const { color, material } = resolveEffectiveAppearance(prim, inheritedColor, inheritedMaterial);

    // PointInstancer expansion: instantiate prototypes at positions/orientations/scales
    if (prim.typeName === "PointInstancer") {
      const protoTargets = prim.relationships.get("prototypes")?.targets ?? [];
      const positionsVal = resolveAttrValue(prim.attributes.get("positions"), startTimeCode);
      const orientationsVal = resolveAttrValue(prim.attributes.get("orientations"), startTimeCode);
      const scalesVal = resolveAttrValue(prim.attributes.get("scales"), startTimeCode);
      const protoIndicesVal = resolveAttrValue(prim.attributes.get("protoIndices"), startTimeCode);
      const invisibleIdsVal = resolveAttrValue(prim.attributes.get("invisibleIds"), startTimeCode);

      const invisibleSet = new Set<number>(
        Array.isArray(invisibleIdsVal) ? invisibleIdsVal.map((v) => Number(v)).filter(Number.isFinite) : [],
      );

      if (Array.isArray(positionsVal) && protoTargets.length > 0) {
        for (let i = 0; i < positionsVal.length; i++) {
          if (invisibleSet.has(i)) continue;
          const protoIdx = Array.isArray(protoIndicesVal) ? Number(protoIndicesVal[i] ?? 0) : 0;
          const protoPath = protoTargets[protoIdx];
          if (!protoPath) continue;
          const protoPrim = composed.prims.get(stripPropertySuffix(protoPath));
          if (!protoPrim) continue;

          const [px, py, pz] = toVec3(positionsVal[i], [0, 0, 0]);
          const [w, qx, qy, qz] =
            Array.isArray(orientationsVal) && i < orientationsVal.length
              ? toVec4(orientationsVal[i], [1, 0, 0, 0])
              : [1, 0, 0, 0];
          const [sx, sy, sz] =
            Array.isArray(scalesVal) && i < scalesVal.length ? toVec3(scalesVal[i], [1, 1, 1]) : [1, 1, 1];

          // Row-vector convention: p' = p * S * R * T * instancerWorldMat
          const instLocal = mat4Mul(
            mat4Mul(mat4Scale(sx, sy, sz), mat4FromQuat(w, qx, qy, qz)),
            mat4Translate(px, py, pz),
          );
          const instWorld = mat4Mul(instLocal, worldMat);

          visitPrototype(protoPrim, instWorld, `${prim.path}[${i}]/${protoPrim.name}`, color, material);
        }
      }
      // Do not emit prototype children of PointInstancer as standalone world-space meshes
      return;
    }

    const rawGeo = buildGeometryForPrim(prim, startTimeCode);
    if (rawGeo && rawGeo.positions.length > 0) {
      emitMesh(prim.path, prim.typeName.toLowerCase(), rawGeo, worldMat, color, material);
    }

    for (const child of prim.children.values()) {
      visit(child, worldMat, color, material);
    }
  }

  for (const root of composed.rootPrims) {
    visit(root, rootMat);
  }

  return components;
}

/**
 * Parse an OpenUSD (.usda, .usdc, or .usdz) document, resolve LIVRPS composition,
 * and tessellate all geometric prims into CadComponent descriptors ready for 3D viewers.
 */
export function extractUsdCadComponents(
  content: string | Uint8Array,
  options?: ExtractUsdCadOptions,
): UsdCadComponent[] {
  const composed = parseUsdComposedStage(content, options);
  if (!composed) return [];
  return extractUsdCadComponentsFromStage(composed, options?.timeCode);
}

export interface UsdCameraTourStop {
  id: string;
  label: string;
  subtitle?: string | undefined;
  position: [number, number, number];
  target: [number, number, number];
  durationSec: number;
  holdSec?: number | undefined;
  highlightComponent?: string | undefined;
}

export interface UsdCameraTour {
  id: string;
  title: string;
  sourceFormat?: string | undefined;
  stops: UsdCameraTourStop[];
  loop?: boolean | undefined;
}

function getUsdPrimScope(primPath: string): string {
  const segs = primPath.replace(/^\/+/, "").split("/").filter(Boolean);
  if (segs.length === 0) return "/";
  if (segs.length >= 2 && /^(world|root|scene|stage)$/i.test(segs[0]!)) {
    return `/${segs[0]}/${segs[1]}`;
  }
  return `/${segs[0]}`;
}

/**
 * Generates a scene-graph prim-hierarchy 3D camera flythrough tour from extracted
 * `UsdCadComponent[]` meshes.
 */
export function extractUsdCameraTour(
  components: readonly UsdCadComponent[],
  stageName = "USD Stage",
): UsdCameraTour | null {
  if (components.length === 0) return null;

  let sceneMinX = Infinity;
  let sceneMinY = Infinity;
  let sceneMinZ = Infinity;
  let sceneMaxX = -Infinity;
  let sceneMaxY = -Infinity;
  let sceneMaxZ = -Infinity;

  interface ScopeBox {
    scope: string;
    count: number;
    firstComp: string;
    minX: number;
    minY: number;
    minZ: number;
    maxX: number;
    maxY: number;
    maxZ: number;
  }

  const scopeMap = new Map<string, ScopeBox>();
  for (const comp of components) {
    const verts = comp.proceduralMesh.vertices;
    if (verts.length < 3) continue;
    const p = comp.cad.position ?? [0, 0, 0];
    const s = comp.cad.scale ?? [1, 1, 1];
    const scope = getUsdPrimScope(comp.name);
    let entry = scopeMap.get(scope);
    if (!entry) {
      entry = {
        scope,
        count: 0,
        firstComp: comp.name,
        minX: Infinity,
        minY: Infinity,
        minZ: Infinity,
        maxX: -Infinity,
        maxY: -Infinity,
        maxZ: -Infinity,
      };
      scopeMap.set(scope, entry);
    }
    entry.count += 1;

    for (let i = 0; i < verts.length; i += 3) {
      const vx = verts[i]! * s[0] + p[0];
      const vy = verts[i + 1]! * s[1] + p[1];
      const vz = verts[i + 2]! * s[2] + p[2];
      if (vx < entry.minX) entry.minX = vx;
      if (vy < entry.minY) entry.minY = vy;
      if (vz < entry.minZ) entry.minZ = vz;
      if (vx > entry.maxX) entry.maxX = vx;
      if (vy > entry.maxY) entry.maxY = vy;
      if (vz > entry.maxZ) entry.maxZ = vz;
      if (vx < sceneMinX) sceneMinX = vx;
      if (vy < sceneMinY) sceneMinY = vy;
      if (vz < sceneMinZ) sceneMinZ = vz;
      if (vx > sceneMaxX) sceneMaxX = vx;
      if (vy > sceneMaxY) sceneMaxY = vy;
      if (vz > sceneMaxZ) sceneMaxZ = vz;
    }
  }

  if (!Number.isFinite(sceneMinX)) return null;

  const cx = (sceneMinX + sceneMaxX) * 0.5;
  const cy = (sceneMinY + sceneMaxY) * 0.5;
  const cz = (sceneMinZ + sceneMaxZ) * 0.5;
  const radius = Math.max(0.5, Math.hypot(sceneMaxX - sceneMinX, sceneMaxY - sceneMinY, sceneMaxZ - sceneMinZ) * 0.5);

  const stops: UsdCameraTourStop[] = [
    {
      id: "usd-stage-overview",
      label: stageName,
      subtitle: `${components.length} prim ${components.length === 1 ? "mesh" : "meshes"} · ${scopeMap.size} scopes`,
      position: [cx + radius * 1.45, cy + radius * 0.92, cz + radius * 1.45],
      target: [cx, cy, cz],
      durationSec: 2.4,
      holdSec: 1.2,
    },
  ];

  const rankedScopes = [...scopeMap.values()]
    .map((b) => {
      const dx = Math.max(0.01, b.maxX - b.minX);
      const dy = Math.max(0.01, b.maxY - b.minY);
      const dz = Math.max(0.01, b.maxZ - b.minZ);
      return {
        ...b,
        center: [(b.minX + b.maxX) * 0.5, (b.minY + b.maxY) * 0.5, (b.minZ + b.maxZ) * 0.5] as [number, number, number],
        radius: Math.max(0.25, Math.hypot(dx, dy, dz) * 0.5),
        volume: dx * dy * dz,
      };
    })
    .sort((a, b) => b.volume - a.volume)
    .slice(0, 4);

  const anglesDeg = [34, -46, 132, -134];
  rankedScopes.forEach((sb, idx) => {
    const theta = ((anglesDeg[idx % anglesDeg.length] ?? 35) * Math.PI) / 180;
    const dist = Math.max(radius * 0.42, sb.radius * 2.25);
    const elev = Math.max(sb.radius * 0.8, radius * 0.25);
    stops.push({
      id: `usd-prim-${idx}-${sb.scope}`,
      label: `Prim: ${sb.scope}`,
      subtitle: `${sb.count} ${sb.count === 1 ? "mesh" : "meshes"}`,
      position: [sb.center[0] + Math.cos(theta) * dist, sb.center[1] + elev, sb.center[2] + Math.sin(theta) * dist],
      target: sb.center,
      durationSec: 2.3,
      holdSec: 1.1,
      highlightComponent: sb.firstComp,
    });
  });

  if (rankedScopes.length > 0) {
    stops.push({
      id: "usd-reverse-orbit",
      label: `Reverse Orbit: ${stageName}`,
      subtitle: "Full stage perspective",
      position: [cx - radius * 1.38, cy + radius * 0.84, cz - radius * 1.28],
      target: [cx, cy, cz],
      durationSec: 2.5,
      holdSec: 1.0,
    });
  }

  return {
    id: `usd:${stageName}:${components.length}:${scopeMap.size}:${radius.toFixed(2)}`,
    title: `${stageName} Prim Flythrough`,
    sourceFormat: "usd",
    stops,
    loop: true,
  };
}
