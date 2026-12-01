// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  doesPolylineViolatePortOrBox,
  getNodeBBox,
  getPortOutwardNormal,
  isContainerDiagramNode,
  segmentIntersectsRect,
} from "./geometry.js";
import type { PointLike, PruneOptions, RectLike, RouterEdgeLike, RouterGraphLike } from "./types.js";

/**
 * Simplifies collinear intermediate points along an orthogonal path within a specified tolerance,
 * and removes duplicate or zero-length segments.
 */
export function simplifyCollinearPoints(points: PointLike[], tolerance = 1.5): PointLike[] {
  if (points.length <= 2) return points;

  // Deduplicate nearly identical adjacent points while preserving the exact terminal endpoint
  const dedupThreshold = Math.min(0.05, tolerance);
  const deduped: PointLike[] = [points[0]!];
  for (let i = 1; i < points.length; i++) {
    const prev = deduped[deduped.length - 1]!;
    const curr = points[i]!;
    if (Math.abs(curr.x - prev.x) > dedupThreshold || Math.abs(curr.y - prev.y) > dedupThreshold) {
      deduped.push(curr);
    } else if (i === points.length - 1) {
      deduped[deduped.length - 1] = curr;
    }
  }

  if (deduped.length <= 2) return deduped;

  const simplified: PointLike[] = [deduped[0]!];
  for (let i = 1; i < deduped.length - 1; i++) {
    const prev = simplified[simplified.length - 1]!;
    const curr = deduped[i]!;
    const next = deduped[i + 1]!;

    const dx1 = Math.abs(curr.x - prev.x);
    const dy1 = Math.abs(curr.y - prev.y);
    const dx2 = Math.abs(next.x - curr.x);
    const dy2 = Math.abs(next.y - curr.y);

    // Only treat as horizontally collinear if both segments move predominantly horizontally
    // (never delete a 90-degree corner transitioning onto a short vertical jog <= tolerance).
    const isCollinearH =
      dx1 >= dy1 && dx2 >= dy2 && dy1 <= tolerance && dy2 <= tolerance && Math.abs(prev.y - next.y) <= tolerance;

    // Symmetrically, only treat as vertically collinear if both segments move predominantly vertically.
    const isCollinearV =
      dy1 >= dx1 && dy2 >= dx2 && dx1 <= tolerance && dx2 <= tolerance && Math.abs(prev.x - next.x) <= tolerance;

    if (!isCollinearH && !isCollinearV) {
      simplified.push(curr);
    }
  }
  simplified.push(deduped[deduped.length - 1]!);
  return simplified;
}

/**
 * Snaps a polyline to strict orthogonal (Manhattan) steps where segments are nearly axis-aligned,
 * preserving pinned start and end points (`points[0]` and `points[points.length - 1]`) and simplifying
 * collinear vertices.
 */
export function regularizeOrthogonalPolyline(
  points: PointLike[],
  axisTolerance = 6,
  collinearTolerance = 1.5,
): PointLike[] {
  if (points.length <= 2) return points;

  const result: PointLike[] = [{ ...points[0]! }];
  for (let i = 1; i < points.length - 1; i++) {
    const prev = result[result.length - 1]!;
    const curr = { ...points[i]! };

    // Check if segment is nearly horizontal or vertical
    if (Math.abs(curr.y - prev.y) <= axisTolerance) {
      curr.y = prev.y;
    } else if (Math.abs(curr.x - prev.x) <= axisTolerance) {
      curr.x = prev.x;
    }
    result.push(curr);
  }

  // Keep the terminal endpoint pinned at its exact coordinates and snap the last intermediate vertex
  // (`result[result.length - 1]`) so the final segment into `target` is also orthogonal.
  const target = { ...points[points.length - 1]! };
  const lastBend = result[result.length - 1]!;
  const prevBeforeLast = result.length >= 2 ? result[result.length - 2]! : null;
  if (Math.abs(target.y - lastBend.y) <= axisTolerance && Math.abs(target.y - lastBend.y) > 0) {
    if (!prevBeforeLast || Math.abs(lastBend.x - prevBeforeLast.x) <= 0.05) {
      lastBend.y = target.y;
    }
  } else if (Math.abs(target.x - lastBend.x) <= axisTolerance && Math.abs(target.x - lastBend.x) > 0) {
    if (!prevBeforeLast || Math.abs(lastBend.y - prevBeforeLast.y) <= 0.05) {
      lastBend.x = target.x;
    }
  }
  result.push(target);

  return simplifyCollinearPoints(result, collinearTolerance);
}

/**
 * Guarantees that the intermediate `vertices` between `source` and `target` form a 100% orthogonal
 * (0° / 90° Manhattan) polyline `[source, ...healedVertices, target]`.
 *
 * Heals terminal stub micro-slants caused by integer rounding in saved annotations vs. floating-point
 * port coordinates, snaps near-axis interior segments, and inserts orthogonal 90° corners for any
 * remaining diagonal segments.
 */
export function healOrthogonalVertices(
  source: PointLike,
  target: PointLike,
  vertices: PointLike[],
  options: { snapTolerance?: number } = {},
): PointLike[] {
  const snapTolerance = options.snapTolerance ?? 8;

  if (!vertices || vertices.length === 0) {
    if (Math.abs(source.x - target.x) <= 0.05 || Math.abs(source.y - target.y) <= 0.05) {
      return [];
    }
    const midX = (source.x + target.x) / 2;
    const midY = (source.y + target.y) / 2;
    if (Math.abs(source.x - target.x) >= Math.abs(source.y - target.y)) {
      return [
        { x: midX, y: source.y },
        { x: midX, y: target.y },
      ];
    }
    return [
      { x: source.x, y: midY },
      { x: target.x, y: midY },
    ];
  }

  if (vertices.length === 1) {
    const v = { x: vertices[0]!.x, y: vertices[0]!.y };
    const errHV = Math.abs(v.x - target.x) + Math.abs(v.y - source.y);
    const errVH = Math.abs(v.x - source.x) + Math.abs(v.y - target.y);
    if (errHV <= errVH && Math.abs(v.x - target.x) <= snapTolerance && Math.abs(v.y - source.y) <= snapTolerance) {
      return [{ x: target.x, y: source.y }];
    }
    if (errVH < errHV && Math.abs(v.x - source.x) <= snapTolerance && Math.abs(v.y - target.y) <= snapTolerance) {
      return [{ x: source.x, y: target.y }];
    }
    if (Math.abs(v.y - source.y) <= snapTolerance) {
      return simplifyCollinearPoints([source, { x: v.x, y: source.y }, { x: v.x, y: target.y }, target], 0.05).slice(
        1,
        -1,
      );
    }
    if (Math.abs(v.x - source.x) <= snapTolerance) {
      return simplifyCollinearPoints([source, { x: source.x, y: v.y }, { x: target.x, y: v.y }, target], 0.05).slice(
        1,
        -1,
      );
    }
    if (Math.abs(v.y - target.y) <= snapTolerance) {
      return simplifyCollinearPoints([source, { x: v.x, y: source.y }, { x: v.x, y: target.y }, target], 0.05).slice(
        1,
        -1,
      );
    }
    if (Math.abs(v.x - target.x) <= snapTolerance) {
      return simplifyCollinearPoints([source, { x: source.x, y: v.y }, { x: target.x, y: v.y }, target], 0.05).slice(
        1,
        -1,
      );
    }
  }

  const pts: PointLike[] = vertices.map((p) => ({ x: p.x, y: p.y }));

  if (pts.length >= 2) {
    // 1. Align first bend `pts[0]` with `source` along the departure stub axis
    const dx01 = Math.abs(pts[1]!.x - pts[0]!.x);
    const dy01 = Math.abs(pts[1]!.y - pts[0]!.y);
    if (dy01 >= dx01) {
      // pts[0] -> pts[1] is vertical, so source -> pts[0] is horizontal
      if (Math.abs(pts[0]!.y - source.y) <= snapTolerance) {
        pts[0]!.y = source.y;
      } else if (Math.abs(pts[0]!.x - source.x) <= snapTolerance) {
        pts[0]!.x = source.x;
      }
    } else {
      // pts[0] -> pts[1] is horizontal, so source -> pts[0] is vertical
      if (Math.abs(pts[0]!.x - source.x) <= snapTolerance) {
        pts[0]!.x = source.x;
      } else if (Math.abs(pts[0]!.y - source.y) <= snapTolerance) {
        pts[0]!.y = source.y;
      }
    }

    // 2. Align last bend `pts[last]` with `target` along the arrival stub axis
    const last = pts.length - 1;
    const prev = pts[last - 1]!;
    const dxLast = Math.abs(pts[last]!.x - prev.x);
    const dyLast = Math.abs(pts[last]!.y - prev.y);
    if (dyLast >= dxLast) {
      // prev -> pts[last] is vertical, so pts[last] -> target is horizontal
      if (Math.abs(pts[last]!.y - target.y) <= snapTolerance) {
        pts[last]!.y = target.y;
      } else if (Math.abs(pts[last]!.x - target.x) <= snapTolerance) {
        pts[last]!.x = target.x;
      }
    } else {
      // prev -> pts[last] is horizontal, so pts[last] -> target is vertical
      if (Math.abs(pts[last]!.x - target.x) <= snapTolerance) {
        pts[last]!.x = target.x;
      } else if (Math.abs(pts[last]!.y - target.y) <= snapTolerance) {
        pts[last]!.y = target.y;
      }
    }

    // 3. Snap near-orthogonal interior segments
    for (let i = 1; i < pts.length; i++) {
      const a = pts[i - 1]!;
      const b = pts[i]!;
      const dx = Math.abs(b.x - a.x);
      const dy = Math.abs(b.y - a.y);
      if (dx > 0.01 && dy > 0.01) {
        if (dy <= snapTolerance && dy < dx) {
          if (i < pts.length - 1 || Math.abs(target.x - b.x) <= 0.05) {
            b.y = a.y;
          } else if (Math.abs(b.y - target.y) <= 0.05) {
            a.y = b.y;
          }
        } else if (dx <= snapTolerance && dx < dy) {
          if (i < pts.length - 1 || Math.abs(target.y - b.y) <= 0.05) {
            b.x = a.x;
          } else if (Math.abs(b.x - target.x) <= 0.05) {
            a.x = b.x;
          }
        }
      }
    }
  }

  // 4. Guarantee every consecutive segment in `[source, ...pts, target]` is strictly 0° or 90°
  const full: PointLike[] = [{ x: source.x, y: source.y }];
  const allTargets = [...pts, { x: target.x, y: target.y }];
  for (const nextPt of allTargets) {
    const currPt = full[full.length - 1] ?? source;
    if (Math.abs(nextPt.x - currPt.x) > 0.05 && Math.abs(nextPt.y - currPt.y) > 0.05) {
      const prevPt = full.length >= 2 ? full[full.length - 2] : undefined;
      const prevWasH = prevPt
        ? Math.abs(currPt.x - prevPt.x) >= Math.abs(currPt.y - prevPt.y)
        : Math.abs(nextPt.x - currPt.x) >= Math.abs(nextPt.y - currPt.y);
      const corner = prevWasH ? { x: currPt.x, y: nextPt.y } : { x: nextPt.x, y: currPt.y };
      full.push(corner);
    }
    full.push({ x: nextPt.x, y: nextPt.y });
  }

  return simplifyCollinearPoints(full, 0.05).slice(1, -1);
}

/**
 * Eliminates redundant orthogonal loops, self-reversals, and U-turns from an orthogonal polyline.
 *
 * For any pair of non-adjacent parallel segments whose spans overlap along the perpendicular axis,
 * evaluates collision-free bridge candidates to shortcut the loop directly, strictly reducing bend count
 * and path length while respecting obstacles and outward port normals.
 */
export function pruneOrthogonalLoops(points: PointLike[], options: PruneOptions | RectLike[] = {}): PointLike[] {
  const opts: PruneOptions = Array.isArray(options) ? { obstacles: options } : options;
  const obstacles = opts.obstacles ?? [];
  const padding = opts.padding ?? 4;
  const srcNormal = opts.sourceNormal ?? null;
  const tgtNormal = opts.targetNormal ?? null;
  const srcBox = opts.sourceBox ?? null;
  const tgtBox = opts.targetBox ?? null;

  let pts = simplifyCollinearPoints(points, 0.05);
  let changed = true;
  let iterations = 0;

  const segmentIntersectsAnyObstacle = (p1: PointLike, p2: PointLike): boolean => {
    if (obstacles.length === 0) return false;
    for (const obs of obstacles) {
      if (segmentIntersectsRect(p1, p2, obs, padding)) {
        return true;
      }
    }
    return false;
  };

  while (changed && iterations++ < 10) {
    changed = false;
    if (pts.length < 5) break;

    outer: for (let i = 0; i < pts.length - 1; i++) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      const isH1 = Math.abs(a.y - b.y) <= 0.05;
      const isV1 = Math.abs(a.x - b.x) <= 0.05;
      if (!isH1 && !isV1) continue;

      for (let j = i + 2; j < pts.length - 1; j++) {
        const c = pts[j]!;
        const d = pts[j + 1]!;
        const isH2 = Math.abs(c.y - d.y) <= 0.05;
        const isV2 = Math.abs(c.x - d.x) <= 0.05;

        if (isH1 && isH2) {
          const minX1 = Math.min(a.x, b.x);
          const maxX1 = Math.max(a.x, b.x);
          const minX2 = Math.min(c.x, d.x);
          const maxX2 = Math.max(c.x, d.x);
          const overlapMin = Math.max(minX1, minX2);
          const overlapMax = Math.min(maxX1, maxX2);

          if (overlapMin <= overlapMax + 0.05) {
            const candidates = [b.x, c.x, (overlapMin + overlapMax) / 2, overlapMin, overlapMax].filter(
              (x) => x >= overlapMin - 0.05 && x <= overlapMax + 0.05,
            );
            for (const xCut of candidates) {
              const pStart = { x: xCut, y: a.y };
              const pEnd = { x: xCut, y: c.y };
              if (!segmentIntersectsAnyObstacle(pStart, pEnd)) {
                const candidatePath = simplifyCollinearPoints(
                  [...pts.slice(0, i + 1), pStart, pEnd, ...pts.slice(j + 1)],
                  0.05,
                );
                if (candidatePath.length < pts.length) {
                  if (srcNormal || tgtNormal || srcBox || tgtBox) {
                    if (
                      doesPolylineViolatePortOrBox(
                        candidatePath[0]!,
                        candidatePath[candidatePath.length - 1]!,
                        candidatePath.slice(1, -1),
                        srcNormal,
                        tgtNormal,
                        srcBox,
                        tgtBox,
                      )
                    ) {
                      continue;
                    }
                  }
                  pts = candidatePath;
                  changed = true;
                  break outer;
                }
              }
            }
          }
        } else if (isV1 && isV2) {
          const minY1 = Math.min(a.y, b.y);
          const maxY1 = Math.max(a.y, b.y);
          const minY2 = Math.min(c.y, d.y);
          const maxY2 = Math.max(c.y, d.y);
          const overlapMin = Math.max(minY1, minY2);
          const overlapMax = Math.min(maxY1, maxY2);

          if (overlapMin <= overlapMax + 0.05) {
            const candidates = [b.y, c.y, (overlapMin + overlapMax) / 2, overlapMin, overlapMax].filter(
              (y) => y >= overlapMin - 0.05 && y <= overlapMax + 0.05,
            );
            for (const yCut of candidates) {
              const pStart = { x: a.x, y: yCut };
              const pEnd = { x: c.x, y: yCut };
              if (!segmentIntersectsAnyObstacle(pStart, pEnd)) {
                const candidatePath = simplifyCollinearPoints(
                  [...pts.slice(0, i + 1), pStart, pEnd, ...pts.slice(j + 1)],
                  0.05,
                );
                if (candidatePath.length < pts.length) {
                  if (srcNormal || tgtNormal || srcBox || tgtBox) {
                    if (
                      doesPolylineViolatePortOrBox(
                        candidatePath[0]!,
                        candidatePath[candidatePath.length - 1]!,
                        candidatePath.slice(1, -1),
                        srcNormal,
                        tgtNormal,
                        srcBox,
                        tgtBox,
                      )
                    ) {
                      continue;
                    }
                  }
                  pts = candidatePath;
                  changed = true;
                  break outer;
                }
              }
            }
          }
        }
      }
    }
  }

  return pts;
}

/**
 * Prunes redundant loops from intermediate edge vertices while protecting terminal port normals,
 * endpoint component boxes, and graph obstacles. Always operates on the full polyline
 * `[source, ...vertices, target]` and returns only intermediate bends.
 */
export function pruneIntermediateVertices(
  source: PointLike,
  target: PointLike,
  vertices: PointLike[],
  options: PruneOptions | RectLike[] = {},
): PointLike[] {
  if (!vertices || vertices.length === 0) return [];
  const full = pruneOrthogonalLoops([source, ...vertices, target], options);
  return full.length > 2 ? full.slice(1, -1) : [];
}

/**
 * Extracts obstacle bounding boxes, source/target boxes, and port outward normals from a live graph edge
 * so loop-pruning helpers never collapse valid C-bends or U-detours across components.
 */
export function extractEdgePruneOptions(
  graph: RouterGraphLike | null | undefined,
  edge: RouterEdgeLike | null | undefined,
  sourcePoint: PointLike,
  targetPoint: PointLike,
): PruneOptions {
  if (!graph || !edge) return {};

  const rawSource = typeof edge.getSource === "function" ? edge.getSource() : edge.source;
  const rawTarget = typeof edge.getTarget === "function" ? edge.getTarget() : edge.target;
  const sourceCell =
    edge.getSourceCell?.() ??
    (rawSource?.cell && typeof graph.getCellById === "function" ? graph.getCellById(rawSource.cell) : null);
  const targetCell =
    edge.getTargetCell?.() ??
    (rawTarget?.cell && typeof graph.getCellById === "function" ? graph.getCellById(rawTarget.cell) : null);

  const sourcePortId = (typeof edge.getSourcePortId === "function" ? edge.getSourcePortId() : null) ?? rawSource?.port;
  const targetPortId = (typeof edge.getTargetPortId === "function" ? edge.getTargetPortId() : null) ?? rawTarget?.port;

  const sourceNormal = sourceCell ? getPortOutwardNormal(sourceCell, sourcePortId, sourcePoint) : null;
  const targetNormal = targetCell ? getPortOutwardNormal(targetCell, targetPortId, targetPoint) : null;
  const sourceBox = sourceCell ? getNodeBBox(sourceCell) : null;
  const targetBox = targetCell ? getNodeBBox(targetCell) : null;

  const obstacles: RectLike[] = [];
  if (typeof graph.getNodes === "function") {
    for (const node of graph.getNodes()) {
      if (!node.id || node.id === sourceCell?.id || node.id === targetCell?.id) continue;
      if (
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
        obstacles.push(bbox);
      }
    }
  }

  return {
    obstacles,
    sourceNormal,
    targetNormal,
    sourceBox,
    targetBox,
  };
}
