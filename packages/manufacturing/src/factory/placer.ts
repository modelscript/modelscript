// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  FactoryDrcViolation,
  FactoryFloorShell,
  FactoryLayoutModel,
  MachineFootprintSpec,
  PlacedBuffer,
  PlacedStation,
} from "./layout-types.js";

/** Input specification for a logical manufacturing station and its parallel machine count. */
export interface FactoryStationInput {
  stationId: string;
  label: string;
  umpKind: string;
  machinePackage: string;
  count: number;
  footprint: MachineFootprintSpec;
}

/** Directed material flow edge between two logical manufacturing stations. */
export interface FactoryFlowEdge {
  fromStationId: string;
  toStationId: string;
  partsPerHour: number;
}

/** Minimum required main aisle width (mm) for safe forklift / AGV two-way traffic. */
export const MIN_AISLE_WIDTH_MM: number = 1800;

const DEFAULT_AISLE_WIDTH_MM = 2400;
const WALL_MARGIN_MM = 500;
const DOCK_CLEARANCE_X_MM = 900;
const BUFFER_STRIP_MM = 800;
const BUFFER_WIDTH_MM = 800;
const BUFFER_DEPTH_MM = 600;
const INTER_MACHINE_GAP_MM = 100;

interface ClearanceAabb {
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
}

function stationClearanceAabb(station: PlacedStation): ClearanceAabb {
  const [cx, cy] = station.positionMm;
  const { widthMm, depthMm, operatorClearanceMm, maintenanceClearanceMm } = station.footprint;
  return {
    xMin: cx - widthMm / 2 - maintenanceClearanceMm,
    xMax: cx + widthMm / 2 + maintenanceClearanceMm,
    yMin: cy - depthMm / 2 - operatorClearanceMm,
    yMax: cy + depthMm / 2 + maintenanceClearanceMm,
  };
}

function aabbsOverlap(a: ClearanceAabb, b: ClearanceAabb): boolean {
  return a.xMin < b.xMax && a.xMax > b.xMin && a.yMin < b.yMax && a.yMax > b.yMin;
}

/**
 * Validate a factory floor layout against physical, clearance, power, and aisle DRC rules.
 */
export function validateFactoryDrc(layout: FactoryLayoutModel): readonly FactoryDrcViolation[] {
  const violations: FactoryDrcViolation[] = [];
  const { shell, stations, buffers, robots } = layout;

  // 1. Shell bounds checks (stations, buffers, robots)
  for (const station of stations) {
    const [cx, cy, cz] = station.positionMm;
    const { widthMm, depthMm, heightMm } = station.footprint;
    const minX = cx - widthMm / 2;
    const maxX = cx + widthMm / 2;
    const minY = cy - depthMm / 2;
    const maxY = cy + depthMm / 2;
    const minZ = cz;
    const maxZ = cz + heightMm;

    if (
      minX < 0 ||
      maxX > shell.widthMm ||
      minY < 0 ||
      maxY > shell.depthMm ||
      minZ < 0 ||
      maxZ > shell.ceilingHeightMm
    ) {
      violations.push({
        code: "DRC_OUT_OF_BOUNDS",
        severity: "error",
        message: `Station '${station.instanceId}' extends outside factory shell (${shell.widthMm}x${shell.depthMm}x${shell.ceilingHeightMm} mm).`,
        entityIds: [station.instanceId],
      });
    }
  }

  for (const buffer of buffers) {
    const [bx, by, bz] = buffer.positionMm;
    const minX = bx - buffer.widthMm / 2;
    const maxX = bx + buffer.widthMm / 2;
    const minY = by - buffer.depthMm / 2;
    const maxY = by + buffer.depthMm / 2;
    if (minX < 0 || maxX > shell.widthMm || minY < 0 || maxY > shell.depthMm || bz < 0) {
      violations.push({
        code: "DRC_OUT_OF_BOUNDS",
        severity: "error",
        message: `Buffer '${buffer.bufferId}' extends outside factory shell bounds.`,
        entityIds: [buffer.bufferId],
      });
    }
  }

  for (const robot of robots) {
    const [rx, ry, rz] = robot.positionMm;
    if (rx < 0 || rx > shell.widthMm || ry < 0 || ry > shell.depthMm || rz < 0) {
      violations.push({
        code: "DRC_OUT_OF_BOUNDS",
        severity: "error",
        message: `Robot '${robot.robotId}' is positioned outside factory shell bounds.`,
        entityIds: [robot.robotId],
      });
    }
  }

  // 2. Station-to-station footprint + clearance AABB overlap
  const boxes = stations.map(stationClearanceAabb);
  for (let i = 0; i < stations.length; i++) {
    const stA = stations[i];
    const boxA = boxes[i];
    if (!stA || !boxA) continue;
    for (let j = i + 1; j < stations.length; j++) {
      const stB = stations[j];
      const boxB = boxes[j];
      if (!stB || !boxB) continue;
      if (aabbsOverlap(boxA, boxB)) {
        violations.push({
          code: "DRC_CLEARANCE_OVERLAP",
          severity: "error",
          message: `Station '${stA.instanceId}' footprint/clearance envelope overlaps with '${stB.instanceId}'.`,
          entityIds: [stA.instanceId, stB.instanceId],
        });
      }
    }
  }

  // 3. Total installed power <= shell.maxPowerKw
  const installedPowerKw = stations.reduce((sum, s) => sum + s.footprint.powerKw, 0);
  if (installedPowerKw > shell.maxPowerKw) {
    violations.push({
      code: "DRC_POWER_EXCEEDED",
      severity: "error",
      message: `Total installed power (${installedPowerKw.toFixed(1)} kW) exceeds shell limit (${shell.maxPowerKw.toFixed(1)} kW).`,
      entityIds: stations.map((s) => s.instanceId),
    });
  }

  // 4. Aisle width >= 1800 mm
  if (shell.aisleWidthMm < MIN_AISLE_WIDTH_MM) {
    violations.push({
      code: "DRC_AISLE_TOO_NARROW",
      severity: "error",
      message: `Main aisle width (${shell.aisleWidthMm} mm) is narrower than the minimum ${MIN_AISLE_WIDTH_MM} mm required.`,
      entityIds: [layout.factoryId],
    });
  }

  return violations;
}

function topologicallyOrderStations(
  stations: readonly FactoryStationInput[],
  flows: readonly FactoryFlowEdge[],
): FactoryStationInput[] {
  const stationById = new Map<string, FactoryStationInput>();
  const orderIndex = new Map<string, number>();
  const inDegree = new Map<string, number>();
  const outgoing = new Map<string, Map<string, number>>();
  const incoming = new Map<string, Map<string, number>>();

  stations.forEach((s, idx) => {
    stationById.set(s.stationId, s);
    orderIndex.set(s.stationId, idx);
    inDegree.set(s.stationId, 0);
    outgoing.set(s.stationId, new Map<string, number>());
    incoming.set(s.stationId, new Map<string, number>());
  });

  for (const edge of flows) {
    if (edge.fromStationId === edge.toStationId) continue;
    if (!stationById.has(edge.fromStationId) || !stationById.has(edge.toStationId)) continue;

    const outMap = outgoing.get(edge.fromStationId);
    const inMap = incoming.get(edge.toStationId);
    if (!outMap || !inMap) continue;

    const alreadyHad = outMap.has(edge.toStationId);
    outMap.set(edge.toStationId, (outMap.get(edge.toStationId) ?? 0) + edge.partsPerHour);
    inMap.set(edge.fromStationId, (inMap.get(edge.fromStationId) ?? 0) + edge.partsPerHour);

    if (!alreadyHad) {
      inDegree.set(edge.toStationId, (inDegree.get(edge.toStationId) ?? 0) + 1);
    }
  }

  const placed = new Set<string>();
  const ordered: FactoryStationInput[] = [];
  let lastPlacedId: string | undefined;

  const flowFromPlacedScore = (id: string): number => {
    const inMap = incoming.get(id);
    if (!inMap) return 0;
    let total = 0;
    for (const [src, weight] of inMap) {
      if (placed.has(src)) {
        total += weight * (src === lastPlacedId ? 10 : 1);
      }
    }
    return total;
  };

  while (ordered.length < stations.length) {
    const ready: string[] = [];
    for (const s of stations) {
      if (!placed.has(s.stationId) && (inDegree.get(s.stationId) ?? 0) === 0) {
        ready.push(s.stationId);
      }
    }

    let chosenId: string | undefined;
    if (ready.length > 0) {
      ready.sort((a, b) => {
        const scoreDiff = flowFromPlacedScore(b) - flowFromPlacedScore(a);
        if (scoreDiff !== 0) return scoreDiff;
        return (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0);
      });
      chosenId = ready[0];
    } else {
      // Break cycle deterministically: lowest remaining in-degree, highest flow from placed, original index
      const remaining = stations.filter((s) => !placed.has(s.stationId)).map((s) => s.stationId);
      remaining.sort((a, b) => {
        const degDiff = (inDegree.get(a) ?? 0) - (inDegree.get(b) ?? 0);
        if (degDiff !== 0) return degDiff;
        const scoreDiff = flowFromPlacedScore(b) - flowFromPlacedScore(a);
        if (scoreDiff !== 0) return scoreDiff;
        return (orderIndex.get(a) ?? 0) - (orderIndex.get(b) ?? 0);
      });
      chosenId = remaining[0];
    }

    if (!chosenId) break;
    const station = stationById.get(chosenId);
    if (!station) break;

    placed.add(chosenId);
    ordered.push(station);
    lastPlacedId = chosenId;

    const outMap = outgoing.get(chosenId);
    if (outMap) {
      for (const nextId of outMap.keys()) {
        if (!placed.has(nextId)) {
          inDegree.set(nextId, Math.max(0, (inDegree.get(nextId) ?? 0) - 1));
        }
      }
    }
  }

  return ordered;
}

interface PendingInstance {
  station: FactoryStationInput;
  instanceIndex: number;
  instanceId: string;
}

interface PlacedRowInfo {
  corridorY: number;
  bufferY: number;
  stationY: number;
  stations: PlacedStation[];
}

/**
 * Topologically sort stations along material flows, place parallel machine instances in
 * clearance-safe rows, insert WIP buffers along flow edges, and validate DRC rules.
 */
export function placeFactoryCells(input: {
  factoryId: string;
  stations: readonly FactoryStationInput[];
  flows: readonly FactoryFlowEdge[];
  shell?: FactoryFloorShell | undefined;
}): FactoryLayoutModel {
  const orderedStations = topologicallyOrderStations(input.stations, input.flows);

  const instances: PendingInstance[] = [];
  for (const st of orderedStations) {
    const count = Math.max(1, Math.floor(st.count));
    for (let i = 0; i < count; i++) {
      instances.push({
        station: st,
        instanceIndex: i,
        instanceId: `${st.stationId}-${i + 1}`,
      });
    }
  }

  const aisleWidthMm = input.shell ? input.shell.aisleWidthMm : DEFAULT_AISLE_WIDTH_MM;
  const startX = WALL_MARGIN_MM + DOCK_CLEARANCE_X_MM;

  // Compute total unconstrained horizontal width to choose clean auto-wrap threshold
  let totalUnwrappedWidth = 0;
  for (const inst of instances) {
    totalUnwrappedWidth +=
      inst.station.footprint.widthMm + 2 * inst.station.footprint.maintenanceClearanceMm + INTER_MACHINE_GAP_MM;
  }

  const maxRowRightX = input.shell
    ? input.shell.widthMm - WALL_MARGIN_MM - DOCK_CLEARANCE_X_MM
    : startX +
      (totalUnwrappedWidth <= 22000
        ? Math.max(12000, totalUnwrappedWidth + 1000)
        : Math.max(14000, Math.ceil(totalUnwrappedWidth / Math.ceil(totalUnwrappedWidth / 18000))));

  // Group instances into horizontal rows
  const rawRows: PendingInstance[][] = [];
  let currentRow: PendingInstance[] = [];
  let rowRightClearanceX = startX;

  for (const inst of instances) {
    const halfSpanX = inst.station.footprint.widthMm / 2 + inst.station.footprint.maintenanceClearanceMm;
    const candidateCenterX =
      currentRow.length === 0 ? startX + halfSpanX : rowRightClearanceX + INTER_MACHINE_GAP_MM + halfSpanX;
    const candidateRightX = candidateCenterX + halfSpanX;

    if (currentRow.length > 0 && candidateRightX > maxRowRightX) {
      rawRows.push(currentRow);
      currentRow = [inst];
      rowRightClearanceX = startX + 2 * halfSpanX;
    } else {
      currentRow.push(inst);
      rowRightClearanceX = candidateRightX;
    }
  }
  if (currentRow.length > 0) {
    rawRows.push(currentRow);
  }

  // Assign X/Y coordinates row-by-row
  const rows: PlacedRowInfo[] = [];
  const placedStations: PlacedStation[] = [];
  let cursorY = WALL_MARGIN_MM;
  let maxRightExtentX = startX;
  let maxStationHeightMm = 2500;

  for (const row of rawRows) {
    let maxOpY = 0;
    let maxDepth = 0;
    let maxMaintY = 0;
    for (const inst of row) {
      maxOpY = Math.max(maxOpY, inst.station.footprint.operatorClearanceMm);
      maxDepth = Math.max(maxDepth, inst.station.footprint.depthMm);
      maxMaintY = Math.max(maxMaintY, inst.station.footprint.maintenanceClearanceMm);
      maxStationHeightMm = Math.max(maxStationHeightMm, inst.station.footprint.heightMm);
    }

    const corridorY = cursorY + aisleWidthMm / 2;
    const bufferY = cursorY + aisleWidthMm + BUFFER_STRIP_MM / 2;
    const stationY = cursorY + aisleWidthMm + BUFFER_STRIP_MM + maxOpY + maxDepth / 2;

    const rowPlaced: PlacedStation[] = [];
    let prevRightX = startX;

    for (let idx = 0; idx < row.length; idx++) {
      const inst = row[idx];
      if (!inst) continue;
      const halfSpanX = inst.station.footprint.widthMm / 2 + inst.station.footprint.maintenanceClearanceMm;
      const centerX = idx === 0 ? startX + halfSpanX : prevRightX + INTER_MACHINE_GAP_MM + halfSpanX;
      prevRightX = centerX + halfSpanX;
      maxRightExtentX = Math.max(maxRightExtentX, prevRightX);

      const placedStation: PlacedStation = {
        stationId: inst.station.stationId,
        instanceId: inst.instanceId,
        label:
          Math.max(1, Math.floor(inst.station.count)) > 1
            ? `${inst.station.label} #${inst.instanceIndex + 1}`
            : inst.station.label,
        umpKind: inst.station.umpKind,
        machinePackage: inst.station.machinePackage,
        positionMm: [centerX, stationY, 0],
        footprint: inst.station.footprint,
      };
      rowPlaced.push(placedStation);
      placedStations.push(placedStation);
    }

    rows.push({
      corridorY,
      bufferY,
      stationY,
      stations: rowPlaced,
    });

    cursorY = stationY + maxDepth / 2 + maxMaintY + INTER_MACHINE_GAP_MM;
  }

  const totalDepthNeeded = cursorY + aisleWidthMm + WALL_MARGIN_MM;
  const totalPowerKw = placedStations.reduce((sum, s) => sum + s.footprint.powerKw, 0);

  const shell: FactoryFloorShell = input.shell
    ? input.shell
    : (() => {
        const autoWidth = Math.max(
          10000,
          Math.ceil((maxRightExtentX + DOCK_CLEARANCE_X_MM + WALL_MARGIN_MM) / 500) * 500,
        );
        const autoDepth = Math.max(8000, Math.ceil(totalDepthNeeded / 500) * 500);
        const autoHeight = Math.max(6000, Math.ceil((maxStationHeightMm + 2000) / 500) * 500);
        const autoMaxPower = Math.max(100, Math.ceil((totalPowerKw * 1.25) / 10) * 10);
        const firstCorridorY = rows[0]?.corridorY ?? WALL_MARGIN_MM + aisleWidthMm / 2;
        const lastCorridorY = rows[rows.length - 1]?.corridorY ?? firstCorridorY;

        return {
          widthMm: autoWidth,
          depthMm: autoDepth,
          ceilingHeightMm: autoHeight,
          aisleWidthMm,
          maxPowerKw: autoMaxPower,
          loadingDockMm: [400, firstCorridorY, 0],
          shippingDockMm: [autoWidth - 400, lastCorridorY, 0],
        };
      })();

  // Build station centroids & row lookup for buffers and flow distance calculation
  const stationCentroidMap = new Map<string, { x: number; y: number; bufferY: number }>();
  const stationRowBufferY = new Map<string, number>();

  for (const row of rows) {
    for (const st of row.stations) {
      stationRowBufferY.set(st.instanceId, row.bufferY);
    }
  }

  for (const stInput of orderedStations) {
    const group = placedStations.filter((s) => s.stationId === stInput.stationId);
    if (group.length === 0) continue;
    const avgX = group.reduce((sum, s) => sum + s.positionMm[0], 0) / group.length;
    const avgY = group.reduce((sum, s) => sum + s.positionMm[1], 0) / group.length;
    const first = group[0];
    const bufY = first ? (stationRowBufferY.get(first.instanceId) ?? avgY) : avgY;
    stationCentroidMap.set(stInput.stationId, { x: avgX, y: avgY, bufferY: bufY });
  }

  // Insert PlacedBuffers along flow edges and sum totalFlowDistanceMm
  const placedBuffers: PlacedBuffer[] = [];
  const usedBufferIds = new Set<string>();
  let totalFlowDistanceMm = 0;

  for (let i = 0; i < input.flows.length; i++) {
    const edge = input.flows[i];
    if (!edge) continue;
    const fromPos = stationCentroidMap.get(edge.fromStationId);
    const toPos = stationCentroidMap.get(edge.toStationId);
    if (!fromPos || !toPos) continue;

    totalFlowDistanceMm += Math.abs(toPos.x - fromPos.x) + Math.abs(toPos.y - fromPos.y);

    let bufX = (fromPos.x + toPos.x) / 2;
    const bufY = fromPos.bufferY;

    // Avoid overlapping already-placed buffers along the same buffer strip
    let collision = true;
    let shiftAttempts = 0;
    while (collision && shiftAttempts < 20) {
      collision = placedBuffers.some(
        (b) =>
          Math.abs(b.positionMm[1] - bufY) < BUFFER_DEPTH_MM &&
          Math.abs(b.positionMm[0] - bufX) < BUFFER_WIDTH_MM + 100,
      );
      if (collision) {
        bufX += BUFFER_WIDTH_MM + 150;
        shiftAttempts++;
      }
    }

    const baseId = `buf-${edge.fromStationId}-to-${edge.toStationId}`;
    let bufferId = baseId;
    if (usedBufferIds.has(bufferId)) {
      bufferId = `${baseId}-${i + 1}`;
    }
    usedBufferIds.add(bufferId);

    placedBuffers.push({
      bufferId,
      positionMm: [bufX, bufY, 0],
      widthMm: BUFFER_WIDTH_MM,
      depthMm: BUFFER_DEPTH_MM,
      capacity: Math.max(4, Math.ceil(edge.partsPerHour / 5)),
      upstreamStationId: edge.fromStationId,
      downstreamStationId: edge.toStationId,
    });
  }

  const draftModel: FactoryLayoutModel = {
    factoryId: input.factoryId,
    shell,
    stations: placedStations,
    robots: [],
    buffers: placedBuffers,
    agvPaths: [],
    totalFlowDistanceMm,
    totalPowerKw,
    drcViolations: [],
  };

  return {
    ...draftModel,
    drcViolations: validateFactoryDrc(draftModel),
  };
}
