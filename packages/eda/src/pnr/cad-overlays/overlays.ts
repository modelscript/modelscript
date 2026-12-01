// SPDX-License-Identifier: AGPL-3.0-or-later

import type { GdsiiCadComponent, GdsiiCameraTour } from "@modelscript/gdsii/cad";
import type { ElectroThermalResult } from "../../signoff/electro-thermal.js";
import type { AffineStaResult } from "../../sta/affine-sta.js";
import { getPlacedPinPosition, type PlacedCellInstance } from "../floorplan-place.js";
import type { TapeoutResult } from "../tapeout.js";
import { extractFastTapeoutBaseScene } from "./fast-scene.js";
import { appendBoxMesh, writeBoxToBuffers, writeThermalBoxColors } from "./geometry.js";
import { buildTapeoutCameraTourFromScene } from "./tour.js";
import type { MeshAccumulator, TapeoutCadOverlayOptions } from "./types.js";

function appendTapeoutOverlays(
  baseComponents: GdsiiCadComponent[],
  tapeout: TapeoutResult,
  sta?: AffineStaResult,
  thermal?: ElectroThermalResult,
  options?: TapeoutCadOverlayOptions,
): GdsiiCadComponent[] {
  if (baseComponents.length === 0) return baseComponents;

  const targetSpan = options?.targetSpanUnits ?? 20;
  const { placement } = tapeout;
  const maxDieDimDb = Math.max(placement.dieWidthDb, placement.dieHeightDb, 1);
  const coordScale = targetSpan / maxDieDimDb;
  const centerXDb = placement.dieWidthDb * 0.5;
  const centerYDb = placement.dieHeightDb * 0.5;

  // Recover exact top Y elevation of existing die geometry (layer & substrate meshes have constant per-layer yTop)
  let stackTopY = 0.6;
  for (const comp of baseComponents) {
    const verts = comp.proceduralMesh.vertices;
    const scanLimit =
      comp.shapeType === "gdsii_layer" || comp.shapeType === "gdsii_substrate"
        ? Math.min(verts.length, 72)
        : verts.length;
    for (let i = 1; i < scanLimit; i += 3) {
      const y = verts[i]!;
      if (y > stackTopY) stackTopY = y;
    }
  }

  const dbToWorldX = (xDb: number): number => (xDb - centerXDb) * coordScale;
  const dbToWorldZ = (yDb: number): number => -(yDb - centerYDb) * coordScale;

  const out: GdsiiCadComponent[] = [...baseComponents];

  if (options?.includeThermal !== false && thermal && thermal.gridNx > 0 && thermal.gridNy > 0) {
    const { gridNx, gridNy, tempGridC } = thermal;
    const totalGridTiles = gridNx * gridNy;
    const thermVerts = new Float32Array(totalGridTiles * 72);
    const thermNorms = new Float32Array(totalGridTiles * 72);
    const thermColors = new Float32Array(totalGridTiles * 72);
    const thermIndices = new Uint32Array(totalGridTiles * 36);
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
    const baseY = stackTopY + 0.04;
    const hScale = Math.max(0.18, targetSpan * 0.018);

    let vCursor = 0;
    let iCursor = 0;
    for (let gy = 0; gy < gridNy; gy++) {
      const wzA = dbToWorldZ(gy * tileHDb + tileHDb * 0.06);
      const wzB = dbToWorldZ((gy + 1) * tileHDb - tileHDb * 0.06);
      const lz = wzA < wzB ? wzA : wzB;
      const hz = wzA < wzB ? wzB : wzA;
      const rowOff = gy * gridNx;
      for (let gx = 0; gx < gridNx; gx++) {
        const normT = Math.max(0.05, (tempGridC[rowOff + gx]! - tMin) / tSpan);
        const wx0 = dbToWorldX(gx * tileWDb + tileWDb * 0.06);
        const wx1 = dbToWorldX((gx + 1) * tileWDb - tileWDb * 0.06);
        const lx = wx0 < wx1 ? wx0 : wx1;
        const hx = wx0 < wx1 ? wx1 : wx0;
        const tileH = 0.025 + normT * hScale;
        writeBoxToBuffers(thermVerts, thermNorms, thermIndices, vCursor, iCursor, lx, hx, baseY, baseY + tileH, lz, hz);
        writeThermalBoxColors(thermColors, vCursor, normT);
        vCursor += 24;
        iCursor += 36;
      }
    }

    if (iCursor > 0) {
      out.push({
        name: "Overlay_Thermal_Heatmap",
        cad: {
          uri: `gdsii://${tapeout.moduleName}/overlay/thermal`,
          position: [0, 0, 0],
          rotation: [0, 0, 0],
          scale: [1, 1, 1],
        },
        proceduralMesh: {
          vertices: thermVerts as unknown as number[],
          indices: thermIndices as unknown as number[],
          normals: thermNorms as unknown as number[],
          vertexColors: thermColors as unknown as number[],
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
    const pillarTopY = stackTopY + Math.max(0.18, targetSpan * 0.02);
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
  const baseScene = options?.precomputedBaseScene ?? extractFastTapeoutBaseScene(tapeout, options);
  return appendTapeoutOverlays(baseScene.components, tapeout, sta, thermal, options);
}

/**
 * Extracts a structure-driven 3D camera flythrough tour for an RTL-to-GDSII tapeout,
 * augmenting the base GDSII layout stops with STA critical-path and thermal hotspot stops.
 */
export function extractTapeoutCameraTour(
  tapeout: TapeoutResult,
  sta?: AffineStaResult,
  thermal?: ElectroThermalResult,
  options?: TapeoutCadOverlayOptions,
): GdsiiCameraTour | null {
  const scene = extractFastTapeoutBaseScene(tapeout, options);
  return buildTapeoutCameraTourFromScene(scene, tapeout, sta, thermal, options);
}

/**
 * Extracts both the 3D silicon die components (with thermal & critical-path overlays)
 * and the structure-driven camera flythrough tour in a single fast typed-array pass.
 */
export function extractTapeout3dSceneWithOverlays(
  tapeout: TapeoutResult,
  sta?: AffineStaResult,
  thermal?: ElectroThermalResult,
  options?: TapeoutCadOverlayOptions,
): { components: GdsiiCadComponent[]; tour: GdsiiCameraTour | null } {
  const scene = options?.precomputedBaseScene ?? extractFastTapeoutBaseScene(tapeout, options);
  const components = appendTapeoutOverlays(scene.components, tapeout, sta, thermal, options);
  const tour = buildTapeoutCameraTourFromScene(scene, tapeout, sta, thermal, options);
  return { components, tour };
}
