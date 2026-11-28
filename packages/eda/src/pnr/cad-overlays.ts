// SPDX-License-Identifier: AGPL-3.0-or-later

import { extractGdsiiCadComponents, type GdsiiCadComponent, type GdsiiCadExtractOptions } from "@modelscript/gdsii/cad";
import type { ElectroThermalResult } from "../signoff/electro-thermal.js";
import type { AffineStaResult } from "../sta/affine-sta.js";
import { getPlacedPinPosition, type PlacedCellInstance } from "./floorplan-place.js";
import type { TapeoutResult } from "./tapeout.js";

export interface TapeoutCadOverlayOptions extends GdsiiCadExtractOptions {
  /** Include elevated 3D thermal heatmap surface above die stack when `thermal` is provided (default: true). */
  includeThermal?: boolean | undefined;
  /** Include glowing critical timing path pillars and spans when `sta` is provided (default: true). */
  includeCriticalPath?: boolean | undefined;
}

interface MeshAccumulator {
  vertices: number[];
  indices: number[];
  normals: number[];
  vertexColors?: number[] | undefined;
}

/** Maps normalized thermal intensity `t in [0, 1]` to a continuous blue -> cyan -> green -> yellow -> red RGB ramp. */
export function thermalRampRgb(t: number): [number, number, number] {
  const u = Math.max(0, Math.min(1, t));
  const stops: Array<[number, number, number]> = [
    [0.08, 0.28, 0.95], // cool blue
    [0.05, 0.78, 0.92], // cyan
    [0.15, 0.85, 0.35], // emerald
    [0.98, 0.88, 0.12], // amber-yellow
    [0.98, 0.16, 0.1], // hotspot red
  ];
  const scaled = u * (stops.length - 1);
  const i0 = Math.min(stops.length - 2, Math.floor(scaled));
  const frac = scaled - i0;
  const c0 = stops[i0]!;
  const c1 = stops[i0 + 1]!;
  return [c0[0] + (c1[0] - c0[0]) * frac, c0[1] + (c1[1] - c0[1]) * frac, c0[2] + (c1[2] - c0[2]) * frac];
}

function appendBoxMesh(
  acc: MeshAccumulator,
  x0: number,
  y0: number,
  z0: number,
  x1: number,
  y1: number,
  z1: number,
  rgb?: [number, number, number],
): void {
  const lx = Math.min(x0, x1);
  const hx = Math.max(x0, x1);
  const ly = Math.min(y0, y1);
  const hy = Math.max(y0, y1);
  const lz = Math.min(z0, z1);
  const hz = Math.max(z0, z1);
  const b = acc.vertices.length / 3;

  // +Y top
  acc.vertices.push(lx, hy, lz, lx, hy, hz, hx, hy, hz, hx, hy, lz);
  acc.normals.push(0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0);
  acc.indices.push(b, b + 1, b + 2, b, b + 2, b + 3);
  // -Y bottom
  const b1 = b + 4;
  acc.vertices.push(lx, ly, lz, hx, ly, lz, hx, ly, hz, lx, ly, hz);
  acc.normals.push(0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0);
  acc.indices.push(b1, b1 + 1, b1 + 2, b1, b1 + 2, b1 + 3);
  // +Z front
  const b2 = b + 8;
  acc.vertices.push(lx, ly, hz, hx, ly, hz, hx, hy, hz, lx, hy, hz);
  acc.normals.push(0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1);
  acc.indices.push(b2, b2 + 1, b2 + 2, b2, b2 + 2, b2 + 3);
  // -Z back
  const b3 = b + 12;
  acc.vertices.push(hx, ly, lz, lx, ly, lz, lx, hy, lz, hx, hy, lz);
  acc.normals.push(0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0, -1);
  acc.indices.push(b3, b3 + 1, b3 + 2, b3, b3 + 2, b3 + 3);
  // +X right
  const b4 = b + 16;
  acc.vertices.push(hx, ly, hz, hx, ly, lz, hx, hy, lz, hx, hy, hz);
  acc.normals.push(1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0);
  acc.indices.push(b4, b4 + 1, b4 + 2, b4, b4 + 2, b4 + 3);
  // -X left
  const b5 = b + 20;
  acc.vertices.push(lx, ly, lz, lx, ly, hz, lx, hy, hz, lx, hy, lz);
  acc.normals.push(-1, 0, 0, -1, 0, 0, -1, 0, 0, -1, 0, 0);
  acc.indices.push(b5, b5 + 1, b5 + 2, b5, b5 + 2, b5 + 3);

  if (rgb && acc.vertexColors) {
    for (let k = 0; k < 24; k++) {
      acc.vertexColors.push(rgb[0], rgb[1], rgb[2]);
    }
  }
}

/**
 * Extracts merged 3D silicon die components from a cleanroom tapeout result alongside
 * optional 3D `Overlay_Thermal_Heatmap` and `Overlay_Critical_Path` signoff visualization meshes.
 */
export function extractTapeout3dCadWithOverlays(
  tapeout: TapeoutResult,
  sta?: AffineStaResult,
  thermal?: ElectroThermalResult,
  options?: TapeoutCadOverlayOptions,
): GdsiiCadComponent[] {
  const baseComponents = extractGdsiiCadComponents(tapeout.library, options);
  if (baseComponents.length === 0) return baseComponents;

  const targetSpan = options?.targetSpanUnits ?? 20;
  const { placement } = tapeout;
  const maxDieDimDb = Math.max(placement.dieWidthDb, placement.dieHeightDb, 1);
  const coordScale = targetSpan / maxDieDimDb;
  const centerXDb = placement.dieWidthDb * 0.5;
  const centerYDb = placement.dieHeightDb * 0.5;

  // Recover exact top Y elevation of existing die geometry
  let stackTopY = 0.6;
  for (const comp of baseComponents) {
    const verts = comp.proceduralMesh.vertices;
    for (let i = 1; i < verts.length; i += 3) {
      const y = verts[i]!;
      if (y > stackTopY) stackTopY = y;
    }
  }

  const dbToWorldX = (xDb: number): number => (xDb - centerXDb) * coordScale;
  const dbToWorldZ = (yDb: number): number => -(yDb - centerYDb) * coordScale;

  const out: GdsiiCadComponent[] = [...baseComponents];

  if (options?.includeThermal !== false && thermal && thermal.gridNx > 0 && thermal.gridNy > 0) {
    const thermMesh: MeshAccumulator = { vertices: [], indices: [], normals: [], vertexColors: [] };
    const { gridNx, gridNy, tempGridC } = thermal;
    let tMin = Infinity;
    let tMax = -Infinity;
    for (let i = 0; i < tempGridC.length; i++) {
      const t = tempGridC[i]!;
      if (t < tMin) tMin = t;
      if (t > tMax) tMax = t;
    }
    const tSpan = Math.max(1e-3, tMax - tMin);
    const tileWDb = placement.dieWidthDb / gridNx;
    const tileHDb = placement.dieHeightDb / gridNy;
    const baseY = stackTopY + 0.14;

    for (let gy = 0; gy < gridNy; gy++) {
      for (let gx = 0; gx < gridNx; gx++) {
        const normT = Math.max(0.05, (tempGridC[gy * gridNx + gx]! - tMin) / tSpan);
        const wx0 = dbToWorldX(gx * tileWDb + tileWDb * 0.06);
        const wx1 = dbToWorldX((gx + 1) * tileWDb - tileWDb * 0.06);
        const wz0 = dbToWorldZ(gy * tileHDb + tileHDb * 0.06);
        const wz1 = dbToWorldZ((gy + 1) * tileHDb - tileHDb * 0.06);
        const tileH = 0.06 + normT * Math.max(0.45, targetSpan * 0.05);
        appendBoxMesh(thermMesh, wx0, baseY, wz0, wx1, baseY + tileH, wz1, thermalRampRgb(normT));
      }
    }

    if (thermMesh.indices.length > 0) {
      out.push({
        name: "Overlay_Thermal_Heatmap",
        cad: {
          uri: `gdsii://${tapeout.moduleName}/overlay/thermal`,
          position: [0, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
        },
        proceduralMesh: {
          vertices: thermMesh.vertices,
          indices: thermMesh.indices,
          normals: thermMesh.normals,
          vertexColors: thermMesh.vertexColors,
          color: [1.0, 1.0, 1.0, 0.62],
          material: "Thermal_Heatmap_Overlay",
        },
        shapeType: "gdsii_thermal_overlay",
      });
    }
  }

  if (options?.includeCriticalPath !== false && sta && sta.criticalPathCells.length > 0) {
    const critMesh: MeshAccumulator = { vertices: [], indices: [], normals: [] };
    const cellById = new Map<string, PlacedCellInstance>();
    for (const c of placement.cells) {
      cellById.set(c.id, c);
    }

    const baseY = stackTopY * 0.25;
    const pillarTopY = stackTopY + Math.max(0.55, targetSpan * 0.065);
    const traceHalfW = Math.max(0.06, 220 * coordScale);

    const pathPoints: Array<{ x: number; z: number }> = [];
    for (const cellId of sta.criticalPathCells) {
      const pc = cellById.get(cellId);
      if (!pc) continue;
      const outPin = Object.keys(pc.outputs)[0] ?? "Y";
      const pos = getPlacedPinPosition(pc, outPin);
      const wx = dbToWorldX(pos.xDb);
      const wz = dbToWorldZ(pos.yDb);
      pathPoints.push({ x: wx, z: wz });
      const hw = Math.max(0.08, pc.macro.widthDb * coordScale * 0.45);
      const hh = Math.max(0.08, pc.macro.heightDb * coordScale * 0.45);
      appendBoxMesh(critMesh, wx - hw, baseY, wz - hh, wx + hw, pillarTopY, wz + hh);
    }

    // Manhattan glowing ribbon linking consecutive critical-path stages
    for (let i = 0; i + 1 < pathPoints.length; i++) {
      const p0 = pathPoints[i]!;
      const p1 = pathPoints[i + 1]!;
      const yBot = pillarTopY - traceHalfW;
      const yTop = pillarTopY + traceHalfW * 0.6;
      appendBoxMesh(
        critMesh,
        Math.min(p0.x, p1.x) - traceHalfW,
        yBot,
        p0.z - traceHalfW,
        Math.max(p0.x, p1.x) + traceHalfW,
        yTop,
        p0.z + traceHalfW,
      );
      appendBoxMesh(
        critMesh,
        p1.x - traceHalfW,
        yBot,
        Math.min(p0.z, p1.z) - traceHalfW,
        p1.x + traceHalfW,
        yTop,
        Math.max(p0.z, p1.z) + traceHalfW,
      );
    }

    if (critMesh.indices.length > 0) {
      out.push({
        name: "Overlay_Critical_Path",
        cad: {
          uri: `gdsii://${tapeout.moduleName}/overlay/critical-path`,
          position: [0, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
        },
        proceduralMesh: {
          vertices: critMesh.vertices,
          indices: critMesh.indices,
          normals: critMesh.normals,
          color: [1.0, 0.82, 0.1, 0.88],
          material: "Critical_Path_Overlay",
        },
        shapeType: "gdsii_critical_path_overlay",
      });
    }
  }

  return out;
}
