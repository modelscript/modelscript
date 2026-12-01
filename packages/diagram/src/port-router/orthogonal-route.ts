// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  countPolylineWireCrossings,
  doesPolylineViolatePortOrBox,
  getNodeBBox,
  getPortOutwardNormal,
  inferPortNormalFromBox,
  isContainerDiagramNode,
  projectPortNormalStub,
  segmentIntersectsRect,
  shrinkRect,
} from "./geometry.js";
import { findInternalChannelRoute } from "./grid-astar.js";
import { healOrthogonalVertices, pruneOrthogonalLoops, simplifyCollinearPoints } from "./polyline-cleanup.js";
import {
  type PointLike,
  type PortSide,
  type RectLike,
  type RouterEdgeLike,
  type RouterEdgeViewLike,
  type RouterGraphLike,
  type RouterOptions,
  type RouterTerminalRef,
  sideToNormal,
} from "./types.js";

function computeOrthogonalRouteCore(
  source: PointLike,
  target: PointLike,
  obstacles: RectLike[] = [],
  options: RouterOptions = {},
): PointLike[] {
  const padding = options.padding ?? 12;
  const step = options.step ?? 10;
  const parallelOffset = (options.parallelIndex ?? 0) * (options.channelSpacing ?? 8);

  // If direct horizontal or vertical line with no obstacle collision and no parallel offset
  const isDirectH = Math.abs(source.y - target.y) < 0.05;
  const isDirectV = Math.abs(source.x - target.x) < 0.05;

  if (parallelOffset === 0) {
    if (isDirectH && !obstacles.some((r) => segmentIntersectsRect(source, target, r, padding))) {
      return [];
    }
    if (isDirectV && !obstacles.some((r) => segmentIntersectsRect(source, target, r, padding))) {
      return [];
    }
  }

  // Determine standard lead-out directions
  const dx = target.x - source.x;
  const dy = target.y - source.y;

  // Try standard 2-bend orthogonal routing (Z-step or S-step) with parallel staggering
  const midX = Math.round((source.x + dx / 2 + parallelOffset) / step) * step;
  const midY = Math.round((source.y + dy / 2 + parallelOffset) / step) * step;

  // Option 1: Horizontal first -> (midX, source.y) -> (midX, target.y)
  const p1A: PointLike = { x: midX, y: source.y };
  const p2A: PointLike = { x: midX, y: target.y };
  const routeA = [p1A, p2A];
  const collidesA =
    obstacles.some((r) => segmentIntersectsRect(source, p1A, r, padding)) ||
    obstacles.some((r) => segmentIntersectsRect(p1A, p2A, r, padding)) ||
    obstacles.some((r) => segmentIntersectsRect(p2A, target, r, padding));

  // Option 2: Vertical first -> (source.x, midY) -> (target.x, midY)
  const p1B: PointLike = { x: source.x, y: midY };
  const p2B: PointLike = { x: target.x, y: midY };
  const routeB = [p1B, p2B];
  const collidesB =
    obstacles.some((r) => segmentIntersectsRect(source, p1B, r, padding)) ||
    obstacles.some((r) => segmentIntersectsRect(p1B, p2B, r, padding)) ||
    obstacles.some((r) => segmentIntersectsRect(p2B, target, r, padding));

  if (!collidesA && !collidesB) {
    if (options.existingWires && options.existingWires.length > 0) {
      const statsA = countPolylineWireCrossings([source, ...routeA, target], options.existingWires);
      const statsB = countPolylineWireCrossings([source, ...routeB, target], options.existingWires);
      const costA = statsA.overlaps * 1000 + statsA.crossings * 100;
      const costB = statsB.overlaps * 1000 + statsB.crossings * 100;
      if (costB < costA) return routeB;
    }
    return routeA;
  }

  if (!collidesA) {
    return routeA;
  }

  if (!collidesB) {
    return routeB;
  }

  // Option 2.5: Internal Channel Corridor Routing via A*
  // Attempt to find a path weaving through inter-block corridors before outer perimeter detours
  const internalRoute = findInternalChannelRoute(source, target, obstacles, padding, 35, options.existingWires);
  if (internalRoute && internalRoute.length >= 2) {
    return internalRoute.slice(1, -1);
  }

  // Option 3: 4-Way Detour evaluation around colliding obstacles
  // Test top, bottom, left, and right channels to select the shortest collision-free path
  const intersectingObstacles = obstacles.filter(
    (obs) =>
      segmentIntersectsRect(source, p1A, obs, padding) ||
      segmentIntersectsRect(p1A, p2A, obs, padding) ||
      segmentIntersectsRect(p2A, target, obs, padding) ||
      segmentIntersectsRect(source, p1B, obs, padding) ||
      segmentIntersectsRect(p1B, p2B, obs, padding) ||
      segmentIntersectsRect(p2B, target, obs, padding),
  );

  const activeObstacles = intersectingObstacles.length > 0 ? intersectingObstacles : obstacles;

  let minObsY = Infinity;
  let maxObsY = -Infinity;
  let minObsX = Infinity;
  let maxObsX = -Infinity;

  for (const obs of activeObstacles) {
    minObsY = Math.min(minObsY, obs.y);
    maxObsY = Math.max(maxObsY, obs.y + obs.height);
    minObsX = Math.min(minObsX, obs.x);
    maxObsX = Math.max(maxObsX, obs.x + obs.width);
  }

  const candidateRoutes: { route: PointLike[]; length: number }[] = [];

  // Candidate Top: detour above obstacles
  const detourTopY = minObsY - padding - 10 - parallelOffset;
  const routeTop: PointLike[] = [
    { x: source.x, y: detourTopY },
    { x: target.x, y: detourTopY },
  ];
  const collidesTop =
    obstacles.some((r) => segmentIntersectsRect(source, routeTop[0]!, r, padding)) ||
    obstacles.some((r) => segmentIntersectsRect(routeTop[0]!, routeTop[1]!, r, padding)) ||
    obstacles.some((r) => segmentIntersectsRect(routeTop[1]!, target, r, padding));
  if (!collidesTop) {
    const len = Math.abs(source.y - detourTopY) + Math.abs(target.x - source.x) + Math.abs(target.y - detourTopY);
    candidateRoutes.push({ route: routeTop, length: len });
  }

  // Candidate Bottom: detour below obstacles
  const detourBottomY = maxObsY + padding + 10 + parallelOffset;
  const routeBottom: PointLike[] = [
    { x: source.x, y: detourBottomY },
    { x: target.x, y: detourBottomY },
  ];
  const collidesBottom =
    obstacles.some((r) => segmentIntersectsRect(source, routeBottom[0]!, r, padding)) ||
    obstacles.some((r) => segmentIntersectsRect(routeBottom[0]!, routeBottom[1]!, r, padding)) ||
    obstacles.some((r) => segmentIntersectsRect(routeBottom[1]!, target, r, padding));
  if (!collidesBottom) {
    const len = Math.abs(source.y - detourBottomY) + Math.abs(target.x - source.x) + Math.abs(target.y - detourBottomY);
    candidateRoutes.push({ route: routeBottom, length: len });
  }

  // Candidate Left: detour left of obstacles
  const detourLeftX = minObsX - padding - 10 - parallelOffset;
  const routeLeft: PointLike[] = [
    { x: detourLeftX, y: source.y },
    { x: detourLeftX, y: target.y },
  ];
  const collidesLeft =
    obstacles.some((r) => segmentIntersectsRect(source, routeLeft[0]!, r, padding)) ||
    obstacles.some((r) => segmentIntersectsRect(routeLeft[0]!, routeLeft[1]!, r, padding)) ||
    obstacles.some((r) => segmentIntersectsRect(routeLeft[1]!, target, r, padding));
  if (!collidesLeft) {
    const len = Math.abs(source.x - detourLeftX) + Math.abs(target.y - source.y) + Math.abs(target.x - detourLeftX);
    candidateRoutes.push({ route: routeLeft, length: len });
  }

  // Candidate Right: detour right of obstacles
  const detourRightX = maxObsX + padding + 10 + parallelOffset;
  const routeRight: PointLike[] = [
    { x: detourRightX, y: source.y },
    { x: detourRightX, y: target.y },
  ];
  const collidesRight =
    obstacles.some((r) => segmentIntersectsRect(source, routeRight[0]!, r, padding)) ||
    obstacles.some((r) => segmentIntersectsRect(routeRight[0]!, routeRight[1]!, r, padding)) ||
    obstacles.some((r) => segmentIntersectsRect(routeRight[1]!, target, r, padding));
  if (!collidesRight) {
    const len = Math.abs(source.x - detourRightX) + Math.abs(target.y - source.y) + Math.abs(target.x - detourRightX);
    candidateRoutes.push({ route: routeRight, length: len });
  }

  if (candidateRoutes.length > 0) {
    candidateRoutes.sort((a, b) => {
      if (options.existingWires && options.existingWires.length > 0) {
        const statsA = countPolylineWireCrossings([source, ...a.route, target], options.existingWires);
        const statsB = countPolylineWireCrossings([source, ...b.route, target], options.existingWires);
        const costA = statsA.overlaps * 1000 + statsA.crossings * 100;
        const costB = statsB.overlaps * 1000 + statsB.crossings * 100;
        if (costA !== costB) return costA - costB;
      }
      return a.length - b.length;
    });
    return candidateRoutes[0]!.route;
  }

  // Fallback: default top channel
  return [
    { x: source.x, y: detourTopY },
    { x: target.x, y: detourTopY },
  ];
}

/**
 * Computes an obstacle-free orthogonal route between source and target points,
 * supporting directional port outward normals, component self-impalement avoidance,
 * 4-way obstacle detours, and parallel bus connection staggering.
 */
export function computeOrthogonalRoute(
  source: PointLike,
  target: PointLike,
  obstacles: RectLike[] = [],
  options: RouterOptions = {},
): PointLike[] {
  const hasPortConstraints = Boolean(
    options.sourceSide || options.targetSide || options.sourceBox || options.targetBox,
  );
  if (!hasPortConstraints) {
    return healOrthogonalVertices(source, target, computeOrthogonalRouteCore(source, target, obstacles, options));
  }

  const padding = options.padding ?? 12;
  const parallelOffset = (options.parallelIndex ?? 0) * (options.channelSpacing ?? 8);
  const stubLength = options.stubLength ?? 10;

  const srcNormal = options.sourceSide
    ? sideToNormal(options.sourceSide)
    : options.sourceBox
      ? inferPortNormalFromBox(source, options.sourceBox)
      : null;
  const tgtNormal = options.targetSide
    ? sideToNormal(options.targetSide)
    : options.targetBox
      ? inferPortNormalFromBox(target, options.targetBox)
      : null;

  const isCandidateValid = (waypoints: PointLike[]): boolean => {
    if (
      doesPolylineViolatePortOrBox(
        source,
        target,
        waypoints,
        srcNormal,
        tgtNormal,
        options.sourceBox ?? null,
        options.targetBox ?? null,
      )
    ) {
      return false;
    }
    const pts = [source, ...waypoints, target];
    for (let i = 0; i < pts.length - 1; i++) {
      if (obstacles.some((r) => segmentIntersectsRect(pts[i]!, pts[i + 1]!, r, padding))) {
        return false;
      }
    }
    return true;
  };

  const pathLength = (waypoints: PointLike[]): number => {
    const pts = [source, ...waypoints, target];
    let total = 0;
    for (let i = 0; i < pts.length - 1; i++) {
      total += Math.abs(pts[i + 1]!.x - pts[i]!.x) + Math.abs(pts[i + 1]!.y - pts[i]!.y);
    }
    return total;
  };

  if (parallelOffset === 0) {
    // 1. Direct straight line (0 bends)
    if ((Math.abs(source.x - target.x) < 0.05 || Math.abs(source.y - target.y) < 0.05) && isCandidateValid([])) {
      return [];
    }

    // 2. Single 90-degree L-bend (1 vertex) if compatible with both port normals
    const lCandidates: PointLike[][] = [];
    if (Math.abs(source.x - target.x) >= 0.05 && Math.abs(source.y - target.y) >= 0.05) {
      const hv: PointLike[] = [{ x: target.x, y: source.y }];
      const vh: PointLike[] = [{ x: source.x, y: target.y }];
      if (isCandidateValid(hv)) lCandidates.push(hv);
      if (isCandidateValid(vh)) lCandidates.push(vh);
      if (lCandidates.length > 0) {
        if (options.existingWires && options.existingWires.length > 0) {
          lCandidates.sort((a, b) => {
            const statsA = countPolylineWireCrossings([source, ...a, target], options.existingWires);
            const statsB = countPolylineWireCrossings([source, ...b, target], options.existingWires);
            const costA = statsA.overlaps * 1000 + statsA.crossings * 100;
            const costB = statsB.overlaps * 1000 + statsB.crossings * 100;
            if (costA !== costB) return costA - costB;
            return pathLength(a) - pathLength(b);
          });
        } else {
          lCandidates.sort((a, b) => pathLength(a) - pathLength(b));
        }
        return lCandidates[0]!;
      }
    }
  }

  // 3. Project outward port stubs and evaluate clean stub-to-stub orthogonal routes
  const sStub = srcNormal
    ? projectPortNormalStub(source, srcNormal, stubLength + parallelOffset, options.sourceBox)
    : source;
  const tStub = tgtNormal
    ? projectPortNormalStub(target, tgtNormal, stubLength + parallelOffset, options.targetBox)
    : target;

  const buildStubCandidate = (inner: PointLike[]): PointLike[] => {
    const full = simplifyCollinearPoints([source, sStub, ...inner, tStub, target], 0.05);
    return healOrthogonalVertices(source, target, full.slice(1, -1));
  };

  const stubCandidates: PointLike[][] = [];

  // 3a. Direct connection between sStub and tStub
  if (Math.abs(sStub.x - tStub.x) < 0.05 || Math.abs(sStub.y - tStub.y) < 0.05) {
    const directStub = buildStubCandidate([]);
    if (isCandidateValid(directStub)) stubCandidates.push(directStub);
  }

  // 3b. 2-bend Z-step between sStub and tStub (midpoint X or midpoint Y)
  const step = options.step ?? 10;
  const midX = Math.round(((sStub.x + tStub.x) / 2 + parallelOffset) / step) * step;
  const midY = Math.round(((sStub.y + tStub.y) / 2 + parallelOffset) / step) * step;
  const stubZ_H = buildStubCandidate([
    { x: midX, y: sStub.y },
    { x: midX, y: tStub.y },
  ]);
  const stubZ_V = buildStubCandidate([
    { x: sStub.x, y: midY },
    { x: tStub.x, y: midY },
  ]);

  // If ports oppose each other along X or Y axis, prioritize the symmetric centered Z-step
  const isOpposingX = Boolean(srcNormal?.nx && tgtNormal?.nx && srcNormal.nx === -tgtNormal.nx);
  const isOpposingY = Boolean(srcNormal?.ny && tgtNormal?.ny && srcNormal.ny === -tgtNormal.ny);
  if (isOpposingX && isCandidateValid(stubZ_H)) stubCandidates.push(stubZ_H);
  if (isOpposingY && isCandidateValid(stubZ_V)) stubCandidates.push(stubZ_V);

  // 3c. 1-bend L-shape between sStub and tStub
  const stubHV = buildStubCandidate([{ x: tStub.x, y: sStub.y }]);
  const stubVH = buildStubCandidate([{ x: sStub.x, y: tStub.y }]);
  if (isCandidateValid(stubHV)) stubCandidates.push(stubHV);
  if (isCandidateValid(stubVH)) stubCandidates.push(stubVH);

  if (!isOpposingX && isCandidateValid(stubZ_H)) stubCandidates.push(stubZ_H);
  if (!isOpposingY && isCandidateValid(stubZ_V)) stubCandidates.push(stubZ_V);

  if (stubCandidates.length > 0) {
    // Scoring function:
    // 1. Minimum number of bends (a.length)
    // 2. Minimum Manhattan path length
    // 3. Maximum distance of intermediate corners from endpoints (tie-breaker to keep trunks centered in corridors away from port glyphs)
    const minBendEndpointDistance = (pts: PointLike[]): number => {
      if (pts.length === 0) return Infinity;
      let minD = Infinity;
      for (const p of pts) {
        const ds = Math.hypot(p.x - source.x, p.y - source.y);
        const dt = Math.hypot(p.x - target.x, p.y - target.y);
        minD = Math.min(minD, ds, dt);
      }
      return minD;
    };

    stubCandidates.sort((a, b) => {
      if (a.length !== b.length) return a.length - b.length;
      if (options.existingWires && options.existingWires.length > 0) {
        const statsA = countPolylineWireCrossings([source, ...a, target], options.existingWires);
        const statsB = countPolylineWireCrossings([source, ...b, target], options.existingWires);
        const costA = statsA.overlaps * 1000 + statsA.crossings * 100;
        const costB = statsB.overlaps * 1000 + statsB.crossings * 100;
        if (costA !== costB) return costA - costB;
      }
      const lenA = pathLength(a);
      const lenB = pathLength(b);
      if (Math.abs(lenA - lenB) > 0.05) return lenA - lenB;
      return minBendEndpointDistance(b) - minBendEndpointDistance(a);
    });
    return stubCandidates[0]!;
  }

  // 4. Full obstacle-avoiding route between sStub and tStub including sourceBox and targetBox
  const extendedObstacles: RectLike[] = [...obstacles];
  if (options.sourceBox) extendedObstacles.push(shrinkRect(options.sourceBox, 2));
  if (options.targetBox) extendedObstacles.push(shrinkRect(options.targetBox, 2));

  const innerWaypoints = computeOrthogonalRouteCore(sStub, tStub, extendedObstacles, {
    ...options,
    padding: Math.min(padding, Math.max(4, stubLength - 2)),
  });
  return buildStubCandidate(innerWaypoints);
}

/**
 * Collects genuine, committed existing wire polylines on the graph while excluding:
 *  - `excludeEdgeId` and ephemeral preview edges (`__wire_tool_preview__`)
 *  - Unbound live interactive drag edges (`!sourceCellId || !targetCellId`)
 *  - Unrouted 0-vertex chords that cut diagonally or impale a component's interior before routing
 */
export function collectCommittedExistingWires(
  graph: RouterGraphLike | null | undefined,
  excludeEdgeId?: string | null,
): PointLike[][] {
  const wires: PointLike[][] = [];
  if (!graph || typeof graph.getEdges !== "function") return wires;

  const allNodeBoxes: RectLike[] = [];
  if (typeof graph.getNodes === "function") {
    for (const node of graph.getNodes()) {
      if (
        !node?.id ||
        node.id.startsWith("solder_dot_") ||
        node.id.startsWith("wire_crossing_") ||
        node.id.startsWith("__seq_stem_") ||
        node.id.startsWith("__alignment_guide_") ||
        node.id === "__diagram_background__" ||
        node.id === "__diagram_axes__"
      ) {
        continue;
      }
      const bbox = getNodeBBox(node);
      if (bbox) allNodeBoxes.push(bbox);
    }
  }

  for (const e of graph.getEdges()) {
    if (!e || e.id === excludeEdgeId || e.id === "__wire_tool_preview__") continue;

    const eRawSrc = typeof e.getSource === "function" ? e.getSource() : e.source;
    const eRawTgt = typeof e.getTarget === "function" ? e.getTarget() : e.target;
    const sCellId =
      (typeof e.getSourceCellId === "function" ? e.getSourceCellId() : null) ??
      e.getSourceCell?.()?.id ??
      eRawSrc?.cell;
    const tCellId =
      (typeof e.getTargetCellId === "function" ? e.getTargetCellId() : null) ??
      e.getTargetCell?.()?.id ??
      eRawTgt?.cell;

    // Exclude unbound interactive drag edges in flight
    if (!sCellId || !tCellId) continue;

    const sPt = typeof e.getSourcePoint === "function" ? e.getSourcePoint() : null;
    const tPt = typeof e.getTargetPoint === "function" ? e.getTargetPoint() : null;
    if (!sPt || !tPt) continue;

    const v = typeof e.getVertices === "function" ? e.getVertices() : [];
    if (v && v.length > 0) {
      wires.push([sPt, ...v, tPt]);
      continue;
    }

    const eView = typeof graph.findViewByCell === "function" ? graph.findViewByCell(e) : null;
    if (Array.isArray(eView?.routePoints) && eView.routePoints.length > 0) {
      wires.push([sPt, ...eView.routePoints, tPt]);
      continue;
    }

    // 0-vertex edge with no computed routePoints yet: only include if it is a genuine straight,
    // non-impaling connection rather than an unrouted straight chord across component bodies.
    const isAxisAligned = Math.abs(sPt.x - tPt.x) < 1 || Math.abs(sPt.y - tPt.y) < 1;
    if (!isAxisAligned) continue;
    const impalesAnyNode = allNodeBoxes.some((box) => segmentIntersectsRect(sPt, tPt, box, -1));
    if (!impalesAnyNode) {
      wires.push([sPt, tPt]);
    }
  }

  return wires;
}

/**
 * AntV X6 custom router adapter with obstacle avoidance, port outward normals, and parallel edge staggering.
 */
export function portOrthogonalRouter(
  vertices: PointLike[],
  args: RouterOptions & Record<string, unknown> = {},
  edgeView?: RouterEdgeViewLike,
): PointLike[] {
  const isValidPt = (p?: PointLike | null): p is PointLike =>
    typeof p?.x === "number" && !isNaN(p.x) && typeof p?.y === "number" && !isNaN(p.y);

  const rawSource = (
    typeof edgeView?.cell?.getSource === "function" ? edgeView.cell.getSource() : edgeView?.cell?.source
  ) as RouterTerminalRef | undefined;
  const rawTarget = (
    typeof edgeView?.cell?.getTarget === "function" ? edgeView.cell.getTarget() : edgeView?.cell?.target
  ) as RouterTerminalRef | undefined;

  const source =
    (isValidPt(edgeView?.sourceAnchor) ? edgeView.sourceAnchor : null) ??
    (isValidPt(edgeView?.sourcePoint) ? edgeView.sourcePoint : null) ??
    (rawSource &&
    typeof rawSource.x === "number" &&
    !isNaN(rawSource.x) &&
    typeof rawSource.y === "number" &&
    !isNaN(rawSource.y)
      ? { x: rawSource.x, y: rawSource.y }
      : null);

  const target =
    (isValidPt(edgeView?.targetAnchor) ? edgeView.targetAnchor : null) ??
    (isValidPt(edgeView?.targetPoint) ? edgeView.targetPoint : null) ??
    (rawTarget &&
    typeof rawTarget.x === "number" &&
    !isNaN(rawTarget.x) &&
    typeof rawTarget.y === "number" &&
    !isNaN(rawTarget.y)
      ? { x: rawTarget.x, y: rawTarget.y }
      : null);

  // If manual vertices are explicitly specified, preserve them while healing any terminal/interior orthogonality drift.
  // Never run obstacle-free loop pruning on explicit vertices (which would collapse intentional C-bends around components).
  if (vertices && vertices.length > 0) {
    if (source && target) {
      const healed = healOrthogonalVertices(source, target, vertices);
      const simplifiedFull = simplifyCollinearPoints([source, ...healed, target], 0.05);
      return simplifiedFull.length > 2 ? simplifiedFull.slice(1, -1) : [];
    }
    return simplifyCollinearPoints(vertices, 0.05);
  }

  if (!edgeView) return [];
  if (!source || !target) return [];

  // Extract obstacle rectangles, port normals, and parallel edges from graph cells
  const graph = edgeView.graph;
  const obstacles: RectLike[] = [];
  let existingWires: PointLike[][] = [];
  let parallelIndex = 0;
  let parallelCount = 1;
  let sourceSide: PortSide | undefined;
  let targetSide: PortSide | undefined;
  let sourceBox: RectLike | undefined;
  let targetBox: RectLike | undefined;

  if (graph && typeof graph.getNodes === "function") {
    const rawSource =
      typeof edgeView.cell?.getSource === "function" ? edgeView.cell.getSource() : edgeView.cell?.source;
    const rawTarget =
      typeof edgeView.cell?.getTarget === "function" ? edgeView.cell.getTarget() : edgeView.cell?.target;
    const rawSourceCellId =
      (typeof edgeView.cell?.getSourceCellId === "function" ? edgeView.cell.getSourceCellId() : undefined) ??
      rawSource?.cell;
    const rawTargetCellId =
      (typeof edgeView.cell?.getTargetCellId === "function" ? edgeView.cell.getTargetCellId() : undefined) ??
      rawTarget?.cell;

    const sourceCell =
      edgeView.cell?.getSourceCell?.() ??
      (rawSourceCellId && typeof graph.getCellById === "function" ? graph.getCellById(rawSourceCellId) : null);
    const targetCell =
      edgeView.cell?.getTargetCell?.() ??
      (rawTargetCellId && typeof graph.getCellById === "function" ? graph.getCellById(rawTargetCellId) : null);

    const sourcePortId =
      (typeof edgeView.cell?.getSourcePortId === "function" ? edgeView.cell.getSourcePortId() : null) ??
      rawSource?.port;
    const targetPortId =
      (typeof edgeView.cell?.getTargetPortId === "function" ? edgeView.cell.getTargetPortId() : null) ??
      rawTarget?.port;

    if (sourceCell) {
      sourceSide = getPortOutwardNormal(sourceCell, sourcePortId, source)?.side;
      sourceBox = getNodeBBox(sourceCell) ?? undefined;
    }
    if (targetCell) {
      targetSide = getPortOutwardNormal(targetCell, targetPortId, target)?.side;
      targetBox = getNodeBBox(targetCell) ?? undefined;
    }

    for (const node of graph.getNodes()) {
      if (node.id === sourceCell?.id || node.id === targetCell?.id) continue;
      if (
        !node.id ||
        node.id.startsWith("solder_dot_") ||
        node.id.startsWith("wire_crossing_") ||
        node.id.startsWith("__seq_stem_") ||
        node.id.startsWith("__alignment_guide_") ||
        node.id === "__diagram_background__" ||
        node.id === "__diagram_axes__" ||
        node.id.startsWith("comp_") ||
        node.id.startsWith("__diagram_group_") ||
        isContainerDiagramNode(node)
      ) {
        continue;
      }

      const bbox = getNodeBBox(node);
      if (bbox) {
        // When targetCell is not yet bound (live drag before magnet adsorption),
        // do not treat a candidate target node under or adjacent to the cursor as an obstacle.
        if (!targetCell) {
          const pad = 20;
          if (
            target.x >= bbox.x - pad &&
            target.x <= bbox.x + bbox.width + pad &&
            target.y >= bbox.y - pad &&
            target.y <= bbox.y + bbox.height + pad
          ) {
            continue;
          }
        }
        obstacles.push(bbox);
      }
    }

    existingWires = collectCommittedExistingWires(graph, edgeView.cell?.id);

    if (typeof graph.getEdges === "function") {
      const allEdges = graph.getEdges();
      if (sourceCell && targetCell) {
        const curSrcKey = sourcePortId ? `${sourceCell.id}.${sourcePortId}` : sourceCell.id;
        const curTgtKey = targetPortId ? `${targetCell.id}.${targetPortId}` : targetCell.id;
        const parallelEdges = allEdges.filter((e: RouterEdgeLike) => {
          if (!e || e.id === "__wire_tool_preview__") return false;
          const eRawSrc = typeof e.getSource === "function" ? e.getSource() : e.source;
          const eRawTgt = typeof e.getTarget === "function" ? e.getTarget() : e.target;
          const sCell =
            (typeof e.getSourceCellId === "function" ? e.getSourceCellId() : undefined) ??
            e.getSourceCell?.()?.id ??
            eRawSrc?.cell;
          const tCell =
            (typeof e.getTargetCellId === "function" ? e.getTargetCellId() : undefined) ??
            e.getTargetCell?.()?.id ??
            eRawTgt?.cell;
          if (!sCell || !tCell) return false;
          const sPort = (typeof e.getSourcePortId === "function" ? e.getSourcePortId() : null) ?? eRawSrc?.port;
          const tPort = (typeof e.getTargetPortId === "function" ? e.getTargetPortId() : null) ?? eRawTgt?.port;
          const eSrcKey = sPort ? `${sCell}.${sPort}` : sCell;
          const eTgtKey = tPort ? `${tCell}.${tPort}` : tCell;
          return (eSrcKey === curSrcKey && eTgtKey === curTgtKey) || (eSrcKey === curTgtKey && eTgtKey === curSrcKey);
        });
        if (parallelEdges.length > 1) {
          parallelCount = parallelEdges.length;
          const idx = parallelEdges.findIndex((e: RouterEdgeLike) => e.id === edgeView.cell?.id);
          if (idx !== -1) {
            parallelIndex = idx;
          }
        }
      }
    }
  }

  const routerArgs: RouterOptions = {
    sourceSide,
    targetSide,
    sourceBox,
    targetBox,
    ...args,
    parallelIndex,
    parallelCount,
    existingWires: args.existingWires ?? existingWires,
  };

  const rawRoute = computeOrthogonalRoute(source, target, obstacles, routerArgs);
  const fullPolyline = [source, ...rawRoute, target];
  const pruned = pruneOrthogonalLoops(fullPolyline, {
    obstacles,
    sourceNormal: sourceSide ? sideToNormal(sourceSide) : null,
    targetNormal: targetSide ? sideToNormal(targetSide) : null,
    sourceBox,
    targetBox,
  });
  return healOrthogonalVertices(source, target, pruned.slice(1, -1));
}
