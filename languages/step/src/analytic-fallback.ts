// SPDX-License-Identifier: AGPL-3.0-or-later

import type { OcctMesh } from "./occt-tessellator.js";
import { scanStepEntities, type StepEntity } from "./schema.js";
import { splitStepArgs, type Vec3 } from "./step-utils.js";

interface Frame3D {
  origin: Vec3;
  xAxis: Vec3;
  yAxis: Vec3;
  zAxis: Vec3;
}

interface RawMeshData {
  vertices: Float32Array;
  normals: Float32Array;
  indices: Uint32Array;
}

const DEFAULT_PALETTE: readonly [number, number, number][] = [
  [0.38, 0.56, 0.78],
  [0.29, 0.72, 0.78],
  [0.85, 0.58, 0.25],
  [0.52, 0.75, 0.44],
  [0.72, 0.48, 0.78],
  [0.82, 0.44, 0.42],
];

function parseStepStr(raw: string | undefined): string {
  if (!raw) return "";
  const t = raw.trim();
  if (t.startsWith("'") && t.endsWith("'")) {
    return t.slice(1, -1).replace(/''/g, "'");
  }
  return t;
}

function parseTuple3(raw: string | undefined): Vec3 | null {
  if (!raw) return null;
  const t = raw.trim();
  const inner = t.startsWith("(") && t.endsWith(")") ? t.slice(1, -1) : t;
  const parts = splitStepArgs(inner);
  if (parts.length < 2) return null;
  const x = Number(parts[0]);
  const y = Number(parts[1]);
  const z = parts.length >= 3 ? Number(parts[2]) : 0;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return [x, y, z];
}

function parseNum(raw: string | undefined): number | null {
  if (!raw) return null;
  const v = Number(raw.trim());
  return Number.isFinite(v) ? v : null;
}

function dot(a: Vec3, b: Vec3): number {
  return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross(a: Vec3, b: Vec3): Vec3 {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function sub(a: Vec3, b: Vec3): Vec3 {
  return [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
}

function scale(v: Vec3, s: number): Vec3 {
  return [v[0] * s, v[1] * s, v[2] * s];
}

function normalize(v: Vec3, fallback: Vec3 = [0, 0, 1]): Vec3 {
  const len = Math.hypot(v[0], v[1], v[2]);
  if (len <= 1e-12 || !Number.isFinite(len)) return fallback;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function buildOrthonormalFrame(origin: Vec3, zRaw?: Vec3, xRaw?: Vec3): Frame3D {
  const zAxis = normalize(zRaw ?? [0, 0, 1], [0, 0, 1]);
  const seedX: Vec3 = xRaw ?? (Math.abs(zAxis[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0]);
  const proj = scale(zAxis, dot(seedX, zAxis));
  let xAxis = sub(seedX, proj);
  if (Math.hypot(xAxis[0], xAxis[1], xAxis[2]) <= 1e-9) {
    const alt: Vec3 = Math.abs(zAxis[0]) < 0.9 ? [1, 0, 0] : [0, 1, 0];
    xAxis = sub(alt, scale(zAxis, dot(alt, zAxis)));
  }
  xAxis = normalize(xAxis, [1, 0, 0]);
  const yAxis = normalize(cross(zAxis, xAxis), [0, 1, 0]);
  return { origin, xAxis, yAxis, zAxis };
}

function localToWorld(frame: Frame3D, lx: number, ly: number, lz: number): Vec3 {
  return [
    frame.origin[0] + frame.xAxis[0] * lx + frame.yAxis[0] * ly + frame.zAxis[0] * lz,
    frame.origin[1] + frame.xAxis[1] * lx + frame.yAxis[1] * ly + frame.zAxis[1] * lz,
    frame.origin[2] + frame.xAxis[2] * lx + frame.yAxis[2] * ly + frame.zAxis[2] * lz,
  ];
}

function dirToWorld(frame: Frame3D, lx: number, ly: number, lz: number): Vec3 {
  return normalize([
    frame.xAxis[0] * lx + frame.yAxis[0] * ly + frame.zAxis[0] * lz,
    frame.xAxis[1] * lx + frame.yAxis[1] * ly + frame.zAxis[1] * lz,
    frame.xAxis[2] * lx + frame.yAxis[2] * ly + frame.zAxis[2] * lz,
  ]);
}

class MeshBuilder {
  private readonly verts: number[] = [];
  private readonly norms: number[] = [];
  private readonly idxs: number[] = [];

  addVertex(pos: Vec3, norm: Vec3): number {
    const index = this.verts.length / 3;
    this.verts.push(pos[0], pos[1], pos[2]);
    this.norms.push(norm[0], norm[1], norm[2]);
    return index;
  }

  addTriangle(a: number, b: number, c: number): void {
    this.idxs.push(a, b, c);
  }

  addQuad(a: number, b: number, c: number, d: number): void {
    this.idxs.push(a, b, c, a, c, d);
  }

  addFlatQuad(p0: Vec3, p1: Vec3, p2: Vec3, p3: Vec3, norm: Vec3): void {
    const i0 = this.addVertex(p0, norm);
    const i1 = this.addVertex(p1, norm);
    const i2 = this.addVertex(p2, norm);
    const i3 = this.addVertex(p3, norm);
    this.addQuad(i0, i1, i2, i3);
  }

  build(): RawMeshData {
    return {
      vertices: new Float32Array(this.verts),
      normals: new Float32Array(this.norms),
      indices: new Uint32Array(this.idxs),
    };
  }
}

function buildFrustumMesh(
  frame: Frame3D,
  rBottom: number,
  rTop: number,
  height: number,
  zStart: number,
  segments: number,
): RawMeshData {
  const builder = new MeshBuilder();
  const segs = Math.max(8, segments);
  const z0 = zStart;
  const z1 = zStart + height;
  const dr = rBottom - rTop;
  const slopeLen = Math.hypot(height, dr) || 1;
  const nr = height / slopeLen;
  const nz = dr / slopeLen;

  const sideBot: number[] = [];
  const sideTop: number[] = [];
  for (let i = 0; i <= segs; i++) {
    const theta = (i / segs) * Math.PI * 2;
    const cos = Math.cos(theta);
    const sin = Math.sin(theta);
    const n = dirToWorld(frame, cos * nr, sin * nr, nz);
    sideBot.push(builder.addVertex(localToWorld(frame, rBottom * cos, rBottom * sin, z0), n));
    sideTop.push(builder.addVertex(localToWorld(frame, rTop * cos, rTop * sin, z1), n));
  }
  for (let i = 0; i < segs; i++) {
    builder.addQuad(sideBot[i]!, sideBot[i + 1]!, sideTop[i + 1]!, sideTop[i]!);
  }

  // Bottom cap (outward normal = -zAxis)
  if (rBottom > 1e-6) {
    const nBot = scale(frame.zAxis, -1);
    const center = builder.addVertex(localToWorld(frame, 0, 0, z0), nBot);
    const ring: number[] = [];
    for (let i = 0; i <= segs; i++) {
      const theta = (i / segs) * Math.PI * 2;
      ring.push(builder.addVertex(localToWorld(frame, rBottom * Math.cos(theta), rBottom * Math.sin(theta), z0), nBot));
    }
    for (let i = 0; i < segs; i++) {
      builder.addTriangle(center, ring[i + 1]!, ring[i]!);
    }
  }

  // Top cap (outward normal = +zAxis)
  if (rTop > 1e-6) {
    const nTop = frame.zAxis;
    const center = builder.addVertex(localToWorld(frame, 0, 0, z1), nTop);
    const ring: number[] = [];
    for (let i = 0; i <= segs; i++) {
      const theta = (i / segs) * Math.PI * 2;
      ring.push(builder.addVertex(localToWorld(frame, rTop * Math.cos(theta), rTop * Math.sin(theta), z1), nTop));
    }
    for (let i = 0; i < segs; i++) {
      builder.addTriangle(center, ring[i]!, ring[i + 1]!);
    }
  }

  return builder.build();
}

function buildSphereMesh(origin: Vec3, radius: number, segments: number): RawMeshData {
  const builder = new MeshBuilder();
  const stacks = Math.max(8, Math.floor(segments / 2));
  const slices = Math.max(12, segments);
  const grid: number[][] = [];

  for (let lat = 0; lat <= stacks; lat++) {
    const phi = (lat / stacks) * Math.PI;
    const sinPhi = Math.sin(phi);
    const cosPhi = Math.cos(phi);
    const row: number[] = [];
    for (let lon = 0; lon <= slices; lon++) {
      const theta = (lon / slices) * Math.PI * 2;
      const nx = sinPhi * Math.cos(theta);
      const ny = sinPhi * Math.sin(theta);
      const nz = cosPhi;
      const pos: Vec3 = [origin[0] + radius * nx, origin[1] + radius * ny, origin[2] + radius * nz];
      row.push(builder.addVertex(pos, [nx, ny, nz]));
    }
    grid.push(row);
  }

  for (let lat = 0; lat < stacks; lat++) {
    for (let lon = 0; lon < slices; lon++) {
      const a = grid[lat]![lon]!;
      const b = grid[lat + 1]![lon]!;
      const c = grid[lat + 1]![lon + 1]!;
      const d = grid[lat]![lon + 1]!;
      if (lat !== 0) builder.addTriangle(a, b, d);
      if (lat !== stacks - 1) builder.addTriangle(b, c, d);
    }
  }

  return builder.build();
}

function buildTorusMesh(frame: Frame3D, majorR: number, minorR: number, segments: number): RawMeshData {
  const builder = new MeshBuilder();
  const uSegs = Math.max(12, segments);
  const vSegs = Math.max(10, Math.floor(segments * 0.75));
  const grid: number[][] = [];

  for (let i = 0; i <= uSegs; i++) {
    const u = (i / uSegs) * Math.PI * 2;
    const cosU = Math.cos(u);
    const sinU = Math.sin(u);
    const row: number[] = [];
    for (let j = 0; j <= vSegs; j++) {
      const v = (j / vSegs) * Math.PI * 2;
      const cosV = Math.cos(v);
      const sinV = Math.sin(v);
      const r = majorR + minorR * cosV;
      const pos = localToWorld(frame, r * cosU, r * sinU, minorR * sinV);
      const norm = dirToWorld(frame, cosV * cosU, cosV * sinU, sinV);
      row.push(builder.addVertex(pos, norm));
    }
    grid.push(row);
  }

  for (let i = 0; i < uSegs; i++) {
    for (let j = 0; j < vSegs; j++) {
      const a = grid[i]![j]!;
      const b = grid[i + 1]![j]!;
      const c = grid[i + 1]![j + 1]!;
      const d = grid[i]![j + 1]!;
      builder.addQuad(a, b, c, d);
    }
  }

  return builder.build();
}

function buildOrientedBoxMesh(
  frame: Frame3D,
  minX: number,
  maxX: number,
  minY: number,
  maxY: number,
  minZ: number,
  maxZ: number,
): RawMeshData {
  const builder = new MeshBuilder();
  const p = (x: number, y: number, z: number) => localToWorld(frame, x, y, z);
  const c000 = p(minX, minY, minZ);
  const c100 = p(maxX, minY, minZ);
  const c110 = p(maxX, maxY, minZ);
  const c010 = p(minX, maxY, minZ);
  const c001 = p(minX, minY, maxZ);
  const c101 = p(maxX, minY, maxZ);
  const c111 = p(maxX, maxY, maxZ);
  const c011 = p(minX, maxY, maxZ);

  builder.addFlatQuad(c000, c010, c110, c100, scale(frame.zAxis, -1)); // -Z
  builder.addFlatQuad(c001, c101, c111, c011, frame.zAxis); // +Z
  builder.addFlatQuad(c000, c100, c101, c001, scale(frame.yAxis, -1)); // -Y
  builder.addFlatQuad(c010, c011, c111, c110, frame.yAxis); // +Y
  builder.addFlatQuad(c000, c001, c011, c010, scale(frame.xAxis, -1)); // -X
  builder.addFlatQuad(c100, c110, c111, c101, frame.xAxis); // +X
  return builder.build();
}

function toOcctMesh(name: string, raw: RawMeshData, color: [number, number, number]): OcctMesh {
  return {
    name,
    color,
    fromOcct: false,
    attributes: {
      position: { array: raw.vertices },
      normal: { array: raw.normals },
    },
    index: { array: raw.indices },
  };
}

interface ParsedCylSpec {
  index: number;
  name: string;
  frame: Frame3D;
  radius: number;
}

/**
 * Synthesizes 3D triangular meshes for lightweight / analytic ISO 10303-21 STEP files
 * (unbounded `CYLINDRICAL_SURFACE`, `CONICAL_SURFACE`, `SPHERICAL_SURFACE`, `TOROIDAL_SURFACE`,
 * `PLANE`, `CIRCLE`, and `CARTESIAN_POINT` clouds) when OpenCascade returns 0 B-Rep meshes.
 */
export function synthesizeAnalyticStepMeshes(stepText: string, segments = 24): OcctMesh[] {
  const entities = scanStepEntities(stepText);
  if (entities.length === 0) return [];

  const points = new Map<string, Vec3>();
  const directions = new Map<string, Vec3>();
  const frames = new Map<string, Frame3D>();
  let fallbackName = "";

  for (const ent of entities) {
    const args = splitStepArgs(ent.args);
    if (ent.type === "CARTESIAN_POINT") {
      const pt = parseTuple3(args[1]);
      if (pt) points.set(ent.id, pt);
    } else if (ent.type === "DIRECTION") {
      const dir = parseTuple3(args[1]);
      if (dir) directions.set(ent.id, normalize(dir));
    } else if (!fallbackName && ent.type === "PRODUCT") {
      fallbackName = parseStepStr(args[1]) || parseStepStr(args[0]);
    } else if (!fallbackName && ent.type === "SHAPE_REPRESENTATION") {
      fallbackName = parseStepStr(args[0]);
    }
  }

  for (const ent of entities) {
    if (ent.type === "AXIS2_PLACEMENT_3D") {
      const args = splitStepArgs(ent.args);
      const origin = points.get(args[1] ?? "") ?? [0, 0, 0];
      const zDir = args[2] ? directions.get(args[2]) : undefined;
      const xDir = args[3] ? directions.get(args[3]) : undefined;
      frames.set(ent.id, buildOrthonormalFrame(origin, zDir, xDir));
    }
  }

  // Compute global point cloud bounds for plane/box sizing
  let minX = Infinity;
  let minY = Infinity;
  let minZ = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  let maxZ = -Infinity;
  for (const pt of points.values()) {
    if (pt[0] < minX) minX = pt[0];
    if (pt[1] < minY) minY = pt[1];
    if (pt[2] < minZ) minZ = pt[2];
    if (pt[0] > maxX) maxX = pt[0];
    if (pt[1] > maxY) maxY = pt[1];
    if (pt[2] > maxZ) maxZ = pt[2];
  }
  const hasPoints = Number.isFinite(minX);
  const dx = hasPoints ? maxX - minX : 0;
  const dy = hasPoints ? maxY - minY : 0;
  const dz = hasPoints ? maxZ - minZ : 0;
  const sceneSpan = hasPoints ? Math.max(dx, dy, dz, 10) : 40;

  const cylSpecs: ParsedCylSpec[] = [];
  const otherEntities: StepEntity[] = [];
  let hasCurvedOrCircle = false;

  for (const ent of entities) {
    if (ent.type === "CYLINDRICAL_SURFACE") {
      hasCurvedOrCircle = true;
      const args = splitStepArgs(ent.args);
      const frame = frames.get(args[1] ?? "") ?? buildOrthonormalFrame([0, 0, 0]);
      const radius = Math.abs(parseNum(args[2]) ?? 10);
      if (radius > 1e-6) {
        cylSpecs.push({
          index: cylSpecs.length,
          name: parseStepStr(args[0]) || `Cylinder_${cylSpecs.length + 1}`,
          frame,
          radius,
        });
      }
    } else if (
      ent.type === "CONICAL_SURFACE" ||
      ent.type === "SPHERICAL_SURFACE" ||
      ent.type === "TOROIDAL_SURFACE" ||
      ent.type === "CIRCLE" ||
      ent.type === "PLANE"
    ) {
      if (ent.type !== "PLANE") hasCurvedOrCircle = true;
      otherEntities.push(ent);
    }
  }

  const out: OcctMesh[] = [];
  let colorIdx = 0;
  const nextColor = (): [number, number, number] => DEFAULT_PALETTE[colorIdx++ % DEFAULT_PALETTE.length]!;

  // Resolve cylinder heights smartly: stack along shared axes or step concentric cylinders
  if (cylSpecs.length > 0) {
    const groups: ParsedCylSpec[][] = [];
    for (const spec of cylSpecs) {
      const existingGroup = groups.find((g) => Math.abs(dot(g[0]!.frame.zAxis, spec.frame.zAxis)) > 0.99);
      if (existingGroup) existingGroup.push(spec);
      else groups.push([spec]);
    }

    for (const group of groups) {
      const refAxis = group[0]!.frame.zAxis;
      const stations = [...new Set(group.map((c) => Math.round(dot(c.frame.origin, refAxis) * 1e4) / 1e4))].sort(
        (a, b) => a - b,
      );

      // Group cylinders at identical axial stations (concentric features)
      for (const spec of group) {
        const s = Math.round(dot(spec.frame.origin, refAxis) * 1e4) / 1e4;
        const stationIdx = stations.indexOf(s);
        const alignedSign = dot(spec.frame.zAxis, refAxis) >= 0 ? 1 : -1;
        const nextStation = alignedSign > 0 ? stations[stationIdx + 1] : stations[stationIdx - 1];
        const concentric = group.filter((c) => Math.round(dot(c.frame.origin, refAxis) * 1e4) / 1e4 === s);

        let height: number;
        if (nextStation !== undefined && concentric.length === 1) {
          height = Math.max(4, Math.abs(nextStation - s));
        } else if (concentric.length > 1) {
          // Stepped heights ordered by radius descending so inner bores/hubs protrude above outer flanges
          const byRadiusDesc = [...concentric].sort((a, b) => b.radius - a.radius);
          const rank = byRadiusDesc.findIndex((c) => c.index === spec.index);
          const maxR = byRadiusDesc[0]!.radius;
          const baseH = Math.max(6, maxR * 0.25);
          height = baseH + rank * Math.max(4, maxR * 0.22);
        } else {
          height = Math.max(10, spec.radius * 0.65);
        }

        const raw = buildFrustumMesh(spec.frame, spec.radius, spec.radius, height, 0, segments);
        out.push(toOcctMesh(spec.name, raw, nextColor()));
      }
    }
  }

  // If the file only has PLANE + a 3D CARTESIAN_POINT bounding box (e.g., spacer_block.step), emit one solid box
  if (!hasCurvedOrCircle && hasPoints && dx > 1e-3 && dy > 1e-3 && dz > 1e-3) {
    const world = buildOrthonormalFrame([0, 0, 0]);
    const raw = buildOrientedBoxMesh(world, minX, maxX, minY, maxY, minZ, maxZ);
    out.push(toOcctMesh(fallbackName || "StepSolid", raw, nextColor()));
    return out;
  }

  for (const ent of otherEntities) {
    const args = splitStepArgs(ent.args);
    const name = parseStepStr(args[0]) || `${ent.type}_${out.length + 1}`;
    const frame = frames.get(args[1] ?? "") ?? buildOrthonormalFrame([0, 0, 0]);

    if (ent.type === "CONICAL_SURFACE") {
      const r0 = Math.abs(parseNum(args[2]) ?? 5);
      const semiAngle = Math.abs(parseNum(args[3]) ?? 0.5);
      const h = Math.max(3, r0 * 0.8);
      const tanA = Math.tan(Math.min(1.4, semiAngle));
      const r1 = Math.max(r0 * 0.2, r0 + h * tanA);
      if (r0 > 1e-6) {
        out.push(toOcctMesh(name, buildFrustumMesh(frame, r0, r1, h, -h * 0.5, segments), nextColor()));
      }
    } else if (ent.type === "SPHERICAL_SURFACE") {
      const r = Math.abs(parseNum(args[2]) ?? 10);
      if (r > 1e-6) {
        out.push(toOcctMesh(name, buildSphereMesh(frame.origin, r, segments), nextColor()));
      }
    } else if (ent.type === "TOROIDAL_SURFACE") {
      const majorR = Math.abs(parseNum(args[2]) ?? 20);
      const minorR = Math.abs(parseNum(args[3]) ?? 5);
      if (majorR > 1e-6 && minorR > 1e-6) {
        out.push(toOcctMesh(name, buildTorusMesh(frame, majorR, minorR, segments), nextColor()));
      }
    } else if (ent.type === "CIRCLE") {
      const r = Math.abs(parseNum(args[2]) ?? 2);
      if (r > 1e-6) {
        const h = Math.max(2, r * 0.6);
        out.push(toOcctMesh(name, buildFrustumMesh(frame, r, r, h, -h * 0.5, Math.min(segments, 20)), nextColor()));
      }
    } else if (ent.type === "PLANE") {
      const plateSize = Math.max(20, sceneSpan * 0.85);
      const thickness = Math.max(2, sceneSpan * 0.05);
      const half = plateSize * 0.5;
      const raw = buildOrientedBoxMesh(frame, -half, half, -half, half, -thickness, 0);
      out.push(toOcctMesh(name, raw, nextColor()));
    }
  }

  if (out.length === 0 && hasPoints && (dx > 1e-3 || dy > 1e-3 || dz > 1e-3)) {
    const pad = Math.max(1, sceneSpan * 0.05);
    const world = buildOrthonormalFrame([0, 0, 0]);
    const raw = buildOrientedBoxMesh(
      world,
      minX,
      dx > 1e-3 ? maxX : minX + pad,
      minY,
      dy > 1e-3 ? maxY : minY + pad,
      minZ,
      dz > 1e-3 ? maxZ : minZ + pad,
    );
    out.push(toOcctMesh(fallbackName || "StepSolid", raw, nextColor()));
  }

  return out;
}
