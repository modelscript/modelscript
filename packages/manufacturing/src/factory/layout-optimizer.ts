// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  FactoryFloorShell,
  FactoryLayoutModel,
  MachineFootprintSpec,
  PlacedBuffer,
  PlacedStation,
} from "./layout-types.js";
import { placeFactoryCells, validateFactoryDrc, type FactoryFlowEdge, type FactoryStationInput } from "./placer.js";

/** Physical brownfield obstacle on the factory floor; `xMm` and `yMm` denote its center coordinates. */
export interface BrownfieldObstacle {
  id: string;
  kind: "column" | "dock" | "utility" | "restricted";
  xMm: number;
  yMm: number;
  widthMm: number;
  depthMm: number;
}

/** Configuration options for simulated-annealing factory layout optimization. */
export interface LayoutOptimizationOptions {
  iterations?: number | undefined;
  initialTemp?: number | undefined;
  coolingRate?: number | undefined;
  seed?: number | undefined;
  obstacles?: readonly BrownfieldObstacle[] | undefined;
}

/** Outcome of simulated-annealing factory layout optimization against material-handling and DRC goals. */
export interface LayoutOptimizationResult {
  initialLayout: FactoryLayoutModel;
  optimizedLayout: FactoryLayoutModel;
  initialScore: number;
  optimizedScore: number;
  improvementPct: number;
  iterations: number;
  acceptedMoves: number;
  obstacleViolations: number;
  drcViolations: number;
}

interface Aabb2D {
  xMin: number;
  xMax: number;
  yMin: number;
  yMax: number;
}

interface EvaluationBreakdown {
  totalScore: number;
  materialHandlingScore: number;
  totalFlowDistanceMm: number;
  drcErrors: number;
  obstacleViolations: number;
}

const HARD_PENALTY_WEIGHT = 1_000_000;
const SOFT_CLEARANCE_PENALTY_WEIGHT = 25_000;
const COMPACTNESS_WEIGHT = 0.25;
const BUFFER_WIDTH_MM = 800;
const BUFFER_DEPTH_MM = 600;
const OBSTACLE_CLEARANCE_GAP_MM = 50;

function createRng(seed: number): () => number {
  let state = seed >>> 0 || 1;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function stationFootprintAabb(station: PlacedStation): Aabb2D {
  const [cx, cy] = station.positionMm;
  const hw = station.footprint.widthMm / 2;
  const hd = station.footprint.depthMm / 2;
  return { xMin: cx - hw, xMax: cx + hw, yMin: cy - hd, yMax: cy + hd };
}

function stationClearanceAabb(station: PlacedStation): Aabb2D {
  const [cx, cy] = station.positionMm;
  const { widthMm, depthMm, operatorClearanceMm, maintenanceClearanceMm } = station.footprint;
  return {
    xMin: cx - widthMm / 2 - maintenanceClearanceMm,
    xMax: cx + widthMm / 2 + maintenanceClearanceMm,
    yMin: cy - depthMm / 2 - operatorClearanceMm,
    yMax: cy + depthMm / 2 + maintenanceClearanceMm,
  };
}

function bufferAabb(buffer: PlacedBuffer): Aabb2D {
  const [bx, by] = buffer.positionMm;
  const hw = buffer.widthMm / 2;
  const hd = buffer.depthMm / 2;
  return { xMin: bx - hw, xMax: bx + hw, yMin: by - hd, yMax: by + hd };
}

function obstacleAabb(obstacle: BrownfieldObstacle): Aabb2D {
  const hw = obstacle.widthMm / 2;
  const hd = obstacle.depthMm / 2;
  return {
    xMin: obstacle.xMm - hw,
    xMax: obstacle.xMm + hw,
    yMin: obstacle.yMm - hd,
    yMax: obstacle.yMm + hd,
  };
}

function aabbsOverlap(a: Aabb2D, b: Aabb2D): boolean {
  return a.xMin < b.xMax && a.xMax > b.xMin && a.yMin < b.yMax && a.yMax > b.yMin;
}

function overlapDepthSum(a: Aabb2D, b: Aabb2D): number {
  const ox = Math.min(a.xMax, b.xMax) - Math.max(a.xMin, b.xMin);
  const oy = Math.min(a.yMax, b.yMax) - Math.max(a.yMin, b.yMin);
  if (ox <= 0 || oy <= 0) return 0;
  return ox + oy + ox * oy * 0.01;
}

function clampStationToShell(station: PlacedStation, shell: FactoryFloorShell): PlacedStation {
  const hw = station.footprint.widthMm / 2;
  const hd = station.footprint.depthMm / 2;
  const minX = Math.min(hw, shell.widthMm / 2);
  const maxX = Math.max(minX, shell.widthMm - hw);
  const minY = Math.min(hd, shell.depthMm / 2);
  const maxY = Math.max(minY, shell.depthMm - hd);

  const cx = Math.max(minX, Math.min(maxX, station.positionMm[0]));
  const cy = Math.max(minY, Math.min(maxY, station.positionMm[1]));
  return {
    ...station,
    positionMm: [cx, cy, station.positionMm[2]],
  };
}

function cloneStations(stations: readonly PlacedStation[]): PlacedStation[] {
  return stations.map((s) => ({
    ...s,
    positionMm: [s.positionMm[0], s.positionMm[1], s.positionMm[2]],
    footprint: { ...s.footprint },
  }));
}

function groupStationsById(stations: readonly PlacedStation[]): Map<string, PlacedStation[]> {
  const map = new Map<string, PlacedStation[]>();
  for (const st of stations) {
    const list = map.get(st.stationId);
    if (list) {
      list.push(st);
    } else {
      map.set(st.stationId, [st]);
    }
  }
  return map;
}

function centroidOfGroup(group: readonly PlacedStation[]): { x: number; y: number } {
  let sx = 0;
  let sy = 0;
  for (const st of group) {
    sx += st.positionMm[0];
    sy += st.positionMm[1];
  }
  const n = Math.max(1, group.length);
  return { x: sx / n, y: sy / n };
}

function avgPairwiseManhattanMm(fromGroup: readonly PlacedStation[], toGroup: readonly PlacedStation[]): number {
  let total = 0;
  let pairs = 0;
  for (const a of fromGroup) {
    for (const b of toGroup) {
      total += Math.abs(b.positionMm[0] - a.positionMm[0]) + Math.abs(b.positionMm[1] - a.positionMm[1]);
      pairs++;
    }
  }
  return pairs > 0 ? total / pairs : 0;
}

function placeBuffersCleanly(
  stations: readonly PlacedStation[],
  flowEdges: readonly FactoryFlowEdge[],
  shell: FactoryFloorShell,
  obstacles: readonly BrownfieldObstacle[],
): PlacedBuffer[] {
  const byId = groupStationsById(stations);
  const obsBoxes = obstacles.map(obstacleAabb);
  const stationBoxes = stations.map(stationFootprintAabb);
  const placedBuffers: PlacedBuffer[] = [];
  const usedIds = new Set<string>();

  const hw = BUFFER_WIDTH_MM / 2;
  const hd = BUFFER_DEPTH_MM / 2;
  const minX = Math.min(hw, shell.widthMm / 2);
  const maxX = Math.max(minX, shell.widthMm - hw);
  const minY = Math.min(hd, shell.depthMm / 2);
  const maxY = Math.max(minY, shell.depthMm - hd);

  const isBufferClear = (cx: number, cy: number, allowStationOverlap: boolean): boolean => {
    if (cx < minX || cx > maxX || cy < minY || cy > maxY) return false;
    const box: Aabb2D = { xMin: cx - hw, xMax: cx + hw, yMin: cy - hd, yMax: cy + hd };
    if (obsBoxes.some((ob) => aabbsOverlap(box, ob))) return false;
    if (placedBuffers.some((pb) => aabbsOverlap(box, bufferAabb(pb)))) return false;
    if (!allowStationOverlap && stationBoxes.some((sb) => aabbsOverlap(box, sb))) return false;
    return true;
  };

  for (let i = 0; i < flowEdges.length; i++) {
    const edge = flowEdges[i];
    if (!edge) continue;
    const fromGroup = byId.get(edge.fromStationId);
    const toGroup = byId.get(edge.toStationId);
    if (!fromGroup || !toGroup || fromGroup.length === 0 || toGroup.length === 0) continue;

    const fromCenter = centroidOfGroup(fromGroup);
    const toCenter = centroidOfGroup(toGroup);
    const targetX = Math.max(minX, Math.min(maxX, (fromCenter.x + toCenter.x) / 2));
    const targetY = Math.max(minY, Math.min(maxY, (fromCenter.y + toCenter.y) / 2));

    let chosenX = targetX;
    let chosenY = targetY;
    let found = isBufferClear(chosenX, chosenY, false);

    if (!found) {
      const radii = [500, 1000, 1500, 2200, 3000, 4000, 5500];
      const dirs: ReadonlyArray<readonly [number, number]> = [
        [0, -1],
        [0, 1],
        [1, 0],
        [-1, 0],
        [1, -1],
        [-1, -1],
        [1, 1],
        [-1, 1],
      ];
      outer: for (const r of radii) {
        for (const [dx, dy] of dirs) {
          const cx = Math.max(minX, Math.min(maxX, targetX + dx * r));
          const cy = Math.max(minY, Math.min(maxY, targetY + dy * r));
          if (isBufferClear(cx, cy, false)) {
            chosenX = cx;
            chosenY = cy;
            found = true;
            break outer;
          }
        }
      }
    }

    if (!found) {
      // Fallback: avoid obstacles and existing buffers even if near a station
      const radii = [500, 1200, 2000, 3500];
      const dirs: ReadonlyArray<readonly [number, number]> = [
        [0, -1],
        [0, 1],
        [1, 0],
        [-1, 0],
      ];
      outer2: for (const r of radii) {
        for (const [dx, dy] of dirs) {
          const cx = Math.max(minX, Math.min(maxX, targetX + dx * r));
          const cy = Math.max(minY, Math.min(maxY, targetY + dy * r));
          if (isBufferClear(cx, cy, true)) {
            chosenX = cx;
            chosenY = cy;
            break outer2;
          }
        }
      }
    }

    const baseId = `buf-${edge.fromStationId}-to-${edge.toStationId}`;
    const bufferId = usedIds.has(baseId) ? `${baseId}-${i + 1}` : baseId;
    usedIds.add(bufferId);

    placedBuffers.push({
      bufferId,
      positionMm: [chosenX, chosenY, 0],
      widthMm: BUFFER_WIDTH_MM,
      depthMm: BUFFER_DEPTH_MM,
      capacity: Math.max(4, Math.ceil(edge.partsPerHour / 5)),
      upstreamStationId: edge.fromStationId,
      downstreamStationId: edge.toStationId,
    });
  }

  return placedBuffers;
}

function evaluateLayout(
  layout: FactoryLayoutModel,
  flowEdges: readonly FactoryFlowEdge[],
  obstacles: readonly BrownfieldObstacle[],
): EvaluationBreakdown {
  const byId = groupStationsById(layout.stations);
  let materialHandlingScore = 0;
  let totalFlowDistanceMm = 0;

  for (const edge of flowEdges) {
    const fromGroup = byId.get(edge.fromStationId);
    const toGroup = byId.get(edge.toStationId);
    if (!fromGroup || !toGroup || fromGroup.length === 0 || toGroup.length === 0) continue;

    const fromC = centroidOfGroup(fromGroup);
    const toC = centroidOfGroup(toGroup);
    totalFlowDistanceMm += Math.abs(toC.x - fromC.x) + Math.abs(toC.y - fromC.y);
    materialHandlingScore += edge.partsPerHour * avgPairwiseManhattanMm(fromGroup, toGroup);
  }

  let compactnessPenalty = 0;
  if (layout.stations.length > 0) {
    let minX = Number.POSITIVE_INFINITY;
    let maxX = Number.NEGATIVE_INFINITY;
    let minY = Number.POSITIVE_INFINITY;
    let maxY = Number.NEGATIVE_INFINITY;
    for (const st of layout.stations) {
      const box = stationFootprintAabb(st);
      if (box.xMin < minX) minX = box.xMin;
      if (box.xMax > maxX) maxX = box.xMax;
      if (box.yMin < minY) minY = box.yMin;
      if (box.yMax > maxY) maxY = box.yMax;
    }
    compactnessPenalty = COMPACTNESS_WEIGHT * (maxX - minX + (maxY - minY));
  }

  const drcList = validateFactoryDrc(layout);
  const drcErrors = drcList.filter((v) => v.severity === "error").length;

  const obsBoxes = obstacles.map(obstacleAabb);
  const stFootprints = layout.stations.map(stationFootprintAabb);
  const stClearances = layout.stations.map(stationClearanceAabb);
  const bufBoxes = layout.buffers.map(bufferAabb);

  let obstacleViolations = 0;
  let continuousPenalty = 0;
  let clearanceObstacleOverlap = 0;

  for (const obsBox of obsBoxes) {
    for (let i = 0; i < stFootprints.length; i++) {
      const fp = stFootprints[i];
      const clr = stClearances[i];
      if (fp && aabbsOverlap(fp, obsBox)) {
        obstacleViolations++;
        continuousPenalty += overlapDepthSum(fp, obsBox) * 50;
      }
      if (clr && aabbsOverlap(clr, obsBox)) {
        clearanceObstacleOverlap += 1;
        continuousPenalty += overlapDepthSum(clr, obsBox) * 5;
      }
    }
    for (const bufBox of bufBoxes) {
      if (aabbsOverlap(bufBox, obsBox)) {
        obstacleViolations++;
        continuousPenalty += overlapDepthSum(bufBox, obsBox) * 50;
      }
    }
  }

  // Smooth gradient for station-to-station clearance overlap and out-of-bounds excess
  for (let i = 0; i < stClearances.length; i++) {
    const boxA = stClearances[i];
    const fpA = stFootprints[i];
    if (!boxA || !fpA) continue;
    if (fpA.xMin < 0) continuousPenalty += -fpA.xMin * 100;
    if (fpA.xMax > layout.shell.widthMm) continuousPenalty += (fpA.xMax - layout.shell.widthMm) * 100;
    if (fpA.yMin < 0) continuousPenalty += -fpA.yMin * 100;
    if (fpA.yMax > layout.shell.depthMm) continuousPenalty += (fpA.yMax - layout.shell.depthMm) * 100;

    for (let j = i + 1; j < stClearances.length; j++) {
      const boxB = stClearances[j];
      if (!boxB) continue;
      if (aabbsOverlap(boxA, boxB)) {
        continuousPenalty += overlapDepthSum(boxA, boxB) * 20;
      }
    }
  }

  const totalScore =
    materialHandlingScore +
    compactnessPenalty +
    drcErrors * HARD_PENALTY_WEIGHT +
    obstacleViolations * HARD_PENALTY_WEIGHT +
    clearanceObstacleOverlap * SOFT_CLEARANCE_PENALTY_WEIGHT +
    continuousPenalty;

  return {
    totalScore,
    materialHandlingScore,
    totalFlowDistanceMm,
    drcErrors,
    obstacleViolations,
  };
}

function buildLayoutModel(
  base: FactoryLayoutModel,
  stations: readonly PlacedStation[],
  flowEdges: readonly FactoryFlowEdge[],
  obstacles: readonly BrownfieldObstacle[],
): { layout: FactoryLayoutModel; evalResult: EvaluationBreakdown } {
  const buffers = placeBuffersCleanly(stations, flowEdges, base.shell, obstacles);
  const draft: FactoryLayoutModel = {
    ...base,
    stations,
    buffers,
    drcViolations: [],
  };
  const evalResult = evaluateLayout(draft, flowEdges, obstacles);
  const drcViolations = validateFactoryDrc(draft);
  const layout: FactoryLayoutModel = {
    ...draft,
    totalFlowDistanceMm: evalResult.totalFlowDistanceMm,
    drcViolations,
  };
  return { layout, evalResult };
}

function stationConflicts(
  candidate: PlacedStation,
  others: readonly PlacedStation[],
  shell: FactoryFloorShell,
  obstacles: readonly BrownfieldObstacle[],
): boolean {
  const [cx, cy, cz] = candidate.positionMm;
  const { widthMm, depthMm, heightMm } = candidate.footprint;
  if (
    cx - widthMm / 2 < 0 ||
    cx + widthMm / 2 > shell.widthMm ||
    cy - depthMm / 2 < 0 ||
    cy + depthMm / 2 > shell.depthMm ||
    cz < 0 ||
    cz + heightMm > shell.ceilingHeightMm
  ) {
    return true;
  }

  const clr = stationClearanceAabb(candidate);
  for (const other of others) {
    if (other.instanceId === candidate.instanceId) continue;
    if (aabbsOverlap(clr, stationClearanceAabb(other))) {
      return true;
    }
  }

  for (const obs of obstacles) {
    const ob = obstacleAabb(obs);
    const paddedOb: Aabb2D = {
      xMin: ob.xMin - OBSTACLE_CLEARANCE_GAP_MM,
      xMax: ob.xMax + OBSTACLE_CLEARANCE_GAP_MM,
      yMin: ob.yMin - OBSTACLE_CLEARANCE_GAP_MM,
      yMax: ob.yMax + OBSTACLE_CLEARANCE_GAP_MM,
    };
    if (aabbsOverlap(clr, paddedOb)) {
      return true;
    }
  }

  return false;
}

function rotateFootprint90(fp: MachineFootprintSpec): MachineFootprintSpec {
  return {
    ...fp,
    widthMm: fp.depthMm,
    depthMm: fp.widthMm,
  };
}

function rotateFootprint180(fp: MachineFootprintSpec): MachineFootprintSpec {
  return {
    ...fp,
    operatorClearanceMm: fp.maintenanceClearanceMm,
    maintenanceClearanceMm: fp.operatorClearanceMm,
  };
}

function repairInitialStations(
  initialStations: readonly PlacedStation[],
  shell: FactoryFloorShell,
  obstacles: readonly BrownfieldObstacle[],
): PlacedStation[] {
  const repaired = cloneStations(initialStations);
  const obsBoxes = obstacles.map(obstacleAabb);

  for (let idx = 0; idx < repaired.length; idx++) {
    const st = repaired[idx];
    if (!st) continue;
    if (!stationConflicts(st, repaired, shell, obstacles)) continue;

    const origX = st.positionMm[0];
    const origY = st.positionMm[1];
    let bestCand: PlacedStation | undefined;
    let bestDist = Number.POSITIVE_INFINITY;

    const tryCandidate = (candRaw: PlacedStation): void => {
      const cand = clampStationToShell(candRaw, shell);
      if (!stationConflicts(cand, repaired, shell, obstacles)) {
        const d = Math.hypot(cand.positionMm[0] - origX, cand.positionMm[1] - origY);
        if (d < bestDist) {
          bestDist = d;
          bestCand = cand;
        }
      }
    };

    const orientations: PlacedStation[] = [st, { ...st, footprint: rotateFootprint90(st.footprint) }];

    for (const oriented of orientations) {
      // Try escapes around each obstacle
      for (const ob of obsBoxes) {
        const hw =
          oriented.footprint.widthMm / 2 + oriented.footprint.maintenanceClearanceMm + OBSTACLE_CLEARANCE_GAP_MM;
        const hdFront =
          oriented.footprint.depthMm / 2 + oriented.footprint.operatorClearanceMm + OBSTACLE_CLEARANCE_GAP_MM;
        const hdBack =
          oriented.footprint.depthMm / 2 + oriented.footprint.maintenanceClearanceMm + OBSTACLE_CLEARANCE_GAP_MM;

        tryCandidate({ ...oriented, positionMm: [ob.xMin - hw, origY, 0] });
        tryCandidate({ ...oriented, positionMm: [ob.xMax + hw, origY, 0] });
        tryCandidate({ ...oriented, positionMm: [origX, ob.yMin - hdBack, 0] });
        tryCandidate({ ...oriented, positionMm: [origX, ob.yMax + hdFront, 0] });
      }

      // Try grid search across the shell floor
      const stepsX = 12;
      const stepsY = 10;
      const minX = oriented.footprint.widthMm / 2 + 50;
      const maxX = Math.max(minX, shell.widthMm - oriented.footprint.widthMm / 2 - 50);
      const minY = oriented.footprint.depthMm / 2 + 50;
      const maxY = Math.max(minY, shell.depthMm - oriented.footprint.depthMm / 2 - 50);

      for (let gx = 0; gx <= stepsX; gx++) {
        const cx = minX + ((maxX - minX) * gx) / stepsX;
        for (let gy = 0; gy <= stepsY; gy++) {
          const cy = minY + ((maxY - minY) * gy) / stepsY;
          tryCandidate({ ...oriented, positionMm: [cx, cy, 0] });
        }
      }
    }

    if (bestCand) {
      repaired[idx] = bestCand;
    }
  }

  return repaired;
}

function buildNeighborLookup(
  flowEdges: readonly FactoryFlowEdge[],
): Map<string, Array<{ peerId: string; weight: number }>> {
  const map = new Map<string, Array<{ peerId: string; weight: number }>>();
  const add = (a: string, b: string, weight: number): void => {
    const list = map.get(a);
    if (list) {
      list.push({ peerId: b, weight });
    } else {
      map.set(a, [{ peerId: b, weight }]);
    }
  };
  for (const edge of flowEdges) {
    if (edge.fromStationId === edge.toStationId) continue;
    add(edge.fromStationId, edge.toStationId, edge.partsPerHour);
    add(edge.toStationId, edge.fromStationId, edge.partsPerHour);
  }
  return map;
}

/**
 * Optimizes a factory floor layout using deterministic seeded simulated annealing to minimize
 * flow-weighted material handling distance and floor footprint while satisfying DRC clearances,
 * shell boundaries, and brownfield obstacle avoidance.
 */
export function optimizeFactoryLayout(
  stations: readonly FactoryStationInput[],
  flowEdges: readonly FactoryFlowEdge[],
  shell: FactoryFloorShell,
  options?: LayoutOptimizationOptions,
): LayoutOptimizationResult {
  const iterations = Math.max(0, Math.floor(options?.iterations ?? 1500));
  const initialTemp = Math.max(1e-3, options?.initialTemp ?? 50_000);
  const coolingRate = Math.max(0.5, Math.min(0.9999, options?.coolingRate ?? 0.995));
  const seed = options?.seed ?? 1337;
  const obstacles = options?.obstacles ?? [];
  const rng = createRng(seed);

  const initialLayout = placeFactoryCells({
    factoryId: "optimized-factory",
    stations,
    flows: flowEdges,
    shell,
  });

  const initialEval = evaluateLayout(initialLayout, flowEdges, obstacles);
  const initialScore = Number(initialEval.totalScore.toFixed(3));

  if (initialLayout.stations.length === 0 || iterations === 0) {
    return {
      initialLayout,
      optimizedLayout: initialLayout,
      initialScore,
      optimizedScore: initialScore,
      improvementPct: 0,
      iterations,
      acceptedMoves: 0,
      obstacleViolations: initialEval.obstacleViolations,
      drcViolations: initialEval.drcErrors,
    };
  }

  let bestBuilt: { layout: FactoryLayoutModel; evalResult: EvaluationBreakdown } = {
    layout: initialLayout,
    evalResult: initialEval,
  };

  // Start Markov chain from obstacle/DRC-repaired stations if needed
  const repairedStations = repairInitialStations(initialLayout.stations, shell, obstacles);
  let currentStations = repairedStations;
  let currentBuilt = buildLayoutModel(initialLayout, currentStations, flowEdges, obstacles);

  if (currentBuilt.evalResult.totalScore < bestBuilt.evalResult.totalScore) {
    bestBuilt = currentBuilt;
  }

  const neighborLookup = buildNeighborLookup(flowEdges);
  const n = currentStations.length;
  let acceptedMoves = 0;
  const maxDim = Math.max(shell.widthMm, shell.depthMm);

  for (let iter = 0; iter < iterations; iter++) {
    const progress = iter / Math.max(1, iterations);
    const temp = Math.max(1e-3, initialTemp * Math.pow(coolingRate, iter));
    const stepRadius = Math.max(300, maxDim * 0.35 * (1 - 0.85 * progress));

    const candidateStations = cloneStations(currentStations);
    const moveRoll = rng();
    const idxA = Math.floor(rng() * n);
    const stA = candidateStations[idxA];
    if (!stA) continue;

    if (n >= 2 && moveRoll < 0.25) {
      // 1. Station position swap
      let idxB = Math.floor(rng() * (n - 1));
      if (idxB >= idxA) idxB++;
      const stB = candidateStations[idxB];
      if (stB) {
        const posA: [number, number, number] = [...stA.positionMm];
        const posB: [number, number, number] = [...stB.positionMm];
        candidateStations[idxA] = clampStationToShell({ ...stA, positionMm: posB }, shell);
        candidateStations[idxB] = clampStationToShell({ ...stB, positionMm: posA }, shell);
      }
    } else if (moveRoll < 0.56) {
      // 2. Flow-guided pull + local perturbation
      const neighbors = neighborLookup.get(stA.stationId) ?? [];
      if (neighbors.length > 0 && rng() < 0.65) {
        let sumW = 0;
        let targetX = 0;
        let targetY = 0;
        for (const nb of neighbors) {
          for (const st of candidateStations) {
            if (st.stationId === nb.peerId) {
              targetX += st.positionMm[0] * nb.weight;
              targetY += st.positionMm[1] * nb.weight;
              sumW += nb.weight;
            }
          }
        }
        if (sumW > 0) {
          const cx = targetX / sumW;
          const cy = targetY / sumW;
          const alpha = 0.25 + 0.55 * rng();
          const newX = stA.positionMm[0] + alpha * (cx - stA.positionMm[0]) + (rng() - 0.5) * stepRadius * 0.4;
          const newY = stA.positionMm[1] + alpha * (cy - stA.positionMm[1]) + (rng() - 0.5) * stepRadius * 0.4;
          candidateStations[idxA] = clampStationToShell({ ...stA, positionMm: [newX, newY, stA.positionMm[2]] }, shell);
        }
      } else {
        const dx = (rng() - 0.5) * 2 * stepRadius;
        const dy = (rng() - 0.5) * 2 * stepRadius;
        candidateStations[idxA] = clampStationToShell(
          {
            ...stA,
            positionMm: [stA.positionMm[0] + dx, stA.positionMm[1] + dy, stA.positionMm[2]],
          },
          shell,
        );
      }
    } else if (moveRoll < 0.72) {
      // 3. Aisle-side flip across corridor Y
      const corridorChoices = [shell.loadingDockMm[1], shell.shippingDockMm[1], shell.depthMm / 2];
      if (n >= 2) {
        const idxPeer = (idxA + 1 + Math.floor(rng() * (n - 1))) % n;
        const peer = candidateStations[idxPeer];
        if (peer) {
          corridorChoices.push((stA.positionMm[1] + peer.positionMm[1]) / 2);
        }
      }
      const corridorY = corridorChoices[Math.floor(rng() * corridorChoices.length)] ?? shell.depthMm / 2;
      const flippedY = 2 * corridorY - stA.positionMm[1] + (rng() - 0.5) * 300;
      candidateStations[idxA] = clampStationToShell(
        { ...stA, positionMm: [stA.positionMm[0], flippedY, stA.positionMm[2]] },
        shell,
      );
    } else if (moveRoll < 0.87) {
      // 4. 90-degree or 180-degree orientation rotation
      const rotatedFootprint = rng() < 0.65 ? rotateFootprint90(stA.footprint) : rotateFootprint180(stA.footprint);
      candidateStations[idxA] = clampStationToShell({ ...stA, footprint: rotatedFootprint }, shell);
    } else {
      // 5. Tight-pack adjacent to flow neighbor or obstacle-avoiding shift
      const conflictingIdx = candidateStations.findIndex((s) =>
        stationConflicts(s, candidateStations, shell, obstacles),
      );
      const targetIdx = conflictingIdx >= 0 ? conflictingIdx : idxA;
      const targetSt = candidateStations[targetIdx];
      if (targetSt) {
        const neighbors = neighborLookup.get(targetSt.stationId) ?? [];
        const peerStation =
          neighbors.length > 0
            ? candidateStations.find((s) => s.stationId === neighbors[Math.floor(rng() * neighbors.length)]?.peerId)
            : undefined;

        if (conflictingIdx < 0 && peerStation) {
          // Snap immediately adjacent to flow neighbor preserving clearance envelope
          const dir = Math.floor(rng() * 4);
          const gapX =
            targetSt.footprint.widthMm / 2 +
            targetSt.footprint.maintenanceClearanceMm +
            peerStation.footprint.widthMm / 2 +
            peerStation.footprint.maintenanceClearanceMm +
            20;
          const gapYPlus =
            targetSt.footprint.depthMm / 2 +
            targetSt.footprint.operatorClearanceMm +
            peerStation.footprint.depthMm / 2 +
            peerStation.footprint.maintenanceClearanceMm +
            20;
          const gapYMinus =
            targetSt.footprint.depthMm / 2 +
            targetSt.footprint.maintenanceClearanceMm +
            peerStation.footprint.depthMm / 2 +
            peerStation.footprint.operatorClearanceMm +
            20;

          let nx = peerStation.positionMm[0];
          let ny = peerStation.positionMm[1];
          if (dir === 0) nx += gapX;
          else if (dir === 1) nx -= gapX;
          else if (dir === 2) ny += gapYPlus;
          else ny -= gapYMinus;

          candidateStations[targetIdx] = clampStationToShell(
            { ...targetSt, positionMm: [nx, ny, targetSt.positionMm[2]] },
            shell,
          );
        } else {
          // Obstacle/overlap escape step
          const shift = 400 + rng() * 1400;
          const angle = rng() * Math.PI * 2;
          const nx = targetSt.positionMm[0] + Math.cos(angle) * shift;
          const ny = targetSt.positionMm[1] + Math.sin(angle) * shift;
          candidateStations[targetIdx] = clampStationToShell(
            { ...targetSt, positionMm: [nx, ny, targetSt.positionMm[2]] },
            shell,
          );
        }
      }
    }

    const candidateBuilt = buildLayoutModel(initialLayout, candidateStations, flowEdges, obstacles);
    const delta = candidateBuilt.evalResult.totalScore - currentBuilt.evalResult.totalScore;

    if (delta <= 0 || rng() < Math.exp(-delta / temp)) {
      currentStations = candidateStations;
      currentBuilt = candidateBuilt;
      acceptedMoves++;

      if (candidateBuilt.evalResult.totalScore < bestBuilt.evalResult.totalScore) {
        bestBuilt = candidateBuilt;
      }
    }
  }

  const rawBestScore = bestBuilt.evalResult.totalScore;
  const optimizedScore = Math.min(initialScore, Number(rawBestScore.toFixed(3)));
  const improvementPct =
    initialScore > 0 ? Number((((initialScore - optimizedScore) / initialScore) * 100).toFixed(3)) : 0;

  return {
    initialLayout,
    optimizedLayout: bestBuilt.layout,
    initialScore,
    optimizedScore,
    improvementPct,
    iterations,
    acceptedMoves,
    obstacleViolations: bestBuilt.evalResult.obstacleViolations,
    drcViolations: bestBuilt.evalResult.drcErrors,
  };
}
