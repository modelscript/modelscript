// SPDX-License-Identifier: AGPL-3.0-or-later

import type { AgvPathEdge, FactoryLayoutModel, PlacedBuffer, PlacedRobot, PlacedStation } from "./layout-types.js";
import type { FactoryFlowEdge } from "./placer.js";
import { validateFactoryDrc } from "./placer.js";

/** Standard reach radius (mm) for Fanuc M-20iD machine-tending robot cells. */
export const ROBOT_REACH_MM: number = 2600;

/** Default URDF package identifier for machine-tending robots. */
export const ROBOT_URDF_PACKAGE: string = "@mfg-tool/fanuc-m20id";

type Point3 = [number, number, number];

function pointInsideStationFootprint(x: number, y: number, station: PlacedStation): boolean {
  const [sx, sy] = station.positionMm;
  const hw = station.footprint.widthMm / 2;
  const hd = station.footprint.depthMm / 2;
  return x >= sx - hw && x <= sx + hw && y >= sy - hd && y <= sy + hd;
}

function findRobotPositionForCluster(
  cluster: readonly PlacedStation[],
  allStations: readonly PlacedStation[],
  shellWidthMm: number,
  shellDepthMm: number,
): Point3 | undefined {
  if (cluster.length === 0) return undefined;

  const avgX = cluster.reduce((sum, s) => sum + s.positionMm[0], 0) / cluster.length;
  const avgY = cluster.reduce((sum, s) => sum + s.positionMm[1], 0) / cluster.length;

  const fitsAll = (rx: number, ry: number): boolean => {
    if (rx < 0 || rx > shellWidthMm || ry < 0 || ry > shellDepthMm) return false;
    if (allStations.some((s) => pointInsideStationFootprint(rx, ry, s))) return false;
    return cluster.every((s) => Math.hypot(s.positionMm[0] - rx, s.positionMm[1] - ry) <= ROBOT_REACH_MM);
  };

  if (fitsAll(avgX, avgY)) {
    return [avgX, avgY, 0];
  }

  // Offset in front (-Y) or behind (+Y) if the centroid lies inside a station enclosure
  const minFrontY = Math.min(...cluster.map((s) => s.positionMm[1] - s.footprint.depthMm / 2));
  const maxBackY = Math.max(...cluster.map((s) => s.positionMm[1] + s.footprint.depthMm / 2));

  const candidates: Point3[] = [
    [avgX, minFrontY - 400, 0],
    [avgX, minFrontY - 250, 0],
    [avgX, maxBackY + 400, 0],
    [avgX, maxBackY + 250, 0],
  ];

  for (const [cx, cy, cz] of candidates) {
    if (fitsAll(cx, cy)) {
      return [cx, cy, cz];
    }
  }

  // Last resort for single isolated giant station: clamp within shell outside footprint
  if (cluster.length === 1) {
    const only = cluster[0];
    if (!only) return undefined;
    const clampedY = Math.max(100, Math.min(shellDepthMm - 100, minFrontY - 300));
    return [only.positionMm[0], clampedY, 0];
  }

  return undefined;
}

function clusterStationsForRobots(layout: FactoryLayoutModel): PlacedRobot[] {
  const sorted = [...layout.stations].sort((a, b) => {
    const yBandDiff = Math.round(a.positionMm[1] / 500) - Math.round(b.positionMm[1] / 500);
    if (yBandDiff !== 0) return yBandDiff;
    return a.positionMm[0] - b.positionMm[0];
  });

  const assigned = new Set<string>();
  const robots: PlacedRobot[] = [];

  for (const seed of sorted) {
    if (assigned.has(seed.instanceId)) continue;
    assigned.add(seed.instanceId);

    const cluster: PlacedStation[] = [seed];
    let currentPos = findRobotPositionForCluster(cluster, layout.stations, layout.shell.widthMm, layout.shell.depthMm);

    // Greedily add nearest unassigned stations as long as a single centered robot reaches all
    let added = true;
    while (added) {
      added = false;
      const centroidX = cluster.reduce((sum, s) => sum + s.positionMm[0], 0) / cluster.length;
      const centroidY = cluster.reduce((sum, s) => sum + s.positionMm[1], 0) / cluster.length;

      const candidates = sorted
        .filter((s) => !assigned.has(s.instanceId))
        .sort(
          (a, b) =>
            Math.hypot(a.positionMm[0] - centroidX, a.positionMm[1] - centroidY) -
            Math.hypot(b.positionMm[0] - centroidX, b.positionMm[1] - centroidY),
        );

      for (const cand of candidates) {
        if (Math.hypot(cand.positionMm[0] - centroidX, cand.positionMm[1] - centroidY) > ROBOT_REACH_MM * 2) {
          break;
        }
        const trialCluster = [...cluster, cand];
        const trialPos = findRobotPositionForCluster(
          trialCluster,
          layout.stations,
          layout.shell.widthMm,
          layout.shell.depthMm,
        );
        if (trialPos) {
          cluster.push(cand);
          assigned.add(cand.instanceId);
          currentPos = trialPos;
          added = true;
          break;
        }
      }
    }

    const finalPos: Point3 = currentPos ?? [
      seed.positionMm[0],
      Math.max(100, seed.positionMm[1] - seed.footprint.depthMm / 2 - 300),
      0,
    ];

    robots.push({
      robotId: `robot-${robots.length + 1}`,
      urdfPackage: ROBOT_URDF_PACKAGE,
      positionMm: finalPos,
      reachRadiusMm: ROBOT_REACH_MM,
      servedStationIds: cluster.map((s) => s.instanceId),
    });
  }

  return robots;
}

function axisAlignedSegmentHitsStation(p1: Point3, p2: Point3, station: PlacedStation): boolean {
  const [sx, sy] = station.positionMm;
  const xMin = sx - station.footprint.widthMm / 2;
  const xMax = sx + station.footprint.widthMm / 2;
  const yMin = sy - station.footprint.depthMm / 2;
  const yMax = sy + station.footprint.depthMm / 2;

  if (Math.abs(p1[1] - p2[1]) < 1e-6) {
    // Horizontal segment
    const y = p1[1];
    const segMinX = Math.min(p1[0], p2[0]);
    const segMaxX = Math.max(p1[0], p2[0]);
    return y > yMin && y < yMax && segMaxX > xMin && segMinX < xMax;
  }
  if (Math.abs(p1[0] - p2[0]) < 1e-6) {
    // Vertical segment
    const x = p1[0];
    const segMinY = Math.min(p1[1], p2[1]);
    const segMaxY = Math.max(p1[1], p2[1]);
    return x > xMin && x < xMax && segMaxY > yMin && segMinY < yMax;
  }
  return true;
}

function segmentCollisionFree(p1: Point3, p2: Point3, stations: readonly PlacedStation[]): boolean {
  return !stations.some((s) => axisAlignedSegmentHitsStation(p1, p2, s));
}

function simplifyOrthogonalPath(raw: readonly Point3[]): Point3[] {
  const deduped: Point3[] = [];
  for (const pt of raw) {
    const prev = deduped[deduped.length - 1];
    if (!prev || Math.abs(prev[0] - pt[0]) > 1e-6 || Math.abs(prev[1] - pt[1]) > 1e-6) {
      deduped.push([pt[0], pt[1], 0]);
    }
  }
  // Remove collinear intermediate points
  const simplified: Point3[] = [];
  for (const pt of deduped) {
    if (simplified.length >= 2) {
      const a = simplified[simplified.length - 2];
      const b = simplified[simplified.length - 1];
      if (a && b) {
        const sameX = Math.abs(a[0] - b[0]) < 1e-6 && Math.abs(b[0] - pt[0]) < 1e-6;
        const sameY = Math.abs(a[1] - b[1]) < 1e-6 && Math.abs(b[1] - pt[1]) < 1e-6;
        if (sameX || sameY) {
          simplified[simplified.length - 1] = pt;
          continue;
        }
      }
    }
    simplified.push(pt);
  }
  return simplified;
}

function pathLengthMm(waypoints: readonly Point3[]): number {
  let len = 0;
  for (let i = 1; i < waypoints.length; i++) {
    const prev = waypoints[i - 1];
    const curr = waypoints[i];
    if (prev && curr) {
      len += Math.abs(curr[0] - prev[0]) + Math.abs(curr[1] - prev[1]);
    }
  }
  return len;
}

function discoverCorridors(layout: FactoryLayoutModel): {
  yCorridors: number[];
  xCrossAisles: number[];
} {
  const { shell, stations, buffers } = layout;
  const candidateYs = new Set<number>();
  const candidateXs = new Set<number>();

  candidateYs.add(shell.loadingDockMm[1]);
  candidateYs.add(shell.shippingDockMm[1]);
  candidateYs.add(Math.max(200, Math.min(shell.depthMm - 200, 500 + shell.aisleWidthMm / 2)));
  candidateYs.add(Math.max(200, shell.depthMm - 500 - shell.aisleWidthMm / 2));

  for (const st of stations) {
    const frontCorridor = st.positionMm[1] - st.footprint.depthMm / 2 - st.footprint.operatorClearanceMm - 1100;
    const backCorridor = st.positionMm[1] + st.footprint.depthMm / 2 + st.footprint.maintenanceClearanceMm + 600;
    if (frontCorridor >= 150 && frontCorridor <= shell.depthMm - 150) {
      candidateYs.add(frontCorridor);
    }
    if (backCorridor >= 150 && backCorridor <= shell.depthMm - 150) {
      candidateYs.add(backCorridor);
    }
  }

  for (const buf of buffers) {
    const bufCorridor = buf.positionMm[1] - buf.depthMm / 2 - 500;
    if (bufCorridor >= 150 && bufCorridor <= shell.depthMm - 150) {
      candidateYs.add(bufCorridor);
    }
  }

  const clearYs = [...candidateYs]
    .filter((y) => segmentCollisionFree([100, y, 0], [shell.widthMm - 100, y, 0], stations))
    .sort((a, b) => a - b);

  if (clearYs.length === 0) {
    clearYs.push(Math.max(100, shell.loadingDockMm[1]), Math.max(100, shell.depthMm - 100));
  }

  const minStationX =
    stations.length > 0
      ? Math.min(...stations.map((s) => s.positionMm[0] - s.footprint.widthMm / 2))
      : shell.widthMm * 0.25;
  const maxStationX =
    stations.length > 0
      ? Math.max(...stations.map((s) => s.positionMm[0] + s.footprint.widthMm / 2))
      : shell.widthMm * 0.75;

  candidateXs.add(Math.max(150, Math.min(shell.loadingDockMm[0] + 250, minStationX - 300)));
  candidateXs.add(Math.min(shell.widthMm - 150, Math.max(shell.shippingDockMm[0] - 250, maxStationX + 300)));

  const sortedByX = [...stations].sort((a, b) => a.positionMm[0] - b.positionMm[0]);
  for (let i = 1; i < sortedByX.length; i++) {
    const prev = sortedByX[i - 1];
    const curr = sortedByX[i];
    if (prev && curr) {
      const gapLeft = prev.positionMm[0] + prev.footprint.widthMm / 2;
      const gapRight = curr.positionMm[0] - curr.footprint.widthMm / 2;
      if (gapRight - gapLeft >= 400) {
        candidateXs.add((gapLeft + gapRight) / 2);
      }
    }
  }

  const clearXs = [...candidateXs]
    .filter((x) => segmentCollisionFree([x, 100, 0], [x, shell.depthMm - 100, 0], stations))
    .sort((a, b) => a - b);

  if (clearXs.length === 0) {
    clearXs.push(150, Math.max(150, shell.widthMm - 150));
  }

  return { yCorridors: clearYs, xCrossAisles: clearXs };
}

function routeManhattanPath(
  from: Point3,
  to: Point3,
  stations: readonly PlacedStation[],
  yCorridors: readonly number[],
  xCrossAisles: readonly number[],
): Point3[] {
  const start: Point3 = [from[0], from[1], 0];
  const end: Point3 = [to[0], to[1], 0];

  const reachableFrom = yCorridors
    .filter((yc) => segmentCollisionFree(start, [start[0], yc, 0], stations))
    .sort((a, b) => Math.abs(a - start[1]) - Math.abs(b - start[1]));

  const reachableTo = yCorridors
    .filter((yc) => segmentCollisionFree(end, [end[0], yc, 0], stations))
    .sort((a, b) => Math.abs(a - end[1]) - Math.abs(b - end[1]));

  let bestWaypoints: Point3[] | undefined;
  let bestLen = Number.POSITIVE_INFINITY;

  const tryCandidate = (raw: Point3[]): void => {
    const simplified = simplifyOrthogonalPath(raw);
    for (let i = 1; i < simplified.length; i++) {
      const a = simplified[i - 1];
      const b = simplified[i];
      if (!a || !b || !segmentCollisionFree(a, b, stations)) {
        return;
      }
    }
    const len = pathLengthMm(simplified);
    if (len < bestLen) {
      bestLen = len;
      bestWaypoints = simplified;
    }
  };

  // Single-corridor candidates
  for (const yA of reachableFrom) {
    if (reachableTo.includes(yA)) {
      tryCandidate([start, [start[0], yA, 0], [end[0], yA, 0], end]);
    }
  }

  // Multi-corridor via X cross-aisles
  for (const yA of reachableFrom) {
    for (const yB of reachableTo) {
      for (const xC of xCrossAisles) {
        tryCandidate([start, [start[0], yA, 0], [xC, yA, 0], [xC, yB, 0], [end[0], yB, 0], end]);
      }
    }
  }

  if (bestWaypoints) {
    return bestWaypoints;
  }

  // Orthogonal fallback via nearest Y-corridor
  const fallbackY = yCorridors[0] ?? start[1];
  return simplifyOrthogonalPath([start, [start[0], fallbackY, 0], [end[0], fallbackY, 0], end]);
}

/**
 * Cluster adjacent stations within 2600 mm reach for Fanuc M-20iD tender robots and
 * route collision-free orthogonal Manhattan AGV paths along main aisle Y-corridors.
 */
export function routeFactoryMaterialHandling(
  layout: FactoryLayoutModel,
  flows: readonly FactoryFlowEdge[],
): FactoryLayoutModel {
  const robots = clusterStationsForRobots(layout);
  const { yCorridors, xCrossAisles } = discoverCorridors(layout);

  // Map logical stationId and instanceId -> serving robot & position
  const robotByInstanceId = new Map<string, PlacedRobot>();
  for (const robot of robots) {
    for (const instId of robot.servedStationIds) {
      robotByInstanceId.set(instId, robot);
    }
  }

  const endpointForStationId = (stationId: string): { id: string; pos: Point3 } | undefined => {
    const inst = layout.stations.find((s) => s.stationId === stationId);
    if (!inst) return undefined;
    const robot = robotByInstanceId.get(inst.instanceId);
    if (robot) {
      return { id: robot.robotId, pos: robot.positionMm };
    }
    return { id: inst.instanceId, pos: inst.positionMm };
  };

  // Determine entry and exit logical stations from flows
  const incomingCounts = new Map<string, number>();
  const outgoingCounts = new Map<string, number>();
  for (const st of layout.stations) {
    if (!incomingCounts.has(st.stationId)) incomingCounts.set(st.stationId, 0);
    if (!outgoingCounts.has(st.stationId)) outgoingCounts.set(st.stationId, 0);
  }
  for (const edge of flows) {
    outgoingCounts.set(edge.fromStationId, (outgoingCounts.get(edge.fromStationId) ?? 0) + 1);
    incomingCounts.set(edge.toStationId, (incomingCounts.get(edge.toStationId) ?? 0) + 1);
  }

  const entryStationIds = new Set<string>();
  const exitStationIds = new Set<string>();
  for (const [stId, deg] of incomingCounts) {
    if (deg === 0) entryStationIds.add(stId);
  }
  for (const [stId, deg] of outgoingCounts) {
    if (deg === 0) exitStationIds.add(stId);
  }
  if (entryStationIds.size === 0 && layout.stations[0]) {
    entryStationIds.add(layout.stations[0].stationId);
  }
  const lastStation = layout.stations[layout.stations.length - 1];
  if (exitStationIds.size === 0 && lastStation) {
    exitStationIds.add(lastStation.stationId);
  }

  const agvPaths: AgvPathEdge[] = [];
  const emittedPairs = new Set<string>();

  const pushPath = (fromId: string, fromPos: Point3, toId: string, toPos: Point3, partsPerHour: number): void => {
    const key = `${fromId}->${toId}`;
    if (emittedPairs.has(key)) return;
    emittedPairs.add(key);

    const waypointsMm = routeManhattanPath(fromPos, toPos, layout.stations, yCorridors, xCrossAisles);
    agvPaths.push({
      edgeId: `agv-${agvPaths.length + 1}`,
      fromId,
      toId,
      waypointsMm,
      lengthMm: pathLengthMm(waypointsMm),
      partsPerHour,
    });
  };

  // 1. Loading dock -> entry clusters
  for (const stId of entryStationIds) {
    const target = endpointForStationId(stId);
    if (!target) continue;
    const flowRate = flows.filter((f) => f.fromStationId === stId).reduce((sum, f) => sum + f.partsPerHour, 0);
    pushPath("loading-dock", layout.shell.loadingDockMm, target.id, target.pos, flowRate > 0 ? flowRate : 10);
  }

  // 2. Inter-station flows via PlacedBuffers (or direct cluster-to-cluster)
  const bufferLookup = new Map<string, PlacedBuffer>();
  for (const buf of layout.buffers) {
    bufferLookup.set(`${buf.upstreamStationId}->${buf.downstreamStationId}`, buf);
  }

  for (const edge of flows) {
    const fromEnd = endpointForStationId(edge.fromStationId);
    const toEnd = endpointForStationId(edge.toStationId);
    if (!fromEnd || !toEnd) continue;

    const buf = bufferLookup.get(`${edge.fromStationId}->${edge.toStationId}`);
    if (buf) {
      pushPath(fromEnd.id, fromEnd.pos, buf.bufferId, buf.positionMm, edge.partsPerHour);
      pushPath(buf.bufferId, buf.positionMm, toEnd.id, toEnd.pos, edge.partsPerHour);
    } else if (fromEnd.id !== toEnd.id) {
      pushPath(fromEnd.id, fromEnd.pos, toEnd.id, toEnd.pos, edge.partsPerHour);
    }
  }

  // Ensure any standalone buffers not matched by flow edges are still connected
  for (const buf of layout.buffers) {
    const fromEnd = endpointForStationId(buf.upstreamStationId);
    const toEnd = endpointForStationId(buf.downstreamStationId);
    if (fromEnd && !emittedPairs.has(`${fromEnd.id}->${buf.bufferId}`)) {
      pushPath(fromEnd.id, fromEnd.pos, buf.bufferId, buf.positionMm, buf.capacity);
    }
    if (toEnd && !emittedPairs.has(`${buf.bufferId}->${toEnd.id}`)) {
      pushPath(buf.bufferId, buf.positionMm, toEnd.id, toEnd.pos, buf.capacity);
    }
  }

  // 3. Exit clusters -> shipping dock
  for (const stId of exitStationIds) {
    const source = endpointForStationId(stId);
    if (!source) continue;
    const flowRate = flows.filter((f) => f.toStationId === stId).reduce((sum, f) => sum + f.partsPerHour, 0);
    pushPath(source.id, source.pos, "shipping-dock", layout.shell.shippingDockMm, flowRate > 0 ? flowRate : 10);
  }

  const totalAgvDistance = agvPaths.reduce((sum, edge) => sum + edge.lengthMm, 0);
  const routedModel: FactoryLayoutModel = {
    ...layout,
    robots,
    agvPaths,
    totalFlowDistanceMm: agvPaths.length > 0 ? totalAgvDistance : layout.totalFlowDistanceMm,
    drcViolations: [],
  };

  return {
    ...routedModel,
    drcViolations: validateFactoryDrc(routedModel),
  };
}
