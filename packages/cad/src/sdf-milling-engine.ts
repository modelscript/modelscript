// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * 5-Axis / Undercut 3D Signed Distance Field (SDF) Milling Engine.
 *
 * Uses a volumetric 3D scalar SDF grid + `extractIsosurfaceMesh` from
 * `./sdf-marching-cubes.js` to support arbitrary 3D tool axes (`toolAxis`),
 * angled cuts, and undercuts that cannot be represented in a 2.5D heightfield.
 */

import type { MachiningProgram, MachiningSegment, MachiningTool } from "./milling-simulator.js";
import { extractIsosurfaceMesh, type IsoMesh } from "./sdf-marching-cubes.js";

export interface FiveAxisSegment extends MachiningSegment {
  /** Unit tool axis vector pointing from tip toward spindle holder (default: `[0, 0, 1]`). */
  toolAxis?: [number, number, number] | undefined;
}

export interface SdfMillingOptions {
  resolutionX?: number | undefined;
  resolutionY?: number | undefined;
  resolutionZ?: number | undefined;
}

export interface SdfMillingMeshResult {
  mesh: IsoMesh;
  vertexCutTimes: Float32Array;
  removedVoxelRatio: number;
  origin: [number, number, number];
  spacing: [number, number, number];
}

const DEFAULT_FIVE_AXIS_TOOL: MachiningTool = {
  id: 1,
  name: "T1",
  type: "ball",
  diameter: 6,
  fluteLength: 25,
};

function boxSdf(
  px: number,
  py: number,
  pz: number,
  minX: number,
  minY: number,
  minZ: number,
  maxX: number,
  maxY: number,
  maxZ: number,
): number {
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const cz = (minZ + maxZ) * 0.5;
  const hx = (maxX - minX) * 0.5;
  const hy = (maxY - minY) * 0.5;
  const hz = (maxZ - minZ) * 0.5;

  const qx = Math.abs(px - cx) - hx;
  const qy = Math.abs(py - cy) - hy;
  const qz = Math.abs(pz - cz) - hz;

  const outX = Math.max(qx, 0);
  const outY = Math.max(qy, 0);
  const outZ = Math.max(qz, 0);
  const outside = Math.hypot(outX, outY, outZ);
  const inside = Math.min(Math.max(qx, qy, qz), 0);
  return outside + inside;
}

function pointToSegmentDistSq(
  px: number,
  py: number,
  pz: number,
  ax: number,
  ay: number,
  az: number,
  bx: number,
  by: number,
  bz: number,
): { distSq: number; s: number } {
  const vx = bx - ax;
  const vy = by - ay;
  const vz = bz - az;
  const lenSq = vx * vx + vy * vy + vz * vz;
  let s = 0;
  if (lenSq > 1e-10) {
    s = ((px - ax) * vx + (py - ay) * vy + (pz - az) * vz) / lenSq;
    if (s < 0) s = 0;
    else if (s > 1) s = 1;
  }
  const dx = px - (ax + vx * s);
  const dy = py - (ay + vy * s);
  const dz = pz - (az + vz * s);
  return { distSq: dx * dx + dy * dy + dz * dz, s };
}

/**
 * Volumetric 3D SDF milling engine supporting 5-axis tilted tools and undercuts.
 */
export class SdfMillingEngine {
  readonly program: MachiningProgram;
  readonly nx: number;
  readonly ny: number;
  readonly nz: number;
  readonly sdf: Float64Array;
  readonly cutTime: Float32Array;
  readonly origin: [number, number, number];
  readonly spacing: [number, number, number];

  private readonly initialSolidVoxels: number;
  private lastCarvedIndex = 0;

  constructor(program: MachiningProgram, options: SdfMillingOptions = {}) {
    this.program = program;
    this.nx = Math.max(12, Math.min(96, Math.floor(options.resolutionX ?? 32)));
    this.ny = Math.max(12, Math.min(96, Math.floor(options.resolutionY ?? 32)));
    this.nz = Math.max(10, Math.min(64, Math.floor(options.resolutionZ ?? 20)));

    const sx = Math.max(1e-3, program.stock.max[0] - program.stock.min[0]);
    const sy = Math.max(1e-3, program.stock.max[1] - program.stock.min[1]);
    const sz = Math.max(1e-3, program.stock.max[2] - program.stock.min[2]);

    // Pad grid by 1.5 cells outside the stock block so isoLevel=0 yields closed outer faces
    const padX = sx / Math.max(4, this.nx - 4);
    const padY = sy / Math.max(4, this.ny - 4);
    const padZ = sz / Math.max(4, this.nz - 4);

    this.origin = [program.stock.min[0] - padX, program.stock.min[1] - padY, program.stock.min[2] - padZ];
    this.spacing = [(sx + 2 * padX) / (this.nx - 1), (sy + 2 * padY) / (this.ny - 1), (sz + 2 * padZ) / (this.nz - 1)];

    const total = this.nx * this.ny * this.nz;
    this.sdf = new Float64Array(total);
    this.cutTime = new Float32Array(total);
    this.initialSolidVoxels = this.initStockGrid();
  }

  private initStockGrid(): number {
    const [ox, oy, oz] = this.origin;
    const [dx, dy, dz] = this.spacing;
    const [minX, minY, minZ] = this.program.stock.min;
    const [maxX, maxY, maxZ] = this.program.stock.max;

    let solidCount = 0;
    for (let ix = 0; ix < this.nx; ix++) {
      const px = ox + ix * dx;
      for (let iy = 0; iy < this.ny; iy++) {
        const py = oy + iy * dy;
        for (let iz = 0; iz < this.nz; iz++) {
          const pz = oz + iz * dz;
          const idx = (ix * this.ny + iy) * this.nz + iz;
          const d = boxSdf(px, py, pz, minX, minY, minZ, maxX, maxY, maxZ);
          this.sdf[idx] = d;
          this.cutTime[idx] = -1;
          if (d < 0) solidCount++;
        }
      }
    }
    return Math.max(1, solidCount);
  }

  reset(): void {
    this.initStockGrid();
    this.lastCarvedIndex = 0;
  }

  private resolveTool(toolId: number): MachiningTool {
    return this.program.tools[toolId] ?? Object.values(this.program.tools)[0] ?? DEFAULT_FIVE_AXIS_TOOL;
  }

  /**
   * Subtracts a 3D oriented swept-tool capsule (tip path + flute cylinder along `toolAxis`)
   * from the volumetric stock SDF, enabling angled 5-axis cuts and undercuts.
   */
  carveSegment(seg: FiveAxisSegment, simTime: number): boolean {
    if (seg.kind === "rapid") return false;
    const tool = this.resolveTool(seg.toolId);
    const r = Math.max(0.25, tool.diameter * 0.5);
    const fluteLen = Math.max(r * 2, tool.fluteLength);

    const rawAxis = seg.toolAxis ?? [0, 0, 1];
    const axisLen = Math.hypot(rawAxis[0], rawAxis[1], rawAxis[2]) || 1;
    const ax = rawAxis[0] / axisLen;
    const ay = rawAxis[1] / axisLen;
    const az = rawAxis[2] / axisLen;

    const p0x = seg.start[0];
    const p0y = seg.start[1];
    const p0z = seg.start[2];
    const p1x = seg.end[0];
    const p1y = seg.end[1];
    const p1z = seg.end[2];

    // Conservative 3D AABB around swept tip + flute shaft
    const minX = Math.min(p0x, p1x, p0x + ax * fluteLen, p1x + ax * fluteLen) - r;
    const maxX = Math.max(p0x, p1x, p0x + ax * fluteLen, p1x + ax * fluteLen) + r;
    const minY = Math.min(p0y, p1y, p0y + ay * fluteLen, p1y + ay * fluteLen) - r;
    const maxY = Math.max(p0y, p1y, p0y + ay * fluteLen, p1y + ay * fluteLen) + r;
    const minZ = Math.min(p0z, p1z, p0z + az * fluteLen, p1z + az * fluteLen) - r;
    const maxZ = Math.max(p0z, p1z, p0z + az * fluteLen, p1z + az * fluteLen) + r;

    const [ox, oy, oz] = this.origin;
    const [sx, sy, sz] = this.spacing;
    const ix0 = Math.max(0, Math.floor((minX - ox) / sx));
    const ix1 = Math.min(this.nx - 1, Math.ceil((maxX - ox) / sx));
    const iy0 = Math.max(0, Math.floor((minY - oy) / sy));
    const iy1 = Math.min(this.ny - 1, Math.ceil((maxY - oy) / sy));
    const iz0 = Math.max(0, Math.floor((minZ - oz) / sz));
    const iz1 = Math.min(this.nz - 1, Math.ceil((maxZ - oz) / sz));

    if (ix1 < ix0 || iy1 < iy0 || iz1 < iz0) return false;

    const vx = p1x - p0x;
    const vy = p1y - p0y;
    const vz = p1z - p0z;
    let modified = false;

    for (let ix = ix0; ix <= ix1; ix++) {
      const px = ox + ix * sx;
      for (let iy = iy0; iy <= iy1; iy++) {
        const py = oy + iy * sy;
        for (let iz = iz0; iz <= iz1; iz++) {
          const pz = oz + iz * sz;

          // Closest distance to swept tip segment AND swept upper flute line (sampled along flute)
          const tipRes = pointToSegmentDistSq(px, py, pz, p0x, p0y, p0z, p1x, p1y, p1z);
          const tipX = p0x + vx * tipRes.s;
          const tipY = p0y + vy * tipRes.s;
          const tipZ = p0z + vz * tipRes.s;

          // Project (p - tip) onto toolAxis, clamped to [0, fluteLen]
          let proj = (px - tipX) * ax + (py - tipY) * ay + (pz - tipZ) * az;
          if (proj < 0) proj = 0;
          else if (proj > fluteLen) proj = fluteLen;

          const qx = tipX + ax * proj;
          const qy = tipY + ay * proj;
          const qz = tipZ + az * proj;
          const dist = Math.hypot(px - qx, py - qy, pz - qz);
          const toolSdf = dist - r;

          const idx = (ix * this.ny + iy) * this.nz + iz;
          const cur = this.sdf[idx]!;
          const carved = Math.max(cur, -toolSdf);
          if (carved > cur + 1e-6) {
            if (cur < 0 && carved >= 0) {
              this.cutTime[idx] = simTime;
            }
            this.sdf[idx] = carved;
            modified = true;
          }
        }
      }
    }

    return modified;
  }

  private sampleCutTimeAtWorld(wx: number, wy: number, wz: number): number {
    const ix = Math.max(0, Math.min(this.nx - 1, Math.round((wx - this.origin[0]) / this.spacing[0])));
    const iy = Math.max(0, Math.min(this.ny - 1, Math.round((wy - this.origin[1]) / this.spacing[1])));
    const iz = Math.max(0, Math.min(this.nz - 1, Math.round((wz - this.origin[2]) / this.spacing[2])));
    return this.cutTime[(ix * this.ny + iy) * this.nz + iz]!;
  }

  computeRemovedVoxelRatio(): number {
    let remainingSolid = 0;
    for (let i = 0; i < this.sdf.length; i++) {
      if (this.sdf[i]! < 0) remainingSolid++;
    }
    return Math.min(1, Math.max(0, 1 - remainingSolid / this.initialSolidVoxels));
  }

  /**
   * Advances or scrubs the 3D SDF volume to normalized `progress` in `[0, 1]`
   * and extracts the manifold isosurface mesh + per-vertex `cutTime`.
   */
  stepToProgress(progress: number, simTime: number): SdfMillingMeshResult {
    const p = Math.max(0, Math.min(1, Number.isFinite(progress) ? progress : 0));
    const segments = this.program.segments as readonly FiveAxisSegment[];
    const targetCount = Math.round(p * segments.length);

    if (targetCount < this.lastCarvedIndex) {
      this.reset();
    }

    for (let i = this.lastCarvedIndex; i < targetCount; i++) {
      const seg = segments[i]!;
      const lag = targetCount - 1 - i;
      const stamp = lag > 0 ? Math.max(0, simTime - lag * 0.04) : simTime;
      this.carveSegment(seg, stamp);
    }
    this.lastCarvedIndex = targetCount;

    const rawMesh = extractIsosurfaceMesh(this.sdf, this.nx, this.ny, this.nz, 0.0, this.spacing);
    const vertices = rawMesh.vertices.map((v) => ({
      x: v.x + this.origin[0],
      y: v.y + this.origin[1],
      z: v.z + this.origin[2],
    }));

    const vertexCutTimes = new Float32Array(vertices.length);
    for (let i = 0; i < vertices.length; i++) {
      const v = vertices[i]!;
      vertexCutTimes[i] = this.sampleCutTimeAtWorld(v.x, v.y, v.z);
    }

    return {
      mesh: { vertices, triangles: rawMesh.triangles },
      vertexCutTimes,
      removedVoxelRatio: this.computeRemovedVoxelRatio(),
      origin: this.origin,
      spacing: this.spacing,
    };
  }
}
