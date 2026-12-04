// SPDX-License-Identifier: AGPL-3.0-or-later
//
// Clean-room parametric CAD mesh generator for the XGO-Duck / Microduck bipedal robot.
// Produces smooth, watertight, outward-wound low-poly meshes (with <18° curved steps so
// CadEdgeOverlay only outlines true sharp mechanical edges) exportable to both OpenUSD
// (`def Mesh`) and Wavefront OBJ (`companionFiles` for URDF).

export type Vec3 = [number, number, number];

export interface ParametricMesh {
  points: Vec3[];
  /** Polygon vertex counts (3 or 4) */
  faceCounts: number[];
  /** Flat polygon vertex indices into `points` */
  faceIndices: number[];
}

function fmt4(n: number): string {
  const v = Math.abs(n) < 1e-7 ? 0 : n;
  return v.toFixed(4);
}

function sub3(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function cross3(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function dot3(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

class MeshBuilder {
  readonly points: Vec3[] = [];
  readonly faceCounts: number[] = [];
  readonly faceIndices: number[] = [];

  addPoint(x: number, y: number, z: number): number {
    this.points.push([x, y, z]);
    return this.points.length - 1;
  }

  addTri(i0: number, i1: number, i2: number, expectedOutward?: Vec3): void {
    const p0 = this.points[i0]!;
    const p1 = this.points[i1]!;
    const p2 = this.points[i2]!;
    const n = cross3(sub3(p1, p0), sub3(p2, p0));
    if (dot3(n, n) < 1e-16) return;
    if (expectedOutward && dot3(n, expectedOutward) < 0) {
      this.faceCounts.push(3);
      this.faceIndices.push(i0, i2, i1);
      return;
    }
    this.faceCounts.push(3);
    this.faceIndices.push(i0, i1, i2);
  }

  addQuad(i0: number, i1: number, i2: number, i3: number, expectedOutward?: Vec3): void {
    const p0 = this.points[i0]!;
    const p1 = this.points[i1]!;
    const p2 = this.points[i2]!;
    const p3 = this.points[i3]!;
    const n = cross3(sub3(p2, p0), sub3(p3, p1));
    if (dot3(n, n) < 1e-16) return;
    if (expectedOutward && dot3(n, expectedOutward) < 0) {
      this.faceCounts.push(4);
      this.faceIndices.push(i0, i3, i2, i1);
      return;
    }
    this.faceCounts.push(4);
    this.faceIndices.push(i0, i1, i2, i3);
  }

  /**
   * Lofts across an ordered array of closed rings (`rings[s][k]`).
   * Automatically orients every quad outward relative to the local ring interior centroid!
   */
  addClosedLoft(rings: Vec3[][], capStart = true, capEnd = true): void {
    if (rings.length < 2) return;
    const ringCount = rings[0]!.length;
    const ringStartIdx: number[] = [];
    const ringCenters: Vec3[] = [];

    for (const r of rings) {
      const base = this.points.length;
      ringStartIdx.push(base);
      let cx = 0;
      let cy = 0;
      let cz = 0;
      for (const p of r) {
        this.addPoint(p[0], p[1], p[2]);
        cx += p[0];
        cy += p[1];
        cz += p[2];
      }
      ringCenters.push([cx / r.length, cy / r.length, cz / r.length]);
    }

    for (let s = 0; s < rings.length - 1; s++) {
      const b0 = ringStartIdx[s]!;
      const b1 = ringStartIdx[s + 1]!;
      const c0 = ringCenters[s]!;
      const c1 = ringCenters[s + 1]!;
      const midCenter: Vec3 = [(c0[0] + c1[0]) * 0.5, (c0[1] + c1[1]) * 0.5, (c0[2] + c1[2]) * 0.5];

      for (let k = 0; k < ringCount; k++) {
        const kNext = (k + 1) % ringCount;
        const i00 = b0 + k;
        const i01 = b0 + kNext;
        const i11 = b1 + kNext;
        const i10 = b1 + k;
        const p00 = this.points[i00]!;
        const p01 = this.points[i01]!;
        const p11 = this.points[i11]!;
        const p10 = this.points[i10]!;
        const qMid: Vec3 = [
          (p00[0] + p01[0] + p11[0] + p10[0]) * 0.25,
          (p00[1] + p01[1] + p11[1] + p10[1]) * 0.25,
          (p00[2] + p01[2] + p11[2] + p10[2]) * 0.25,
        ];
        this.addQuad(i00, i01, i11, i10, sub3(qMid, midCenter));
      }
    }

    // Overall interior centroid for orienting end caps outward along sweep axis
    let allCx = 0;
    let allCy = 0;
    let allCz = 0;
    for (const c of ringCenters) {
      allCx += c[0];
      allCy += c[1];
      allCz += c[2];
    }
    const bodyCenter: Vec3 = [allCx / ringCenters.length, allCy / ringCenters.length, allCz / ringCenters.length];

    if (capStart) {
      const c0 = ringCenters[0]!;
      const outStart = sub3(c0, ringCenters[1] ?? bodyCenter);
      const centerIdx = this.addPoint(c0[0], c0[1], c0[2]);
      const b0 = ringStartIdx[0]!;
      for (let k = 0; k < ringCount; k++) {
        this.addTri(centerIdx, b0 + k, b0 + ((k + 1) % ringCount), outStart);
      }
    }

    if (capEnd) {
      const last = rings.length - 1;
      const cEnd = ringCenters[last]!;
      const outEnd = sub3(cEnd, ringCenters[last - 1] ?? bodyCenter);
      const centerIdx = this.addPoint(cEnd[0], cEnd[1], cEnd[2]);
      const bEnd = ringStartIdx[last]!;
      for (let k = 0; k < ringCount; k++) {
        this.addTri(centerIdx, bEnd + k, bEnd + ((k + 1) % ringCount), outEnd);
      }
    }
  }

  build(): ParametricMesh {
    return {
      points: this.points,
      faceCounts: this.faceCounts,
      faceIndices: this.faceIndices,
    };
  }
}

/**
 * Computes crease-aware face-varying normals (one unit normal per `faceIndices` entry),
 * averaging adjacent face normals within `creaseDeg` (30°) so curved 3D-printed shells
 * shade smoothly while sharp mechanical rims stay crisp in both OpenUSD and OBJ!
 */
function computeCreaseAwareFaceVaryingNormals(mesh: ParametricMesh, creaseDeg = 32): Vec3[] {
  const faceCorners: number[][] = [];
  const faceNormals: Vec3[] = [];
  const vertFaces = new Map<number, number[]>();

  let cursor = 0;
  for (let f = 0; f < mesh.faceCounts.length; f++) {
    const cnt = mesh.faceCounts[f]!;
    const corners: number[] = [];
    for (let k = 0; k < cnt; k++) {
      const vi = mesh.faceIndices[cursor + k]!;
      corners.push(vi);
      let list = vertFaces.get(vi);
      if (!list) {
        list = [];
        vertFaces.set(vi, list);
      }
      list.push(f);
    }
    cursor += cnt;
    faceCorners.push(corners);

    const p0 = mesh.points[corners[0]!]!;
    const p1 = mesh.points[corners[1]!]!;
    const p2 = mesh.points[corners[2]!]!;
    // For quads, use diagonal cross product so slightly non-planar quads get a stable normal
    const rawN =
      corners.length >= 4
        ? cross3(sub3(mesh.points[corners[2]!]!, p0), sub3(mesh.points[corners[3]!]!, p1))
        : cross3(sub3(p1, p0), sub3(p2, p0));
    const len = Math.hypot(rawN[0], rawN[1], rawN[2]) || 1;
    faceNormals.push([rawN[0] / len, rawN[1] / len, rawN[2] / len]);
  }

  const cosCrease = Math.cos((creaseDeg * Math.PI) / 180);
  const fvNormals: Vec3[] = [];

  for (let f = 0; f < faceCorners.length; f++) {
    const corners = faceCorners[f]!;
    const fn = faceNormals[f]!;
    for (const vi of corners) {
      const adj = vertFaces.get(vi) ?? [f];
      let nx = 0;
      let ny = 0;
      let nz = 0;
      for (const af of adj) {
        const an = faceNormals[af]!;
        if (dot3(fn, an) >= cosCrease) {
          nx += an[0];
          ny += an[1];
          nz += an[2];
        }
      }
      const nLen = Math.hypot(nx, ny, nz) || 1;
      fvNormals.push([nx / nLen, ny / nLen, nz / nLen]);
    }
  }
  return fvNormals;
}

/** Serialize a ParametricMesh to an OpenUSD `class Mesh` prototype inside `class Scope "_Prototypes"`. */
export function meshClassToUsda(mesh: ParametricMesh, className: string, indent: string): string {
  const ptsStr = mesh.points.map((p) => `(${fmt4(p[0])}, ${fmt4(p[1])}, ${fmt4(p[2])})`).join(", ");
  const fvNormals = computeCreaseAwareFaceVaryingNormals(mesh, 32);
  const normsStr = fvNormals.map((n) => `(${fmt4(n[0])}, ${fmt4(n[1])}, ${fmt4(n[2])})`).join(", ");
  return `${indent}class Mesh "${className}"
${indent}{
${indent}    float3[] points = [${ptsStr}]
${indent}    int[] faceVertexCounts = [${mesh.faceCounts.join(", ")}]
${indent}    int[] faceVertexIndices = [${mesh.faceIndices.join(", ")}]
${indent}    normal3f[] normals = [${normsStr}]
${indent}}`;
}

/** Instantiate an OpenUSD `def Mesh` inheriting geometry from a `_Prototypes` class prim. */
export function meshInstanceToUsda(
  primName: string,
  prototypePath: string,
  materialPath: string,
  indent: string,
  translate?: Vec3,
  rotateXYZDeg?: Vec3,
): string {
  const ops: string[] = [];
  const xformLines: string[] = [];
  if (translate) {
    xformLines.push(
      `${indent}    double3 xformOp:translate = (${fmt4(translate[0])}, ${fmt4(translate[1])}, ${fmt4(translate[2])})`,
    );
    ops.push('"xformOp:translate"');
  }
  if (rotateXYZDeg) {
    xformLines.push(
      `${indent}    float3 xformOp:rotateXYZ = (${fmt4(rotateXYZDeg[0])}, ${fmt4(rotateXYZDeg[1])}, ${fmt4(rotateXYZDeg[2])})`,
    );
    ops.push('"xformOp:rotateXYZ"');
  }
  if (ops.length > 0) {
    xformLines.push(`${indent}    uniform token[] xformOpOrder = [${ops.join(", ")}]`);
  }
  const xformBlock = xformLines.length > 0 ? `${xformLines.join("\n")}\n` : "";

  return `${indent}def Mesh "${primName}" (
${indent}    inherits = <${prototypePath}>
${indent})
${indent}{
${xformBlock}${indent}    rel material:binding = <${materialPath}>
${indent}}`;
}

/** Serialize a ParametricMesh to an OpenUSD `def Mesh` block with smooth face-varying normals. */
export function meshToUsda(
  mesh: ParametricMesh,
  primName: string,
  materialPath: string,
  indent: string,
  translate?: Vec3,
  rotateXYZDeg?: Vec3,
): string {
  const ptsStr = mesh.points.map((p) => `(${fmt4(p[0])}, ${fmt4(p[1])}, ${fmt4(p[2])})`).join(", ");
  const fvNormals = computeCreaseAwareFaceVaryingNormals(mesh, 32);
  const normsStr = fvNormals.map((n) => `(${fmt4(n[0])}, ${fmt4(n[1])}, ${fmt4(n[2])})`).join(", ");
  const ops: string[] = [];
  const xformLines: string[] = [];
  if (translate) {
    xformLines.push(
      `${indent}    double3 xformOp:translate = (${fmt4(translate[0])}, ${fmt4(translate[1])}, ${fmt4(translate[2])})`,
    );
    ops.push('"xformOp:translate"');
  }
  if (rotateXYZDeg) {
    xformLines.push(
      `${indent}    float3 xformOp:rotateXYZ = (${fmt4(rotateXYZDeg[0])}, ${fmt4(rotateXYZDeg[1])}, ${fmt4(rotateXYZDeg[2])})`,
    );
    ops.push('"xformOp:rotateXYZ"');
  }
  if (ops.length > 0) {
    xformLines.push(`${indent}    uniform token[] xformOpOrder = [${ops.join(", ")}]`);
  }
  const xformBlock = xformLines.length > 0 ? `\n${xformLines.join("\n")}` : "";

  return `${indent}def Mesh "${primName}"
${indent}{
${indent}    float3[] points = [${ptsStr}]
${indent}    int[] faceVertexCounts = [${mesh.faceCounts.join(", ")}]
${indent}    int[] faceVertexIndices = [${mesh.faceIndices.join(", ")}]
${indent}    normal3f[] normals = [${normsStr}]${xformBlock}
${indent}    rel material:binding = <${materialPath}>
${indent}}`;
}

/**
 * Serialize a ParametricMesh to compact Wavefront OBJ text with smooth crease-aware normals.
 */
export function meshToObj(mesh: ParametricMesh, name: string): string {
  const lines: string[] = [`# ModelScript clean-room CAD mesh: ${name}`, `o ${name}`];
  for (const p of mesh.points) {
    lines.push(`v ${fmt4(p[0])} ${fmt4(p[1])} ${fmt4(p[2])}`);
  }

  const fvNormals = computeCreaseAwareFaceVaryingNormals(mesh, 32);
  for (const n of fvNormals) {
    lines.push(`vn ${fmt4(n[0])} ${fmt4(n[1])} ${fmt4(n[2])}`);
  }

  let cursor = 0;
  for (let f = 0; f < mesh.faceCounts.length; f++) {
    const cnt = mesh.faceCounts[f]!;
    const tokens: string[] = [];
    for (let k = 0; k < cnt; k++) {
      const vi = mesh.faceIndices[cursor + k]!;
      const vnIdx = cursor + k + 1;
      tokens.push(`${vi + 1}//${vnIdx}`);
    }
    cursor += cnt;
    lines.push(`f ${tokens.join(" ")}`);
  }
  return `${lines.join("\n")}\n`;
}

// ── Helper: 2D Rounded Rectangle Loop (CCW) ──────────────────────────────────

function roundedRectLoop2D(halfX: number, halfY: number, radius: number, cornerSteps = 5): Array<[number, number]> {
  const r = Math.min(radius, halfX * 0.98, halfY * 0.98);
  const cx = halfX - r;
  const cy = halfY - r;
  const corners: Array<{ ox: number; oy: number; a0: number }> = [
    { ox: cx, oy: cy, a0: 0 },
    { ox: -cx, oy: cy, a0: Math.PI * 0.5 },
    { ox: -cx, oy: -cy, a0: Math.PI },
    { ox: cx, oy: -cy, a0: Math.PI * 1.5 },
  ];
  const out: Array<[number, number]> = [];
  for (const c of corners) {
    for (let s = 0; s <= cornerSteps; s++) {
      // Skip duplicate endpoint if radius == 0, else emit smooth arc
      if (s === cornerSteps && r < 1e-5) continue;
      const a = c.a0 + (s / cornerSteps) * (Math.PI * 0.5);
      out.push([c.ox + r * Math.cos(a), c.oy + r * Math.sin(a)]);
    }
  }
  return out;
}

/** Smooth 3D filleted round-box centered at `(ox, oy, oz)`. */
function buildFilletedBoxMesh(
  sizeX: number,
  sizeY: number,
  sizeZ: number,
  filletR: number,
  ox = 0,
  oy = 0,
  oz = 0,
): ParametricMesh {
  const mb = new MeshBuilder();
  const hx = sizeX * 0.5;
  const hy = sizeY * 0.5;
  const hz = sizeZ * 0.5;
  const rz = Math.min(filletR, hz * 0.92, hx * 0.48, hy * 0.48);
  const xyR = Math.min(filletR, hx * 0.48, hy * 0.48);

  // Z profile slices from bottom (-hz) through bottom fillet, straight wall, top fillet to (+hz)
  const zSteps = [-Math.PI * 0.5, -Math.PI * 0.25, 0];
  const slices: Array<{ z: number; inset: number }> = [];
  for (const a of zSteps) {
    slices.push({ z: -(hz - rz) + rz * Math.sin(a), inset: rz * (1 - Math.cos(a)) });
  }
  for (let i = zSteps.length - 1; i >= 0; i--) {
    const a = -zSteps[i]!;
    slices.push({ z: hz - rz + rz * Math.sin(a), inset: rz * (1 - Math.cos(a)) });
  }

  const rings: Vec3[][] = slices.map((sl) => {
    const loop = roundedRectLoop2D(
      Math.max(0.002, hx - sl.inset),
      Math.max(0.002, hy - sl.inset),
      Math.max(0.001, xyR - sl.inset * 0.6),
      3,
    );
    return loop.map(([lx, ly]) => [ox + lx, oy + ly, oz + sl.z] as Vec3);
  });

  mb.addClosedLoft(rings, true, true);
  return mb.build();
}

// ── 1. XGO-Duck Iconic Teardrop Arched White Hood (with 3D Recessed Visor Rim) ─

export function buildXgoDuckHeadHoodMesh(): ParametricMesh {
  const mb = new MeshBuilder();

  // U-arch cross-section helper (21 arch points + 3 bottom points = 24 points/ring, <10° per arch step)
  const archCount = 21;
  const makeArchRing = (x: number, halfW: number, zBase: number, zTop: number, inset = 0): Vec3[] => {
    const hw = Math.max(0.004, halfW - inset);
    const zb = zBase + inset * 0.45;
    const archH = Math.max(0.006, zTop - zb - inset);
    const wallH = archH * 0.36;
    const domeH = archH - wallH;
    const pts: Vec3[] = [];
    // Go from right bottom (-hw, zb) -> up right wall -> across smooth dome -> down left wall (+hw, zb) -> bottom mid
    for (let i = 0; i < archCount; i++) {
      const t = i / (archCount - 1); // 0 .. 1
      const ang = t * Math.PI; // 0 (right -hw) -> pi/2 (crown) -> pi (left +hw)
      const y = -hw * Math.cos(ang);
      // Blend vertical side wall near ends with elliptical dome over crown
      const sinA = Math.sin(ang);
      const z = zb + wallH * Math.pow(sinA, 0.32) + domeH * Math.pow(sinA, 0.92);
      pts.push([x, y, z]);
    }
    // Close flat underside cleanly with 3 interior base points so ring centroid stays strictly inside
    pts.push([x, hw * 0.45, zb]);
    pts.push([x, 0, zb]);
    pts.push([x, -hw * 0.45, zb]);
    return pts;
  };

  // Smooth 12-station teardrop profile from rounded rear (-0.068) to front visor lip (+0.066)
  const xStart = -0.068;
  const xLip = 0.066;
  const xFaceplate = 0.0585; // 7.5 mm recessed pocket inside the front visor rim!
  const stations = 11;
  const outerRings: Vec3[][] = [];

  for (let s = 0; s < stations; s++) {
    const u = s / (stations - 1);
    // Ease station spacing denser near rear curve and front rim
    const x = xStart + (xLip - xStart) * (0.5 - 0.5 * Math.cos(u * Math.PI));
    const t = (x - xStart) / (xLip - xStart);
    const halfW = 0.045 * (0.84 + 0.16 * Math.pow(Math.sin(Math.min(1, t * 1.35) * Math.PI * 0.5), 0.55));
    const zBase = 0.012;
    // Signature XGO-Duck convex sweeping arch: low rounded rear rising smoothly to tall front visor
    const zTop = zBase + 0.004 + 0.061 * Math.pow(Math.sin(t * Math.PI * 0.53), 0.68);
    outerRings.push(makeArchRing(x, halfW, zBase, zTop, 0));
  }

  // Continue the loft seamlessly around the 3.6 mm front visor rim and back to the recessed faceplate!
  const frontHalfW = 0.045;
  const frontZBase = 0.012;
  const frontZTop = 0.012 + 0.004 + 0.061 * Math.pow(Math.sin(0.53 * Math.PI), 0.68);
  const rimThick = 0.0046;

  // Inner lip at xLip, then recessed tunnel back to xFaceplate
  const innerLipRing = makeArchRing(xLip, frontHalfW, frontZBase, frontZTop, rimThick);
  const recessedFaceRing = makeArchRing(xFaceplate, frontHalfW, frontZBase, frontZTop, rimThick);

  // Add outer loft (capped at rear start, open at front where it meets the visor rim)
  mb.addClosedLoft(outerRings, true, false);

  const ringLen = innerLipRing.length;
  // Note: addClosedLoft(..., capStart = true, capEnd = false) appends 1 capStart centroid point after the rings
  const bOuterLip = mb.points.length - ringLen - 1; // last ring added by outerRings loft
  const bInnerLip = mb.points.length;
  for (const p of innerLipRing) mb.addPoint(p[0], p[1], p[2]);
  const bRecessed = mb.points.length;
  let fcx = 0;
  let fcy = 0;
  let fcz = 0;
  for (const p of recessedFaceRing) {
    mb.addPoint(p[0], p[1], p[2]);
    fcx += p[0];
    fcy += p[1];
    fcz += p[2];
  }
  const pocketCenter: Vec3 = [fcx / ringLen, fcy / ringLen, fcz / ringLen];

  for (let k = 0; k < ringLen; k++) {
    const kNext = (k + 1) % ringLen;
    // 1. Front bezel rim face (+X outward)
    mb.addQuad(bOuterLip + k, bOuterLip + kNext, bInnerLip + kNext, bInnerLip + k, [1, 0, 0]);
    // 2. Inner recessed visor pocket wall (faces INWARD toward pocketCenter!)
    const pA = mb.points[bInnerLip + k]!;
    const pB = mb.points[bRecessed + k]!;
    const wallMid: Vec3 = [(pA[0] + pB[0]) * 0.5, (pA[1] + pB[1]) * 0.5, (pA[2] + pB[2]) * 0.5];
    mb.addQuad(bInnerLip + k, bInnerLip + kNext, bRecessed + kNext, bRecessed + k, sub3(pocketCenter, wallMid));
  }

  // 3. Recessed flat faceplate cap (+X outward)
  const fCenterIdx = mb.addPoint(pocketCenter[0], pocketCenter[1], pocketCenter[2]);
  for (let k = 0; k < ringLen; k++) {
    mb.addTri(fCenterIdx, bRecessed + k, bRecessed + ((k + 1) % ringLen), [1, 0, 0]);
  }

  return mb.build();
}

// ── 2. Recessed Light-Gray Front Faceplate Insert ────────────────────────────

export function buildXgoDuckFaceplateMesh(): ParametricMesh {
  const mb = new MeshBuilder();
  const archCount = 21;
  const hw = 0.045 - 0.0042;
  const zb = 0.0128;
  const archH = 0.065 - 0.0042;
  const wallH = archH * 0.36;
  const domeH = archH - wallH;

  const makeRing = (x: number): Vec3[] => {
    const pts: Vec3[] = [];
    for (let i = 0; i < archCount; i++) {
      const ang = (i / (archCount - 1)) * Math.PI;
      const y = -hw * Math.cos(ang);
      const sinA = Math.sin(ang);
      const z = zb + wallH * Math.pow(sinA, 0.32) + domeH * Math.pow(sinA, 0.92);
      pts.push([x, y, z]);
    }
    pts.push([x, 0, zb]);
    return pts;
  };

  mb.addClosedLoft([makeRing(0.0575), makeRing(0.0592)], true, true);
  return mb.build();
}

// ── 3. Warm-Peach Articulated Lower Jaw / Beak Pan + Raised Side Ear-Lugs ────

export function buildXgoDuckHeadJawMesh(): ParametricMesh {
  const mb = new MeshBuilder();

  // Main filleted stadium jaw pan: x in [-0.068, +0.066], y in [-0.0452, +0.0452], z in [-0.005, +0.012]
  const slices: Array<{ z: number; inset: number }> = [
    { z: -0.005, inset: 0.0065 },
    { z: -0.0038, inset: 0.004 },
    { z: -0.0018, inset: 0.0018 },
    { z: 0.001, inset: 0.0004 },
    { z: 0.0122, inset: 0.0 },
  ];

  const cxMid = -0.001;
  const halfLen = 0.067;
  const halfW = 0.0452;

  const panRings: Vec3[][] = slices.map((sl) => {
    const loop = roundedRectLoop2D(halfLen - sl.inset, halfW - sl.inset, Math.max(0.006, 0.022 - sl.inset), 6);
    return loop.map(([lx, ly]) => [cxMid + lx, ly, sl.z] as Vec3);
  });
  mb.addClosedLoft(panRings, true, true);

  // Two signature raised angled Peach Cheek Ear-Lugs hugging left & right sides of the hood
  for (const side of [1, -1] as const) {
    const yInner = side * 0.0425;
    const yOuter = side * 0.049;
    const lugHalfW = 0.0115;
    const lugHeight = 0.031;
    const tiltRad = -0.26; // angled gracefully backward ~15° matching the official CAD
    const cosT = Math.cos(tiltRad);
    const sinT = Math.sin(tiltRad);
    const pivotX = -0.022;
    const pivotZ = 0.01;

    // 2D profile in local (u, v): bottom at v=0, straight sides up to v=lugHeight-lugHalfW, semicircular top
    const profile2D: Array<[number, number]> = [
      [-lugHalfW * 1.18, -0.002],
      [lugHalfW * 1.18, -0.002],
    ];
    const arcSteps = 12;
    for (let s = 0; s <= arcSteps; s++) {
      const a = (s / arcSteps) * Math.PI; // 0 (+u) -> pi (-u)
      const u = lugHalfW * Math.cos(a);
      const v = lugHeight - lugHalfW + lugHalfW * Math.sin(a);
      profile2D.push([u, v]);
    }

    const toWorld = (u: number, v: number, y: number): Vec3 => [
      pivotX + u * cosT - v * sinT,
      y,
      pivotZ + u * sinT + v * cosT,
    ];

    const yA = Math.min(yInner, yOuter);
    const yB = Math.max(yInner, yOuter);
    const ringA = profile2D.map(([u, v]) => toWorld(u, v, yA));
    const ringB = profile2D.map(([u, v]) => toWorld(u, v, yB));
    mb.addClosedLoft([ringA, ringB], true, true);
  }

  return mb.build();
}

// ── 4. True Hollow Annular Butter-Yellow Camera Bezel Ring ───────────────────

export function buildXgoDuckCameraBezelMesh(): ParametricMesh {
  const mb = new MeshBuilder();
  const segs = 32;
  const zCenter = 0.042;
  const rOuter = 0.0215;
  const rInner = 0.0128;
  const xBack = 0.0588;
  const xFront = 0.0715;
  const bevel = 0.0018;

  // Closed cross-section profile in (x, r) revolved around +X axis at (y=0, z=zCenter)
  const profileXR: Array<[number, number]> = [
    [xBack, rInner],
    [xBack, rOuter],
    [xFront - bevel, rOuter],
    [xFront, rOuter - bevel],
    [xFront, rInner + bevel * 0.8],
    [xFront - bevel * 0.8, rInner],
  ];

  const pCount = profileXR.length;
  const ringIndices: number[][] = [];

  for (let i = 0; i < segs; i++) {
    const theta = (i / segs) * Math.PI * 2;
    const cy = Math.cos(theta);
    const sz = Math.sin(theta);
    const ring: number[] = [];
    for (const [px, pr] of profileXR) {
      ring.push(mb.addPoint(px, pr * cy, zCenter + pr * sz));
    }
    ringIndices.push(ring);
  }

  const rMid = (rOuter + rInner) * 0.5;
  const xMid = (xBack + xFront) * 0.5;

  for (let i = 0; i < segs; i++) {
    const iNext = (i + 1) % segs;
    const r0 = ringIndices[i]!;
    const r1 = ringIndices[iNext]!;
    const thetaMid = ((i + 0.5) / segs) * Math.PI * 2;
    const tubeCenter: Vec3 = [xMid, rMid * Math.cos(thetaMid), zCenter + rMid * Math.sin(thetaMid)];

    for (let k = 0; k < pCount; k++) {
      const kNext = (k + 1) % pCount;
      const a = mb.points[r0[k]!]!;
      const b = mb.points[r0[kNext]!]!;
      const c = mb.points[r1[kNext]!]!;
      const d = mb.points[r1[k]!]!;
      const qMid: Vec3 = [
        (a[0] + b[0] + c[0] + d[0]) * 0.25,
        (a[1] + b[1] + c[1] + d[1]) * 0.25,
        (a[2] + b[2] + c[2] + d[2]) * 0.25,
      ];
      mb.addQuad(r0[k]!, r0[kNext]!, r1[kNext]!, r1[k]!, sub3(qMid, tubeCenter));
    }
  }

  return mb.build();
}

// ── 5. Smooth Rounded Pill-Shaped White Torso Backpack Shell ─────────────────

export function buildXgoDuckTorsoShellMesh(): ParametricMesh {
  // Smooth round-box sitting behind the lower neck servo (x in [-0.058, +0.016], y in [-0.048, +0.048], z in [0.110, 0.158])
  return buildFilletedBoxMesh(0.074, 0.096, 0.048, 0.011, -0.021, 0, 0.134);
}

// ── 6. Feetech 1910 / STS3215 Chamfered Serial Bus Servo Block ───────────────

export function buildXgoDuckServoMesh(): ParametricMesh {
  // Centered at origin: 30mm (X) x 24mm (Y) x 34mm (Z) with crisp 2.5mm corner chamfers
  return buildFilletedBoxMesh(0.03, 0.024, 0.034, 0.0025, 0, 0, 0);
}

// ── 7. Pelvis Anodized Olive-Gray Front Mounting Plate ───────────────────────

export function buildXgoDuckPelvisPlateMesh(): ParametricMesh {
  return buildFilletedBoxMesh(0.006, 0.032, 0.042, 0.004, 0, 0, 0);
}

// ── 8. Outer White Rounded-Trapezoid Hip/Thigh Bracket (`hip_cover`) ─────────

export function buildXgoDuckHipCoverMesh(): ParametricMesh {
  const mb = new MeshBuilder();

  // Rounded-corner trapezoid in (X, Z), extruded along Y with slight edge bevel:
  // Wide rounded top (x in [-0.020, +0.024], z = +0.015) tapering to rounded knee lobe (x = -0.008, z = -0.028)
  const cornersXZ: Array<{ cx: number; cz: number; r: number; a0: number; a1: number }> = [
    { cx: 0.016, cz: 0.008, r: 0.009, a0: -0.25, a1: Math.PI * 0.5 }, // front-top rounded corner
    { cx: -0.013, cz: 0.008, r: 0.009, a0: Math.PI * 0.5, a1: Math.PI }, // rear-top rounded corner
    { cx: -0.011, cz: -0.021, r: 0.01, a0: Math.PI, a1: Math.PI * 1.82 }, // bottom knee pivot lobe
  ];

  const buildLoop = (inset: number): Array<[number, number]> => {
    const pts: Array<[number, number]> = [];
    for (const c of cornersXZ) {
      const r = Math.max(0.002, c.r - inset);
      const steps = 7;
      for (let s = 0; s <= steps; s++) {
        const a = c.a0 + (s / steps) * (c.a1 - c.a0);
        pts.push([c.cx + r * Math.cos(a), c.cz + r * Math.sin(a)]);
      }
    }
    return pts;
  };

  const ySlices: Array<{ y: number; inset: number }> = [
    { y: -0.0055, inset: 0.0014 },
    { y: -0.0042, inset: 0.0 },
    { y: 0.0042, inset: 0.0 },
    { y: 0.0055, inset: 0.0014 },
  ];

  const rings: Vec3[][] = ySlices.map((sl) => buildLoop(sl.inset).map(([x, z]) => [x, sl.y, z] as Vec3));
  mb.addClosedLoft(rings, true, true);
  return mb.build();
}

// ── 9. Sculpted Duck Foot Sole (Butter-Yellow) & Upper Shell (Warm-Peach) ────

function duckFootPlanform2D(inset: number): Array<[number, number]> {
  // Flared duck-foot stadium: rounded heel at x=-0.018 (halfW=0.023), flared rounded toe at x=+0.032 (halfW=0.029)
  const rHeel = Math.max(0.004, 0.013 - inset);
  const rToe = Math.max(0.004, 0.015 - inset);
  const hwHeel = Math.max(0.008, 0.023 - inset);
  const hwToe = Math.max(0.008, 0.029 - inset);
  const xHeel = -0.015;
  const xToe = 0.029;

  const corners: Array<{ cx: number; cy: number; r: number; a0: number; a1: number }> = [
    { cx: xToe, cy: hwToe - rToe, r: rToe, a0: -Math.PI * 0.06, a1: Math.PI * 0.46 },
    { cx: xHeel, cy: hwHeel - rHeel, r: rHeel, a0: Math.PI * 0.54, a1: Math.PI },
    { cx: xHeel, cy: -(hwHeel - rHeel), r: rHeel, a0: Math.PI, a1: Math.PI * 1.46 },
    { cx: xToe, cy: -(hwToe - rToe), r: rToe, a0: Math.PI * 1.54, a1: Math.PI * 2.06 },
  ];

  const pts: Array<[number, number]> = [];
  for (const c of corners) {
    const steps = 5;
    for (let s = 0; s <= steps; s++) {
      const a = c.a0 + (s / steps) * (c.a1 - c.a0);
      pts.push([c.cx + c.r * Math.cos(a), c.cy + c.r * Math.sin(a)]);
    }
  }
  return pts;
}

/** Cushioned butter-yellow TPU sole (`z` from `-0.036` bottom ground up to `-0.025`). */
export function buildXgoDuckFootSoleMesh(): ParametricMesh {
  const mb = new MeshBuilder();
  const zSlices: Array<{ z: number; inset: number }> = [
    { z: -0.036, inset: 0.0042 },
    { z: -0.0342, inset: 0.0018 },
    { z: -0.0315, inset: 0.0004 },
    { z: -0.0248, inset: 0.0 },
  ];
  const rings: Vec3[][] = zSlices.map((sl) => duckFootPlanform2D(sl.inset).map(([x, y]) => [x, y, sl.z] as Vec3));
  mb.addClosedLoft(rings, true, true);
  return mb.build();
}

/** Sculpted warm-peach upper foot shell (`z = -0.025..-0.013`) + twin raised rounded-triangle ankle cheeks! */
export function buildXgoDuckFootShellMesh(): ParametricMesh {
  const mb = new MeshBuilder();

  // Sloped upper foot shell tapering smoothly toward the rounded toe
  const shellSlices: Array<{ zRear: number; zFront: number; inset: number }> = [
    { zRear: -0.025, zFront: -0.025, inset: 0.0005 },
    { zRear: -0.016, zFront: -0.019, inset: 0.0018 },
    { zRear: -0.0125, zFront: -0.0165, inset: 0.0052 },
  ];
  const shellRings: Vec3[][] = shellSlices.map((sl) =>
    duckFootPlanform2D(sl.inset).map(([x, y]) => {
      const t = Math.max(0, Math.min(1, (x + 0.028) / 0.072));
      const z = sl.zRear + (sl.zFront - sl.zRear) * t;
      return [x, y, z] as Vec3;
    }),
  );
  mb.addClosedLoft(shellRings, true, true);

  // Twin integral raised rounded-triangle ankle side-cheeks flanking the ankle servo (y = ±0.0175)
  for (const side of [1, -1] as const) {
    const yA = side > 0 ? 0.014 : -0.0215;
    const yB = side > 0 ? 0.0215 : -0.014;
    const rTop = 0.0105;
    const profileXZ: Array<[number, number]> = [
      [-0.019, -0.015],
      [0.021, -0.015],
    ];
    const arcSteps = 10;
    for (let s = 0; s <= arcSteps; s++) {
      const a = (s / arcSteps) * Math.PI;
      profileXZ.push([rTop * Math.cos(a), 0.001 + rTop * Math.sin(a)]);
    }
    const ringA = profileXZ.map(([x, z]) => [x, yA, z] as Vec3);
    const ringB = profileXZ.map(([x, z]) => [x, yB, z] as Vec3);
    mb.addClosedLoft([ringA, ringB], true, true);
  }

  return mb.build();
}

export interface XgoDuckMeshCatalog {
  headHood: ParametricMesh;
  faceplate: ParametricMesh;
  headJaw: ParametricMesh;
  cameraBezel: ParametricMesh;
  torsoShell: ParametricMesh;
  servo1910: ParametricMesh;
  pelvisPlate: ParametricMesh;
  hipCover: ParametricMesh;
  footShell: ParametricMesh;
  footSole: ParametricMesh;
}

export function buildXgoDuckMeshCatalog(): XgoDuckMeshCatalog {
  return {
    headHood: buildXgoDuckHeadHoodMesh(),
    faceplate: buildXgoDuckFaceplateMesh(),
    headJaw: buildXgoDuckHeadJawMesh(),
    cameraBezel: buildXgoDuckCameraBezelMesh(),
    torsoShell: buildXgoDuckTorsoShellMesh(),
    servo1910: buildXgoDuckServoMesh(),
    pelvisPlate: buildXgoDuckPelvisPlateMesh(),
    hipCover: buildXgoDuckHipCoverMesh(),
    footShell: buildXgoDuckFootShellMesh(),
    footSole: buildXgoDuckFootSoleMesh(),
  };
}

export function buildXgoDuckUsdExample(): {
  filename: string;
  title: string;
  description: string;
  viewLabel: string;
  code: string;
} {
  const m = buildXgoDuckMeshCatalog();

  const code = `#usda 1.0
(
    defaultPrim = "Microduck"
    metersPerUnit = 1.0
    upAxis = "Z"
    startTimeCode = 0.0
    endTimeCode = 1.6
)

def PhysicsScene "PhysicsScene"
{
    vector3f physics:gravityDirection = (0.0, 0.0, -1.0)
    float physics:gravityMagnitude = 9.81
}

def Scope "Materials"
{
    def Material "ShellWhite"
    {
        token outputs:surface.connect = </Materials/ShellWhite/Surface.outputs:surface>
        def Shader "Surface"
        {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor = (0.88, 0.88, 0.86)
            float inputs:metallic = 0.02
            float inputs:roughness = 0.52
            token outputs:surface
        }
    }

    def Material "FaceplateGray"
    {
        token outputs:surface.connect = </Materials/FaceplateGray/Surface.outputs:surface>
        def Shader "Surface"
        {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor = (0.81, 0.81, 0.80)
            float inputs:metallic = 0.03
            float inputs:roughness = 0.55
            token outputs:surface
        }
    }

    def Material "DuckPeach"
    {
        token outputs:surface.connect = </Materials/DuckPeach/Surface.outputs:surface>
        def Shader "Surface"
        {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor = (0.86, 0.62, 0.44)
            float inputs:metallic = 0.03
            float inputs:roughness = 0.48
            token outputs:surface
        }
    }

    def Material "DuckYellow"
    {
        token outputs:surface.connect = </Materials/DuckYellow/Surface.outputs:surface>
        def Shader "Surface"
        {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor = (0.88, 0.79, 0.49)
            float inputs:metallic = 0.03
            float inputs:roughness = 0.50
            token outputs:surface
        }
    }

    def Material "ServoSilverGray"
    {
        token outputs:surface.connect = </Materials/ServoSilverGray/Surface.outputs:surface>
        def Shader "Surface"
        {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor = (0.62, 0.63, 0.64)
            float inputs:metallic = 0.28
            float inputs:roughness = 0.42
            token outputs:surface
        }
    }

    def Material "PelvisOliveGray"
    {
        token outputs:surface.connect = </Materials/PelvisOliveGray/Surface.outputs:surface>
        def Shader "Surface"
        {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor = (0.44, 0.46, 0.43)
            float inputs:metallic = 0.34
            float inputs:roughness = 0.38
            token outputs:surface
        }
    }

    def Material "LensGlass"
    {
        token outputs:surface.connect = </Materials/LensGlass/Surface.outputs:surface>
        def Shader "Surface"
        {
            uniform token info:id = "UsdPreviewSurface"
            color3f inputs:diffuseColor = (0.26, 0.30, 0.35)
            float inputs:metallic = 0.16
            float inputs:roughness = 0.10
            token outputs:surface
        }
    }
}

class Scope "_Prototypes"
{
${meshClassToUsda(m.servo1910, "Servo1910", "    ")}
${meshClassToUsda(m.pelvisPlate, "PelvisPlate", "    ")}
${meshClassToUsda(m.hipCover, "HipCover", "    ")}
${meshClassToUsda(m.footShell, "FootShell", "    ")}
${meshClassToUsda(m.footSole, "FootSole", "    ")}
}

def Xform "Microduck" (
    kind = "assembly"
)
{
    double3 xformOp:translate.timeSamples = {
        0.0: (0.0, 0.0, 0.000),
        0.4: (0.0, 0.0, 0.004),
        0.8: (0.0, 0.0, 0.000),
        1.2: (0.0, 0.0, 0.004),
        1.6: (0.0, 0.0, 0.000),
    }
    float xformOp:rotateX.timeSamples = {
        0.0: 0.0,
        0.4: 3.5,
        0.8: 0.0,
        1.2: -3.5,
        1.6: 0.0,
    }
    uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:rotateX"]

    def Xform "torso" (
        prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]
    )
    {
        bool physics:rigidBodyEnabled = true
        float physics:mass = 0.88
        float3 physics:diagonalInertia = (0.0022, 0.0024, 0.0018)

${meshToUsda(m.torsoShell, "torso_shell", "/Materials/ShellWhite", "        ")}

        def Capsule "neck_shoulder_lobe_left"
        {
            double radius = 0.011
            double height = 0.018
            uniform token axis = "X"
            double3 xformOp:translate = (0.002, 0.019, 0.155)
            uniform token[] xformOpOrder = ["xformOp:translate"]
            rel material:binding = </Materials/ShellWhite>
        }

        def Capsule "neck_shoulder_lobe_right"
        {
            double radius = 0.011
            double height = 0.018
            uniform token axis = "X"
            double3 xformOp:translate = (0.002, -0.019, 0.155)
            uniform token[] xformOpOrder = ["xformOp:translate"]
            rel material:binding = </Materials/ShellWhite>
        }

        def Cylinder "neck_base_horn"
        {
            double radius = 0.0105
            double height = 0.044
            uniform token axis = "Y"
            double3 xformOp:translate = (0.011, 0.0, 0.154)
            uniform token[] xformOpOrder = ["xformOp:translate"]
            rel material:binding = </Materials/ShellWhite>
        }

${meshInstanceToUsda("pelvis_servo_left", "/_Prototypes/Servo1910", "/Materials/ServoSilverGray", "        ", [-0.003, 0.022, 0.094])}
${meshInstanceToUsda("pelvis_servo_right", "/_Prototypes/Servo1910", "/Materials/ServoSilverGray", "        ", [-0.003, -0.022, 0.094])}
${meshInstanceToUsda("pelvis_plate_left", "/_Prototypes/PelvisPlate", "/Materials/PelvisOliveGray", "        ", [0.014, 0.022, 0.09])}
${meshInstanceToUsda("pelvis_plate_right", "/_Prototypes/PelvisPlate", "/Materials/PelvisOliveGray", "        ", [0.014, -0.022, 0.09])}
    }

    def Xform "neck_lower" (
        prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]
    )
    {
        bool physics:rigidBodyEnabled = true
        float physics:mass = 0.09
        float3 physics:diagonalInertia = (0.00010, 0.00010, 0.00007)
        double3 xformOp:translate = (0.012, 0.0, 0.152)
        float xformOp:rotateY.timeSamples = {
            0.0: 0.0,
            0.4: 5.0,
            0.8: 0.0,
            1.2: -4.0,
            1.6: 0.0,
        }
        uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:rotateY"]

${meshInstanceToUsda("neck_lower_servo", "/_Prototypes/Servo1910", "/Materials/ServoSilverGray", "        ", [0.0, 0.0, 0.016])}

        def Cube "neck_mid_coupler"
        {
            double size = 0.010
            double3 xformOp:translate = (0.003, 0.0, 0.035)
            double3 xformOp:scale = (2.2, 3.2, 1.1)
            uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:scale"]
            rel material:binding = </Materials/ShellWhite>
        }

        def Xform "neck_upper" (
            prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]
        )
        {
            bool physics:rigidBodyEnabled = true
            float physics:mass = 0.09
            float3 physics:diagonalInertia = (0.00010, 0.00010, 0.00007)
            double3 xformOp:translate = (0.0, 0.0, 0.038)
            float xformOp:rotateY.timeSamples = {
                0.0: 0.0,
                0.2: 6.0,
                0.4: 0.0,
                0.6: -5.0,
                0.8: 0.0,
                1.0: 6.0,
                1.2: 0.0,
                1.4: -5.0,
                1.6: 0.0,
            }
            uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:rotateY"]

${meshInstanceToUsda("neck_upper_servo", "/_Prototypes/Servo1910", "/Materials/ServoSilverGray", "            ", [0.0, 0.0, 0.016])}

            def Cube "head_clevis_yoke"
            {
                double size = 0.016
                double3 xformOp:translate = (0.0, 0.0, 0.033)
                double3 xformOp:scale = (1.95, 2.05, 1.05)
                uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:scale"]
                rel material:binding = </Materials/ServoSilverGray>
            }

            def Cylinder "head_clevis_hub"
            {
                double radius = 0.0105
                double height = 0.035
                uniform token axis = "Y"
                double3 xformOp:translate = (0.0, 0.0, 0.033)
                uniform token[] xformOpOrder = ["xformOp:translate"]
                rel material:binding = </Materials/ShellWhite>
            }

            def Xform "head" (
                prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]
            )
            {
                bool physics:rigidBodyEnabled = true
                float physics:mass = 0.34
                float3 physics:diagonalInertia = (0.00058, 0.00062, 0.00052)
                double3 xformOp:translate = (0.004, 0.0, 0.040)
                float xformOp:rotateZ.timeSamples = {
                    0.0: 0.0,
                    0.4: 12.0,
                    0.8: 0.0,
                    1.2: -12.0,
                    1.6: 0.0,
                }
                float xformOp:rotateX.timeSamples = {
                    0.0: 0.0,
                    0.4: -4.0,
                    0.8: 0.0,
                    1.2: 4.0,
                    1.6: 0.0,
                }
                uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:rotateZ", "xformOp:rotateX"]

${meshToUsda(m.headHood, "head_hood", "/Materials/ShellWhite", "                ")}
${meshToUsda(m.faceplate, "head_faceplate", "/Materials/FaceplateGray", "                ")}
${meshToUsda(m.cameraBezel, "eye_bezel_ring", "/Materials/DuckYellow", "                ")}

                def Cylinder "eye_lens_disc"
                {
                    double radius = 0.0127
                    double height = 0.004
                    uniform token axis = "X"
                    double3 xformOp:translate = (0.0625, 0.0, 0.042)
                    uniform token[] xformOpOrder = ["xformOp:translate"]
                    rel material:binding = </Materials/LensGlass>
                }

                def Xform "beak_jaw" (
                    prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]
                )
                {
                    bool physics:rigidBodyEnabled = true
                    float physics:mass = 0.06
                    float3 physics:diagonalInertia = (0.00008, 0.00009, 0.00008)
                    double3 xformOp:translate = (-0.022, 0.0, 0.018)
                    float xformOp:rotateY.timeSamples = {
                        0.0: 0.0,
                        0.25: 5.5,
                        0.5: 0.5,
                        0.8: 0.0,
                        1.05: 5.5,
                        1.3: 0.5,
                        1.6: 0.0,
                    }
                    uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:rotateY"]

${meshToUsda(m.headJaw, "jaw_pan", "/Materials/DuckPeach", "                    ", [0.022, 0.0, -0.018])}
                }
            }
        }
    }

    def Xform "left_hip_yaw" (
        prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]
    )
    {
        bool physics:rigidBodyEnabled = true
        float physics:mass = 0.08
        float3 physics:diagonalInertia = (0.00009, 0.00009, 0.00008)
        double3 xformOp:translate = (0.0, 0.024, 0.106)
        float xformOp:rotateZ.timeSamples = {
            0.0: 0.0,
            0.4: 4.0,
            0.8: 0.0,
            1.2: -4.0,
            1.6: 0.0,
        }
        uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:rotateZ"]

        def Xform "left_hip_roll" (
            prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]
        )
        {
            bool physics:rigidBodyEnabled = true
            float physics:mass = 0.09
            float3 physics:diagonalInertia = (0.00010, 0.00010, 0.00009)
            double3 xformOp:translate = (0.0, 0.0, -0.010)
            float xformOp:rotateX.timeSamples = {
                0.0: 0.0,
                0.4: 3.5,
                0.8: 0.0,
                1.2: -3.5,
                1.6: 0.0,
            }
            uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:rotateX"]

            def Cylinder "left_hip_barrel"
            {
                double radius = 0.0142
                double height = 0.032
                uniform token axis = "X"
                double3 xformOp:translate = (0.005, 0.0, 0.0)
                uniform token[] xformOpOrder = ["xformOp:translate"]
                rel material:binding = </Materials/ShellWhite>
            }

            def Cylinder "left_hip_front_horn"
            {
                double radius = 0.0105
                double height = 0.006
                uniform token axis = "X"
                double3 xformOp:translate = (0.022, 0.0, 0.0)
                uniform token[] xformOpOrder = ["xformOp:translate"]
                rel material:binding = </Materials/ShellWhite>
            }

            def Xform "left_thigh" (
                prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]
            )
            {
                bool physics:rigidBodyEnabled = true
                float physics:mass = 0.16
                float3 physics:diagonalInertia = (0.00018, 0.00018, 0.00010)
                double3 xformOp:translate = (0.0, 0.028, 0.002)
                float xformOp:rotateY.timeSamples = {
                    0.0: 0.0,
                    0.4: -20.0,
                    0.8: 0.0,
                    1.2: 18.0,
                    1.6: 0.0,
                }
                uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:rotateY"]

${meshInstanceToUsda("left_hip_pitch_servo", "/_Prototypes/Servo1910", "/Materials/ServoSilverGray", "                ", [0.0, -0.002, 0.0], [90.0, 0.0, 0.0])}
${meshInstanceToUsda("left_thigh_cover", "/_Prototypes/HipCover", "/Materials/ShellWhite", "                ", [0.002, 0.016, -0.002])}

                def Xform "left_shin" (
                    prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]
                )
                {
                    bool physics:rigidBodyEnabled = true
                    float physics:mass = 0.18
                    float3 physics:diagonalInertia = (0.00020, 0.00020, 0.00010)
                    double3 xformOp:translate = (0.0, 0.0, -0.026)
                    float xformOp:rotateY.timeSamples = {
                        0.0: 4.0,
                        0.4: 30.0,
                        0.8: 4.0,
                        1.2: 2.0,
                        1.6: 4.0,
                    }
                    uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:rotateY"]

                    def Cube "left_knee_clevis"
                    {
                        double size = 0.016
                        double3 xformOp:translate = (0.0, 0.0, -0.002)
                        double3 xformOp:scale = (1.50, 1.75, 1.00)
                        uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:scale"]
                        rel material:binding = </Materials/ShellWhite>
                    }

${meshInstanceToUsda("left_ankle_servo", "/_Prototypes/Servo1910", "/Materials/ServoSilverGray", "                    ", [0.0, 0.0, -0.021])}

                    def Xform "left_foot" (
                        prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]
                    )
                    {
                        bool physics:rigidBodyEnabled = true
                        float physics:mass = 0.14
                        float3 physics:diagonalInertia = (0.00011, 0.00016, 0.00018)
                        double3 xformOp:translate = (0.0, 0.0, -0.036)
                        float xformOp:rotateY.timeSamples = {
                            0.0: -4.0,
                            0.4: -10.0,
                            0.8: -4.0,
                            1.2: -22.0,
                            1.6: -4.0,
                        }
                        uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:rotateY"]

${meshInstanceToUsda("left_foot_shell", "/_Prototypes/FootShell", "/Materials/DuckPeach", "                        ", [0.006, 0.0, 0.0])}
${meshInstanceToUsda("left_foot_sole", "/_Prototypes/FootSole", "/Materials/DuckYellow", "                        ", [0.006, 0.0, 0.0])}

                        def Cylinder "left_ankle_hub"
                        {
                            double radius = 0.0072
                            double height = 0.045
                            uniform token axis = "Y"
                            double3 xformOp:translate = (0.006, 0.0, 0.001)
                            uniform token[] xformOpOrder = ["xformOp:translate"]
                            rel material:binding = </Materials/ShellWhite>
                        }
                    }
                }
            }
        }
    }

    def Xform "right_hip_yaw" (
        prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]
    )
    {
        bool physics:rigidBodyEnabled = true
        float physics:mass = 0.08
        float3 physics:diagonalInertia = (0.00009, 0.00009, 0.00008)
        double3 xformOp:translate = (0.0, -0.024, 0.106)
        float xformOp:rotateZ.timeSamples = {
            0.0: 0.0,
            0.4: -4.0,
            0.8: 0.0,
            1.2: 4.0,
            1.6: 0.0,
        }
        uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:rotateZ"]

        def Xform "right_hip_roll" (
            prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]
        )
        {
            bool physics:rigidBodyEnabled = true
            float physics:mass = 0.09
            float3 physics:diagonalInertia = (0.00010, 0.00010, 0.00009)
            double3 xformOp:translate = (0.0, 0.0, -0.010)
            float xformOp:rotateX.timeSamples = {
                0.0: 0.0,
                0.4: 3.5,
                0.8: 0.0,
                1.2: -3.5,
                1.6: 0.0,
            }
            uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:rotateX"]

            def Cylinder "right_hip_barrel"
            {
                double radius = 0.0142
                double height = 0.032
                uniform token axis = "X"
                double3 xformOp:translate = (0.005, 0.0, 0.0)
                uniform token[] xformOpOrder = ["xformOp:translate"]
                rel material:binding = </Materials/ShellWhite>
            }

            def Cylinder "right_hip_front_horn"
            {
                double radius = 0.0105
                double height = 0.006
                uniform token axis = "X"
                double3 xformOp:translate = (0.022, 0.0, 0.0)
                uniform token[] xformOpOrder = ["xformOp:translate"]
                rel material:binding = </Materials/ShellWhite>
            }

            def Xform "right_thigh" (
                prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]
            )
            {
                bool physics:rigidBodyEnabled = true
                float physics:mass = 0.16
                float3 physics:diagonalInertia = (0.00018, 0.00018, 0.00010)
                double3 xformOp:translate = (0.0, -0.028, 0.002)
                float xformOp:rotateY.timeSamples = {
                    0.0: 0.0,
                    0.4: 18.0,
                    0.8: 0.0,
                    1.2: -20.0,
                    1.6: 0.0,
                }
                uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:rotateY"]

${meshInstanceToUsda("right_hip_pitch_servo", "/_Prototypes/Servo1910", "/Materials/ServoSilverGray", "                ", [0.0, 0.002, 0.0], [90.0, 0.0, 0.0])}
${meshInstanceToUsda("right_thigh_cover", "/_Prototypes/HipCover", "/Materials/ShellWhite", "                ", [0.002, -0.016, -0.002])}

                def Xform "right_shin" (
                    prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]
                )
                {
                    bool physics:rigidBodyEnabled = true
                    float physics:mass = 0.18
                    float3 physics:diagonalInertia = (0.00020, 0.00020, 0.00010)
                    double3 xformOp:translate = (0.0, 0.0, -0.026)
                    float xformOp:rotateY.timeSamples = {
                        0.0: 4.0,
                        0.4: 2.0,
                        0.8: 4.0,
                        1.2: 30.0,
                        1.6: 4.0,
                    }
                    uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:rotateY"]

                    def Cube "right_knee_clevis"
                    {
                        double size = 0.016
                        double3 xformOp:translate = (0.0, 0.0, -0.002)
                        double3 xformOp:scale = (1.50, 1.75, 1.00)
                        uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:scale"]
                        rel material:binding = </Materials/ShellWhite>
                    }

${meshInstanceToUsda("right_ankle_servo", "/_Prototypes/Servo1910", "/Materials/ServoSilverGray", "                    ", [0.0, 0.0, -0.021])}

                    def Xform "right_foot" (
                        prepend apiSchemas = ["PhysicsRigidBodyAPI", "PhysicsMassAPI"]
                    )
                    {
                        bool physics:rigidBodyEnabled = true
                        float physics:mass = 0.14
                        float3 physics:diagonalInertia = (0.00011, 0.00016, 0.00018)
                        double3 xformOp:translate = (0.0, 0.0, -0.036)
                        float xformOp:rotateY.timeSamples = {
                            0.0: -4.0,
                            0.4: -22.0,
                            0.8: -4.0,
                            1.2: -10.0,
                            1.6: -4.0,
                        }
                        uniform token[] xformOpOrder = ["xformOp:translate", "xformOp:rotateY"]

${meshInstanceToUsda("right_foot_shell", "/_Prototypes/FootShell", "/Materials/DuckPeach", "                        ", [0.006, 0.0, 0.0])}
${meshInstanceToUsda("right_foot_sole", "/_Prototypes/FootSole", "/Materials/DuckYellow", "                        ", [0.006, 0.0, 0.0])}

                        def Cylinder "right_ankle_hub"
                        {
                            double radius = 0.0072
                            double height = 0.045
                            uniform token axis = "Y"
                            double3 xformOp:translate = (0.006, 0.0, 0.001)
                            uniform token[] xformOpOrder = ["xformOp:translate"]
                            rel material:binding = </Materials/ShellWhite>
                        }
                    }
                }
            }
        }
    }

    def PhysicsRevoluteJoint "neck_pitch_joint"
    {
        rel physics:body0 = </Microduck/torso>
        rel physics:body1 = </Microduck/neck_lower>
        uniform token physics:axis = "Y"
        float physics:lowerLimit = -35.0
        float physics:upperLimit = 35.0
    }

    def PhysicsRevoluteJoint "head_pitch_joint"
    {
        rel physics:body0 = </Microduck/neck_lower>
        rel physics:body1 = </Microduck/neck_lower/neck_upper>
        uniform token physics:axis = "Y"
        float physics:lowerLimit = -35.0
        float physics:upperLimit = 35.0
    }

    def PhysicsRevoluteJoint "head_yaw_joint"
    {
        rel physics:body0 = </Microduck/neck_lower/neck_upper>
        rel physics:body1 = </Microduck/neck_lower/neck_upper/head>
        uniform token physics:axis = "Z"
        float physics:lowerLimit = -60.0
        float physics:upperLimit = 60.0
    }

    def PhysicsRevoluteJoint "beak_pitch_joint"
    {
        rel physics:body0 = </Microduck/neck_lower/neck_upper/head>
        rel physics:body1 = </Microduck/neck_lower/neck_upper/head/beak_jaw>
        uniform token physics:axis = "Y"
        float physics:lowerLimit = 0.0
        float physics:upperLimit = 22.0
    }

    def PhysicsRevoluteJoint "left_hip_yaw_joint"
    {
        rel physics:body0 = </Microduck/torso>
        rel physics:body1 = </Microduck/left_hip_yaw>
        uniform token physics:axis = "Z"
        float physics:lowerLimit = -35.0
        float physics:upperLimit = 35.0
    }

    def PhysicsRevoluteJoint "left_hip_roll_joint"
    {
        rel physics:body0 = </Microduck/left_hip_yaw>
        rel physics:body1 = </Microduck/left_hip_yaw/left_hip_roll>
        uniform token physics:axis = "X"
        float physics:lowerLimit = -30.0
        float physics:upperLimit = 30.0
    }

    def PhysicsRevoluteJoint "left_hip_pitch_joint"
    {
        rel physics:body0 = </Microduck/left_hip_yaw/left_hip_roll>
        rel physics:body1 = </Microduck/left_hip_yaw/left_hip_roll/left_thigh>
        uniform token physics:axis = "Y"
        float physics:lowerLimit = -60.0
        float physics:upperLimit = 60.0
    }

    def PhysicsRevoluteJoint "left_knee_joint"
    {
        rel physics:body0 = </Microduck/left_hip_yaw/left_hip_roll/left_thigh>
        rel physics:body1 = </Microduck/left_hip_yaw/left_hip_roll/left_thigh/left_shin>
        uniform token physics:axis = "Y"
        float physics:lowerLimit = 0.0
        float physics:upperLimit = 95.0
    }

    def PhysicsRevoluteJoint "left_ankle_joint"
    {
        rel physics:body0 = </Microduck/left_hip_yaw/left_hip_roll/left_thigh/left_shin>
        rel physics:body1 = </Microduck/left_hip_yaw/left_hip_roll/left_thigh/left_shin/left_foot>
        uniform token physics:axis = "Y"
        float physics:lowerLimit = -45.0
        float physics:upperLimit = 45.0
    }

    def PhysicsRevoluteJoint "right_hip_yaw_joint"
    {
        rel physics:body0 = </Microduck/torso>
        rel physics:body1 = </Microduck/right_hip_yaw>
        uniform token physics:axis = "Z"
        float physics:lowerLimit = -35.0
        float physics:upperLimit = 35.0
    }

    def PhysicsRevoluteJoint "right_hip_roll_joint"
    {
        rel physics:body0 = </Microduck/right_hip_yaw>
        rel physics:body1 = </Microduck/right_hip_yaw/right_hip_roll>
        uniform token physics:axis = "X"
        float physics:lowerLimit = -30.0
        float physics:upperLimit = 30.0
    }

    def PhysicsRevoluteJoint "right_hip_pitch_joint"
    {
        rel physics:body0 = </Microduck/right_hip_yaw/right_hip_roll>
        rel physics:body1 = </Microduck/right_hip_yaw/right_hip_roll/right_thigh>
        uniform token physics:axis = "Y"
        float physics:lowerLimit = -60.0
        float physics:upperLimit = 60.0
    }

    def PhysicsRevoluteJoint "right_knee_joint"
    {
        rel physics:body0 = </Microduck/right_hip_yaw/right_hip_roll/right_thigh>
        rel physics:body1 = </Microduck/right_hip_yaw/right_hip_roll/right_thigh/right_shin>
        uniform token physics:axis = "Y"
        float physics:lowerLimit = 0.0
        float physics:upperLimit = 95.0
    }

    def PhysicsRevoluteJoint "right_ankle_joint"
    {
        rel physics:body0 = </Microduck/right_hip_yaw/right_hip_roll/right_thigh/right_shin>
        rel physics:body1 = </Microduck/right_hip_yaw/right_hip_roll/right_thigh/right_shin/right_foot>
        uniform token physics:axis = "Y"
        float physics:lowerLimit = -45.0
        float physics:upperLimit = 45.0
    }
}`;

  return {
    filename: "MicroduckBiped.usda",
    title: "OpenUSD UsdPhysics & UsdShade Animated 15-Servo XGO-Duck / Microduck",
    description:
      "Clean-room 15-servo bipedal Microduck digital twin with sculpted UsdGeom.Mesh visor hood, hollow camera ring, articulated jaw, 10-DOF legs, UsdPreviewSurface PBR materials, UsdPhysics rigid bodies, and time-sampled gait.",
    viewLabel: "Animated 3D Microduck Stage & UsdPhysics DAG",
    code,
  };
}

export function buildXgoDuckUrdfExample(): {
  filename: string;
  title: string;
  description: string;
  viewLabel: string;
  code: string;
  companionFiles: Array<{ filename: string; langSlug: string; code: string }>;
} {
  const m = buildXgoDuckMeshCatalog();

  const companionFiles: Array<{ filename: string; langSlug: string; code: string }> = [
    { filename: "head_hood.obj", langSlug: "obj", code: meshToObj(m.headHood, "head_hood") },
    { filename: "head_faceplate.obj", langSlug: "obj", code: meshToObj(m.faceplate, "head_faceplate") },
    { filename: "head_jaw.obj", langSlug: "obj", code: meshToObj(m.headJaw, "head_jaw") },
    { filename: "camera_bezel.obj", langSlug: "obj", code: meshToObj(m.cameraBezel, "camera_bezel") },
    { filename: "torso_shell.obj", langSlug: "obj", code: meshToObj(m.torsoShell, "torso_shell") },
    { filename: "servo_1910.obj", langSlug: "obj", code: meshToObj(m.servo1910, "servo_1910") },
    { filename: "pelvis_plate.obj", langSlug: "obj", code: meshToObj(m.pelvisPlate, "pelvis_plate") },
    { filename: "hip_cover.obj", langSlug: "obj", code: meshToObj(m.hipCover, "hip_cover") },
    { filename: "foot_shell.obj", langSlug: "obj", code: meshToObj(m.footShell, "foot_shell") },
    { filename: "foot_sole.obj", langSlug: "obj", code: meshToObj(m.footSole, "foot_sole") },
  ];

  const code = `<?xml version="1.0"?>
<robot name="xgoduck_microduck">
  <material name="shell_white"><color rgba="0.88 0.88 0.86 1.0" /></material>
  <material name="faceplate_gray"><color rgba="0.81 0.81 0.80 1.0" /></material>
  <material name="duck_peach"><color rgba="0.86 0.62 0.44 1.0" /></material>
  <material name="duck_yellow"><color rgba="0.88 0.79 0.49 1.0" /></material>
  <material name="servo_silver"><color rgba="0.62 0.63 0.64 1.0" /></material>
  <material name="pelvis_olive"><color rgba="0.44 0.46 0.43 1.0" /></material>
  <material name="lens_glass"><color rgba="0.26 0.30 0.35 1.0" /></material>

  <link name="torso">
    <inertial>
      <origin xyz="-0.015 0 0.125" rpy="0 0 0" />
      <mass value="0.88" />
      <inertia ixx="0.0022" ixy="0" ixz="0" iyy="0.0024" iyz="0" izz="0.0018" />
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0" />
      <geometry><mesh filename="torso_shell.obj" scale="1 1 1" /></geometry>
      <material name="shell_white" />
    </visual>
    <visual>
      <origin xyz="0.002 0.019 0.155" rpy="0 1.5708 0" />
      <geometry><cylinder radius="0.011" length="0.022" /></geometry>
      <material name="shell_white" />
    </visual>
    <visual>
      <origin xyz="0.002 -0.019 0.155" rpy="0 1.5708 0" />
      <geometry><cylinder radius="0.011" length="0.022" /></geometry>
      <material name="shell_white" />
    </visual>
    <visual>
      <origin xyz="0.011 0 0.154" rpy="1.5708 0 0" />
      <geometry><cylinder radius="0.0105" length="0.044" /></geometry>
      <material name="shell_white" />
    </visual>
    <visual>
      <origin xyz="-0.003 0.022 0.094" rpy="0 0 0" />
      <geometry><mesh filename="servo_1910.obj" scale="1 1 1" /></geometry>
      <material name="servo_silver" />
    </visual>
    <visual>
      <origin xyz="-0.003 -0.022 0.094" rpy="0 0 0" />
      <geometry><mesh filename="servo_1910.obj" scale="1 1 1" /></geometry>
      <material name="servo_silver" />
    </visual>
    <visual>
      <origin xyz="0.014 0.022 0.090" rpy="0 0 0" />
      <geometry><mesh filename="pelvis_plate.obj" scale="1 1 1" /></geometry>
      <material name="pelvis_olive" />
    </visual>
    <visual>
      <origin xyz="0.014 -0.022 0.090" rpy="0 0 0" />
      <geometry><mesh filename="pelvis_plate.obj" scale="1 1 1" /></geometry>
      <material name="pelvis_olive" />
    </visual>
    <collision>
      <origin xyz="-0.015 0 0.125" rpy="0 0 0" />
      <geometry><box size="0.080 0.096 0.082" /></geometry>
    </collision>
  </link>

  <link name="neck_lower">
    <inertial>
      <origin xyz="0 0 0.018" rpy="0 0 0" />
      <mass value="0.09" />
      <inertia ixx="0.00010" ixy="0" ixz="0" iyy="0.00010" iyz="0" izz="0.00007" />
    </inertial>
    <visual>
      <origin xyz="0 0 0.016" rpy="0 0 0" />
      <geometry><mesh filename="servo_1910.obj" scale="1 1 1" /></geometry>
      <material name="servo_silver" />
    </visual>
    <visual>
      <origin xyz="0.003 0 0.035" rpy="0 0 0" />
      <geometry><box size="0.022 0.032 0.011" /></geometry>
      <material name="shell_white" />
    </visual>
    <collision>
      <origin xyz="0 0 0.018" rpy="0 0 0" />
      <geometry><box size="0.032 0.032 0.038" /></geometry>
    </collision>
  </link>

  <link name="neck_upper">
    <inertial>
      <origin xyz="0 0 0.018" rpy="0 0 0" />
      <mass value="0.09" />
      <inertia ixx="0.00010" ixy="0" ixz="0" iyy="0.00010" iyz="0" izz="0.00007" />
    </inertial>
    <visual>
      <origin xyz="0 0 0.016" rpy="0 0 0" />
      <geometry><mesh filename="servo_1910.obj" scale="1 1 1" /></geometry>
      <material name="servo_silver" />
    </visual>
    <visual>
      <origin xyz="0 0 0.033" rpy="0 0 0" />
      <geometry><box size="0.031 0.033 0.017" /></geometry>
      <material name="servo_silver" />
    </visual>
    <visual>
      <origin xyz="0 0 0.033" rpy="1.5708 0 0" />
      <geometry><cylinder radius="0.0105" length="0.035" /></geometry>
      <material name="shell_white" />
    </visual>
    <collision>
      <origin xyz="0 0 0.020" rpy="0 0 0" />
      <geometry><box size="0.032 0.034 0.040" /></geometry>
    </collision>
  </link>

  <link name="head_yaw_link">
    <inertial>
      <origin xyz="0 0 0.002" rpy="0 0 0" />
      <mass value="0.04" />
      <inertia ixx="0.00004" ixy="0" ixz="0" iyy="0.00004" iyz="0" izz="0.00004" />
    </inertial>
    <visual>
      <origin xyz="0 0 0.002" rpy="0 0 0" />
      <geometry><cylinder radius="0.011" length="0.006" /></geometry>
      <material name="servo_silver" />
    </visual>
    <collision>
      <origin xyz="0 0 0.002" rpy="0 0 0" />
      <geometry><cylinder radius="0.011" length="0.006" /></geometry>
    </collision>
  </link>

  <link name="head">
    <inertial>
      <origin xyz="0.002 0 0.036" rpy="0 0 0" />
      <mass value="0.30" />
      <inertia ixx="0.00052" ixy="0" ixz="0" iyy="0.00056" iyz="0" izz="0.00048" />
    </inertial>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0" />
      <geometry><mesh filename="head_hood.obj" scale="1 1 1" /></geometry>
      <material name="shell_white" />
    </visual>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0" />
      <geometry><mesh filename="head_faceplate.obj" scale="1 1 1" /></geometry>
      <material name="faceplate_gray" />
    </visual>
    <visual>
      <origin xyz="0 0 0" rpy="0 0 0" />
      <geometry><mesh filename="camera_bezel.obj" scale="1 1 1" /></geometry>
      <material name="duck_yellow" />
    </visual>
    <visual>
      <origin xyz="0.0625 0 0.042" rpy="0 1.5708 0" />
      <geometry><cylinder radius="0.0127" length="0.004" /></geometry>
      <material name="lens_glass" />
    </visual>
    <collision>
      <origin xyz="0 0 0.040" rpy="0 0 0" />
      <geometry><box size="0.132 0.090 0.068" /></geometry>
    </collision>
  </link>

  <link name="beak_jaw">
    <inertial>
      <origin xyz="0.020 0 -0.012" rpy="0 0 0" />
      <mass value="0.06" />
      <inertia ixx="0.00008" ixy="0" ixz="0" iyy="0.00009" iyz="0" izz="0.00008" />
    </inertial>
    <visual>
      <origin xyz="0.022 0 -0.018" rpy="0 0 0" />
      <geometry><mesh filename="head_jaw.obj" scale="1 1 1" /></geometry>
      <material name="duck_peach" />
    </visual>
    <collision>
      <origin xyz="0.022 0 -0.014" rpy="0 0 0" />
      <geometry><box size="0.130 0.090 0.018" /></geometry>
    </collision>
  </link>

  <link name="left_hip_yaw">
    <inertial>
      <origin xyz="0 0 -0.005" rpy="0 0 0" />
      <mass value="0.06" />
      <inertia ixx="0.00007" ixy="0" ixz="0" iyy="0.00007" iyz="0" izz="0.00006" />
    </inertial>
    <visual>
      <origin xyz="0 0 -0.004" rpy="0 0 0" />
      <geometry><cylinder radius="0.010" length="0.008" /></geometry>
      <material name="servo_silver" />
    </visual>
    <collision>
      <origin xyz="0 0 -0.004" rpy="0 0 0" />
      <geometry><cylinder radius="0.010" length="0.008" /></geometry>
    </collision>
  </link>

  <link name="left_hip_roll">
    <inertial>
      <origin xyz="0.005 0 0" rpy="0 0 0" />
      <mass value="0.09" />
      <inertia ixx="0.00010" ixy="0" ixz="0" iyy="0.00010" iyz="0" izz="0.00009" />
    </inertial>
    <visual>
      <origin xyz="0.005 0 0" rpy="0 1.5708 0" />
      <geometry><cylinder radius="0.0142" length="0.032" /></geometry>
      <material name="shell_white" />
    </visual>
    <visual>
      <origin xyz="0.022 0 0" rpy="0 1.5708 0" />
      <geometry><cylinder radius="0.0105" length="0.006" /></geometry>
      <material name="shell_white" />
    </visual>
    <collision>
      <origin xyz="0.005 0 0" rpy="0 1.5708 0" />
      <geometry><cylinder radius="0.0142" length="0.032" /></geometry>
    </collision>
  </link>

  <link name="left_thigh">
    <inertial>
      <origin xyz="0 0.006 -0.012" rpy="0 0 0" />
      <mass value="0.16" />
      <inertia ixx="0.00018" ixy="0" ixz="0" iyy="0.00018" iyz="0" izz="0.00010" />
    </inertial>
    <visual>
      <origin xyz="0 -0.002 0" rpy="1.5708 0 0" />
      <geometry><mesh filename="servo_1910.obj" scale="1 1 1" /></geometry>
      <material name="servo_silver" />
    </visual>
    <visual>
      <origin xyz="0.002 0.016 -0.002" rpy="0 0 0" />
      <geometry><mesh filename="hip_cover.obj" scale="1 1 1" /></geometry>
      <material name="shell_white" />
    </visual>
    <collision>
      <origin xyz="0 0.006 -0.012" rpy="0 0 0" />
      <geometry><box size="0.038 0.038 0.048" /></geometry>
    </collision>
  </link>

  <link name="left_shin">
    <inertial>
      <origin xyz="0 0 -0.018" rpy="0 0 0" />
      <mass value="0.18" />
      <inertia ixx="0.00020" ixy="0" ixz="0" iyy="0.00020" iyz="0" izz="0.00010" />
    </inertial>
    <visual>
      <origin xyz="0 0 -0.002" rpy="0 0 0" />
      <geometry><box size="0.024 0.028 0.016" /></geometry>
      <material name="shell_white" />
    </visual>
    <visual>
      <origin xyz="0 0 -0.021" rpy="0 0 0" />
      <geometry><mesh filename="servo_1910.obj" scale="1 1 1" /></geometry>
      <material name="servo_silver" />
    </visual>
    <collision>
      <origin xyz="0 0 -0.018" rpy="0 0 0" />
      <geometry><box size="0.032 0.028 0.042" /></geometry>
    </collision>
  </link>

  <link name="left_foot">
    <inertial>
      <origin xyz="0.008 0 -0.022" rpy="0 0 0" />
      <mass value="0.14" />
      <inertia ixx="0.00011" ixy="0" ixz="0" iyy="0.00016" iyz="0" izz="0.00018" />
    </inertial>
    <visual>
      <origin xyz="0.006 0 0" rpy="0 0 0" />
      <geometry><mesh filename="foot_shell.obj" scale="1 1 1" /></geometry>
      <material name="duck_peach" />
    </visual>
    <visual>
      <origin xyz="0.006 0 0" rpy="0 0 0" />
      <geometry><mesh filename="foot_sole.obj" scale="1 1 1" /></geometry>
      <material name="duck_yellow" />
    </visual>
    <visual>
      <origin xyz="0.006 0 0.001" rpy="1.5708 0 0" />
      <geometry><cylinder radius="0.0072" length="0.045" /></geometry>
      <material name="shell_white" />
    </visual>
    <collision>
      <origin xyz="0.012 0 -0.024" rpy="0 0 0" />
      <geometry><box size="0.072 0.058 0.024" /></geometry>
    </collision>
  </link>

  <link name="right_hip_yaw">
    <inertial>
      <origin xyz="0 0 -0.005" rpy="0 0 0" />
      <mass value="0.06" />
      <inertia ixx="0.00007" ixy="0" ixz="0" iyy="0.00007" iyz="0" izz="0.00006" />
    </inertial>
    <visual>
      <origin xyz="0 0 -0.004" rpy="0 0 0" />
      <geometry><cylinder radius="0.010" length="0.008" /></geometry>
      <material name="servo_silver" />
    </visual>
    <collision>
      <origin xyz="0 0 -0.004" rpy="0 0 0" />
      <geometry><cylinder radius="0.010" length="0.008" /></geometry>
    </collision>
  </link>

  <link name="right_hip_roll">
    <inertial>
      <origin xyz="0.005 0 0" rpy="0 0 0" />
      <mass value="0.09" />
      <inertia ixx="0.00010" ixy="0" ixz="0" iyy="0.00010" iyz="0" izz="0.00009" />
    </inertial>
    <visual>
      <origin xyz="0.005 0 0" rpy="0 1.5708 0" />
      <geometry><cylinder radius="0.0142" length="0.032" /></geometry>
      <material name="shell_white" />
    </visual>
    <visual>
      <origin xyz="0.022 0 0" rpy="0 1.5708 0" />
      <geometry><cylinder radius="0.0105" length="0.006" /></geometry>
      <material name="shell_white" />
    </visual>
    <collision>
      <origin xyz="0.005 0 0" rpy="0 1.5708 0" />
      <geometry><cylinder radius="0.0142" length="0.032" /></geometry>
    </collision>
  </link>

  <link name="right_thigh">
    <inertial>
      <origin xyz="0 -0.006 -0.012" rpy="0 0 0" />
      <mass value="0.16" />
      <inertia ixx="0.00018" ixy="0" ixz="0" iyy="0.00018" iyz="0" izz="0.00010" />
    </inertial>
    <visual>
      <origin xyz="0 0.002 0" rpy="1.5708 0 0" />
      <geometry><mesh filename="servo_1910.obj" scale="1 1 1" /></geometry>
      <material name="servo_silver" />
    </visual>
    <visual>
      <origin xyz="0.002 -0.016 -0.002" rpy="0 0 0" />
      <geometry><mesh filename="hip_cover.obj" scale="1 1 1" /></geometry>
      <material name="shell_white" />
    </visual>
    <collision>
      <origin xyz="0 -0.006 -0.012" rpy="0 0 0" />
      <geometry><box size="0.038 0.038 0.048" /></geometry>
    </collision>
  </link>

  <link name="right_shin">
    <inertial>
      <origin xyz="0 0 -0.018" rpy="0 0 0" />
      <mass value="0.18" />
      <inertia ixx="0.00020" ixy="0" ixz="0" iyy="0.00020" iyz="0" izz="0.00010" />
    </inertial>
    <visual>
      <origin xyz="0 0 -0.002" rpy="0 0 0" />
      <geometry><box size="0.024 0.028 0.016" /></geometry>
      <material name="shell_white" />
    </visual>
    <visual>
      <origin xyz="0 0 -0.021" rpy="0 0 0" />
      <geometry><mesh filename="servo_1910.obj" scale="1 1 1" /></geometry>
      <material name="servo_silver" />
    </visual>
    <collision>
      <origin xyz="0 0 -0.018" rpy="0 0 0" />
      <geometry><box size="0.032 0.028 0.042" /></geometry>
    </collision>
  </link>

  <link name="right_foot">
    <inertial>
      <origin xyz="0.008 0 -0.022" rpy="0 0 0" />
      <mass value="0.14" />
      <inertia ixx="0.00011" ixy="0" ixz="0" iyy="0.00016" iyz="0" izz="0.00018" />
    </inertial>
    <visual>
      <origin xyz="0.006 0 0" rpy="0 0 0" />
      <geometry><mesh filename="foot_shell.obj" scale="1 1 1" /></geometry>
      <material name="duck_peach" />
    </visual>
    <visual>
      <origin xyz="0.006 0 0" rpy="0 0 0" />
      <geometry><mesh filename="foot_sole.obj" scale="1 1 1" /></geometry>
      <material name="duck_yellow" />
    </visual>
    <visual>
      <origin xyz="0.006 0 0.001" rpy="1.5708 0 0" />
      <geometry><cylinder radius="0.0072" length="0.045" /></geometry>
      <material name="shell_white" />
    </visual>
    <collision>
      <origin xyz="0.012 0 -0.024" rpy="0 0 0" />
      <geometry><box size="0.072 0.058 0.024" /></geometry>
    </collision>
  </link>

  <joint name="neck_pitch_joint" type="revolute">
    <parent link="torso" />
    <child link="neck_lower" />
    <origin xyz="0.012 0 0.152" rpy="0 0 0" />
    <axis xyz="0 1 0" />
    <limit lower="-0.55" upper="0.55" effort="5.0" velocity="4.5" />
  </joint>

  <joint name="head_pitch_joint" type="revolute">
    <parent link="neck_lower" />
    <child link="neck_upper" />
    <origin xyz="0 0 0.038" rpy="0 0 0" />
    <axis xyz="0 1 0" />
    <limit lower="-0.55" upper="0.55" effort="5.0" velocity="4.5" />
  </joint>

  <joint name="head_yaw_joint" type="revolute">
    <parent link="neck_upper" />
    <child link="head_yaw_link" />
    <origin xyz="0 0 0.038" rpy="0 0 0" />
    <axis xyz="0 0 1" />
    <limit lower="-0.95" upper="0.95" effort="5.0" velocity="4.5" />
  </joint>

  <joint name="head_roll_joint" type="revolute">
    <parent link="head_yaw_link" />
    <child link="head" />
    <origin xyz="0.004 0 0.002" rpy="0 0 0" />
    <axis xyz="1 0 0" />
    <limit lower="-0.40" upper="0.40" effort="5.0" velocity="4.5" />
  </joint>

  <joint name="beak_pitch_joint" type="revolute">
    <parent link="head" />
    <child link="beak_jaw" />
    <origin xyz="-0.022 0 0.018" rpy="0 0 0" />
    <axis xyz="0 1 0" />
    <limit lower="0.0" upper="0.38" effort="2.5" velocity="6.0" />
  </joint>

  <joint name="left_hip_yaw_joint" type="revolute">
    <parent link="torso" />
    <child link="left_hip_yaw" />
    <origin xyz="0 0.024 0.106" rpy="0 0 0" />
    <axis xyz="0 0 1" />
    <limit lower="-0.55" upper="0.55" effort="8.0" velocity="5.0" />
  </joint>

  <joint name="left_hip_roll_joint" type="revolute">
    <parent link="left_hip_yaw" />
    <child link="left_hip_roll" />
    <origin xyz="0 0 -0.010" rpy="0 0 0" />
    <axis xyz="1 0 0" />
    <limit lower="-0.45" upper="0.45" effort="8.0" velocity="5.0" />
  </joint>

  <joint name="left_hip_pitch_joint" type="revolute">
    <parent link="left_hip_roll" />
    <child link="left_thigh" />
    <origin xyz="0 0.028 0.002" rpy="0 0 0" />
    <axis xyz="0 1 0" />
    <limit lower="-1.05" upper="1.05" effort="12.0" velocity="5.0" />
  </joint>

  <joint name="left_knee_joint" type="revolute">
    <parent link="left_thigh" />
    <child link="left_shin" />
    <origin xyz="0 0 -0.026" rpy="0 0 0" />
    <axis xyz="0 1 0" />
    <limit lower="0.0" upper="1.65" effort="12.0" velocity="5.0" />
  </joint>

  <joint name="left_ankle_joint" type="revolute">
    <parent link="left_shin" />
    <child link="left_foot" />
    <origin xyz="0 0 -0.036" rpy="0 0 0" />
    <axis xyz="0 1 0" />
    <limit lower="-0.75" upper="0.75" effort="8.0" velocity="5.0" />
  </joint>

  <joint name="right_hip_yaw_joint" type="revolute">
    <parent link="torso" />
    <child link="right_hip_yaw" />
    <origin xyz="0 -0.024 0.106" rpy="0 0 0" />
    <axis xyz="0 0 1" />
    <limit lower="-0.55" upper="0.55" effort="8.0" velocity="5.0" />
  </joint>

  <joint name="right_hip_roll_joint" type="revolute">
    <parent link="right_hip_yaw" />
    <child link="right_hip_roll" />
    <origin xyz="0 0 -0.010" rpy="0 0 0" />
    <axis xyz="1 0 0" />
    <limit lower="-0.45" upper="0.45" effort="8.0" velocity="5.0" />
  </joint>

  <joint name="right_hip_pitch_joint" type="revolute">
    <parent link="right_hip_roll" />
    <child link="right_thigh" />
    <origin xyz="0 -0.028 0.002" rpy="0 0 0" />
    <axis xyz="0 1 0" />
    <limit lower="-1.05" upper="1.05" effort="12.0" velocity="5.0" />
  </joint>

  <joint name="right_knee_joint" type="revolute">
    <parent link="right_thigh" />
    <child link="right_shin" />
    <origin xyz="0 0 -0.026" rpy="0 0 0" />
    <axis xyz="0 1 0" />
    <limit lower="0.0" upper="1.65" effort="12.0" velocity="5.0" />
  </joint>

  <joint name="right_ankle_joint" type="revolute">
    <parent link="right_shin" />
    <child link="right_foot" />
    <origin xyz="0 0 -0.036" rpy="0 0 0" />
    <axis xyz="0 1 0" />
    <limit lower="-0.75" upper="0.75" effort="8.0" velocity="5.0" />
  </joint>
</robot>`;

  return {
    filename: "MicroduckBiped.urdf",
    title: "ROS URDF Animated 15-Servo XGO-Duck / Microduck Bipedal Robot",
    description:
      "Clean-room 15-DOF bipedal Microduck (10-DOF legs + 4-DOF neck/head + articulated beak) with companion Wavefront OBJ CAD shells, positive-definite inertia tensors, and live gait animation.",
    viewLabel: "Animated URDF Microduck 3D Kinematics & Joint Tree",
    code,
    companionFiles,
  };
}

// ── 10. ISO 10303-21 STEP AP214 Colored Assembly Generator ───────────────────

const XGO_DUCK_STEP_COLORS = {
  ShellWhite: [0.88, 0.88, 0.86] as const,
  FaceplateGray: [0.81, 0.81, 0.8] as const,
  DuckPeach: [0.86, 0.62, 0.44] as const,
  DuckYellow: [0.88, 0.79, 0.49] as const,
  ServoSilverGray: [0.62, 0.63, 0.64] as const,
  PelvisOliveGray: [0.44, 0.46, 0.43] as const,
  LensGlass: [0.26, 0.3, 0.35] as const,
} as const;

type XgoStepColorKey = keyof typeof XGO_DUCK_STEP_COLORS;

function buildBoxParametricMesh(sizeX: number, sizeY: number, sizeZ: number): ParametricMesh {
  const hx = sizeX * 0.5;
  const hy = sizeY * 0.5;
  const hz = sizeZ * 0.5;
  return {
    points: [
      [-hx, -hy, -hz],
      [hx, -hy, -hz],
      [hx, hy, -hz],
      [-hx, hy, -hz],
      [-hx, -hy, hz],
      [hx, -hy, hz],
      [hx, hy, hz],
      [-hx, hy, hz],
    ],
    faceCounts: [4, 4, 4, 4, 4, 4],
    faceIndices: [0, 3, 2, 1, 4, 5, 6, 7, 0, 1, 5, 4, 2, 3, 7, 6, 0, 4, 7, 3, 1, 2, 6, 5],
  };
}

export function buildXgoDuckStepExample(): {
  filename: string;
  title: string;
  description: string;
  viewLabel: string;
  code: string;
} {
  const m = buildXgoDuckMeshCatalog();

  let nextId = 1;
  const lines: string[] = [];
  const alloc = (): string => `#${nextId++}`;
  const emit = (id: string, body: string): string => {
    lines.push(`${id} = ${body};`);
    return id;
  };
  const fmtMm = (v: number): string => {
    const n = Math.abs(v) < 1e-6 ? 0 : v;
    return Number(n.toFixed(4)).toString();
  };
  const fmtDir = (v: number): string => {
    const n = Math.abs(v) < 1e-7 ? 0 : v;
    return Number(n.toFixed(6)).toString();
  };

  const pt = (x: number, y: number, z: number, name = ""): string =>
    emit(alloc(), `CARTESIAN_POINT('${name}',(${fmtMm(x)},${fmtMm(y)},${fmtMm(z)}))`);
  const dirCache = new Map<string, string>();
  const dir = (x: number, y: number, z: number, name = ""): string => {
    const fx = fmtDir(x);
    const fy = fmtDir(y);
    const fz = fmtDir(z);
    const key = `${name}|${fx},${fy},${fz}`;
    let id = dirCache.get(key);
    if (!id) {
      id = emit(alloc(), `DIRECTION('${name}',(${fx},${fy},${fz}))`);
      dirCache.set(key, id);
    }
    return id;
  };
  const frame = (origin: Vec3, zAxis: Vec3, xAxis: Vec3, name = ""): string =>
    emit(
      alloc(),
      `AXIS2_PLACEMENT_3D('${name}',${pt(origin[0], origin[1], origin[2])},${dir(zAxis[0], zAxis[1], zAxis[2])},${dir(xAxis[0], xAxis[1], xAxis[2])})`,
    );

  // Global AP214 application & geometric context
  const appCtx = emit(alloc(), `APPLICATION_CONTEXT('automotive design')`);
  const prodCtx = emit(alloc(), `PRODUCT_CONTEXT('',#${appCtx.slice(1)},'mechanical')`);
  const pdCtx = emit(alloc(), `PRODUCT_DEFINITION_CONTEXT('part definition',#${appCtx.slice(1)},'design')`);
  const lenUnit = emit(alloc(), `( LENGTH_UNIT() NAMED_UNIT(*) SI_UNIT(.MILLI.,.METRE.) )`);
  const angUnit = emit(alloc(), `( NAMED_UNIT(*) PLANE_ANGLE_UNIT() SI_UNIT($,.RADIAN.) )`);
  const sterUnit = emit(alloc(), `( NAMED_UNIT(*) SI_UNIT($,.STERADIAN.) SOLID_ANGLE_UNIT() )`);
  const uncert = emit(
    alloc(),
    `UNCERTAINTY_MEASURE_WITH_UNIT(LENGTH_MEASURE(1.0E-5),${lenUnit},'distance_accuracy_value','')`,
  );
  const geomCtx = emit(
    alloc(),
    `( GEOMETRIC_REPRESENTATION_CONTEXT(3) GLOBAL_UNCERTAINTY_ASSIGNED_CONTEXT((${uncert})) GLOBAL_UNIT_ASSIGNED_CONTEXT((${lenUnit},${angUnit},${sterUnit})) REPRESENTATION_CONTEXT('Context3D','3D') )`,
  );
  const originFrame = frame([0, 0, 0], [0, 0, 1], [1, 0, 0], "OriginFrame");

  // AP214 COLOUR_RGB presentation styles
  const styleByColor = new Map<XgoStepColorKey, string>();
  for (const [colorName, [r, g, b]] of Object.entries(XGO_DUCK_STEP_COLORS) as Array<
    [XgoStepColorKey, readonly [number, number, number]]
  >) {
    const col = emit(alloc(), `COLOUR_RGB('${colorName}',${r.toFixed(3)},${g.toFixed(3)},${b.toFixed(3)})`);
    const fac = emit(alloc(), `FILL_AREA_STYLE_COLOUR('${colorName}',${col})`);
    const fas = emit(alloc(), `FILL_AREA_STYLE('${colorName}',(${fac}))`);
    const ssfa = emit(alloc(), `SURFACE_STYLE_FILL_AREA(${fas})`);
    const sss = emit(alloc(), `SURFACE_SIDE_STYLE('${colorName}',(${ssfa}))`);
    const ssu = emit(alloc(), `SURFACE_STYLE_USAGE(.BOTH.,${sss})`);
    const psa = emit(alloc(), `PRESENTATION_STYLE_ASSIGNMENT((${ssu}))`);
    styleByColor.set(colorName, psa);
  }

  // Emit one or more watertight MANIFOLD_SOLID_BREP solids from a ParametricMesh (coords in meters -> mm).
  // Splits multi-part ParametricMeshes (e.g. headJaw + ear lugs, footShell + ankle cheeks) by connected
  // vertex components so every CLOSED_SHELL is a single connected manifold and retains its STYLED_ITEM color in OCCT.
  const emitMeshBreps = (mesh: ParametricMesh, solidName: string, colorKey: XgoStepColorKey): string[] => {
    // Deduplicate vertices in mm
    const uniqueVerts: Vec3[] = [];
    const vertMap = new Map<string, number>();
    const remap: number[] = [];
    for (const [mx, my, mz] of mesh.points) {
      const x = mx * 1000;
      const y = my * 1000;
      const z = mz * 1000;
      const key = `${Math.round(x * 1000)},${Math.round(y * 1000)},${Math.round(z * 1000)}`;
      let idx = vertMap.get(key);
      if (idx === undefined) {
        idx = uniqueVerts.length;
        uniqueVerts.push([x, y, z]);
        vertMap.set(key, idx);
      }
      remap.push(idx);
    }

    // Triangulate every face so every ADVANCED_FACE lies on an exact PLANE
    const allTris: Array<[number, number, number]> = [];
    let cursor = 0;
    for (const cnt of mesh.faceCounts) {
      if (cnt === 3) {
        allTris.push([
          remap[mesh.faceIndices[cursor]!]!,
          remap[mesh.faceIndices[cursor + 1]!]!,
          remap[mesh.faceIndices[cursor + 2]!]!,
        ]);
      } else if (cnt >= 4) {
        const i0 = remap[mesh.faceIndices[cursor]!]!;
        for (let k = 1; k + 1 < cnt; k++) {
          allTris.push([i0, remap[mesh.faceIndices[cursor + k]!]!, remap[mesh.faceIndices[cursor + k + 1]!]!]);
        }
      }
      cursor += cnt;
    }

    // Group triangles into connected components via Union-Find over vertex indices
    const parent = Array.from({ length: uniqueVerts.length }, (_, i) => i);
    const find = (x: number): number => {
      while (parent[x] !== x) {
        parent[x] = parent[parent[x]!]!;
        x = parent[x]!;
      }
      return x;
    };
    const unite = (a: number, b: number): void => {
      const ra = find(a);
      const rb = find(b);
      if (ra !== rb) parent[rb] = ra;
    };
    for (const [a, b, c] of allTris) {
      unite(a, b);
      unite(b, c);
    }
    const compMap = new Map<number, Array<[number, number, number]>>();
    for (const tri of allTris) {
      const root = find(tri[0]);
      let list = compMap.get(root);
      if (!list) {
        list = [];
        compMap.set(root, list);
      }
      list.push(tri);
    }

    const breps: string[] = [];
    let compIdx = 0;
    for (const tris of compMap.values()) {
      compIdx++;
      const compSuffix = compMap.size > 1 ? `_${compIdx}` : "";
      const compName = `${solidName}${compSuffix}`;
      const usedVerts = new Map<number, { cp: string; vp: string }>();
      const getVert = (vi: number) => {
        let entry = usedVerts.get(vi);
        if (!entry) {
          const [x, y, z] = uniqueVerts[vi]!;
          const cp = pt(x, y, z);
          const vp = emit(alloc(), `VERTEX_POINT('',${cp})`);
          entry = { cp, vp };
          usedVerts.set(vi, entry);
        }
        return entry;
      };

      const edgeCache = new Map<string, string>();
      const getOrientedEdge = (v0: number, v1: number): string => {
        const lo = Math.min(v0, v1);
        const hi = Math.max(v0, v1);
        const key = `${lo}_${hi}`;
        let ec = edgeCache.get(key);
        if (!ec) {
          const p0 = uniqueVerts[lo]!;
          const p1 = uniqueVerts[hi]!;
          const dx = p1[0] - p0[0];
          const dy = p1[1] - p0[1];
          const dz = p1[2] - p0[2];
          const len = Math.hypot(dx, dy, dz) || 1;
          const dId = dir(dx / len, dy / len, dz / len);
          const vecId = emit(alloc(), `VECTOR('',${dId},1.0)`);
          const lineId = emit(alloc(), `LINE('',${getVert(lo).cp},${vecId})`);
          ec = emit(alloc(), `EDGE_CURVE('',${getVert(lo).vp},${getVert(hi).vp},${lineId},.T.)`);
          edgeCache.set(key, ec);
        }
        return emit(alloc(), `ORIENTED_EDGE('',*,*,${ec},${v0 === lo ? ".T." : ".F."})`);
      };

      const faces: string[] = [];
      for (const [a, b, c] of tris) {
        if (a === b || b === c || a === c) continue;
        const pa = uniqueVerts[a]!;
        const pb = uniqueVerts[b]!;
        const pc = uniqueVerts[c]!;
        const ux = pb[0] - pa[0],
          uy = pb[1] - pa[1],
          uz = pb[2] - pa[2];
        const vx = pc[0] - pa[0],
          vy = pc[1] - pa[1],
          vz = pc[2] - pa[2];
        const nx = uy * vz - uz * vy;
        const ny = uz * vx - ux * vz;
        const nz = ux * vy - uy * vx;
        const nLen = Math.hypot(nx, ny, nz);
        if (nLen <= 1e-6) continue;
        const uLen = Math.hypot(ux, uy, uz) || 1;
        const oe0 = getOrientedEdge(a, b);
        const oe1 = getOrientedEdge(b, c);
        const oe2 = getOrientedEdge(c, a);
        const loop = emit(alloc(), `EDGE_LOOP('',(${oe0},${oe1},${oe2}))`);
        const bound = emit(alloc(), `FACE_OUTER_BOUND('',${loop},.T.)`);
        const fPlace = emit(
          alloc(),
          `AXIS2_PLACEMENT_3D('',${getVert(a).cp},${dir(nx / nLen, ny / nLen, nz / nLen)},${dir(ux / uLen, uy / uLen, uz / uLen)})`,
        );
        const plane = emit(alloc(), `PLANE('',${fPlace})`);
        faces.push(emit(alloc(), `ADVANCED_FACE('',(${bound}),${plane},.T.)`));
      }

      const shell = emit(alloc(), `CLOSED_SHELL('${compName}_Shell',(${faces.join(",")}))`);
      const brep = emit(alloc(), `MANIFOLD_SOLID_BREP('${compName}',${shell})`);
      emit(alloc(), `STYLED_ITEM('Styled_${compName}',(${styleByColor.get(colorKey)!}),${brep})`);
      breps.push(brep);
    }
    return breps;
  };

  // Emit an exact analytical STEP cylinder centered at [0,0,0] along axis "X" | "Y" | "Z" (dims in mm)
  const emitCylinderBrep = (
    solidName: string,
    radiusMm: number,
    heightMm: number,
    axis: "X" | "Y" | "Z",
    colorKey: XgoStepColorKey,
  ): string => {
    const half = heightMm * 0.5;
    const zDir: Vec3 = axis === "X" ? [1, 0, 0] : axis === "Y" ? [0, 1, 0] : [0, 0, 1];
    const xDir: Vec3 = axis === "X" ? [0, 1, 0] : axis === "Y" ? [0, 0, 1] : [1, 0, 0];
    const botCenter: Vec3 = [-zDir[0] * half, -zDir[1] * half, -zDir[2] * half];
    const topCenter: Vec3 = [zDir[0] * half, zDir[1] * half, zDir[2] * half];
    const botFrame = frame(botCenter, zDir, xDir);
    const topFrame = frame(topCenter, zDir, xDir);
    const botPlaneFrame = frame(botCenter, [-zDir[0], -zDir[1], -zDir[2]], xDir);

    const cylSurf = emit(alloc(), `CYLINDRICAL_SURFACE('',${botFrame},${fmtMm(radiusMm)})`);
    const botPlane = emit(alloc(), `PLANE('',${botPlaneFrame})`);
    const topPlane = emit(alloc(), `PLANE('',${topFrame})`);
    const botCirc = emit(alloc(), `CIRCLE('',${botFrame},${fmtMm(radiusMm)})`);
    const topCirc = emit(alloc(), `CIRCLE('',${topFrame},${fmtMm(radiusMm)})`);

    const pBot = pt(
      botCenter[0] + xDir[0] * radiusMm,
      botCenter[1] + xDir[1] * radiusMm,
      botCenter[2] + xDir[2] * radiusMm,
    );
    const pTop = pt(
      topCenter[0] + xDir[0] * radiusMm,
      topCenter[1] + xDir[1] * radiusMm,
      topCenter[2] + xDir[2] * radiusMm,
    );
    const vBot = emit(alloc(), `VERTEX_POINT('',${pBot})`);
    const vTop = emit(alloc(), `VERTEX_POINT('',${pTop})`);
    const ecBot = emit(alloc(), `EDGE_CURVE('',${vBot},${vBot},${botCirc},.T.)`);
    const ecTop = emit(alloc(), `EDGE_CURVE('',${vTop},${vTop},${topCirc},.T.)`);

    const oeBotT = emit(alloc(), `ORIENTED_EDGE('',*,*,${ecBot},.T.)`);
    const oeBotF = emit(alloc(), `ORIENTED_EDGE('',*,*,${ecBot},.F.)`);
    const oeTopT = emit(alloc(), `ORIENTED_EDGE('',*,*,${ecTop},.T.)`);
    const oeTopF = emit(alloc(), `ORIENTED_EDGE('',*,*,${ecTop},.F.)`);

    const lBot = emit(alloc(), `EDGE_LOOP('',(${oeBotF}))`);
    const lTop = emit(alloc(), `EDGE_LOOP('',(${oeTopT}))`);
    const lCyl1 = emit(alloc(), `EDGE_LOOP('',(${oeBotT}))`);
    const lCyl2 = emit(alloc(), `EDGE_LOOP('',(${oeTopF}))`);

    const fBot = emit(
      alloc(),
      `ADVANCED_FACE('',(${emit(alloc(), `FACE_OUTER_BOUND('',${lBot},.T.)`)}),${botPlane},.T.)`,
    );
    const fTop = emit(
      alloc(),
      `ADVANCED_FACE('',(${emit(alloc(), `FACE_OUTER_BOUND('',${lTop},.T.)`)}),${topPlane},.T.)`,
    );
    const fCyl = emit(
      alloc(),
      `ADVANCED_FACE('',(${emit(alloc(), `FACE_OUTER_BOUND('',${lCyl1},.T.)`)},${emit(alloc(), `FACE_BOUND('',${lCyl2},.T.)`)}),${cylSurf},.T.)`,
    );

    const shell = emit(alloc(), `CLOSED_SHELL('${solidName}_Shell',(${fBot},${fTop},${fCyl}))`);
    const brep = emit(alloc(), `MANIFOLD_SOLID_BREP('${solidName}',${shell})`);
    emit(alloc(), `STYLED_ITEM('Styled_${solidName}',(${styleByColor.get(colorKey)!}),${brep})`);
    return brep;
  };

  interface StepProductDef {
    pd: string;
    rep: string;
  }

  const createPartProducts = (
    code: string,
    name: string,
    brepIds: string | string[],
    subNames?: string[],
  ): StepProductDef[] => {
    const ids = Array.isArray(brepIds) ? brepIds : [brepIds];
    return ids.map((brepId, idx) => {
      const partName = subNames?.[idx] ?? (ids.length > 1 ? `${name}_${idx + 1}` : name);
      const partCode = ids.length > 1 ? `${code}_${idx + 1}` : code;
      const prod = emit(alloc(), `PRODUCT('${partCode}','${partName}','',(${prodCtx}))`);
      const pdf = emit(alloc(), `PRODUCT_DEFINITION_FORMATION('1','',${prod})`);
      const pd = emit(alloc(), `PRODUCT_DEFINITION('design','',${pdf},${pdCtx})`);
      const pds = emit(alloc(), `PRODUCT_DEFINITION_SHAPE('${partName}','',${pd})`);
      const rep = emit(
        alloc(),
        `ADVANCED_BREP_SHAPE_REPRESENTATION('${partName}',(${brepId},${originFrame}),${geomCtx})`,
      );
      emit(alloc(), `SHAPE_DEFINITION_REPRESENTATION(${pds},${rep})`);
      return { pd, rep };
    });
  };
  const createPartProduct = (code: string, name: string, brepId: string): StepProductDef =>
    createPartProducts(code, name, brepId)[0]!;

  const createAssemblyProduct = (code: string, name: string): StepProductDef => {
    const prod = emit(alloc(), `PRODUCT('${code}','${name}','',(${prodCtx}))`);
    const pdf = emit(alloc(), `PRODUCT_DEFINITION_FORMATION('1','',${prod})`);
    const pd = emit(alloc(), `PRODUCT_DEFINITION('design','',${pdf},${pdCtx})`);
    const pds = emit(alloc(), `PRODUCT_DEFINITION_SHAPE('${name}','',${pd})`);
    const rep = emit(alloc(), `SHAPE_REPRESENTATION('${name}',(${originFrame}),${geomCtx})`);
    emit(alloc(), `SHAPE_DEFINITION_REPRESENTATION(${pds},${rep})`);
    return { pd, rep };
  };

  let nauoCounter = 1;
  const attachChild = (
    parent: StepProductDef,
    child: StepProductDef,
    instanceName: string,
    translateMm: Vec3 = [0, 0, 0],
    zAxis: Vec3 = [0, 0, 1],
    xAxis: Vec3 = [1, 0, 0],
  ): void => {
    const targetFrame = frame(translateMm, zAxis, xAxis, `${instanceName}_Frame`);
    const nauo = emit(
      alloc(),
      `NEXT_ASSEMBLY_USAGE_OCCURRENCE('NAUO_${nauoCounter++}','${instanceName}','${instanceName}',${parent.pd},${child.pd},$)`,
    );
    const pds = emit(alloc(), `PRODUCT_DEFINITION_SHAPE('${instanceName}','',${nauo})`);
    const idt = emit(alloc(), `ITEM_DEFINED_TRANSFORMATION('IDT_${nauoCounter}','',${originFrame},${targetFrame})`);
    const srr = emit(
      alloc(),
      `(REPRESENTATION_RELATIONSHIP('','',${child.rep},${parent.rep}) REPRESENTATION_RELATIONSHIP_WITH_TRANSFORMATION(${idt}) SHAPE_REPRESENTATION_RELATIONSHIP())`,
    );
    emit(alloc(), `CONTEXT_DEPENDENT_SHAPE_REPRESENTATION(${srr},${pds})`);
  };

  // 1. Assembly Hierarchy Roots & Sub-Assemblies
  const rootAsm = createAssemblyProduct("MICRODUCK_BIPED", "MicroduckBiped");
  const headAsm = createAssemblyProduct("SUB_HEAD", "Head");
  const torsoAsm = createAssemblyProduct("SUB_TORSO", "Torso");
  const leftLegAsm = createAssemblyProduct("SUB_LEFT_LEG", "LeftLeg");
  const rightLegAsm = createAssemblyProduct("SUB_RIGHT_LEG", "RightLeg");
  const servosAsm = createAssemblyProduct("SUB_SERVOS", "Servos");

  attachChild(rootAsm, headAsm, "HeadAssembly");
  attachChild(rootAsm, torsoAsm, "TorsoAssembly");
  attachChild(rootAsm, leftLegAsm, "LeftLegAssembly");
  attachChild(rootAsm, rightLegAsm, "RightLegAssembly");
  attachChild(rootAsm, servosAsm, "ServosAssembly");

  // 2. Sculpted & Analytical Part Prototypes
  const pVisorHood = createPartProduct(
    "PRT_VISOR_HOOD",
    "VisorHood",
    emitMeshBreps(m.headHood, "VisorHood", "ShellWhite")[0]!,
  );
  const pFaceplate = createPartProduct(
    "PRT_FACEPLATE",
    "Faceplate",
    emitMeshBreps(m.faceplate, "Faceplate", "FaceplateGray")[0]!,
  );
  const pCameraBezel = createPartProduct(
    "PRT_CAM_BEZEL",
    "CameraBezel",
    emitMeshBreps(m.cameraBezel, "CameraBezel", "DuckYellow")[0]!,
  );
  const pCameraLens = createPartProduct(
    "PRT_CAM_LENS",
    "CameraLens",
    emitCylinderBrep("CameraLens", 12.7, 4.0, "X", "LensGlass"),
  );
  const pBeakJawParts = createPartProducts(
    "PRT_BEAK_JAW",
    "BeakJaw",
    emitMeshBreps(m.headJaw, "BeakJaw", "DuckPeach"),
    ["BeakJawPan", "CheekEarLug_L", "CheekEarLug_R"],
  );
  const pNeckCoupler = createPartProduct(
    "PRT_NECK_COUPLER",
    "NeckCoupler",
    emitMeshBreps(buildBoxParametricMesh(0.022, 0.032, 0.011), "NeckCoupler", "ShellWhite")[0]!,
  );
  const pHeadClevisYoke = createPartProduct(
    "PRT_HEAD_YOKE",
    "HeadClevisYoke",
    emitMeshBreps(buildBoxParametricMesh(0.0312, 0.0328, 0.0168), "HeadClevisYoke", "ServoSilverGray")[0]!,
  );
  const pHeadClevisHub = createPartProduct(
    "PRT_HEAD_HUB",
    "HeadClevisHub",
    emitCylinderBrep("HeadClevisHub", 10.5, 35.0, "Y", "ShellWhite"),
  );

  const pTorsoShell = createPartProduct(
    "PRT_TORSO_SHELL",
    "TorsoShell",
    emitMeshBreps(m.torsoShell, "TorsoShell", "ShellWhite")[0]!,
  );
  const pNeckLobe = createPartProduct(
    "PRT_NECK_LOBE",
    "NeckShoulderLobe",
    emitCylinderBrep("NeckShoulderLobe", 11.0, 18.0, "X", "ShellWhite"),
  );
  const pNeckBaseHorn = createPartProduct(
    "PRT_NECK_HORN",
    "NeckBaseHorn",
    emitCylinderBrep("NeckBaseHorn", 10.5, 44.0, "Y", "ShellWhite"),
  );
  const pPelvisPlate = createPartProduct(
    "PRT_PELVIS_PLATE",
    "PelvisPlate",
    emitMeshBreps(m.pelvisPlate, "PelvisPlate", "PelvisOliveGray")[0]!,
  );

  const pHipBarrel = createPartProduct(
    "PRT_HIP_BARREL",
    "HipBarrel",
    emitCylinderBrep("HipBarrel", 14.2, 32.0, "X", "ShellWhite"),
  );
  const pHipFrontHorn = createPartProduct(
    "PRT_HIP_HORN",
    "HipFrontHorn",
    emitCylinderBrep("HipFrontHorn", 10.5, 6.0, "X", "ShellWhite"),
  );
  const pHipCover = createPartProduct(
    "PRT_THIGH_COVER",
    "ThighCover",
    emitMeshBreps(m.hipCover, "ThighCover", "ShellWhite")[0]!,
  );
  const pKneeClevis = createPartProduct(
    "PRT_KNEE_CLEVIS",
    "KneeClevis",
    emitMeshBreps(buildBoxParametricMesh(0.024, 0.028, 0.016), "KneeClevis", "ShellWhite")[0]!,
  );
  const pFootShellParts = createPartProducts(
    "PRT_FOOT_SHELL",
    "FootShell",
    emitMeshBreps(m.footShell, "FootShell", "DuckPeach"),
    ["FootUpper", "AnkleCheek_L", "AnkleCheek_R"],
  );
  const pFootSole = createPartProduct(
    "PRT_FOOT_SOLE",
    "FootSole",
    emitMeshBreps(m.footSole, "FootSole", "DuckYellow")[0]!,
  );
  const pAnkleHub = createPartProduct(
    "PRT_ANKLE_HUB",
    "AnkleHub",
    emitCylinderBrep("AnkleHub", 7.2, 45.0, "Y", "ShellWhite"),
  );

  const pServo1910 = createPartProduct(
    "PRT_SERVO_1910",
    "Servo1910",
    emitMeshBreps(m.servo1910, "Servo1910", "ServoSilverGray")[0]!,
  );

  // 3. Place Instances into Sub-Assemblies (exact world coordinates in mm)
  // Head & Neck Sub-Assembly
  attachChild(headAsm, pVisorHood, "VisorHood", [16, 0, 230]);
  attachChild(headAsm, pFaceplate, "Faceplate", [16, 0, 230]);
  attachChild(headAsm, pCameraBezel, "CameraBezel", [16, 0, 230]);
  attachChild(headAsm, pCameraLens, "CameraLens", [78.5, 0, 272]);
  for (let i = 0; i < pBeakJawParts.length; i++) {
    attachChild(headAsm, pBeakJawParts[i]!, `BeakJaw_${i + 1}`, [16, 0, 230]);
  }
  attachChild(headAsm, pNeckCoupler, "NeckMidCoupler", [15, 0, 187]);
  attachChild(headAsm, pHeadClevisYoke, "HeadClevisYoke", [12, 0, 223]);
  attachChild(headAsm, pHeadClevisHub, "HeadClevisHub", [12, 0, 223]);

  // Torso & Pelvis Sub-Assembly
  attachChild(torsoAsm, pTorsoShell, "TorsoShell", [0, 0, 0]);
  attachChild(torsoAsm, pNeckLobe, "NeckShoulderLobe_L", [2, 19, 155]);
  attachChild(torsoAsm, pNeckLobe, "NeckShoulderLobe_R", [2, -19, 155]);
  attachChild(torsoAsm, pNeckBaseHorn, "NeckBaseHorn", [11, 0, 154]);
  attachChild(torsoAsm, pPelvisPlate, "PelvisPlate_L", [14, 22, 90]);
  attachChild(torsoAsm, pPelvisPlate, "PelvisPlate_R", [14, -22, 90]);

  // Left Leg Sub-Assembly
  attachChild(leftLegAsm, pHipBarrel, "LeftHipBarrel", [5, 24, 96]);
  attachChild(leftLegAsm, pHipFrontHorn, "LeftHipFrontHorn", [22, 24, 96]);
  attachChild(leftLegAsm, pHipCover, "LeftThighCover", [2, 68, 96]);
  attachChild(leftLegAsm, pKneeClevis, "LeftKneeClevis", [0, 52, 70]);
  for (let i = 0; i < pFootShellParts.length; i++) {
    attachChild(leftLegAsm, pFootShellParts[i]!, `LeftFootShell_${i + 1}`, [6, 52, 36]);
  }
  attachChild(leftLegAsm, pFootSole, "LeftFootSole", [6, 52, 36]);
  attachChild(leftLegAsm, pAnkleHub, "LeftAnkleHub", [6, 52, 37]);

  // Right Leg Sub-Assembly
  attachChild(rightLegAsm, pHipBarrel, "RightHipBarrel", [5, -24, 96]);
  attachChild(rightLegAsm, pHipFrontHorn, "RightHipFrontHorn", [22, -24, 96]);
  attachChild(rightLegAsm, pHipCover, "RightThighCover", [2, -68, 96]);
  attachChild(rightLegAsm, pKneeClevis, "RightKneeClevis", [0, -52, 70]);
  for (let i = 0; i < pFootShellParts.length; i++) {
    attachChild(rightLegAsm, pFootShellParts[i]!, `RightFootShell_${i + 1}`, [6, -52, 36]);
  }
  attachChild(rightLegAsm, pFootSole, "RightFootSole", [6, -52, 36]);
  attachChild(rightLegAsm, pAnkleHub, "RightAnkleHub", [6, -52, 37]);

  // 8x Instanced Feetech 1910 Serial Bus Servos
  attachChild(servosAsm, pServo1910, "Servo_PelvisLeft", [-3, 22, 94]);
  attachChild(servosAsm, pServo1910, "Servo_PelvisRight", [-3, -22, 94]);
  attachChild(servosAsm, pServo1910, "Servo_NeckLower", [12, 0, 168]);
  attachChild(servosAsm, pServo1910, "Servo_NeckUpper", [12, 0, 206]);
  attachChild(servosAsm, pServo1910, "Servo_LeftHipPitch", [0, 50, 98], [0, -1, 0], [1, 0, 0]);
  attachChild(servosAsm, pServo1910, "Servo_LeftAnkle", [0, 52, 51]);
  attachChild(servosAsm, pServo1910, "Servo_RightHipPitch", [0, -50, 98], [0, -1, 0], [1, 0, 0]);
  attachChild(servosAsm, pServo1910, "Servo_RightAnkle", [0, -52, 51]);

  const code = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ModelScript ISO 10303-21 AP214 Colored 15-Servo XGO-Duck / Microduck Assembly'),'2;1');
FILE_NAME('MicroduckBiped.step','2026-04-01T12:00:00',('ModelScript'),(''),'','','');
FILE_SCHEMA(('AUTOMOTIVE_DESIGN { 1 0 10303 214 1 1 1 1 }'));
ENDSEC;
DATA;
${lines.join("\n")}
ENDSEC;
END-ISO-10303-21;`;

  return {
    filename: "MicroduckBiped.step",
    title: "ISO 10303-21 STEP AP214 Colored 15-Servo XGO-Duck / Microduck Assembly",
    description:
      "Multi-part ISO 10303-21 STEP AP214 assembly of the 15-servo Microduck robot with hierarchical NEXT_ASSEMBLY_USAGE_OCCURRENCE sub-assemblies (Head, Torso, LeftLeg, RightLeg, Servos), COLOUR_RGB materials, and toggleable components.",
    viewLabel: "3D STEP AP214 Microduck Assembly & Component Tree",
    code,
  };
}

// ── 11. Pure Self-Contained Parametric OpenSCAD Generator ────────────────────

export function buildXgoDuckScadExample(): {
  filename: string;
  title: string;
  description: string;
  viewLabel: string;
  code: string;
} {
  const code = `// Parametric 15-Servo XGO-Duck / Microduck Bipedal Robot (Pure Self-Contained OpenSCAD)
// All dimensions in millimeters (mm) matching MicroduckBiped.usda & MicroduckBiped.step

$fn = 24;

// Editable Pose & Stance Parameters
head_pitch_deg = 0;
head_yaw_deg   = 0;
beak_open_deg  = 4;
stance_half_w  = 52;
hip_pitch_deg  = 0;
knee_bend_deg  = 4;
ankle_pitch_deg = -4;

// Official XGO-Duck / Microduck Material Palette
shell_white    = [0.88, 0.88, 0.86, 1.0];
faceplate_gray = [0.81, 0.81, 0.80, 1.0];
duck_peach     = [0.86, 0.62, 0.44, 1.0];
duck_yellow    = [0.88, 0.79, 0.49, 1.0];
servo_silver   = [0.62, 0.63, 0.64, 1.0];
pelvis_olive   = [0.44, 0.46, 0.43, 1.0];
lens_glass     = [0.26, 0.30, 0.35, 1.0];

module rounded_box(sx, sy, sz, r) {
  hx = max(0.5, sx / 2 - r);
  hy = max(0.5, sy / 2 - r);
  hz = max(0.5, sz / 2 - r);
  hull() {
    for (x = [-hx, hx], y = [-hy, hy], z = [-hz, hz]) {
      translate([x, y, z]) sphere(r = r);
    }
  }
}

module servo_1910() {
  color(servo_silver)
    rounded_box(30, 24, 34, 2.5);
}

module pelvis_plate() {
  color(pelvis_olive)
    rounded_box(6, 32, 42, 2.5);
}

module hip_cover() {
  color(shell_white)
    hull() {
      translate([16, 0, 8]) rotate([90, 0, 0]) cylinder(h = 10, r = 9, center = true);
      translate([-13, 0, 8]) rotate([90, 0, 0]) cylinder(h = 10, r = 9, center = true);
      translate([-11, 0, -21]) rotate([90, 0, 0]) cylinder(h = 10, r = 10, center = true);
    }
}

module duck_foot() {
  // Cushioned butter-yellow sole
  color(duck_yellow)
    hull() {
      translate([-15,  10, -31]) cylinder(h = 10, r = 13, center = true);
      translate([-15, -10, -31]) cylinder(h = 10, r = 13, center = true);
      translate([ 29,  14, -31]) cylinder(h = 10, r = 15, center = true);
      translate([ 29, -14, -31]) cylinder(h = 10, r = 15, center = true);
    }

  // Warm-peach sloped upper foot shell + ankle cheeks
  color(duck_peach) {
    hull() {
      translate([-15,  10, -21]) cylinder(h = 8, r = 12, center = true);
      translate([-15, -10, -21]) cylinder(h = 8, r = 12, center = true);
      translate([ 29,  14, -22]) cylinder(h = 6, r = 13.5, center = true);
      translate([ 29, -14, -22]) cylinder(h = 6, r = 13.5, center = true);
    }
    for (s = [-1, 1]) {
      translate([1, s * 17.8, -7])
        hull() {
          translate([-14, 0, -8]) rotate([90, 0, 0]) cylinder(h = 7, r = 5, center = true);
          translate([ 16, 0, -8]) rotate([90, 0, 0]) cylinder(h = 7, r = 5, center = true);
          translate([  0, 0,  8]) rotate([90, 0, 0]) cylinder(h = 7, r = 10.5, center = true);
        }
    }
  }

  // White ankle axle hub
  color(shell_white)
    translate([0, 0, 1])
      rotate([90, 0, 0])
        cylinder(h = 45, r = 7.2, center = true);
}

module head_assembly() {
  // Teardrop arched white visor hood with recessed front pocket
  color(shell_white)
    difference() {
      hull() {
        translate([-46, 0, 30]) rotate([90, 0, 0]) cylinder(h = 56, r = 18, center = true);
        translate([-46, 0, 18]) rounded_box(42, 76, 12, 5);
        translate([ 42, 0, 44]) rotate([90, 0, 0]) cylinder(h = 62, r = 32, center = true);
        translate([ 42, 0, 20]) rounded_box(48, 90, 16, 6);
      }
      translate([66, 0, 42])
        rounded_box(16, 81, 56, 6);
    }

  // Recessed light-gray faceplate
  color(faceplate_gray)
    translate([58.5, 0, 42])
      rounded_box(3, 81, 55, 5);

  // Hollow butter-yellow camera bezel ring
  color(duck_yellow)
    translate([64, 0, 42])
      rotate([0, 90, 0])
        difference() {
          cylinder(h = 12, r = 21.5, center = true);
          cylinder(h = 15, r = 12.8, center = true);
        }

  // Dark optical lens glass
  color(lens_glass)
    translate([62.5, 0, 42])
      rotate([0, 90, 0])
        cylinder(h = 4, r = 12.7, center = true);

  // Articulated warm-peach lower beak pan & cheek ear-lugs
  translate([-22, 0, 18])
    rotate([0, beak_open_deg, 0])
      translate([22, 0, -18])
        color(duck_peach) {
          translate([-1, 0, 3.5])
            rounded_box(134, 90.4, 17, 6);
          for (s = [-1, 1]) {
            translate([-22, s * 45.8, 10])
              rotate([0, -15, 0])
                hull() {
                  translate([0, 0, 0]) rounded_box(26, 6.5, 6, 2);
                  translate([0, 0, 20]) rotate([90, 0, 0]) cylinder(h = 6.5, r = 11.5, center = true);
                }
          }
        }
}

module torso_assembly() {
  color(shell_white) {
    translate([-21, 0, 134]) rounded_box(74, 96, 48, 11);
    for (s = [-1, 1]) {
      translate([2, s * 19, 155]) rotate([0, 90, 0]) cylinder(h = 18, r = 11, center = true);
    }
    translate([11, 0, 154]) rotate([90, 0, 0]) cylinder(h = 44, r = 10.5, center = true);
  }

  for (s = [-1, 1]) {
    translate([-3, s * 22, 94]) servo_1910();
    translate([14, s * 22, 90]) pelvis_plate();
  }
}

module leg_assembly(side) {
  translate([0, side * 24, 106]) {
    translate([0, 0, -10]) {
      color(shell_white) {
        translate([5, 0, 0]) rotate([0, 90, 0]) cylinder(h = 32, r = 14.2, center = true);
        translate([22, 0, 0]) rotate([0, 90, 0]) cylinder(h = 6, r = 10.5, center = true);
      }
      translate([0, side * (stance_half_w - 24), 2])
        rotate([0, hip_pitch_deg, 0]) {
          translate([0, -side * 2, 0]) rotate([90, 0, 0]) servo_1910();
          translate([2, side * 16, -2]) hip_cover();

          translate([0, 0, -26])
            rotate([0, knee_bend_deg, 0]) {
              color(shell_white) translate([0, 0, -2]) rounded_box(24, 28, 16, 2);
              translate([0, 0, -21]) servo_1910();

              translate([0, 0, -36])
                rotate([0, ankle_pitch_deg, 0])
                  translate([6, 0, 0])
                    duck_foot();
            }
        }
    }
  }
}

// Assemble Complete Microduck Biped
torso_assembly();

// 2-DOF Neck + Head Chain
translate([12, 0, 152])
  rotate([0, head_pitch_deg, 0]) {
    translate([0, 0, 16]) servo_1910();
    color(shell_white) translate([3, 0, 35]) rounded_box(22, 32, 11, 2);
    translate([0, 0, 38]) {
      translate([0, 0, 16]) servo_1910();
      color(servo_silver) translate([0, 0, 33]) rounded_box(31.2, 32.8, 16.8, 2);
      color(shell_white) translate([0, 0, 33]) rotate([90, 0, 0]) cylinder(h = 35, r = 10.5, center = true);
      translate([4, 0, 40])
        rotate([0, 0, head_yaw_deg])
          head_assembly();
    }
  }

// Left & Right 5-DOF Legs
leg_assembly(1);
leg_assembly(-1);
`;

  return {
    filename: "MicroduckBiped.scad",
    title: "Parametric OpenSCAD 15-Servo XGO-Duck / Microduck Bipedal Robot",
    description:
      "Pure self-contained parametric OpenSCAD assembly of the 15-servo Microduck robot with editable pose/stance parameters, CSG hull visor hood, hollow camera bezel, articulated beak, and color-matched sub-assemblies.",
    viewLabel: "3D Parametric CSG Microduck & Boolean Tree",
    code,
  };
}
