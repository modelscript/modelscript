// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * High-Fidelity OpenSim 3D Écorché Anatomy Builder, External `.glb` Atlas Loader,
 * and Coupled Walking Gait + Cardiopulmonary Live Simulator.
 *
 * - Converts ISB/OpenSim coordinates (`+X` Anterior, `+Y` Up, `+Z` Right) into
 *   Three.js right-handed coordinates (`+X` Left, `+Y` Up, `+Z` Anterior).
 * - Resolves external `.glb`/`.gltf`/`.obj` anatomy assets declared via OpenSim
 *   `<mesh_file>` tags or an FMA atlas base URL (`BodyParts3D` / `Z-Anatomy`).
 * - Synthesizes sculpted vertex-colored procedural écorché geometry (striated muscle
 *   bellies with pearlescent tendons, cutaway ribcage, beating heart, aortic arch,
 *   vena cava, lobulated lungs, diaphragm, liver, stomach, and intestines) with zero
 *   external asset dependencies.
 * - Wires `dynamicBindings` and emits coupled walking + heart/lung trajectories for
 *   real-time 3D animation playback.
 */

import {
  canonicalBodyFrame,
  computeOpenSimForwardKinematics,
  generateNormativeGaitMot,
  parseOpenSim,
  transformLocalPointToWorld,
  type BodyWorldTransform,
  type Mat3,
  type OpenSimDocument,
} from "@modelscript/opensim";

export type Vec3 = [number, number, number];
export type Rgba = [number, number, number, number];

export interface OpenSimCadDynamicBinding {
  readonly property: "position" | "rotation" | "scale";
  readonly index?: number | undefined;
  readonly variable: string;
}

export interface OpenSimCadComponent {
  readonly name: string;
  readonly shapeType: string;
  readonly cad: {
    readonly uri: string;
    readonly position: Vec3;
    readonly rotation: Vec3;
    readonly scale?: Vec3 | undefined;
  };
  readonly proceduralMesh?: {
    readonly vertices: number[];
    readonly indices: number[];
    readonly normals: number[];
    readonly vertexColors?: number[] | undefined;
    readonly color?: Rgba | undefined;
    readonly metallic?: number | undefined;
    readonly roughness?: number | undefined;
  };
  readonly dynamicBindings?: readonly OpenSimCadDynamicBinding[] | undefined;
}

interface MeshBuffers {
  readonly vertices: number[];
  readonly indices: number[];
  readonly normals: number[];
  readonly vertexColors: number[];
}

const FMA_BY_OPENSIM_PART: Readonly<Record<string, string>> = {
  pelvis: "FMA:9578",
  torso: "FMA:13478",
  femur_r: "FMA:24474",
  femur_l: "FMA:24474",
  tibia_r: "FMA:24476",
  tibia_l: "FMA:24476",
  foot_r: "FMA:9664",
  foot_l: "FMA:9664",
  humerus_r: "FMA:13303",
  humerus_l: "FMA:13303",
  humerus: "FMA:13303",
  forearm_r: "FMA:9663",
  forearm_l: "FMA:9663",
  forearm: "FMA:9663",
  skull: "FMA:46565",
  Heart_FMA7088: "FMA:7088",
  Aorta_FMA3734: "FMA:3734",
  VenaCava_FMA10952: "FMA:10952",
  LeftLung_FMA7310: "FMA:7310",
  RightLung_FMA7309: "FMA:7309",
  Diaphragm_FMA13295: "FMA:13295",
  Liver_FMA7197: "FMA:7197",
  Stomach_FMA7148: "FMA:7148",
  Colon_FMA14543: "FMA:14543",
  SmallIntestine_FMA7200: "FMA:7200",
};

// Q maps ISB OpenSim (+X Ant, +Y Up, +Z Right) -> Three.js (+X Left, +Y Up, +Z Ant)
const Q_OSIM_TO_THREE: Mat3 = [0, 0, -1, 0, 1, 0, 1, 0, 0];
const Q_TRANSPOSE: Mat3 = [0, 0, 1, 0, 1, 0, -1, 0, 0];

function mat3Mul(A: Mat3, B: Mat3): Mat3 {
  return [
    A[0] * B[0] + A[1] * B[3] + A[2] * B[6],
    A[0] * B[1] + A[1] * B[4] + A[2] * B[7],
    A[0] * B[2] + A[1] * B[5] + A[2] * B[8],
    A[3] * B[0] + A[4] * B[3] + A[5] * B[6],
    A[3] * B[1] + A[4] * B[4] + A[5] * B[7],
    A[3] * B[2] + A[4] * B[5] + A[5] * B[8],
    A[6] * B[0] + A[7] * B[3] + A[8] * B[6],
    A[6] * B[1] + A[7] * B[4] + A[8] * B[7],
    A[6] * B[2] + A[7] * B[5] + A[8] * B[8],
  ];
}

function osimToThree(pt: readonly [number, number, number]): Vec3 {
  return [-pt[2], pt[1], pt[0]];
}

/** Converts row-major 3x3 rotation matrix to Three.js intrinsic XYZ Euler angles in radians. */
function rotationMatrix3ToEulerXYZRad(R: Mat3): Vec3 {
  const m11 = R[0];
  const m12 = R[1];
  const m13 = R[2];
  const m22 = R[4];
  const m23 = R[5];
  const m32 = R[7];
  const m33 = R[8];
  const sy = Math.max(-1, Math.min(1, m13));
  const ry = Math.asin(sy);
  if (Math.abs(sy) < 0.999999) {
    return [Math.atan2(-m23, m33), ry, Math.atan2(-m12, m11)];
  }
  return [Math.atan2(m32, m22), ry, 0];
}

function osimRotToThreeEulerDeg(R_osim: Mat3): Vec3 {
  const R_three = mat3Mul(Q_OSIM_TO_THREE, mat3Mul(R_osim, Q_TRANSPOSE));
  const [rx, ry, rz] = rotationMatrix3ToEulerXYZRad(R_three);
  const radToDeg = 180.0 / Math.PI;
  return [rx * radToDeg, ry * radToDeg, rz * radToDeg];
}

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

function mixColor(a: Vec3, b: Vec3, t: number): Vec3 {
  const u = clamp01(t);
  return [a[0] + (b[0] - a[0]) * u, a[1] + (b[1] - a[1]) * u, a[2] + (b[2] - a[2]) * u];
}

function computeSmoothNormalsAndOrient(
  vertices: number[],
  indices: number[],
): { normals: number[]; indices: number[] } {
  // Check signed volume; flip triangles if inward-facing
  let vol6 = 0;
  for (let i = 0; i < indices.length; i += 3) {
    const i0 = indices[i]! * 3;
    const i1 = indices[i + 1]! * 3;
    const i2 = indices[i + 2]! * 3;
    const ax = vertices[i0]!,
      ay = vertices[i0 + 1]!,
      az = vertices[i0 + 2]!;
    const bx = vertices[i1]!,
      by = vertices[i1 + 1]!,
      bz = vertices[i1 + 2]!;
    const cx = vertices[i2]!,
      cy = vertices[i2 + 1]!,
      cz = vertices[i2 + 2]!;
    vol6 += ax * (by * cz - bz * cy) + ay * (bz * cx - bx * cz) + az * (bx * cy - by * cx);
  }
  const oriented = [...indices];
  if (vol6 < 0) {
    for (let i = 0; i < oriented.length; i += 3) {
      const tmp = oriented[i + 1]!;
      oriented[i + 1] = oriented[i + 2]!;
      oriented[i + 2] = tmp;
    }
  }

  const normals = new Array<number>(vertices.length).fill(0);
  for (let i = 0; i < oriented.length; i += 3) {
    const a = oriented[i]! * 3;
    const b = oriented[i + 1]! * 3;
    const c = oriented[i + 2]! * 3;
    const abx = vertices[b]! - vertices[a]!;
    const aby = vertices[b + 1]! - vertices[a + 1]!;
    const abz = vertices[b + 2]! - vertices[a + 2]!;
    const acx = vertices[c]! - vertices[a]!;
    const acy = vertices[c + 1]! - vertices[a + 1]!;
    const acz = vertices[c + 2]! - vertices[a + 2]!;
    const nx = aby * acz - abz * acy;
    const ny = abz * acx - abx * acz;
    const nz = abx * acy - aby * acx;
    for (const idx of [a, b, c]) {
      normals[idx] = normals[idx]! + nx;
      normals[idx + 1] = normals[idx + 1]! + ny;
      normals[idx + 2] = normals[idx + 2]! + nz;
    }
  }
  for (let i = 0; i < normals.length; i += 3) {
    const len = Math.hypot(normals[i]!, normals[i + 1]!, normals[i + 2]!) || 1;
    normals[i] = normals[i]! / len;
    normals[i + 1] = normals[i + 1]! / len;
    normals[i + 2] = normals[i + 2]! / len;
  }
  return { normals, indices: oriented };
}

function buildSculptedSurface(
  nU: number,
  nV: number,
  evalFn: (u: number, v: number, nx: number, ny: number, nz: number) => { pos: Vec3; color: Vec3 },
): MeshBuffers {
  const vertices: number[] = [];
  const vertexColors: number[] = [];
  const indices: number[] = [];

  const pushVert = (r: { pos: Vec3; color: Vec3 }) => {
    vertices.push(r.pos[0], r.pos[1], r.pos[2]);
    vertexColors.push(r.color[0], r.color[1], r.color[2]);
  };

  // Bottom pole (v = 0)
  pushVert(evalFn(0, 0, 0, -1, 0));
  for (let iv = 1; iv <= nV; iv++) {
    const v = iv / (nV + 1);
    const phi = v * Math.PI;
    const sinPhi = Math.sin(phi);
    const cosPhi = -Math.cos(phi);
    for (let iu = 0; iu < nU; iu++) {
      const u = iu / nU;
      const theta = u * Math.PI * 2;
      const nx = sinPhi * Math.cos(theta);
      const ny = cosPhi;
      const nz = sinPhi * Math.sin(theta);
      pushVert(evalFn(u, v, nx, ny, nz));
    }
  }
  const northIdx = vertices.length / 3;
  pushVert(evalFn(0, 1, 0, 1, 0));

  for (let iu = 0; iu < nU; iu++) {
    const next = (iu + 1) % nU;
    indices.push(0, 1 + iu, 1 + next);
  }
  for (let iv = 0; iv < nV - 1; iv++) {
    const r0 = 1 + iv * nU;
    const r1 = 1 + (iv + 1) * nU;
    for (let iu = 0; iu < nU; iu++) {
      const next = (iu + 1) % nU;
      const a = r0 + iu;
      const b = r0 + next;
      const c = r1 + next;
      const d = r1 + iu;
      indices.push(a, c, b);
      indices.push(a, d, c);
    }
  }
  const topRing = 1 + (nV - 1) * nU;
  for (let iu = 0; iu < nU; iu++) {
    const next = (iu + 1) % nU;
    indices.push(northIdx, topRing + next, topRing + iu);
  }

  const { normals, indices: oriented } = computeSmoothNormalsAndOrient(vertices, indices);
  return { vertices, indices: oriented, normals, vertexColors };
}

function normVec(v: Vec3): Vec3 {
  const l = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / l, v[1] / l, v[2] / l];
}

function crossVec(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function buildClosedTube(
  stations: readonly Vec3[],
  radii: readonly number[],
  nSeg: number,
  colorAt: (t: number, angle: number) => Vec3,
  options?: { readonly radiusXScale?: number; readonly radiusZScale?: number },
): MeshBuffers {
  const vertices: number[] = [];
  const vertexColors: number[] = [];
  const indices: number[] = [];
  const rxScale = options?.radiusXScale ?? 1.0;
  const rzScale = options?.radiusZScale ?? 1.0;

  const tangents: Vec3[] = [];
  for (let i = 0; i < stations.length; i++) {
    const pPrev = stations[Math.max(0, i - 1)]!;
    const pNext = stations[Math.min(stations.length - 1, i + 1)]!;
    tangents.push(normVec([pNext[0] - pPrev[0], pNext[1] - pPrev[1], pNext[2] - pPrev[2]]));
  }

  const t0 = tangents[0]!;
  const ref: Vec3 = Math.abs(t0[2]) < 0.85 ? [0, 0, 1] : [1, 0, 0];
  let nVec = normVec(crossVec(ref, t0));
  let bVec = normVec(crossVec(t0, nVec));

  const push = (pos: Vec3, col: Vec3) => {
    vertices.push(pos[0], pos[1], pos[2]);
    vertexColors.push(col[0], col[1], col[2]);
  };

  push(
    [
      stations[0]![0] - t0[0] * radii[0]! * 0.28,
      stations[0]![1] - t0[1] * radii[0]! * 0.28,
      stations[0]![2] - t0[2] * radii[0]! * 0.28,
    ],
    colorAt(0, 0),
  );

  for (let i = 0; i < stations.length; i++) {
    const t = tangents[i]!;
    if (i > 0) {
      const proj = nVec[0] * t[0] + nVec[1] * t[1] + nVec[2] * t[2];
      nVec = normVec([nVec[0] - proj * t[0], nVec[1] - proj * t[1], nVec[2] - proj * t[2]]);
      bVec = normVec(crossVec(t, nVec));
    }
    const c = stations[i]!;
    const r = radii[i]!;
    const uT = i / Math.max(1, stations.length - 1);
    for (let s = 0; s < nSeg; s++) {
      const ang = (s / nSeg) * Math.PI * 2;
      const ca = Math.cos(ang) * rxScale;
      const sa = Math.sin(ang) * rzScale;
      push(
        [
          c[0] + r * (ca * nVec[0] + sa * bVec[0]),
          c[1] + r * (ca * nVec[1] + sa * bVec[1]),
          c[2] + r * (ca * nVec[2] + sa * bVec[2]),
        ],
        colorAt(uT, ang),
      );
    }
  }

  const tLast = tangents[tangents.length - 1]!;
  const cLast = stations[stations.length - 1]!;
  const rLast = radii[radii.length - 1]!;
  const endIdx = vertices.length / 3;
  push(
    [cLast[0] + tLast[0] * rLast * 0.28, cLast[1] + tLast[1] * rLast * 0.28, cLast[2] + tLast[2] * rLast * 0.28],
    colorAt(1, 0),
  );

  for (let s = 0; s < nSeg; s++) {
    const next = (s + 1) % nSeg;
    indices.push(0, 1 + next, 1 + s);
  }
  for (let i = 0; i < stations.length - 1; i++) {
    const r0 = 1 + i * nSeg;
    const r1 = 1 + (i + 1) * nSeg;
    for (let s = 0; s < nSeg; s++) {
      const next = (s + 1) % nSeg;
      const a = r0 + s;
      const b = r0 + next;
      const c = r1 + next;
      const d = r1 + s;
      indices.push(a, b, c);
      indices.push(a, c, d);
    }
  }
  const topRing = 1 + (stations.length - 1) * nSeg;
  for (let s = 0; s < nSeg; s++) {
    const next = (s + 1) % nSeg;
    indices.push(endIdx, topRing + s, topRing + next);
  }

  const { normals, indices: oriented } = computeSmoothNormalsAndOrient(vertices, indices);
  return { vertices, indices: oriented, normals, vertexColors };
}

function mergeMeshBuffers(parts: readonly MeshBuffers[]): MeshBuffers {
  const vertices: number[] = [];
  const indices: number[] = [];
  const normals: number[] = [];
  const vertexColors: number[] = [];
  for (const part of parts) {
    const base = vertices.length / 3;
    vertices.push(...part.vertices);
    normals.push(...part.normals);
    vertexColors.push(...part.vertexColors);
    for (const idx of part.indices) {
      indices.push(base + idx);
    }
  }
  return { vertices, indices, normals, vertexColors };
}

const MUSCLE_BASE: Vec3 = [0.76, 0.27, 0.21];
const MUSCLE_DARK: Vec3 = [0.56, 0.16, 0.14];
const TENDON_WHITE: Vec3 = [0.92, 0.89, 0.84];
const BONE_IVORY: Vec3 = [0.93, 0.9, 0.83];

function muscleFiberColor(vFrac: number, theta: number, lobeGrooves = 6, tendonEnds = 0.14): Vec3 {
  const endDist = Math.min(vFrac, 1 - vFrac);
  const tendonWeight = clamp01((tendonEnds - endDist) / tendonEnds);
  const striation = 0.5 + 0.5 * Math.sin(theta * lobeGrooves + Math.sin(vFrac * Math.PI) * 1.6);
  const bellyColor = mixColor(MUSCLE_DARK, MUSCLE_BASE, striation);
  return mixColor(bellyColor, TENDON_WHITE, tendonWeight * tendonWeight * 0.92);
}

/** Parses optional `<mesh_file>` attributes from `.osim` XML keyed by `<Body name="...">`. */
function extractMeshFilesByBody(xml: string): Map<string, string> {
  const out = new Map<string, string>();
  const bodyRegex = /<Body\b[^>]*\bname=["']([^"']+)["'][^>]*>([\s\S]*?)<\/Body>/gi;
  let match: RegExpExecArray | null;
  while ((match = bodyRegex.exec(xml)) !== null) {
    const bodyName = match[1]!;
    const inner = match[2]!;
    const meshMatch = /<mesh_file>([^<]+)<\/mesh_file>/i.exec(inner);
    if (meshMatch && meshMatch[1]?.trim()) {
      out.set(bodyName, meshMatch[1].trim());
    }
  }
  return out;
}

function makeBodyBindings(varPrefix: string, extraScaleVar?: string): OpenSimCadDynamicBinding[] {
  const bindings: OpenSimCadDynamicBinding[] = [
    { property: "position", index: 0, variable: `${varPrefix}.pos_x` },
    { property: "position", index: 1, variable: `${varPrefix}.pos_y` },
    { property: "position", index: 2, variable: `${varPrefix}.pos_z` },
    { property: "rotation", index: 0, variable: `${varPrefix}.rot_x_deg` },
    { property: "rotation", index: 1, variable: `${varPrefix}.rot_y_deg` },
    { property: "rotation", index: 2, variable: `${varPrefix}.rot_z_deg` },
  ];
  if (extraScaleVar) {
    bindings.push({ property: "scale", variable: extraScaleVar });
  }
  return bindings;
}

const DEFAULT_OPENSIM_GLB_BASE = "/assets/anatomy/opensim/";

const CANONICAL_OPENSIM_GLB_BODIES = new Set([
  "pelvis",
  "torso",
  "femur_r",
  "femur_l",
  "tibia_r",
  "tibia_l",
  "foot_r",
  "foot_l",
  "humerus_r",
  "humerus_l",
  "forearm_r",
  "forearm_l",
]);

function resolveAtlasUri(
  name: string,
  meshFileMap: ReadonlyMap<string, string>,
  atlasBaseUrl?: string,
  useRealAnatomyGlbs = true,
): string | null {
  const explicit = meshFileMap.get(name);
  if (explicit && /\.(glb|gltf|obj|stl)$/i.test(explicit)) {
    if (/^(https?:\/\/|modelica:\/\/|file:\/\/|\/)/i.test(explicit)) return explicit;
    if (atlasBaseUrl) {
      const base = atlasBaseUrl.endsWith("/") ? atlasBaseUrl : `${atlasBaseUrl}/`;
      return `${base}${explicit.replace(/^\/+/, "")}`;
    }
    return explicit;
  }
  if (atlasBaseUrl) {
    const fmaId = FMA_BY_OPENSIM_PART[name];
    if (fmaId) {
      const cleanFma = fmaId.replace(/[^A-Za-z0-9]/g, "");
      const base = atlasBaseUrl.endsWith("/") ? atlasBaseUrl : `${atlasBaseUrl}/`;
      return `${base}${cleanFma}.glb`;
    }
  }
  if (useRealAnatomyGlbs && CANONICAL_OPENSIM_GLB_BODIES.has(name)) {
    return `${DEFAULT_OPENSIM_GLB_BASE}${name}.glb`;
  }
  return null;
}

function buildBodyMesh(bodyName: string): MeshBuffers {
  if (bodyName === "pelvis") {
    return buildSculptedSurface(20, 10, (u, v, nx, ny, nz) => {
      const theta = u * Math.PI * 2;
      const arch = 1.0 - 0.16 * Math.cos(theta * 2);
      const iliac = 0.85 + 0.35 * v;
      return {
        pos: [nx * 0.138 * iliac, ny * 0.088 - 0.025, nz * 0.095 * arch - 0.055],
        color: mixColor(MUSCLE_BASE, TENDON_WHITE, 0.38 + 0.35 * Math.pow(Math.max(0, 1 - v), 1.5)),
      };
    });
  }

  if (bodyName === "torso") {
    // Open-front écorché ribcage & back shell: wraps posterior & lateral sides leaving anterior chest/abdomen open
    const parts: MeshBuffers[] = [];
    // Spine/back + intercostal flank cutaway U-shell via sculpted tube sections (posterior arc from -145° to +145°)
    parts.push(
      buildSculptedSurface(20, 12, (u, v, _nx, _ny, _nz) => {
        // Theta spans posterior side (-0.85*pi to +0.85*pi around back Z < 0) so front window (+Z) is cut open!
        const frac = (u - 0.5) * 2; // -1..1
        const theta = frac * Math.PI * 0.72; // 0 = direct back (-Z), ±0.72pi = lateral rib borders (+Z side open)
        const rx = Math.sin(theta) * (0.145 + 0.032 * Math.sin(v * Math.PI * 0.85));
        const rz = -Math.cos(theta) * (0.098 + 0.024 * Math.sin(v * Math.PI)) - 0.015;
        const y = -0.01 + v * 0.455;
        const ribRipple = Math.pow(Math.sin(v * Math.PI * 8), 2);
        const col =
          Math.abs(frac) < 0.22
            ? mixColor(BONE_IVORY, TENDON_WHITE, 0.5)
            : mixColor(MUSCLE_DARK, MUSCLE_BASE, 0.35 + 0.55 * ribRipple);
        return { pos: [rx, y, rz], color: col };
      }),
    );
    // Clavicle & pectoral cutaway rim
    parts.push(
      buildClosedTube(
        [
          [-0.185, 0.415, -0.01],
          [-0.085, 0.432, 0.052],
          [0.0, 0.435, 0.062],
          [0.085, 0.432, 0.052],
          [0.185, 0.415, -0.01],
        ],
        [0.032, 0.028, 0.025, 0.028, 0.032],
        10,
        (t) => mixColor(TENDON_WHITE, MUSCLE_BASE, Math.abs(t - 0.5) < 0.14 ? 0.15 : 0.72),
      ),
    );
    return mergeMeshBuffers(parts);
  }

  if (bodyName.startsWith("femur")) {
    return buildSculptedSurface(18, 12, (u, v, nx, _ny, nz) => {
      const theta = u * Math.PI * 2;
      // 0 = patella (-0.396), 1 = hip (0)
      const taper = 0.55 + 0.52 * Math.sin(Math.pow(v, 0.78) * Math.PI * 0.86);
      const quadBulge = 1.0 + 0.12 * Math.max(0, nz);
      const pos: Vec3 = [nx * 0.062 * taper, -(1 - v) * 0.396, nz * 0.068 * taper * quadBulge];
      return { pos, color: muscleFiberColor(v, theta, 5, 0.15) };
    });
  }

  if (bodyName.startsWith("tibia")) {
    return buildSculptedSurface(16, 12, (u, v, nx, _ny, nz) => {
      const theta = u * Math.PI * 2;
      // Gastrocnemius belly peaks at v ~ 0.65 posterior (-Z)
      const calf = 0.46 + 0.54 * Math.exp(-Math.pow((v - 0.66) / 0.26, 2));
      const pos: Vec3 = [nx * 0.046 * calf, -(1 - v) * 0.43, nz * 0.052 * calf - (nz < 0 ? 0.014 * calf : 0)];
      return { pos, color: muscleFiberColor(v, theta, 4, 0.18) };
    });
  }

  if (bodyName.startsWith("foot")) {
    return buildClosedTube(
      [
        [0, -0.02, -0.045],
        [0, -0.032, 0.03],
        [0, -0.038, 0.115],
        [0, -0.034, 0.175],
      ],
      [0.036, 0.042, 0.044, 0.032],
      10,
      (t) => mixColor(TENDON_WHITE, MUSCLE_BASE, 0.35 * Math.sin(t * Math.PI)),
      { radiusXScale: 1.05, radiusZScale: 0.55 },
    );
  }

  if (bodyName.startsWith("humerus")) {
    return buildSculptedSurface(16, 12, (u, v, nx, _ny, nz) => {
      const theta = u * Math.PI * 2;
      const deltoidCap = v > 0.72 ? 0.25 * Math.sin(((v - 0.72) / 0.28) * Math.PI * 0.65) : 0;
      const bicepsPeak = 0.65 + 0.38 * Math.sin(v * Math.PI) + deltoidCap;
      const pos: Vec3 = [nx * 0.041 * bicepsPeak, -(1 - v) * 0.29, nz * 0.044 * bicepsPeak];
      return { pos, color: muscleFiberColor(v, theta, 4, 0.16) };
    });
  }

  if (bodyName.startsWith("forearm")) {
    return buildSculptedSurface(14, 10, (u, v, nx, _ny, nz) => {
      const theta = u * Math.PI * 2;
      const taper = 0.48 + 0.48 * Math.pow(v, 0.65);
      const pos: Vec3 = [nx * 0.033 * taper, -(1 - v) * 0.25, nz * 0.035 * taper];
      return { pos, color: muscleFiberColor(v, theta, 4, 0.22) };
    });
  }

  return buildSculptedSurface(12, 8, (_u, _v, nx, ny, nz) => ({
    pos: [nx * 0.055, ny * 0.055, nz * 0.055],
    color: BONE_IVORY,
  }));
}

function buildThoracicAndAbdominalOrgans(
  torsoPos: Vec3,
  torsoRotDeg: Vec3,
  meshFileMap: ReadonlyMap<string, string>,
  includeSkullFallback: boolean,
  atlasBaseUrl?: string,
): OpenSimCadComponent[] {
  const rad = Math.PI / 180;
  const torsoRotRad: Vec3 = [torsoRotDeg[0] * rad, torsoRotDeg[1] * rad, torsoRotDeg[2] * rad];
  const comps: OpenSimCadComponent[] = [];

  const pushOrgan = (name: string, mesh: MeshBuffers, color: Rgba, extraScaleVar?: string) => {
    const atlasUri = resolveAtlasUri(name, meshFileMap, atlasBaseUrl, false);
    comps.push({
      name,
      shapeType: "mesh",
      cad: {
        uri: atlasUri ?? `urdf://opensim/organ_${name}`,
        position: torsoPos,
        rotation: torsoRotRad,
      },
      ...(atlasUri
        ? {}
        : {
            proceduralMesh: {
              ...mesh,
              color,
              metallic: 0.04,
              roughness: 0.5,
            },
          }),
      dynamicBindings: makeBodyBindings("torso", extraScaleVar),
    });
  };

  if (includeSkullFallback) {
    // Skull + neck sternocleidomastoid muscles only when torso uses procedural fallback
    const headAndNeck = mergeMeshBuffers([
      buildSculptedSurface(16, 10, (_u, v, nx, ny, nz) => {
        const col =
          v > 0.28 ? mixColor([0.92, 0.87, 0.81], [0.88, 0.83, 0.77], v) : mixColor(MUSCLE_BASE, TENDON_WHITE, 0.25);
        return { pos: [nx * 0.078, 0.605 + ny * 0.105, 0.015 + nz * 0.092], color: col };
      }),
      buildClosedTube(
        [
          [-0.032, 0.435, 0.025],
          [-0.036, 0.49, 0.005],
          [-0.042, 0.545, -0.01],
        ],
        [0.018, 0.016, 0.015],
        8,
        (t, a) => muscleFiberColor(t, a, 3, 0.2),
      ),
      buildClosedTube(
        [
          [0.032, 0.435, 0.025],
          [0.036, 0.49, 0.005],
          [0.042, 0.545, -0.01],
        ],
        [0.018, 0.016, 0.015],
        8,
        (t, a) => muscleFiberColor(t, a, 3, 0.2),
      ),
    ]);
    pushOrgan("skull", headAndNeck, [0.91, 0.87, 0.8, 1.0]);
  }

  // Heart (FMA:7088) nestled inside anterior mediastinum of real OpenSim ribcage
  const heart = buildSculptedSurface(18, 12, (u, v, nx, ny, nz) => {
    const theta = u * Math.PI * 2;
    const taper = 0.26 + 0.86 * Math.sin(v * Math.PI * 0.82);
    const groove = 1.0 - 0.11 * Math.exp(-Math.pow(Math.sin(theta * 2) * 2.2, 2));
    const coronary = Math.exp(-Math.pow((theta - 1.2) * 3.5, 2)) * 0.55;
    const pos: Vec3 = [
      0.014 + (1 - v) * 0.016 + nx * 0.034 * taper * groove,
      0.245 + ny * 0.046,
      0.016 + (1 - v) * 0.01 + nz * 0.03 * taper * groove,
    ];
    const col = mixColor([0.82, 0.24, 0.2], [0.96, 0.68, 0.46], coronary + 0.1 * v);
    return { pos, color: col };
  });
  pushOrgan("Heart_FMA7088", heart, [0.82, 0.24, 0.2, 1.0], "Heart_FMA7088.scale");

  // Aortic Arch (FMA:3734)
  const aorta = buildClosedTube(
    [
      [0.01, 0.275, 0.014],
      [0.004, 0.308, 0.018],
      [-0.004, 0.332, 0.012],
      [0.01, 0.342, -0.004],
      [0.018, 0.324, -0.024],
      [0.014, 0.275, -0.036],
      [0.01, 0.19, -0.038],
    ],
    [0.011, 0.0105, 0.01, 0.0095, 0.009, 0.0085, 0.008],
    10,
    () => [0.86, 0.18, 0.18],
  );
  pushOrgan("Aorta_FMA3734", aorta, [0.86, 0.18, 0.18, 1.0]);

  // Superior Vena Cava & Brachiocephalic Veins (FMA:10952)
  const venaCava = mergeMeshBuffers([
    buildClosedTube(
      [
        [-0.02, 0.268, 0.01],
        [-0.024, 0.318, 0.012],
        [-0.022, 0.358, 0.008],
      ],
      [0.01, 0.009, 0.008],
      10,
      () => [0.28, 0.44, 0.72],
    ),
    buildClosedTube(
      [
        [-0.022, 0.342, 0.008],
        [-0.048, 0.368, 0.006],
      ],
      [0.0075, 0.0065],
      8,
      () => [0.28, 0.44, 0.72],
    ),
    buildClosedTube(
      [
        [-0.02, 0.342, 0.008],
        [0.024, 0.365, 0.006],
      ],
      [0.0075, 0.0065],
      8,
      () => [0.28, 0.44, 0.72],
    ),
  ]);
  pushOrgan("VenaCava_FMA10952", venaCava, [0.28, 0.44, 0.72, 1.0]);

  // Translucent Left & Right Lungs nested neatly inside the real OpenSim ribcage
  const leftLung = buildSculptedSurface(16, 10, (u, v, nx, ny, nz) => {
    const theta = u * Math.PI * 2;
    const cone = 1.04 - 0.38 * v;
    const cardiacNotch = nx < 0 && v < 0.62 ? 0.54 : 1.0;
    const mottle = 0.5 + 0.5 * Math.sin(theta * 5 + v * 9);
    return {
      pos: [0.06 + nx * 0.036 * cone * cardiacNotch, 0.268 + ny * 0.072, -0.004 + nz * 0.042 * cone],
      color: mixColor([0.78, 0.56, 0.58], [0.91, 0.72, 0.72], mottle),
    };
  });
  pushOrgan("LeftLung_FMA7310", leftLung, [0.89, 0.68, 0.69, 0.55], "Lung_FMA7195.scale");

  const rightLung = buildSculptedSurface(16, 10, (u, v, nx, ny, nz) => {
    const theta = u * Math.PI * 2;
    const cone = 1.04 - 0.38 * v;
    const mottle = 0.5 + 0.5 * Math.cos(theta * 5 - v * 8);
    return {
      pos: [-0.06 + nx * 0.038 * cone, 0.27 + ny * 0.074, -0.004 + nz * 0.044 * cone],
      color: mixColor([0.78, 0.56, 0.58], [0.91, 0.72, 0.72], mottle),
    };
  });
  pushOrgan("RightLung_FMA7309", rightLung, [0.89, 0.68, 0.69, 0.55], "Lung_FMA7195.scale");

  // Diaphragm (FMA:13295)
  const diaphragm = buildSculptedSurface(14, 6, (_u, v, nx, ny, nz) => ({
    pos: [nx * 0.095, 0.18 + ny * 0.012 * Math.sin(v * Math.PI), 0.0 + nz * 0.052],
    color: mixColor([0.82, 0.36, 0.3], [0.91, 0.85, 0.79], Math.max(0, 1 - v * 2)),
  }));
  pushOrgan("Diaphragm_FMA13295", diaphragm, [0.82, 0.36, 0.3, 0.9]);

  // Liver (FMA:7197) — right upper abdomen
  const liver = buildSculptedSurface(16, 9, (_u, v, nx, ny, nz) => {
    const rx = nx > 0 ? 0.028 : 0.065;
    const lobe = nx > 0 ? 0.65 : 1.0;
    return {
      pos: [-0.032 + nx * rx, 0.135 + ny * 0.038 * lobe + (1 - v) * 0.006, 0.015 + nz * 0.042 * lobe],
      color: mixColor([0.36, 0.11, 0.08], [0.48, 0.16, 0.12], 0.5 + 0.5 * ny),
    };
  });
  pushOrgan("Liver_FMA7197", liver, [0.42, 0.13, 0.1, 1.0]);

  // Stomach (FMA:7148)
  const stomach = buildClosedTube(
    [
      [0.01, 0.172, 0.012],
      [0.042, 0.156, 0.02],
      [0.056, 0.128, 0.024],
      [0.04, 0.104, 0.028],
      [0.008, 0.108, 0.022],
    ],
    [0.015, 0.028, 0.032, 0.026, 0.015],
    10,
    (t) => mixColor([0.92, 0.72, 0.62], [0.97, 0.84, 0.74], Math.sin(t * Math.PI)),
  );
  pushOrgan("Stomach_FMA7148", stomach, [0.95, 0.78, 0.68, 1.0]);

  // Colon (FMA:14543) & Small Intestine (FMA:7200)
  const colon = buildClosedTube(
    [
      [-0.062, 0.006, 0.024],
      [-0.068, 0.048, 0.024],
      [-0.064, 0.086, 0.026],
      [-0.022, 0.082, 0.038],
      [0.022, 0.078, 0.038],
      [0.064, 0.086, 0.026],
      [0.068, 0.046, 0.022],
      [0.062, 0.006, 0.02],
    ],
    [0.02, 0.021, 0.02, 0.019, 0.019, 0.02, 0.019, 0.018],
    10,
    (t) => {
      const haustra = 0.5 + 0.5 * Math.sin(t * Math.PI * 16);
      return mixColor([0.52, 0.56, 0.54], [0.7, 0.73, 0.71], haustra);
    },
  );
  pushOrgan("Colon_FMA14543", colon, [0.62, 0.65, 0.63, 1.0]);

  const smallIntestinePts: Vec3[] = [];
  const smallRadii: number[] = [];
  for (let i = 0; i <= 18; i++) {
    const f = i / 18;
    smallIntestinePts.push([
      Math.sin(f * Math.PI * 4.5) * 0.038,
      0.068 - f * 0.064,
      0.03 + Math.cos(f * Math.PI * 3.0) * 0.01,
    ]);
    smallRadii.push(0.013);
  }
  const smallIntestine = buildClosedTube(smallIntestinePts, smallRadii, 8, (t) =>
    mixColor([0.92, 0.68, 0.56], [0.98, 0.82, 0.72], 0.5 + 0.5 * Math.sin(t * Math.PI * 10)),
  );
  pushOrgan("SmallIntestine_FMA7200", smallIntestine, [0.95, 0.74, 0.62, 1.0]);

  return comps;
}

function buildMuscleStraps(
  doc: OpenSimDocument,
  transforms: ReadonlyMap<string, BodyWorldTransform>,
): OpenSimCadComponent[] {
  const rad = Math.PI / 180;
  const comps: OpenSimCadComponent[] = [];
  const sideColor: Rgba = [0.76, 0.2, 0.18, 0.94];

  for (const muscle of doc.muscles) {
    if (muscle.pathPoints.length < 2) continue;
    const worldPts = muscle.pathPoints.map((pp) =>
      osimToThree(transformLocalPointToWorld(transforms, pp.bodyFrame, pp.location)),
    );
    const hostHint = canonicalBodyFrame(muscle.pathPoints[0]!.bodyFrame);
    const altHost =
      hostHint === "pelvis" && muscle.name.endsWith("_r")
        ? "femur_r"
        : hostHint === "pelvis" && muscle.name.endsWith("_l")
          ? "femur_l"
          : hostHint;
    const hostName = transforms.has(altHost) ? altHost : hostHint;
    const tf = transforms.get(hostName);
    if (!tf) continue;

    const hostPos = osimToThree(tf.position);
    const hostRotDeg = osimRotToThreeEulerDeg(tf.rotation);
    const hostRotRad: Vec3 = [hostRotDeg[0] * rad, hostRotDeg[1] * rad, hostRotDeg[2] * rad];

    const localPts: Vec3[] = worldPts.map((wp) => [wp[0] - hostPos[0], wp[1] - hostPos[1], wp[2] - hostPos[2]]);
    const bellyPts: Vec3[] = [];
    const bellyRadii: number[] = [];
    const nSteps = 6;
    for (let s = 0; s <= nSteps; s++) {
      const f = s / nSteps;
      const p0 = localPts[0]!;
      const p1 = localPts[localPts.length - 1]!;
      bellyPts.push([p0[0] + (p1[0] - p0[0]) * f, p0[1] + (p1[1] - p0[1]) * f, p0[2] + (p1[2] - p0[2]) * f]);
      bellyRadii.push(0.005 + 0.011 * Math.sin(f * Math.PI));
    }

    const mesh = buildClosedTube(bellyPts, bellyRadii, 10, (t, ang) => muscleFiberColor(t, ang, 4, 0.16));
    comps.push({
      name: muscle.name,
      shapeType: "mesh",
      cad: {
        uri: `urdf://opensim/muscle_${muscle.name}`,
        position: hostPos,
        rotation: hostRotRad,
      },
      proceduralMesh: {
        ...mesh,
        color: sideColor,
        metallic: 0.04,
        roughness: 0.5,
      },
      dynamicBindings: makeBodyBindings(hostName),
    });
  }

  return comps;
}

/**
 * Generates standing-pose 3D anatomical components:
 * - Official OpenSim skeleton `.glb` meshes (`/assets/anatomy/opensim/<bodyName>.glb`) for all 12 canonical bones,
 * - Slim Hill-type crimson muscle straps matching `<Thelen2003Muscle>` path points,
 * - Compact visceral cardiopulmonary organs inside the ribcage,
 * - Plus optional external `.glb` `<mesh_file>` or BodyParts3D/Z-Anatomy atlas overrides,
 * all wired with `dynamicBindings` for live gait + heart + breathing animation.
 */
export function buildOpenSimCadComponents(
  text: string,
  opts?: {
    readonly uri?: string | undefined;
    readonly atlasBaseUrl?: string | undefined;
    readonly useRealAnatomyGlbs?: boolean | undefined;
  },
): OpenSimCadComponent[] {
  const doc = parseOpenSim(text, opts?.uri ?? "file:///model.osim");
  if (doc.bodies.length === 0 && doc.joints.length === 0) return [];

  // Neutral q = 0 standing pose guarantees initial cad.rotation = [0, 0, 0] (0 rad === 0 deg)
  const zeroCoords: Record<string, number> = {};
  for (const j of doc.joints) {
    for (const c of j.coordinates) {
      zeroCoords[c.name] = c.name === "pelvis_ty" ? c.defaultValue || 0.95 : 0;
    }
  }
  const transforms = computeOpenSimForwardKinematics(doc, zeroCoords);
  const meshFileMap = extractMeshFilesByBody(text);
  const useRealGlbs = opts?.useRealAnatomyGlbs ?? true;

  const components: OpenSimCadComponent[] = [];
  const rad = Math.PI / 180;

  for (const body of doc.bodies) {
    const tf = transforms.get(body.name) ?? {
      position: [0, 0, 0] as Vec3,
      rotation: [1, 0, 0, 0, 1, 0, 0, 0, 1] as Mat3,
    };
    const pos = osimToThree(tf.position);
    const rotDeg = osimRotToThreeEulerDeg(tf.rotation);
    const rotRad: Vec3 = [rotDeg[0] * rad, rotDeg[1] * rad, rotDeg[2] * rad];
    const atlasUri = resolveAtlasUri(body.name, meshFileMap, opts?.atlasBaseUrl, useRealGlbs);

    components.push({
      name: body.name,
      shapeType: "mesh",
      cad: {
        uri: atlasUri ?? `urdf://opensim/${body.name}`,
        position: pos,
        rotation: rotRad,
      },
      ...(atlasUri
        ? {}
        : {
            proceduralMesh: {
              ...buildBodyMesh(body.name),
              color: [0.91, 0.87, 0.79, 1.0],
              metallic: 0.04,
              roughness: 0.56,
            },
          }),
      dynamicBindings: makeBodyBindings(body.name),
    });

    if (body.name === "torso") {
      components.push(...buildThoracicAndAbdominalOrgans(pos, rotDeg, meshFileMap, !atlasUri, opts?.atlasBaseUrl));
    }
  }

  components.push(...buildMuscleStraps(doc, transforms));
  return components;
}

/**
 * Generates coupled normative walking kinematics + cardiopulmonary pulsation trajectories
 * aligned with `dynamicBindings` emitted by `buildOpenSimCadComponents`.
 */
export function simulateOpenSimWalkingGait(
  text: string,
  opts?: {
    readonly startTime?: number | undefined;
    readonly stopTime?: number | undefined;
    readonly interval?: number | undefined;
    readonly uri?: string | undefined;
  },
): {
  readonly t: number[];
  readonly y: number[][];
  readonly states: string[];
  readonly metadata: { readonly solver: string; readonly modelName: string };
} {
  const doc: OpenSimDocument = parseOpenSim(text, opts?.uri ?? "file:///model.osim");
  const startTime = Math.max(0, opts?.startTime ?? 0);
  const stopTime = Math.max(startTime + 0.5, opts?.stopTime ?? 4.0);
  const durationSec = stopTime - startTime;
  const dtSec = Math.max(0.01, Math.min(0.05, opts?.interval ?? 0.03));

  const mot = generateNormativeGaitMot({
    speedMps: 1.35,
    cadenceStepsPerMin: 112,
    durationSec,
    dtSec,
    inDegrees: false,
  });

  const bodyNames = doc.bodies.map((b) => canonicalBodyFrame(b.name));
  const coordHeaders = mot.columnHeaders.filter((h) => h !== "pelvis_tx");

  const states: string[] = [];
  for (const bodyName of bodyNames) {
    states.push(
      `${bodyName}.pos_x`,
      `${bodyName}.pos_y`,
      `${bodyName}.pos_z`,
      `${bodyName}.rot_x_deg`,
      `${bodyName}.rot_y_deg`,
      `${bodyName}.rot_z_deg`,
    );
  }
  states.push("Heart_FMA7088.scale", "Lung_FMA7195.scale", ...coordHeaders);

  const t: number[] = [];
  const y: number[][] = [];

  // Treadmill-centered stride: keep forward translation within a compact oscillation around 0
  for (let i = 0; i < mot.time.length; i++) {
    const ti = startTime + (mot.time[i] ?? 0);
    t.push(ti);

    const qStep: Record<string, number> = {};
    for (const h of mot.columnHeaders) {
      qStep[h] = h === "pelvis_tx" ? Math.sin(ti * Math.PI * 1.8) * 0.04 : (mot.columns[h]?.[i] ?? 0);
    }

    const fk = computeOpenSimForwardKinematics(doc, qStep);
    const row: number[] = [];
    for (const bodyName of bodyNames) {
      const tf = fk.get(bodyName) ?? {
        position: [0, 0, 0] as Vec3,
        rotation: [1, 0, 0, 0, 1, 0, 0, 0, 1] as Mat3,
      };
      const pos = osimToThree(tf.position);
      const rotDeg = osimRotToThreeEulerDeg(tf.rotation);
      row.push(pos[0], pos[1], pos[2], rotDeg[0], rotDeg[1], rotDeg[2]);
    }

    // Exercise-coupled heart pulsation (~105 bpm -> 1.75 Hz) and breathing (~22 bpm -> 0.367 Hz)
    const heartPhi = (ti * 1.75) % 1;
    const systole = heartPhi < 0.35 ? Math.sin((Math.PI * heartPhi) / 0.35) ** 2 : 0;
    const heartScale = 1.03 - 0.14 * systole;
    const lungScale = 1.0 + 0.055 * Math.sin(2 * Math.PI * 0.367 * ti);
    row.push(heartScale, lungScale);

    for (const h of coordHeaders) {
      row.push(qStep[h] ?? 0);
    }

    y.push(row);
  }

  return {
    t,
    y,
    states,
    metadata: {
      solver: "OpenSimNormativeGait+CardioRespiratoryCoupler",
      modelName: doc.modelName || "OpenSimModel",
    },
  };
}
