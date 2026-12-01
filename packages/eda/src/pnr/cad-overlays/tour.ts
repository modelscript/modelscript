// SPDX-License-Identifier: AGPL-3.0-or-later

import type { GdsiiBBox, GdsiiCadScene, GdsiiCameraTour, GdsiiCameraTourStop } from "@modelscript/gdsii/cad";
import type { ElectroThermalResult } from "../../signoff/electro-thermal.js";
import type { AffineStaResult } from "../../sta/affine-sta.js";
import { getPlacedPinPosition, type PlacedCellInstance } from "../floorplan-place.js";
import type { TapeoutResult } from "../tapeout.js";
import {
  CORRIDOR_BINS,
  type LayerAccumStats,
  type OrderedLayerTourMeta,
  type TapeoutCadOverlayOptions,
} from "./types.js";

export function buildBaseGdsiiCameraTour(
  topName: string,
  bboxDb: GdsiiBBox,
  dbUnitToUm: number,
  halfDieX: number,
  halfDieZ: number,
  stackMinY: number,
  stackMaxY: number,
  totalPolys: number,
  orderedOutputs: readonly OrderedLayerTourMeta[],
  layerStats: ReadonlyMap<number, LayerAccumStats>,
): GdsiiCameraTour {
  const stackMidY = (stackMinY + stackMaxY) * 0.5;
  const stackHeight = Math.max(0.25, stackMaxY - stackMinY);
  const dieWWorld = halfDieX * 2;
  const dieHWorld = halfDieZ * 2;
  const dieSpanWorld = Math.max(2, Math.hypot(dieWWorld, dieHWorld));
  const widthUmStr = (bboxDb.width * dbUnitToUm).toFixed(1);
  const heightUmStr = (bboxDb.height * dbUnitToUm).toFixed(1);

  const tourStops: GdsiiCameraTourStop[] = [
    {
      id: "gdsii-die-overview",
      label: `TOP: ${topName}`,
      subtitle: `${widthUmStr} × ${heightUmStr} µm · ${orderedOutputs.length} layers`,
      position: [dieSpanWorld * 0.66, dieSpanWorld * 0.48 + stackMaxY, dieSpanWorld * 0.72],
      target: [0, stackMidY * 0.5, 0],
      durationSec: 2.3,
      holdSec: 1.4,
    },
  ];

  const MAX_CORRIDOR_LAYERS = 5;
  let featuredLayers: OrderedLayerTourMeta[];
  if (orderedOutputs.length <= MAX_CORRIDOR_LAYERS) {
    featuredLayers = [...orderedOutputs];
  } else {
    const conductorLayers = orderedOutputs.filter((l) => !/^(VIA|CONT)/i.test(l.mat.name));
    const pool = conductorLayers.length >= MAX_CORRIDOR_LAYERS ? conductorLayers : orderedOutputs;
    featuredLayers = [];
    for (let i = 0; i < MAX_CORRIDOR_LAYERS; i++) {
      const idx = Math.round((i * (pool.length - 1)) / (MAX_CORRIDOR_LAYERS - 1));
      const candidate = pool[idx]!;
      if (!featuredLayers.includes(candidate)) {
        featuredLayers.push(candidate);
      }
    }
  }

  let prevAxis: "x" | "z" = "z";
  featuredLayers.forEach((layerItem, passIdx) => {
    const layerIdxInStack = orderedOutputs.findIndex((b) => b.componentName === layerItem.componentName);
    const partVisibility: Record<string, "visible" | "ghost" | "hidden"> = {};
    for (let j = layerIdxInStack + 1; j < orderedOutputs.length; j++) {
      partVisibility[orderedOutputs[j]!.componentName] = "hidden";
    }
    const hasVisibilityPeel = Object.keys(partVisibility).length > 0;

    const st = layerStats.get(layerItem.layer)!;
    const fallbackAxis: "x" | "z" = prevAxis === "x" ? "z" : "x";
    const totalScore = st.xScore + st.zScore;
    const axis: "x" | "z" =
      totalScore <= 1e-6 || Math.abs(st.xScore - st.zScore) <= totalScore * 0.12
        ? fallbackAxis
        : st.xScore >= st.zScore
          ? "x"
          : "z";
    prevAxis = axis;

    const dirSign = passIdx % 2 === 0 ? 1 : -1;
    const travelHalf = axis === "x" ? halfDieX : halfDieZ;
    const crossHalf = axis === "x" ? halfDieZ : halfDieX;
    const travelSpan = Math.max(2, travelHalf * 2);

    const bins = axis === "x" ? st.crossBinsX : st.crossBinsZ;
    let bestBin = Math.floor(CORRIDOR_BINS / 2);
    let bestScore = -1;
    for (let b = 0; b < CORRIDOR_BINS; b++) {
      const count = bins[b] ?? 0;
      if (count <= 0) continue;
      const normCenterDist = Math.abs((b + 0.5) / CORRIDOR_BINS - 0.5) * 2;
      const score = count * (1 - normCenterDist * 0.18);
      if (score > bestScore) {
        bestScore = score;
        bestBin = b;
      }
    }
    const rawOffset = -crossHalf + ((bestBin + 0.5) / CORRIDOR_BINS) * (crossHalf * 2);
    const safeLimit = crossHalf * 0.72;
    const corridorOffset = Math.max(-safeLimit, Math.min(safeLimit, rawOffset));

    const layerH = Math.max(0.04, layerItem.yTop - layerItem.yBot);
    const layerMidY = (layerItem.yBot + layerItem.yTop) * 0.5;
    const clearanceY = Math.max(0.18, layerH * 1.45, stackHeight * 0.26);
    const midAltY = layerItem.yTop + clearanceY;
    const edgeAltY = layerItem.yTop + clearanceY * 1.75;
    const lookAhead = Math.max(2.0, travelSpan * 0.36);
    const crossSway = Math.min(crossHalf * 0.12, travelSpan * 0.05) * (passIdx % 2 === 0 ? 1 : -1);

    const makePos = (travelCoord: number, altY: number, crossOffset: number): [number, number, number] =>
      axis === "x" ? [travelCoord, altY, crossOffset] : [crossOffset, altY, travelCoord];
    const makeTgt = (travelCoord: number, tgtY: number, crossOffset: number): [number, number, number] =>
      axis === "x" ? [travelCoord, tgtY, crossOffset] : [crossOffset, tgtY, travelCoord];

    const startCoord = -dirSign * (travelHalf * 1.06);
    const exitCoord = dirSign * (travelHalf * 1.06);
    const axisLabel = axis === "x" ? "X" : "Z";
    const passLabel = `Layer L${layerItem.layer}: ${layerItem.mat.name}`;
    const passSub = `${layerItem.mat.zMinUm.toFixed(2)} µm · End-to-end ${axisLabel}-corridor (${st.polyCount} shapes)`;

    tourStops.push({
      id: `gdsii-layer-${layerItem.componentName}-entry`,
      label: passLabel,
      subtitle: passSub,
      position: makePos(startCoord, edgeAltY, corridorOffset + crossSway * 0.45),
      target: makeTgt(startCoord + dirSign * lookAhead, layerMidY, corridorOffset),
      durationSec: passIdx === 0 ? 2.1 : 1.65,
      holdSec: 0,
      highlightComponent: layerItem.componentName,
      ...(hasVisibilityPeel ? { partVisibility } : {}),
    });

    tourStops.push({
      id: `gdsii-layer-${layerItem.componentName}-mid`,
      label: passLabel,
      subtitle: passSub,
      position: makePos(0, midAltY, corridorOffset),
      target: makeTgt(dirSign * lookAhead * 0.85, layerMidY, corridorOffset - crossSway * 0.25),
      durationSec: 2.0,
      holdSec: 0,
      easing: "linear",
      highlightComponent: layerItem.componentName,
      ...(hasVisibilityPeel ? { partVisibility } : {}),
    });

    tourStops.push({
      id: `gdsii-layer-${layerItem.componentName}-exit`,
      label: passLabel,
      subtitle: passSub,
      position: makePos(exitCoord, edgeAltY, corridorOffset - crossSway * 0.45),
      target: makeTgt(exitCoord + dirSign * travelSpan * 0.22, layerItem.yTop, corridorOffset),
      durationSec: 2.0,
      holdSec: 0,
      easing: "linear",
      highlightComponent: layerItem.componentName,
      ...(hasVisibilityPeel ? { partVisibility } : {}),
    });
  });

  tourStops.push({
    id: "gdsii-reverse-orbit",
    label: `Die Reverse Orbit: ${topName}`,
    subtitle: `${totalPolys} polygons across ${orderedOutputs.length} layers`,
    position: [-dieSpanWorld * 0.62, dieSpanWorld * 0.42 + stackMaxY, -dieSpanWorld * 0.66],
    target: [0, stackMidY * 0.5, 0],
    durationSec: 2.5,
    holdSec: 1.4,
  });

  return {
    id: `gdsii:${topName}:${orderedOutputs.length}:${totalPolys}:${featuredLayers.length}`,
    title: `${topName} Layout Flythrough`,
    sourceFormat: "gdsii",
    stops: tourStops,
    loop: true,
  };
}

export function buildTapeoutCameraTourFromScene(
  scene: GdsiiCadScene,
  tapeout: TapeoutResult,
  sta?: AffineStaResult,
  thermal?: ElectroThermalResult,
  options?: TapeoutCadOverlayOptions,
): GdsiiCameraTour | null {
  if (scene.components.length === 0) return null;

  const targetSpan = options?.targetSpanUnits ?? 20;
  const { placement } = tapeout;
  const maxDieDimDb = Math.max(placement.dieWidthDb, placement.dieHeightDb, 1);
  const coordScale = targetSpan / maxDieDimDb;
  const centerXDb = placement.dieWidthDb * 0.5;
  const centerYDb = placement.dieHeightDb * 0.5;

  let stackTopY = 0.6;
  for (const comp of scene.components) {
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

  const extraStops: GdsiiCameraTourStop[] = [];

  // Dedicated flyover stop for inferred Decode PLA ROM hard macros (e.g., MOS 6502 top decode array)
  const plaCells = placement.cells.filter((pc) => pc.cellType === "PLA_ROM");
  if (plaCells.length > 0) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    let totalOuts = 0;
    for (const pc of plaCells) {
      totalOuts += Object.keys(pc.outputs).length;
      const x0 = dbToWorldX(pc.xDb);
      const x1 = dbToWorldX(pc.xDb + pc.macro.widthDb);
      const z0 = dbToWorldZ(pc.yDb);
      const z1 = dbToWorldZ(pc.yDb + pc.macro.heightDb);
      minX = Math.min(minX, x0, x1);
      maxX = Math.max(maxX, x0, x1);
      minZ = Math.min(minZ, z0, z1);
      maxZ = Math.max(maxZ, z0, z1);
    }
    const cx = (minX + maxX) * 0.5;
    const cz = (minZ + maxZ) * 0.5;
    const span = Math.max(2.6, Math.hypot(maxX - minX, maxZ - minZ));
    extraStops.push({
      id: "tapeout-decode-pla-rom",
      label: "Decode PLA ROM",
      subtitle: `${plaCells.length} AND/OR-plane macro (${totalOuts} decoded control lines)`,
      position: [cx, stackTopY + Math.max(2.6, span * 0.55), cz + span * 0.72],
      target: [cx, stackTopY * 0.45, cz],
      durationSec: 2.4,
      holdSec: 1.4,
    });
  }

  // Identify hierarchical submodule clusters (e.g., "alu.") from cell output nets
  const clusterBounds = new Map<string, { count: number; minX: number; maxX: number; minZ: number; maxZ: number }>();
  for (const pc of placement.cells) {
    let clusterPrefix: string | undefined;
    let firstOutPin: string | undefined;
    for (const outKey in pc.outputs) {
      if (firstOutPin === undefined) firstOutPin = outKey;
      const net = pc.outputs[outKey]!;
      const dotIdx = net.indexOf(".");
      if (dotIdx > 0 && !net.startsWith("__")) {
        clusterPrefix = net.slice(0, dotIdx);
        break;
      }
    }
    if (!clusterPrefix) continue;
    const outPin = firstOutPin ?? "Y";
    const pos = getPlacedPinPosition(pc, outPin);
    const wx = dbToWorldX(pos.xDb);
    const wz = dbToWorldZ(pos.yDb);
    const cur = clusterBounds.get(clusterPrefix);
    if (!cur) {
      clusterBounds.set(clusterPrefix, { count: 1, minX: wx, maxX: wx, minZ: wz, maxZ: wz });
    } else {
      cur.count += 1;
      if (wx < cur.minX) cur.minX = wx;
      if (wx > cur.maxX) cur.maxX = wx;
      if (wz < cur.minZ) cur.minZ = wz;
      if (wz > cur.maxZ) cur.maxZ = wz;
    }
  }
  const topClusters = [...clusterBounds.entries()]
    .filter(([, b]) => b.count >= 8)
    .sort((a, b) => b[1].count - a[1].count)
    .slice(0, 2);
  for (const [subName, b] of topClusters) {
    const cx = (b.minX + b.maxX) * 0.5;
    const cz = (b.minZ + b.maxZ) * 0.5;
    const span = Math.max(2.4, Math.hypot(b.maxX - b.minX, b.maxZ - b.minZ));
    extraStops.push({
      id: `tapeout-submodule-${subName}`,
      label: `Submodule: ${subName}`,
      subtitle: `${b.count} registered macro cells`,
      position: [cx - span * 0.55, stackTopY + Math.max(2.6, span * 0.6), cz + span * 0.72],
      target: [cx, stackTopY * 0.55, cz],
      durationSec: 2.3,
      holdSec: 1.3,
    });
  }

  if (options?.includeCriticalPath !== false && sta && sta.criticalPathCells.length > 0) {
    const cellById = new Map<string, PlacedCellInstance>();
    for (const c of placement.cells) {
      cellById.set(c.id, c);
    }
    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    for (const cellId of sta.criticalPathCells) {
      const pc = cellById.get(cellId);
      if (!pc) continue;
      const outPin = Object.keys(pc.outputs)[0] ?? "Y";
      const pos = getPlacedPinPosition(pc, outPin);
      const wx = dbToWorldX(pos.xDb);
      const wz = dbToWorldZ(pos.yDb);
      if (wx < minX) minX = wx;
      if (wx > maxX) maxX = wx;
      if (wz < minZ) minZ = wz;
      if (wz > maxZ) maxZ = wz;
    }
    if (Number.isFinite(minX)) {
      const cx = (minX + maxX) * 0.5;
      const cz = (minZ + maxZ) * 0.5;
      const pathSpan = Math.max(2.5, Math.hypot(maxX - minX, maxZ - minZ));
      extraStops.push({
        id: "tapeout-critical-path",
        label: "STA Critical Path",
        subtitle: `${sta.criticalPathCells.length} stages · ${sta.maxFreqMHz.toFixed(0)} MHz`,
        position: [cx + pathSpan * 0.55, stackTopY + Math.max(2.6, pathSpan * 0.55), cz + pathSpan * 0.72],
        target: [cx, stackTopY * 0.75, cz],
        durationSec: 2.5,
        holdSec: 1.4,
        highlightComponent: "Overlay_Critical_Path",
      });
    }
  }

  if (options?.includeThermal !== false && thermal && thermal.gridNx > 0 && thermal.gridNy > 0) {
    const { gridNx, gridNy, tempGridC } = thermal;
    let bestGx = 0;
    let bestGy = 0;
    let peakTempC = -Infinity;
    for (let gy = 0; gy < gridNy; gy++) {
      for (let gx = 0; gx < gridNx; gx++) {
        const temp = tempGridC[gy * gridNx + gx] ?? -Infinity;
        if (temp > peakTempC) {
          peakTempC = temp;
          bestGx = gx;
          bestGy = gy;
        }
      }
    }
    if (Number.isFinite(peakTempC)) {
      const tileWDb = placement.dieWidthDb / gridNx;
      const tileHDb = placement.dieHeightDb / gridNy;
      const hx = dbToWorldX((bestGx + 0.5) * tileWDb);
      const hz = dbToWorldZ((bestGy + 0.5) * tileHDb);
      const zoomDist = Math.max(3.0, targetSpan * 0.28);
      extraStops.push({
        id: "tapeout-thermal-hotspot",
        label: "Thermal Hotspot",
        subtitle: `Peak ${peakTempC.toFixed(1)} °C`,
        position: [hx - zoomDist * 0.68, stackTopY + Math.max(2.4, zoomDist * 0.65), hz + zoomDist * 0.72],
        target: [hx, stackTopY + 0.35, hz],
        durationSec: 2.4,
        holdSec: 1.4,
        highlightComponent: "Overlay_Thermal_Heatmap",
      });
    }
  }

  const baseStops = scene.tour?.stops ? [...scene.tour.stops] : [];
  if (baseStops.length === 0) {
    baseStops.push({
      id: "tapeout-die-overview",
      label: `TOP: ${tapeout.moduleName}`,
      subtitle: `${placement.cells.length} placed cells`,
      position: [targetSpan * 0.7, targetSpan * 0.55 + stackTopY, targetSpan * 0.75],
      target: [0, stackTopY * 0.4, 0],
      durationSec: 2.4,
      holdSec: 1.3,
    });
  }

  // Insert signoff stops just before the closing reverse-orbit stop if present
  const reverseIdx = baseStops.findIndex((s) => s.id === "gdsii-reverse-orbit");
  if (extraStops.length > 0) {
    if (reverseIdx >= 0) {
      baseStops.splice(reverseIdx, 0, ...extraStops);
    } else {
      baseStops.push(...extraStops);
    }
  }

  return {
    id: `tapeout:${tapeout.moduleName}:${baseStops.length}:${sta?.criticalPathCells.length ?? 0}`,
    title: `${tapeout.moduleName} Tapeout Flythrough`,
    sourceFormat: "eda-tapeout",
    stops: baseStops,
    loop: true,
  };
}
