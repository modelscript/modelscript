// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Procedural 3D Power-Grid Primitives & Voltage-Contour Terrain Meshes
 * for `@modelscript/psse`.
 */

export interface Psse3dProceduralMesh {
  vertices: number[];
  indices: number[];
  normals: number[];
  vertexColors?: number[];
  color: [number, number, number, number];
  metallic: number;
  roughness: number;
}

export interface RawMeshGeometry {
  vertices: number[];
  normals: number[];
  indices: number[];
  vertexColors?: number[];
}

export type Psse3dGenKind = "sync" | "wind" | "solar" | "hydro" | "condenser";

export interface PsseTerrainBusPoint {
  x: number;
  z: number;
  vm: number;
}

export interface PsseTerrainGeoContext {
  minLon: number;
  maxLon: number;
  minLat: number;
  maxLat: number;
  projectLonLat: (lon: number, lat: number) => { x: number; z: number };
}

// Simplified Syria national border polygon & Euphrates River trace ([lon, lat])
const SYRIA_BORDER_RING: ReadonlyArray<readonly [number, number]> = [
  [35.92, 35.92],
  [36.15, 36.18],
  [36.38, 36.32],
  [36.55, 36.68],
  [36.78, 36.82],
  [37.2, 36.65],
  [38.05, 36.69],
  [38.98, 36.7],
  [39.85, 36.88],
  [40.68, 37.08],
  [41.48, 37.16],
  [42.36, 37.06],
  [42.14, 36.68],
  [41.8, 36.26],
  [41.26, 35.72],
  [41.18, 35.14],
  [41.02, 34.42],
  [40.98, 34.02],
  [40.32, 33.68],
  [39.5, 33.24],
  [38.79, 33.36],
  [37.82, 32.92],
  [37.12, 32.56],
  [36.62, 32.34],
  [36.15, 32.68],
  [35.72, 32.74],
  [35.84, 33.18],
  [35.95, 33.54],
  [36.1, 33.92],
  [36.55, 34.25],
  [36.42, 34.62],
  [35.96, 34.65],
  [35.87, 34.92],
  [35.9, 35.24],
  [35.78, 35.56],
  [35.88, 35.82],
  [35.92, 35.92],
];

const EUPHRATES_RIVER_PATH: ReadonlyArray<readonly [number, number]> = [
  [38.02, 36.81],
  [38.12, 36.45],
  [38.55, 36.02],
  [39.02, 35.94],
  [39.65, 35.74],
  [40.14, 35.34],
  [40.48, 35.01],
  [40.94, 34.45],
];

function appendQuad(
  vertices: number[],
  normals: number[],
  indices: number[],
  p0: [number, number, number],
  p1: [number, number, number],
  p2: [number, number, number],
  p3: [number, number, number],
  n: [number, number, number],
): void {
  const base = vertices.length / 3;
  vertices.push(...p0, ...p1, ...p2, ...p3);
  normals.push(...n, ...n, ...n, ...n);
  indices.push(base, base + 1, base + 2, base, base + 2, base + 3);
}

export function buildRawBox(cx: number, cy: number, cz: number, sx: number, sy: number, sz: number): RawMeshGeometry {
  const hx = sx / 2;
  const hy = sy / 2;
  const hz = sz / 2;
  const x0 = cx - hx;
  const x1 = cx + hx;
  const y0 = cy - hy;
  const y1 = cy + hy;
  const z0 = cz - hz;
  const z1 = cz + hz;

  const vertices: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  appendQuad(vertices, normals, indices, [x0, y1, z1], [x1, y1, z1], [x1, y1, z0], [x0, y1, z0], [0, 1, 0]);
  appendQuad(vertices, normals, indices, [x0, y0, z0], [x1, y0, z0], [x1, y0, z1], [x0, y0, z1], [0, -1, 0]);
  appendQuad(vertices, normals, indices, [x0, y0, z1], [x1, y0, z1], [x1, y1, z1], [x0, y1, z1], [0, 0, 1]);
  appendQuad(vertices, normals, indices, [x1, y0, z0], [x0, y0, z0], [x0, y1, z0], [x1, y1, z0], [0, 0, -1]);
  appendQuad(vertices, normals, indices, [x1, y0, z1], [x1, y0, z0], [x1, y1, z0], [x1, y1, z1], [1, 0, 0]);
  appendQuad(vertices, normals, indices, [x0, y0, z0], [x0, y0, z1], [x0, y1, z1], [x0, y1, z0], [-1, 0, 0]);

  return { vertices, normals, indices };
}

export function buildRawCylinder(
  cx: number,
  cy: number,
  cz: number,
  rBottom: number,
  rTop: number,
  height: number,
  segments = 14,
): RawMeshGeometry {
  const vertices: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  const y0 = cy - height / 2;
  const y1 = cy + height / 2;
  const segs = Math.max(6, segments);

  // Side ring
  const sideBase = 0;
  const dr = rBottom - rTop;
  const slopeLen = Math.hypot(height, dr) || 1;
  const ny = dr / slopeLen;
  const nr = height / slopeLen;

  for (let i = 0; i <= segs; i++) {
    const theta = (i / segs) * Math.PI * 2;
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);
    vertices.push(cx + cos * rBottom, y0, cz + sin * rBottom);
    normals.push(cos * nr, ny, sin * nr);
    vertices.push(cx + cos * rTop, y1, cz + sin * rTop);
    normals.push(cos * nr, ny, sin * nr);
  }
  for (let i = 0; i < segs; i++) {
    const a = sideBase + i * 2;
    const b = a + 1;
    const c = a + 2;
    const d = a + 3;
    indices.push(a, b, d, a, d, c);
  }

  // Top cap
  if (rTop > 1e-4) {
    const topCenter = vertices.length / 3;
    vertices.push(cx, y1, cz);
    normals.push(0, 1, 0);
    for (let i = 0; i <= segs; i++) {
      const theta = (i / segs) * Math.PI * 2;
      vertices.push(cx + Math.cos(theta) * rTop, y1, cz + Math.sin(theta) * rTop);
      normals.push(0, 1, 0);
    }
    for (let i = 0; i < segs; i++) {
      indices.push(topCenter, topCenter + 1 + i + 1, topCenter + 1 + i);
    }
  }

  // Bottom cap
  if (rBottom > 1e-4) {
    const botCenter = vertices.length / 3;
    vertices.push(cx, y0, cz);
    normals.push(0, -1, 0);
    for (let i = 0; i <= segs; i++) {
      const theta = (i / segs) * Math.PI * 2;
      vertices.push(cx + Math.cos(theta) * rBottom, y0, cz + Math.sin(theta) * rBottom);
      normals.push(0, -1, 0);
    }
    for (let i = 0; i < segs; i++) {
      indices.push(botCenter, botCenter + 1 + i, botCenter + 1 + i + 1);
    }
  }

  return { vertices, normals, indices };
}

export function buildRawPyramid(
  cx: number,
  cy: number,
  cz: number,
  baseHalf: number,
  height: number,
  inverted = false,
): RawMeshGeometry {
  const vertices: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  const yBase = inverted ? cy + height / 2 : cy - height / 2;
  const yApex = inverted ? cy - height / 2 : cy + height / 2;
  const corners: [number, number, number][] = [
    [cx - baseHalf, yBase, cz - baseHalf],
    [cx + baseHalf, yBase, cz - baseHalf],
    [cx + baseHalf, yBase, cz + baseHalf],
    [cx - baseHalf, yBase, cz + baseHalf],
  ];
  const apex: [number, number, number] = [cx, yApex, cz];

  for (let i = 0; i < 4; i++) {
    const p1 = corners[i]!;
    const p2 = corners[(i + 1) % 4]!;
    const a = inverted ? p2 : p1;
    const b = inverted ? p1 : p2;
    const ux = b[0] - a[0];
    const uy = b[1] - a[1];
    const uz = b[2] - a[2];
    const vx = apex[0] - a[0];
    const vy = apex[1] - a[1];
    const vz = apex[2] - a[2];
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const nl = Math.hypot(nx, ny, nz) || 1;
    nx /= nl;
    ny /= nl;
    nz /= nl;
    const base = vertices.length / 3;
    vertices.push(...a, ...b, ...apex);
    normals.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
    indices.push(base, base + 1, base + 2);
  }

  const baseIdx = vertices.length / 3;
  const capN: [number, number, number] = [0, inverted ? 1 : -1, 0];
  if (inverted) {
    appendQuad(vertices, normals, indices, corners[3]!, corners[2]!, corners[1]!, corners[0]!, capN);
  } else {
    appendQuad(vertices, normals, indices, corners[0]!, corners[1]!, corners[2]!, corners[3]!, capN);
  }
  void baseIdx;

  return { vertices, normals, indices };
}

/**
 * Watertight 4-sided structural strut/beam connecting 3D points `a` and `b`.
 */
export function buildRawBeam(
  a: [number, number, number],
  b: [number, number, number],
  halfWidth: number,
): RawMeshGeometry {
  const dx = b[0] - a[0];
  const dy = b[1] - a[1];
  const dz = b[2] - a[2];
  const len = Math.hypot(dx, dy, dz);
  if (len < 1e-6) return { vertices: [], normals: [], indices: [] };

  const tx = dx / len;
  const ty = dy / len;
  const tz = dz / len;

  const refX = Math.abs(ty) > 0.9 ? 1 : 0;
  const refY = Math.abs(ty) > 0.9 ? 0 : 1;
  const refZ = 0;

  let ux = ty * refZ - tz * refY;
  let uy = tz * refX - tx * refZ;
  let uz = tx * refY - ty * refX;
  const uLen = Math.hypot(ux, uy, uz) || 1;
  ux /= uLen;
  uy /= uLen;
  uz /= uLen;

  const vx = uy * tz - uz * ty;
  const vy = uz * tx - ux * tz;
  const vz = sxCross(ux, uy, tx, ty);

  const offsets: [number, number][] = [
    [-halfWidth, -halfWidth],
    [halfWidth, -halfWidth],
    [halfWidth, halfWidth],
    [-halfWidth, halfWidth],
  ];

  const ringA: [number, number, number][] = offsets.map(([su, sv]) => [
    a[0] + ux * su + vx * sv,
    a[1] + uy * su + vy * sv,
    a[2] + uz * su + vz * sv,
  ]);
  const ringB: [number, number, number][] = offsets.map(([su, sv]) => [
    b[0] + ux * su + vx * sv,
    b[1] + uy * su + vy * sv,
    b[2] + uz * su + vz * sv,
  ]);

  const vertices: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  const sideNorms: [number, number, number][] = [
    [-vx, -vy, -vz],
    [ux, uy, uz],
    [vx, vy, vz],
    [-ux, -uy, -uz],
  ];

  for (let i = 0; i < 4; i++) {
    const next = (i + 1) % 4;
    appendQuad(vertices, normals, indices, ringA[i]!, ringA[next]!, ringB[next]!, ringB[i]!, sideNorms[i]!);
  }
  appendQuad(vertices, normals, indices, ringA[3]!, ringA[2]!, ringA[1]!, ringA[0]!, [-tx, -ty, -tz]);
  appendQuad(vertices, normals, indices, ringB[0]!, ringB[1]!, ringB[2]!, ringB[3]!, [tx, ty, tz]);

  return { vertices, normals, indices };
}

function sxCross(ux: number, uy: number, tx: number, ty: number): number {
  return ux * ty - uy * tx;
}

export function mergeMeshes(
  parts: readonly RawMeshGeometry[],
  color: [number, number, number, number],
  metallic = 0.35,
  roughness = 0.35,
): Psse3dProceduralMesh {
  const vertices: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];
  let hasVc = false;
  for (const p of parts) {
    if (p.vertexColors && p.vertexColors.length === p.vertices.length) {
      hasVc = true;
      break;
    }
  }
  const vertexColors: number[] | undefined = hasVc ? [] : undefined;

  for (const part of parts) {
    const offset = vertices.length / 3;
    vertices.push(...part.vertices);
    normals.push(...part.normals);
    for (const idx of part.indices) {
      indices.push(idx + offset);
    }
    if (vertexColors) {
      if (part.vertexColors && part.vertexColors.length === part.vertices.length) {
        vertexColors.push(...part.vertexColors);
      } else {
        for (let i = 0; i < part.vertices.length; i += 3) {
          vertexColors.push(color[0], color[1], color[2]);
        }
      }
    }
  }

  return {
    vertices,
    normals,
    indices,
    ...(vertexColors ? { vertexColors } : {}),
    color,
    metallic,
    roughness,
  };
}

function colorizeRawPart(part: RawMeshGeometry, rgb: [number, number, number]): RawMeshGeometry {
  const vertexColors: number[] = [];
  for (let i = 0; i < part.vertices.length; i += 3) {
    vertexColors.push(rgb[0], rgb[1], rgb[2]);
  }
  return { ...part, vertexColors };
}

/**
 * Realistic steel H-frame substation switchyard pad, gantry portal, busbar rail, and 3-phase SF6 circuit breaker.
 */
export function buildRingPadMesh(
  cx: number,
  y: number,
  cz: number,
  radius: number,
  color: [number, number, number, number],
): Psse3dProceduralMesh {
  const s = Math.max(0.22, radius);
  const padW = s * 2.15;
  const padD = s * 1.6;
  const concreteRgb: [number, number, number] = [0.3, 0.35, 0.42];
  const curbRgb: [number, number, number] = [0.22, 0.26, 0.32];
  const steelRgb: [number, number, number] = [0.62, 0.67, 0.74];
  const porcelainRgb: [number, number, number] = [0.84, 0.87, 0.91];
  const insurerRedRgb: [number, number, number] = [0.76, 0.2, 0.22];
  const kvRgb: [number, number, number] = [color[0], color[1], color[2]];

  const parts: RawMeshGeometry[] = [
    colorizeRawPart(buildRawBox(cx, y + 0.02, cz, padW + 0.06, 0.04, padD + 0.06), curbRgb),
    colorizeRawPart(buildRawBox(cx, y + 0.042, cz, padW, 0.03, padD), concreteRgb),
    colorizeRawPart(buildRawBox(cx, y + 0.06, cz + padD * 0.45, padW * 0.94, 0.018, 0.055 * s), kvRgb),
  ];

  // H-frame portal gantry on back half of concrete yard
  const gantryZ = cz - padD * 0.2;
  const colOffX = padW * 0.32;
  const colH = s * 0.92;
  const beamY = y + 0.05 + colH;
  const colW = Math.max(0.032, s * 0.09);

  parts.push(
    colorizeRawPart(buildRawBox(cx - colOffX, y + 0.05 + colH / 2, gantryZ, colW, colH, colW), steelRgb),
    colorizeRawPart(buildRawBox(cx + colOffX, y + 0.05 + colH / 2, gantryZ, colW, colH, colW), steelRgb),
    colorizeRawPart(buildRawBox(cx, beamY, gantryZ, colOffX * 2 + colW * 1.4, colW * 0.9, colW * 0.9), steelRgb),
  );

  // 3 post insulators + elevated tubular kV busbar rail
  const insH = s * 0.24;
  for (const ix of [-colOffX * 0.58, 0, colOffX * 0.58]) {
    parts.push(
      colorizeRawPart(
        buildRawCylinder(cx + ix, beamY + colW * 0.45 + insH / 2, gantryZ, colW * 0.55, colW * 0.4, insH, 8),
        insurerRedRgb,
      ),
    );
  }
  const railY = beamY + colW * 0.45 + insH + 0.02;
  parts.push(
    colorizeRawPart(
      buildRawBox(cx, railY, gantryZ, padW * 0.78, Math.max(0.025, s * 0.07), Math.max(0.025, s * 0.07)),
      kvRgb,
    ),
  );

  // 3-phase SF6 live-tank circuit breaker bay on front half
  const brkZ = cz + padD * 0.18;
  const brkSupportH = s * 0.32;
  const brkSpread = padW * 0.26;
  parts.push(
    colorizeRawPart(
      buildRawBox(cx, y + 0.05 + brkSupportH / 2, brkZ, brkSpread * 2.2, colW * 0.7, colW * 0.7),
      steelRgb,
    ),
    colorizeRawPart(
      buildRawBox(cx - brkSpread * 0.9, y + 0.05 + brkSupportH / 2, brkZ, colW * 0.7, brkSupportH, colW * 0.7),
      steelRgb,
    ),
    colorizeRawPart(
      buildRawBox(cx + brkSpread * 0.9, y + 0.05 + brkSupportH / 2, brkZ, colW * 0.7, brkSupportH, colW * 0.7),
      steelRgb,
    ),
    colorizeRawPart(
      buildRawBox(cx - colOffX * 0.85, y + 0.05 + s * 0.16, brkZ + s * 0.06, s * 0.18, s * 0.24, s * 0.14),
      [0.22, 0.5, 0.4],
    ),
  );
  const headBaseY = y + 0.05 + brkSupportH;
  for (const bx of [-brkSpread, 0, brkSpread]) {
    parts.push(
      colorizeRawPart(
        buildRawCylinder(cx + bx, headBaseY + s * 0.16, brkZ, colW * 0.5, colW * 0.42, s * 0.32, 8),
        porcelainRgb,
      ),
      colorizeRawPart(
        buildRawBeam(
          [cx + bx, headBaseY + s * 0.28, brkZ],
          [cx + bx, headBaseY + s * 0.42, brkZ - s * 0.11],
          colW * 0.35,
        ),
        porcelainRgb,
      ),
      colorizeRawPart(
        buildRawBeam(
          [cx + bx, headBaseY + s * 0.28, brkZ],
          [cx + bx, headBaseY + s * 0.42, brkZ + s * 0.11],
          colW * 0.35,
        ),
        porcelainRgb,
      ),
    );
  }

  return mergeMeshes(parts, color, 0.48, 0.34);
}

/**
 * Slim translucent corner voltage-profile gauge cylinder with a `1.00 pu` nominal collar.
 */
export function buildVoltageGaugeMesh(
  cx: number,
  baseY: number,
  cz: number,
  height: number,
  nominalCollarY: number,
  color: [number, number, number, number],
  scale = 1,
): Psse3dProceduralMesh {
  const s = Math.max(0.25, scale);
  const column = colorizeRawPart(buildRawCylinder(cx, baseY + height / 2, cz, 0.085 * s, 0.068 * s, height, 12), [
    color[0],
    color[1],
    color[2],
  ]);
  const collar = colorizeRawPart(
    buildRawCylinder(cx, nominalCollarY, cz, 0.13 * s, 0.13 * s, 0.036 * s, 12),
    [0.86, 0.94, 1.0],
  );
  return mergeMeshes([column, collar], color, 0.15, 0.25);
}

/**
 * Realistic tapered 4-leg galvanized steel lattice transmission tower in local origin `(0, 0, 0)`.
 * Top conductor attachment sits near `y = height`, oriented with cross-arms along local +/-X.
 */
export function buildTransmissionTowerMesh(height: number, is400kV: boolean): Psse3dProceduralMesh {
  const h = Math.max(0.8, height);
  const hs = h / 2.2;
  const bw = 0.27 * hs; // Base footing half-width
  const ww = 0.12 * hs; // Waist half-width
  const nw = 0.07 * hs; // Neck half-width
  const y0 = 0.05;
  const yWaist = h * 0.56;
  const yNeck = h * 0.94;
  const yPeak = h + 0.24 * hs;

  const legR = Math.max(0.011, 0.022 * hs);
  const braceR = legR * 0.62;
  const steelRgb: [number, number, number] = [0.64, 0.69, 0.76];
  const braceRgb: [number, number, number] = [0.54, 0.6, 0.68];
  const footingRgb: [number, number, number] = [0.38, 0.42, 0.48];
  const insRgb: [number, number, number] = is400kV ? [0.74, 0.22, 0.24] : [0.24, 0.28, 0.34];

  const parts: RawMeshGeometry[] = [];
  const corners: [number, number][] = [
    [-1, -1],
    [1, -1],
    [1, 1],
    [-1, 1],
  ];

  // 4 concrete pier footings + 4 corner steel legs up to peak
  const footH = Math.max(0.04, 0.09 * hs);
  for (const [sx, sz] of corners) {
    parts.push(
      colorizeRawPart(buildRawCylinder(sx * bw, y0 + footH / 2, sz * bw, legR * 2.1, legR * 1.9, footH, 8), footingRgb),
      colorizeRawPart(buildRawBeam([sx * bw, y0 + footH * 0.5, sz * bw], [sx * ww, yWaist, sz * ww], legR), steelRgb),
      colorizeRawPart(buildRawBeam([sx * ww, yWaist, sz * ww], [sx * nw, yNeck, sz * nw], legR * 0.92), steelRgb),
      colorizeRawPart(buildRawBeam([sx * nw, yNeck, sz * nw], [0, yPeak, 0], legR * 0.8), steelRgb),
    );
  }

  // Waist horizontal girts + X-bracing diagonals on lower & mid bays
  const lerpTier = (t: number): { y: number; hw: number } => {
    const y = y0 + footH * 0.5 + (yWaist - (y0 + footH * 0.5)) * t;
    const hw = bw + (ww - bw) * t;
    return { y, hw };
  };
  const t0 = lerpTier(0.12);
  const t1 = lerpTier(0.55);
  const t2 = { y: yWaist, hw: ww };
  const t3 = { y: yNeck, hw: nw };
  const tiers = [t0, t1, t2, t3];

  for (let ti = 0; ti < tiers.length - 1; ti++) {
    const a = tiers[ti]!;
    const b = tiers[ti + 1]!;
    for (let f = 0; f < 4; f++) {
      const [sx1, sz1] = corners[f]!;
      const [sx2, sz2] = corners[(f + 1) % 4]!;
      const pA1: [number, number, number] = [sx1 * a.hw, a.y, sz1 * a.hw];
      const pA2: [number, number, number] = [sx2 * a.hw, a.y, sz2 * a.hw];
      const pB1: [number, number, number] = [sx1 * b.hw, b.y, sz1 * b.hw];
      const pB2: [number, number, number] = [sx2 * b.hw, b.y, sz2 * b.hw];
      parts.push(
        colorizeRawPart(buildRawBeam(pA1, pA2, braceR), braceRgb),
        colorizeRawPart(buildRawBeam(pA1, pB2, braceR * 0.9), braceRgb),
        colorizeRawPart(buildRawBeam(pA2, pB1, braceR * 0.9), braceRgb),
      );
    }
  }

  // Double-sided cross-arms + hanging porcelain insulator strings
  const armConfigs = is400kV
    ? [
        { yFrac: 0.68, span: 0.44 * hs },
        { yFrac: 0.83, span: 0.5 * hs },
        { yFrac: 0.97, span: 0.4 * hs },
      ]
    : [
        { yFrac: 0.76, span: 0.42 * hs },
        { yFrac: 0.95, span: 0.36 * hs },
      ];

  for (const arm of armConfigs) {
    const ay = h * arm.yFrac;
    const tAbove = (ay - yWaist) / Math.max(0.01, yNeck - yWaist);
    const bodyHw = ww + (nw - ww) * Math.max(0, Math.min(1, tAbove));
    const insLen = 0.14 * hs;

    parts.push(
      colorizeRawPart(buildRawBeam([-arm.span, ay, 0], [arm.span, ay, 0], braceR * 1.1), steelRgb),
      colorizeRawPart(buildRawBeam([-arm.span, ay, 0], [-bodyHw, ay + 0.1 * hs, 0], braceR), braceRgb),
      colorizeRawPart(buildRawBeam([arm.span, ay, 0], [bodyHw, ay + 0.1 * hs, 0], braceR), braceRgb),
      colorizeRawPart(
        buildRawCylinder(-arm.span * 0.94, ay - insLen / 2, 0, legR * 1.15, legR * 0.95, insLen, 8),
        insRgb,
      ),
      colorizeRawPart(
        buildRawCylinder(arm.span * 0.94, ay - insLen / 2, 0, legR * 1.15, legR * 0.95, insLen, 8),
        insRgb,
      ),
    );
  }

  return mergeMeshes(parts, [0.96, 0.98, 1.0, 1.0], 0.55, 0.35);
}

/**
 * Multi-segment cylindrical catenary conductor tube with parabolic sag.
 */
export function buildCatenaryTubeMesh(
  a: [number, number, number],
  b: [number, number, number],
  sag: number,
  radius: number,
  segments = 10,
  color: [number, number, number, number],
  metallic = 0.4,
  roughness = 0.28,
): Psse3dProceduralMesh {
  const segs = Math.max(4, segments);
  const radial = 6;
  const pts: [number, number, number][] = [];
  for (let i = 0; i <= segs; i++) {
    const t = i / segs;
    const x = a[0] + (b[0] - a[0]) * t;
    const z = a[2] + (b[2] - a[2]) * t;
    const y = a[1] + (b[1] - a[1]) * t - 4 * sag * t * (1 - t);
    pts.push([x, y, z]);
  }

  const vertices: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  for (let i = 0; i <= segs; i++) {
    const prev = pts[Math.max(0, i - 1)]!;
    const next = pts[Math.min(segs, i + 1)]!;
    let tx = next[0] - prev[0];
    let ty = next[1] - prev[1];
    let tz = next[2] - prev[2];
    const tLen = Math.hypot(tx, ty, tz) || 1;
    tx /= tLen;
    ty /= tLen;
    tz /= tLen;

    // Reference up vector that avoids collinearity with tangent
    const refX = Math.abs(ty) > 0.9 ? 1 : 0;
    const refY = Math.abs(ty) > 0.9 ? 0 : 1;
    const refZ = 0;

    // s = normalize(cross(t, ref))
    let sx = ty * refZ - tz * refY;
    let sy = tz * refX - tx * refZ;
    let sz = tx * refY - ty * refX;
    const sLen = Math.hypot(sx, sy, sz) || 1;
    sx /= sLen;
    sy /= sLen;
    sz /= sLen;

    // n = cross(s, t)
    const nx = sy * tz - sz * ty;
    const ny = sz * tx - sx * tz;
    const nz = sx * ty - sy * tx;

    const p = pts[i]!;
    for (let j = 0; j <= radial; j++) {
      const phi = (j / radial) * Math.PI * 2;
      const c = Math.cos(phi);
      const s = Math.sin(phi);
      const rnx = sx * c + nx * s;
      const rny = sy * c + ny * s;
      const rnz = sz * c + nz * s;
      vertices.push(p[0] + rnx * radius, p[1] + rny * radius, p[2] + rnz * radius);
      normals.push(rnx, rny, rnz);
    }
  }

  const stride = radial + 1;
  for (let i = 0; i < segs; i++) {
    for (let j = 0; j < radial; j++) {
      const i0 = i * stride + j;
      const i1 = i0 + 1;
      const i2 = (i + 1) * stride + j;
      const i3 = i2 + 1;
      indices.push(i0, i2, i3, i0, i3, i1);
    }
  }

  return { vertices, normals, indices, color, metallic, roughness };
}

/**
 * Classifies generator plant kind for 3D silhouette differentiation.
 */
export function classifyPsse3dGenKind(
  busName: string | undefined,
  genId: string | undefined,
  pg: number,
): Psse3dGenKind {
  const tag = `${busName ?? ""} ${genId ?? ""}`.toUpperCase();
  if (tag.includes("WIND") || tag.includes("WTG") || (genId ?? "").trim().toUpperCase().startsWith("W")) return "wind";
  if (tag.includes("SOLAR") || tag.includes("PV") || tag.includes("GFM")) return "solar";
  if (tag.includes("TABQA") || tag.includes("THAWRA") || tag.includes("TISHREEN") || tag.includes("HYDRO"))
    return "hydro";
  if (Math.abs(pg) < 0.5 || tag.includes("SC") || tag.includes("COND")) return "condenser";
  return "sync";
}

/**
 * Realistic multi-part 3D power-plant models (thermal turbine hall + twin cooling towers,
 * hydro dam + spillway, 3-blade wind turbine, dual-rack solar PV array, or synchronous condenser).
 */
export function buildGeneratorSilhouetteMesh(
  kind: Psse3dGenKind,
  x: number,
  z: number,
  pgMw: number,
  scale = 1,
): Psse3dProceduralMesh {
  const s = Math.max(0.28, scale);
  const mwBoost = Math.max(0.85, Math.min(1.45, 0.85 + Math.abs(pgMw) / 420));
  const yBase = 0.08;
  const padRgb: [number, number, number] = [0.3, 0.35, 0.42];
  const steelRgb: [number, number, number] = [0.64, 0.7, 0.77];

  if (kind === "wind") {
    const mastH = Math.max(0.65, 1.35 * s * mwBoost);
    const pad = colorizeRawPart(buildRawCylinder(x, yBase + 0.025, z, 0.2 * s, 0.17 * s, 0.05, 10), padRgb);
    const mast = colorizeRawPart(
      buildRawCylinder(x, yBase + 0.05 + mastH / 2, z, 0.075 * s, 0.04 * s, mastH, 10),
      [0.88, 0.94, 0.98],
    );
    const hubY = yBase + 0.05 + mastH;
    const hub = colorizeRawPart(buildRawCylinder(x, hubY, z, 0.085 * s, 0.085 * s, 0.16 * s, 10), [0.32, 0.82, 0.96]);
    const bLen = 0.48 * s * mwBoost;
    const blade1 = colorizeRawPart(
      buildRawBeam([x, hubY, z + 0.06 * s], [x, hubY + bLen, z + 0.06 * s], 0.022 * s),
      [0.95, 0.98, 1.0],
    );
    const blade2 = colorizeRawPart(
      buildRawBeam([x, hubY, z + 0.06 * s], [x - bLen * 0.86, hubY - bLen * 0.5, z + 0.06 * s], 0.022 * s),
      [0.95, 0.98, 1.0],
    );
    const blade3 = colorizeRawPart(
      buildRawBeam([x, hubY, z + 0.06 * s], [x + bLen * 0.86, hubY - bLen * 0.5, z + 0.06 * s], 0.022 * s),
      [0.95, 0.98, 1.0],
    );
    return mergeMeshes([pad, mast, hub, blade1, blade2, blade3], [0.92, 0.97, 1.0, 1], 0.38, 0.26);
  }

  if (kind === "solar") {
    const pad = colorizeRawPart(buildRawBox(x, yBase + 0.02, z, 0.88 * s, 0.04, 0.72 * s), padRgb);
    const parts: RawMeshGeometry[] = [pad];
    for (const rz of [-0.18 * s, 0.16 * s]) {
      parts.push(
        colorizeRawPart(buildRawBox(x, yBase + 0.12 * s, z + rz, 0.72 * s, 0.12 * s, 0.06 * s), steelRgb),
        colorizeRawPart(
          buildRawBeam([x - 0.34 * s, yBase + 0.18 * s, z + rz], [x + 0.34 * s, yBase + 0.24 * s, z + rz], 0.04 * s),
          [0.14, 0.56, 0.88],
        ),
        colorizeRawPart(buildRawBox(x, yBase + 0.2 * s, z + rz, 0.74 * s, 0.04 * s, 0.26 * s), [0.12, 0.42, 0.78]),
      );
    }
    const inverter = colorizeRawPart(
      buildRawBox(x + 0.3 * s, yBase + 0.12 * s, z + 0.26 * s, 0.16 * s, 0.16 * s, 0.12 * s),
      [0.85, 0.62, 0.22],
    );
    parts.push(inverter);
    return mergeMeshes(parts, [0.9, 0.95, 1.0, 1], 0.45, 0.24);
  }

  if (kind === "hydro") {
    const damH = Math.max(0.45, 0.72 * s * mwBoost);
    const apron = colorizeRawPart(
      buildRawBox(x, yBase + 0.02, z + 0.12 * s, 0.92 * s, 0.04, 0.68 * s),
      [0.1, 0.52, 0.82],
    );
    const dam = colorizeRawPart(
      buildRawBox(x, yBase + 0.04 + damH / 2, z - 0.12 * s, 0.88 * s, damH, 0.28 * s),
      [0.68, 0.73, 0.78],
    );
    const powerhouse = colorizeRawPart(
      buildRawBox(x, yBase + 0.04 + damH * 0.28, z + 0.14 * s, 0.54 * s, damH * 0.42, 0.26 * s),
      [0.22, 0.74, 0.94],
    );
    const penstock1 = colorizeRawPart(
      buildRawBeam(
        [x - 0.14 * s, yBase + damH * 0.8, z - 0.02 * s],
        [x - 0.14 * s, yBase + 0.12 * s, z + 0.1 * s],
        0.045 * s,
      ),
      steelRgb,
    );
    const penstock2 = colorizeRawPart(
      buildRawBeam(
        [x + 0.14 * s, yBase + damH * 0.8, z - 0.02 * s],
        [x + 0.14 * s, yBase + 0.12 * s, z + 0.1 * s],
        0.045 * s,
      ),
      steelRgb,
    );
    return mergeMeshes([apron, dam, powerhouse, penstock1, penstock2], [0.85, 0.95, 1.0, 1], 0.34, 0.36);
  }

  if (kind === "condenser") {
    const pad = colorizeRawPart(buildRawBox(x, yBase + 0.02, z, 0.72 * s, 0.04, 0.52 * s), padRgb);
    const housing = colorizeRawPart(
      buildRawBox(x, yBase + 0.18 * s, z, 0.54 * s, 0.24 * s, 0.28 * s),
      [0.58, 0.52, 0.88],
    );
    const exciter = colorizeRawPart(
      buildRawCylinder(x + 0.24 * s, yBase + 0.18 * s, z, 0.11 * s, 0.11 * s, 0.18 * s, 10),
      [0.76, 0.8, 0.86],
    );
    return mergeMeshes([pad, housing, exciter], [0.88, 0.86, 1.0, 1], 0.45, 0.3);
  }

  // Default thermal/gas/steam power plant: concrete foundation, turbine hall, twin cooling towers & striped stack
  const hallH = Math.max(0.24, 0.42 * s * mwBoost);
  const coolH = Math.max(0.42, 0.72 * s * mwBoost);
  const stackH = Math.max(0.62, 1.05 * s * mwBoost);
  const coolRgb: [number, number, number] = [0.76, 0.8, 0.85];
  const coolRimRgb: [number, number, number] = [0.22, 0.25, 0.3];

  const pad = colorizeRawPart(buildRawBox(x, yBase + 0.02, z, 0.96 * s, 0.04, 0.72 * s), padRgb);
  const hall = colorizeRawPart(
    buildRawBox(x - 0.12 * s, yBase + 0.04 + hallH / 2, z + 0.1 * s, 0.56 * s, hallH, 0.34 * s),
    [0.6, 0.66, 0.74],
  );
  const roof = colorizeRawPart(
    buildRawBox(x - 0.12 * s, yBase + 0.05 + hallH, z + 0.1 * s, 0.58 * s, 0.03 * s, 0.36 * s),
    [0.88, 0.62, 0.22],
  );

  const ct1 = colorizeRawPart(
    buildRawCylinder(x - 0.2 * s, yBase + 0.04 + coolH / 2, z - 0.16 * s, 0.14 * s, 0.1 * s, coolH, 12),
    coolRgb,
  );
  const ct1Rim = colorizeRawPart(
    buildRawCylinder(x - 0.2 * s, yBase + 0.04 + coolH + 0.02 * s, z - 0.16 * s, 0.105 * s, 0.105 * s, 0.03 * s, 12),
    coolRimRgb,
  );
  const ct2 = colorizeRawPart(
    buildRawCylinder(x + 0.14 * s, yBase + 0.04 + coolH * 0.46, z - 0.16 * s, 0.14 * s, 0.1 * s, coolH * 0.92, 12),
    coolRgb,
  );
  const ct2Rim = colorizeRawPart(
    buildRawCylinder(
      x + 0.14 * s,
      yBase + 0.04 + coolH * 0.92 + 0.02 * s,
      z - 0.16 * s,
      0.105 * s,
      0.105 * s,
      0.03 * s,
      12,
    ),
    coolRimRgb,
  );

  const stackBase = colorizeRawPart(
    buildRawCylinder(x + 0.28 * s, yBase + 0.04 + stackH * 0.42, z + 0.14 * s, 0.065 * s, 0.045 * s, stackH * 0.84, 10),
    [0.85, 0.88, 0.92],
  );
  const stackTip = colorizeRawPart(
    buildRawCylinder(x + 0.28 * s, yBase + 0.04 + stackH * 0.92, z + 0.14 * s, 0.045 * s, 0.04 * s, stackH * 0.16, 10),
    [0.92, 0.28, 0.22],
  );

  return mergeMeshes(
    [pad, hall, roof, ct1, ct1Rim, ct2, ct2Rim, stackBase, stackTip],
    [0.95, 0.95, 0.95, 1],
    0.4,
    0.34,
  );
}

/**
 * Realistic concrete-bunded 3D power transformer with cooling radiator fins, overhead conservator drum,
 * marshalling cabinet, and angled kV-coded porcelain bushings aligned toward `p1` and `p2`.
 */
export function buildTransformerBlockMesh(
  p1: [number, number],
  y1: number,
  p2: [number, number],
  y2: number,
  color1: [number, number, number],
  color2: [number, number, number],
  scale = 1,
): Psse3dProceduralMesh {
  const s = Math.max(0.28, scale);
  const mx = (p1[0] + p2[0]) / 2;
  const mz = (p1[1] + p2[1]) / 2;
  const dx = p2[0] - p1[0];
  const dz = p2[1] - p1[1];
  const span = Math.hypot(dx, dz) || 1;
  const ux = dx / span;
  const uz = dz / span;
  // Orthogonal side vector in XZ
  const vx = -uz;
  const vz = ux;
  const worldPt = (lx: number, ly: number, lz: number): [number, number, number] => [
    mx + ux * lx + vx * lz,
    ly,
    mz + uz * lx + vz * lz,
  ];
  const orientedBox = (
    lx: number,
    ly: number,
    lz: number,
    lenAlong: number,
    h: number,
    widAcross: number,
  ): RawMeshGeometry => {
    const ha = lenAlong / 2;
    const hw = widAcross / 2;
    const y0 = ly - h / 2;
    const y1b = ly + h / 2;
    const c000 = worldPt(lx - ha, y0, lz - hw);
    const c100 = worldPt(lx + ha, y0, lz - hw);
    const c101 = worldPt(lx + ha, y0, lz + hw);
    const c001 = worldPt(lx - ha, y0, lz + hw);
    const c010 = worldPt(lx - ha, y1b, lz - hw);
    const c110 = worldPt(lx + ha, y1b, lz - hw);
    const c111 = worldPt(lx + ha, y1b, lz + hw);
    const c011 = worldPt(lx - ha, y1b, lz + hw);
    const verts: number[] = [];
    const norms: number[] = [];
    const idx: number[] = [];
    appendQuad(verts, norms, idx, c011, c111, c110, c010, [0, 1, 0]);
    appendQuad(verts, norms, idx, c000, c100, c101, c001, [0, -1, 0]);
    appendQuad(verts, norms, idx, c001, c101, c111, c011, [vx, 0, vz]);
    appendQuad(verts, norms, idx, c100, c000, c010, c110, [-vx, 0, -vz]);
    appendQuad(verts, norms, idx, c101, c100, c110, c111, [ux, 0, uz]);
    appendQuad(verts, norms, idx, c000, c001, c011, c010, [-ux, 0, -uz]);
    return { vertices: verts, normals: norms, indices: idx };
  };

  const yGround = 0.08;
  const bundRgb: [number, number, number] = [0.42, 0.46, 0.52];
  const gravelRgb: [number, number, number] = [0.22, 0.25, 0.3];
  const tankRgb: [number, number, number] = [0.76, 0.8, 0.85];
  const finRgb: [number, number, number] = [0.54, 0.59, 0.66];
  const porcelainRgb: [number, number, number] = [0.88, 0.9, 0.94];

  const bundLen = 0.92 * s;
  const bundWid = 0.68 * s;
  const wallT = 0.06 * s;
  const wallH = 0.1 * s;
  const tankH = Math.max(0.24, 0.38 * s);
  const tankCy = yGround + 0.04 + tankH / 2;

  const parts: RawMeshGeometry[] = [
    // Gravel basin floor & 4 containment bund walls
    colorizeRawPart(orientedBox(0, yGround + 0.02, 0, bundLen, 0.04, bundWid), gravelRgb),
    colorizeRawPart(orientedBox(0, yGround + wallH / 2, bundWid / 2 - wallT / 2, bundLen, wallH, wallT), bundRgb),
    colorizeRawPart(orientedBox(0, yGround + wallH / 2, -bundWid / 2 + wallT / 2, bundLen, wallH, wallT), bundRgb),
    colorizeRawPart(orientedBox(bundLen / 2 - wallT / 2, yGround + wallH / 2, 0, wallT, wallH, bundWid), bundRgb),
    colorizeRawPart(orientedBox(-bundLen / 2 + wallT / 2, yGround + wallH / 2, 0, wallT, wallH, bundWid), bundRgb),
    // Main ribbed transformer tank & top cover plate
    colorizeRawPart(orientedBox(0, tankCy, 0, 0.58 * s, tankH, 0.34 * s), tankRgb),
    colorizeRawPart(orientedBox(0, tankCy + tankH / 2 + 0.015 * s, 0, 0.62 * s, 0.03 * s, 0.38 * s), finRgb),
    // Front marshalling control cabinet
    colorizeRawPart(orientedBox(0, yGround + 0.18 * s, 0.21 * s, 0.2 * s, 0.24 * s, 0.08 * s), [0.64, 0.7, 0.76]),
  ];

  // 3 cooling radiator fin banks on each flank
  for (const fx of [-0.18 * s, 0, 0.18 * s]) {
    parts.push(
      colorizeRawPart(orientedBox(fx, tankCy, 0.22 * s, 0.1 * s, tankH * 0.76, 0.09 * s), finRgb),
      colorizeRawPart(orientedBox(fx, tankCy, -0.22 * s, 0.1 * s, tankH * 0.76, 0.09 * s), finRgb),
    );
  }

  // Overhead cylindrical oil conservator drum + support brackets
  const consY = tankCy + tankH / 2 + 0.18 * s;
  const consA = worldPt(-0.18 * s, consY, -0.1 * s);
  const consB = worldPt(0.18 * s, consY, -0.1 * s);
  parts.push(
    colorizeRawPart(
      buildRawBeam(worldPt(-0.12 * s, tankCy + tankH / 2, -0.1 * s), worldPt(-0.12 * s, consY, -0.1 * s), 0.02 * s),
      finRgb,
    ),
    colorizeRawPart(
      buildRawBeam(worldPt(0.12 * s, tankCy + tankH / 2, -0.1 * s), worldPt(0.12 * s, consY, -0.1 * s), 0.02 * s),
      finRgb,
    ),
    colorizeRawPart(buildRawBeam(consA, consB, 0.065 * s), tankRgb),
  );

  // HV & LV porcelain bushings leaning cleanly toward p1 and p2 + catenary jumper leads
  const roofY = tankCy + tankH / 2 + 0.02 * s;
  const b1Base = worldPt(-0.15 * s, roofY, 0.04 * s);
  const b1Top = worldPt(-0.24 * s, Math.max(roofY + 0.24 * s, y1 * 0.78), 0.06 * s);
  const b2Base = worldPt(0.15 * s, roofY, 0.04 * s);
  const b2Top = worldPt(0.24 * s, Math.max(roofY + 0.22 * s, y2 * 0.78), 0.06 * s);

  const lead1 = buildCatenaryTubeMesh([p1[0], y1, p1[1]], b1Top, 0.08 * s, Math.max(0.02, 0.03 * s), 5, [
    color1[0],
    color1[1],
    color1[2],
    1,
  ]);
  const lead2 = buildCatenaryTubeMesh([p2[0], y2, p2[1]], b2Top, 0.08 * s, Math.max(0.02, 0.03 * s), 5, [
    color2[0],
    color2[1],
    color2[2],
    1,
  ]);

  parts.push(
    colorizeRawPart(buildRawBeam(b1Base, b1Top, 0.034 * s), porcelainRgb),
    colorizeRawPart(buildRawCylinder(b1Top[0], b1Top[1], b1Top[2], 0.05 * s, 0.045 * s, 0.05 * s, 8), color1),
    colorizeRawPart(buildRawBeam(b2Base, b2Top, 0.03 * s), porcelainRgb),
    colorizeRawPart(buildRawCylinder(b2Top[0], b2Top[1], b2Top[2], 0.045 * s, 0.04 * s, 0.045 * s, 8), color2),
    colorizeRawPart({ vertices: lead1.vertices, normals: lead1.normals, indices: lead1.indices }, color1),
    colorizeRawPart({ vertices: lead2.vertices, normals: lead2.normals, indices: lead2.indices }, color2),
  );

  return mergeMeshes(parts, [0.95, 0.96, 0.98, 1], 0.46, 0.34);
}

/**
 * Realistic distribution load substation bay (pad-mounted transformer, feeder gantry, and scaled MW load bar).
 */
export function buildLoadPyramidMesh(x: number, z: number, plMw: number, scale = 1): Psse3dProceduralMesh {
  const s = Math.max(0.28, scale);
  const yBase = 0.08;
  const barH = Math.max(0.2, 0.55 * s * Math.min(1.6, 0.6 + Math.abs(plMw) / 220));
  const pad = colorizeRawPart(buildRawBox(x, yBase + 0.02, z, 0.66 * s, 0.04, 0.52 * s), [0.28, 0.33, 0.4]);
  const unit = colorizeRawPart(
    buildRawBox(x - 0.1 * s, yBase + 0.04 + 0.11 * s, z - 0.04 * s, 0.3 * s, 0.22 * s, 0.24 * s),
    [0.66, 0.72, 0.78],
  );
  const fins = colorizeRawPart(
    buildRawBox(x - 0.1 * s, yBase + 0.04 + 0.11 * s, z - 0.18 * s, 0.24 * s, 0.16 * s, 0.05 * s),
    [0.5, 0.56, 0.62],
  );
  const col1 = colorizeRawPart(
    buildRawBox(x - 0.2 * s, yBase + 0.04 + 0.18 * s, z + 0.14 * s, 0.035 * s, 0.36 * s, 0.035 * s),
    [0.6, 0.66, 0.74],
  );
  const col2 = colorizeRawPart(
    buildRawBox(x + 0.02 * s, yBase + 0.04 + 0.18 * s, z + 0.14 * s, 0.035 * s, 0.36 * s, 0.035 * s),
    [0.6, 0.66, 0.74],
  );
  const beam = colorizeRawPart(
    buildRawBox(x - 0.09 * s, yBase + 0.04 + 0.36 * s, z + 0.14 * s, 0.28 * s, 0.032 * s, 0.035 * s),
    [0.6, 0.66, 0.74],
  );
  const mwBar = colorizeRawPart(
    buildRawBox(x + 0.2 * s, yBase + 0.04 + barH / 2, z, 0.12 * s, barH, 0.12 * s),
    [0.96, 0.56, 0.22],
  );
  return mergeMeshes([pad, unit, fins, col1, col2, beam, mwBar], [0.95, 0.92, 0.9, 1], 0.38, 0.36);
}

function voltageTerrainRgb(vm: number, weight: number): [number, number, number] {
  let r = 0.06;
  let g = 0.48;
  let b = 0.38;
  if (vm < 0.92 || vm > 1.08) {
    r = 0.85;
    g = 0.16;
    b = 0.18;
  } else if (vm < 0.95 || vm > 1.05) {
    r = 0.86;
    g = 0.34;
    b = 0.12;
  } else if (vm < 0.97 || vm > 1.03) {
    r = 0.82;
    g = 0.54;
    b = 0.08;
  } else if (vm >= 0.985 && vm <= 1.015) {
    r = 0.06;
    g = 0.36;
    b = 0.56;
  }
  // Blend smoothly into deep dark-mode navy slate terrain base
  const baseR = 0.05;
  const baseG = 0.08;
  const baseB = 0.15;
  const w = Math.min(1, Math.max(0, weight * 0.92));
  return [baseR + (r - baseR) * w, baseG + (g - baseG) * w, baseB + (b - baseB) * w];
}

function pointInTriangle2d(
  px: number,
  pz: number,
  ax: number,
  az: number,
  bx: number,
  bz: number,
  cx: number,
  cz: number,
): boolean {
  const c1 = (bx - ax) * (pz - az) - (bz - az) * (px - ax);
  const c2 = (cx - bx) * (pz - bz) - (cz - bz) * (px - bx);
  const c3 = (ax - cx) * (pz - cz) - (az - cz) * (px - cx);
  return c1 >= -1e-7 && c2 >= -1e-7 && c3 >= -1e-7;
}

function earClipPolygon(pts: ReadonlyArray<{ x: number; z: number }>): {
  pts: Array<{ x: number; z: number }>;
  tris: number[];
} {
  const poly = pts.map((p) => ({ x: p.x, z: p.z }));
  if (poly.length > 2) {
    const first = poly[0]!;
    const last = poly[poly.length - 1]!;
    if (Math.hypot(first.x - last.x, first.z - last.z) < 1e-5) {
      poly.pop();
    }
  }
  if (poly.length < 3) return { pts: poly, tris: [] };

  let area2 = 0;
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i]!;
    const b = poly[(i + 1) % poly.length]!;
    area2 += a.x * b.z - b.x * a.z;
  }
  if (area2 < 0) poly.reverse();

  const rem = poly.map((_, i) => i);
  const tris: number[] = [];
  let guard = poly.length * poly.length + 10;

  while (rem.length > 3 && guard-- > 0) {
    let earFound = false;
    for (let i = 0; i < rem.length; i++) {
      const iPrev = rem[(i - 1 + rem.length) % rem.length]!;
      const iCurr = rem[i]!;
      const iNext = rem[(i + 1) % rem.length]!;
      const a = poly[iPrev]!;
      const b = poly[iCurr]!;
      const c = poly[iNext]!;
      const cross = (b.x - a.x) * (c.z - a.z) - (b.z - a.z) * (c.x - a.x);
      if (cross <= 1e-7) continue;

      let containsOther = false;
      for (let j = 0; j < rem.length; j++) {
        const idx = rem[j]!;
        if (idx === iPrev || idx === iCurr || idx === iNext) continue;
        const p = poly[idx]!;
        if (pointInTriangle2d(p.x, p.z, a.x, a.z, b.x, b.z, c.x, c.z)) {
          containsOther = true;
          break;
        }
      }
      if (!containsOther) {
        tris.push(iPrev, iCurr, iNext);
        rem.splice(i, 1);
        earFound = true;
        break;
      }
    }
    if (!earFound) break;
  }
  if (rem.length === 3) {
    tris.push(rem[0]!, rem[1]!, rem[2]!);
  }
  return { pts: poly, tris };
}

function subdivideMesh2d(
  pts: Array<{ x: number; z: number }>,
  tris: number[],
  passes: number,
): { pts: Array<{ x: number; z: number }>; tris: number[] } {
  let curPts = pts;
  let curTris = tris;
  for (let pass = 0; pass < passes; pass++) {
    const midCache = new Map<string, number>();
    const nextPts = [...curPts];
    const nextTris: number[] = [];
    const getMid = (i0: number, i1: number): number => {
      const a = Math.min(i0, i1);
      const b = Math.max(i0, i1);
      const key = `${a}:${b}`;
      const existing = midCache.get(key);
      if (existing !== undefined) return existing;
      const p0 = nextPts[a]!;
      const p1 = nextPts[b]!;
      const idx = nextPts.length;
      nextPts.push({ x: (p0.x + p1.x) * 0.5, z: (p0.z + p1.z) * 0.5 });
      midCache.set(key, idx);
      return idx;
    };
    for (let i = 0; i < curTris.length; i += 3) {
      const i0 = curTris[i]!;
      const i1 = curTris[i + 1]!;
      const i2 = curTris[i + 2]!;
      const m01 = getMid(i0, i1);
      const m12 = getMid(i1, i2);
      const m20 = getMid(i2, i0);
      nextTris.push(i0, m01, m20, i1, m12, m01, i2, m20, m12, m01, m12, m20);
    }
    curPts = nextPts;
    curTris = nextTris;
  }
  return { pts: curPts, tris: curTris };
}

function buildPolylineRibbonMesh(
  pts: ReadonlyArray<{ x: number; z: number }>,
  y: number,
  halfWidth: number,
  color: [number, number, number, number],
): Psse3dProceduralMesh {
  const vertices: number[] = [];
  const normals: number[] = [];
  const indices: number[] = [];

  for (let i = 0; i < pts.length; i++) {
    const prev = pts[Math.max(0, i - 1)]!;
    const next = pts[Math.min(pts.length - 1, i + 1)]!;
    const dx = next.x - prev.x;
    const dz = next.z - prev.z;
    const len = Math.hypot(dx, dz) || 1;
    const nx = (-dz / len) * halfWidth;
    const nz = (dx / len) * halfWidth;
    const p = pts[i]!;
    vertices.push(p.x - nx, y, p.z - nz, p.x + nx, y, p.z + nz);
    normals.push(0, 1, 0, 0, 1, 0);
  }
  for (let i = 0; i < pts.length - 1; i++) {
    const a = i * 2;
    const b = a + 1;
    const c = a + 2;
    const d = a + 3;
    indices.push(a, c, d, a, d, b);
  }

  return { vertices, normals, indices, color, metallic: 0.2, roughness: 0.35 };
}

export interface TerrainSceneParts {
  terrain: Psse3dProceduralMesh;
  border: Psse3dProceduralMesh | null;
  river: Psse3dProceduralMesh | null;
}

/**
 * Generates a subdivided vertex-colored IDW voltage-contour terrain mesh,
 * clipped to Syria's national border silhouette when geographic coordinates match.
 */
export function buildVoltageTerrainMesh(
  busPoints: readonly PsseTerrainBusPoint[],
  bounds: { minX: number; maxX: number; minZ: number; maxZ: number },
  geoContext?: PsseTerrainGeoContext | null,
): TerrainSceneParts {
  const isSyriaGeo = Boolean(
    geoContext &&
    geoContext.minLon >= 34.0 &&
    geoContext.maxLon <= 43.8 &&
    geoContext.minLat >= 31.5 &&
    geoContext.maxLat <= 38.2,
  );

  let borderRingWorld: Array<{ x: number; z: number }> | null = null;
  let xMin = bounds.minX - 3.2;
  let xMax = bounds.maxX + 3.2;
  let zMin = bounds.minZ - 3.2;
  let zMax = bounds.maxZ + 3.2;

  if (isSyriaGeo && geoContext) {
    borderRingWorld = SYRIA_BORDER_RING.map(([lon, lat]) => geoContext.projectLonLat(lon, lat));
    for (const pt of borderRingWorld) {
      if (pt.x < xMin) xMin = pt.x - 0.8;
      if (pt.x > xMax) xMax = pt.x + 0.8;
      if (pt.z < zMin) zMin = pt.z - 0.8;
      if (pt.z > zMax) zMax = pt.z + 0.8;
    }
  }

  const spanX = Math.max(4, xMax - xMin);
  const spanZ = Math.max(4, zMax - zMin);
  const sigma2 = 2 * Math.pow(Math.max(3.0, Math.min(spanX, spanZ) * 0.16), 2);

  const evalIdw = (px: number, pz: number): { vm: number; weight: number } => {
    let num = 0;
    let den = 0;
    let minD2 = Infinity;
    let exactVm: number | null = null;
    for (const b of busPoints) {
      const dx = px - b.x;
      const dz = pz - b.z;
      const d2 = dx * dx + dz * dz;
      if (d2 < minD2) minD2 = d2;
      if (d2 < 1e-5) {
        exactVm = b.vm;
        break;
      }
      const w = 1 / d2;
      num += w * b.vm;
      den += w;
    }
    const vm = exactVm !== null ? exactVm : den > 0 ? num / den : 1.0;
    const weight = Number.isFinite(minD2) ? Math.exp(-minD2 / sigma2) : 0;
    return { vm, weight };
  };

  const vertices: number[] = [];
  const normals: number[] = [];
  const vertexColors: number[] = [];
  let indices: number[] = [];

  if (borderRingWorld && borderRingWorld.length >= 3) {
    const clipped = earClipPolygon(borderRingWorld);
    if (clipped.tris.length >= 3) {
      const sub = subdivideMesh2d(clipped.pts, clipped.tris, 2);
      for (const p of sub.pts) {
        const { vm, weight } = evalIdw(p.x, p.z);
        const [cr, cg, cb] = voltageTerrainRgb(vm, weight);
        const yRelief = 0.03 + weight * 0.035;
        vertices.push(p.x, yRelief, p.z);
        normals.push(0, 1, 0);
        vertexColors.push(cr, cg, cb);
      }
      indices = sub.tris;
    }
  }

  if (indices.length === 0) {
    const cols = 36;
    const rows = 28;
    const cellW = spanX / cols;
    const cellH = spanZ / rows;
    const vCols = cols + 1;
    const vRows = rows + 1;
    for (let r = 0; r < vRows; r++) {
      const pz = zMin + r * cellH;
      for (let c = 0; c < vCols; c++) {
        const px = xMin + c * cellW;
        const { vm, weight } = evalIdw(px, pz);
        const [cr, cg, cb] = voltageTerrainRgb(vm, weight);
        const yRelief = 0.03 + weight * 0.035;
        vertices.push(px, yRelief, pz);
        normals.push(0, 1, 0);
        vertexColors.push(cr, cg, cb);
      }
    }
    for (let r = 0; r < rows; r++) {
      for (let c = 0; c < cols; c++) {
        const i0 = r * vCols + c;
        const i1 = i0 + 1;
        const i2 = (r + 1) * vCols + c;
        const i3 = i2 + 1;
        indices.push(i0, i2, i3, i0, i3, i1);
      }
    }
  }

  const terrain: Psse3dProceduralMesh = {
    vertices,
    normals,
    indices,
    vertexColors,
    color: [1, 1, 1, 1],
    metallic: 0.05,
    roughness: 0.9,
  };

  let border: Psse3dProceduralMesh | null = null;
  let river: Psse3dProceduralMesh | null = null;
  if (borderRingWorld && geoContext) {
    border = buildPolylineRibbonMesh(borderRingWorld, 0.085, 0.09, [0.32, 0.68, 0.92, 0.9]);
    const riverWorld = EUPHRATES_RIVER_PATH.map(([lon, lat]) => geoContext.projectLonLat(lon, lat));
    river = buildPolylineRibbonMesh(riverWorld, 0.08, 0.075, [0.18, 0.56, 0.95, 0.85]);
  }

  return { terrain, border, river };
}
