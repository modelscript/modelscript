// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  BoundaryStemLine,
  BusBundle,
  ChannelTrackAssignment,
  JumpoverOptions,
  JumpoverSegment,
  PointLike,
  PortSide,
  PortStubInfo,
} from "./types.js";

/**
 * Computes boundary stem lines for internal ports within a node.
 * If a port is located strictly inside the node body, an orthogonal stem segment
 * is emitted to project the connection anchor cleanly to the exterior perimeter.
 */
export function computeStemLines(
  node: { id: string; x: number; y: number; width: number; height: number },
  ports: { id: string; x: number; y: number; side?: "top" | "bottom" | "left" | "right" | undefined }[],
  margin = 2,
): BoundaryStemLine[] {
  const stems: BoundaryStemLine[] = [];
  const nodeLeft = node.x;
  const nodeRight = node.x + node.width;
  const nodeTop = node.y;
  const nodeBottom = node.y + node.height;

  for (const port of ports) {
    const px = port.x;
    const py = port.y;

    // Distances to 4 boundaries
    const distLeft = Math.abs(px - nodeLeft);
    const distRight = Math.abs(px - nodeRight);
    const distTop = Math.abs(py - nodeTop);
    const distBottom = Math.abs(py - nodeBottom);

    // If port is already on perimeter (within margin), no stem line needed
    if (distLeft <= margin || distRight <= margin || distTop <= margin || distBottom <= margin) {
      continue;
    }

    // Determine target side
    let side = port.side;
    if (!side) {
      const minDist = Math.min(distLeft, distRight, distTop, distBottom);
      if (minDist === distLeft) side = "left";
      else if (minDist === distRight) side = "right";
      else if (minDist === distTop) side = "top";
      else side = "bottom";
    }

    let endX = px;
    let endY = py;
    if (side === "left") endX = nodeLeft;
    else if (side === "right") endX = nodeRight;
    else if (side === "top") endY = nodeTop;
    else if (side === "bottom") endY = nodeBottom;

    stems.push({
      id: `stem_${node.id}_${port.id}`,
      nodeId: node.id,
      portId: port.id,
      start: { x: px, y: py },
      end: { x: endX, y: endY },
      side,
    });
  }

  return stems;
}

/**
 * Computes an SVG path string for an orthogonal route with semicircular bridge jumpovers
 * at crossings with perpendicular obstacle segments.
 */
export function computeJumpoverPath(
  points: PointLike[],
  obstacles: JumpoverSegment[] = [],
  options: JumpoverOptions = {},
): string {
  if (points.length < 2) {
    if (points.length === 1) return `M ${points[0]!.x} ${points[0]!.y}`;
    return "";
  }

  const radius = options.radius ?? 5;
  const axis = options.axis ?? "both";
  const horizHop = options.horizontalHop ?? "up";
  const vertHop = options.verticalHop ?? "right";
  const solderDots = options.solderDots ?? [];
  const dotTolSq = radius * 1.5 * (radius * 1.5);

  let d = `M ${points[0]!.x} ${points[0]!.y}`;

  for (let i = 0; i < points.length - 1; i++) {
    const p1 = points[i]!;
    const p2 = points[i + 1]!;

    const isHorizontal = Math.abs(p1.y - p2.y) < 0.001;
    const isVertical = Math.abs(p1.x - p2.x) < 0.001;

    if (isHorizontal && (axis === "both" || axis === "horizontal") && Math.abs(p1.x - p2.x) > radius * 2) {
      const y = p1.y;
      const minX = Math.min(p1.x, p2.x);
      const maxX = Math.max(p1.x, p2.x);
      const dir = p2.x > p1.x ? 1 : -1;

      // Find perpendicular (vertical) obstacles intersecting this horizontal segment
      const crossings: number[] = [];
      for (const obs of obstacles) {
        if (options.edgeId && obs.edgeId && options.edgeId === obs.edgeId) continue;
        if (options.netId && obs.netId && options.netId === obs.netId) continue;

        const obsIsVertical = Math.abs(obs.p1.x - obs.p2.x) < 0.001;
        if (!obsIsVertical) continue;

        const obsX = obs.p1.x;
        const obsMinY = Math.min(obs.p1.y, obs.p2.y);
        const obsMaxY = Math.max(obs.p1.y, obs.p2.y);

        // Crossing must be interior to both the horizontal segment and the vertical obstacle
        if (obsX > minX + radius && obsX < maxX - radius && y > obsMinY + 1 && y < obsMaxY - 1) {
          // Check if suppressed by a nearby solder dot (connected net junction)
          let atSolderDot = false;
          for (const dot of solderDots) {
            const dx = obsX - dot.x;
            const dy = y - dot.y;
            if (dx * dx + dy * dy <= dotTolSq) {
              atSolderDot = true;
              break;
            }
          }
          if (!atSolderDot) {
            crossings.push(obsX);
          }
        }
      }

      // Sort crossings along direction of travel
      crossings.sort((a, b) => (dir > 0 ? a - b : b - a));

      // Filter out crossings that are too close to each other (< 2 * radius) to avoid overlapping arcs
      const cleanCrossings: number[] = [];
      for (const cx of crossings) {
        if (cleanCrossings.length === 0) {
          cleanCrossings.push(cx);
        } else {
          const last = cleanCrossings[cleanCrossings.length - 1]!;
          if (Math.abs(cx - last) >= radius * 2) {
            cleanCrossings.push(cx);
          }
        }
      }

      // Build path with jumpover arcs
      let curX = p1.x;
      for (const cx of cleanCrossings) {
        if (dir > 0) {
          const startArcX = cx - radius;
          const endArcX = cx + radius;
          if (startArcX > curX) {
            d += ` L ${startArcX} ${y}`;
          }
          const sweep = horizHop === "up" ? 1 : 0;
          d += ` A ${radius} ${radius} 0 0 ${sweep} ${endArcX} ${y}`;
          curX = endArcX;
        } else {
          const startArcX = cx + radius;
          const endArcX = cx - radius;
          if (startArcX < curX) {
            d += ` L ${startArcX} ${y}`;
          }
          const sweep = horizHop === "up" ? 0 : 1;
          d += ` A ${radius} ${radius} 0 0 ${sweep} ${endArcX} ${y}`;
          curX = endArcX;
        }
      }
      d += ` L ${p2.x} ${p2.y}`;
    } else if (isVertical && (axis === "both" || axis === "vertical") && Math.abs(p1.y - p2.y) > radius * 2) {
      const x = p1.x;
      const minY = Math.min(p1.y, p2.y);
      const maxY = Math.max(p1.y, p2.y);
      const dir = p2.y > p1.y ? 1 : -1;

      // Find perpendicular (horizontal) obstacles intersecting this vertical segment
      const crossings: number[] = [];
      for (const obs of obstacles) {
        if (options.edgeId && obs.edgeId && options.edgeId === obs.edgeId) continue;
        if (options.netId && obs.netId && options.netId === obs.netId) continue;

        // In standard EDA convention, horizontal segments have hop priority over vertical segments.
        // If the horizontal obstacle also has jumpovers enabled and axis is "both", skip vertical hop to avoid double-hopping.
        if (axis === "both" && obs.hasJumpover) continue;

        const obsIsHorizontal = Math.abs(obs.p1.y - obs.p2.y) < 0.001;
        if (!obsIsHorizontal) continue;

        const obsY = obs.p1.y;
        const obsMinX = Math.min(obs.p1.x, obs.p2.x);
        const obsMaxX = Math.max(obs.p1.x, obs.p2.x);

        // Crossing must be interior to both the vertical segment and the horizontal obstacle
        if (obsY > minY + radius && obsY < maxY - radius && x > obsMinX + 1 && x < obsMaxX - 1) {
          // Check if suppressed by a nearby solder dot (connected net junction)
          let atSolderDot = false;
          for (const dot of solderDots) {
            const dx = x - dot.x;
            const dy = obsY - dot.y;
            if (dx * dx + dy * dy <= dotTolSq) {
              atSolderDot = true;
              break;
            }
          }
          if (!atSolderDot) {
            crossings.push(obsY);
          }
        }
      }

      // Sort crossings along direction of travel
      crossings.sort((a, b) => (dir > 0 ? a - b : b - a));

      // Filter out crossings that are too close to each other (< 2 * radius) to avoid overlapping arcs
      const cleanCrossings: number[] = [];
      for (const cy of crossings) {
        if (cleanCrossings.length === 0) {
          cleanCrossings.push(cy);
        } else {
          const last = cleanCrossings[cleanCrossings.length - 1]!;
          if (Math.abs(cy - last) >= radius * 2) {
            cleanCrossings.push(cy);
          }
        }
      }

      // Build path with vertical jumpover arcs
      let curY = p1.y;
      for (const cy of cleanCrossings) {
        if (dir > 0) {
          const startArcY = cy - radius;
          const endArcY = cy + radius;
          if (startArcY > curY) {
            d += ` L ${x} ${startArcY}`;
          }
          const sweep = vertHop === "right" ? 1 : 0;
          d += ` A ${radius} ${radius} 0 0 ${sweep} ${x} ${endArcY}`;
          curY = endArcY;
        } else {
          const startArcY = cy + radius;
          const endArcY = cy - radius;
          if (startArcY < curY) {
            d += ` L ${x} ${startArcY}`;
          }
          const sweep = vertHop === "right" ? 0 : 1;
          d += ` A ${radius} ${radius} 0 0 ${sweep} ${x} ${endArcY}`;
          curY = endArcY;
        }
      }
      d += ` L ${p2.x} ${p2.y}`;
    } else {
      // Normal segment without jumpover
      d += ` L ${p2.x} ${p2.y}`;
    }
  }

  return d;
}

/**
 * Computes a smooth cubic Bezier spline path passing through a sequence of waypoints
 * using Catmull-Rom tangent approximation (C1 continuity).
 */
export function computeSmoothBezierPath(points: PointLike[]): string {
  if (points.length < 2) {
    if (points.length === 1) return `M ${points[0]!.x} ${points[0]!.y}`;
    return "";
  }

  if (points.length === 2) {
    const p0 = points[0]!;
    const p1 = points[1]!;
    const dx = p1.x - p0.x;
    const cp1x = Number((p0.x + dx / 2).toFixed(1));
    const cp1y = p0.y;
    const cp2x = Number((p0.x + dx / 2).toFixed(1));
    const cp2y = p1.y;
    return `M ${p0.x} ${p0.y} C ${cp1x} ${cp1y}, ${cp2x} ${cp2y}, ${p1.x} ${p1.y}`;
  }

  let d = `M ${points[0]!.x} ${points[0]!.y}`;

  for (let i = 0; i < points.length - 1; i++) {
    const p0 = i > 0 ? points[i - 1]! : points[i]!;
    const p1 = points[i]!;
    const p2 = points[i + 1]!;
    const p3 = i < points.length - 2 ? points[i + 2]! : p2;

    const cp1x = Number((p1.x + (p2.x - p0.x) / 6).toFixed(1));
    const cp1y = Number((p1.y + (p2.y - p0.y) / 6).toFixed(1));
    const cp2x = Number((p2.x - (p3.x - p1.x) / 6).toFixed(1));
    const cp2y = Number((p2.y - (p3.y - p1.y) / 6).toFixed(1));

    d += ` C ${cp1x} ${cp1y}, ${cp2x} ${cp2y}, ${p2.x} ${p2.y}`;
  }

  return d;
}

/**
 * Computes a mandatory perpendicular departure stub vector from a node face,
 * staggering stub lengths across coplanar ports to prevent immediate collinear wire overlap.
 */
export function computePortStub(
  portPoint: PointLike,
  side: PortSide = "right",
  portIndex = 0,
  baseLength = 14,
): PortStubInfo {
  const stagger = (portIndex % 3) * 6;
  const length = baseLength + stagger;

  let endX = portPoint.x;
  let endY = portPoint.y;

  switch (side) {
    case "left":
      endX = portPoint.x - length;
      break;
    case "right":
      endX = portPoint.x + length;
      break;
    case "top":
      endY = portPoint.y - length;
      break;
    case "bottom":
      endY = portPoint.y + length;
      break;
  }

  const stubPoint: PointLike = { x: endX, y: endY };
  return {
    stubPoint,
    stubLine: [portPoint, stubPoint],
    side,
  };
}

/**
 * Assigns non-overlapping parallel tracks using Left-Edge Channel Routing (track assignment).
 * Given a collection of segments along an axis with [start, end] intervals,
 * allocates tracks so concurrent segments don't overlap, centering tracks along the channel corridor.
 */
export function assignChannelTracks<T extends { start: number; end: number }>(
  intervals: T[],
  channelSpacing = 10,
  minGap = 4,
): ChannelTrackAssignment<T>[] {
  if (intervals.length === 0) return [];

  const normalized = intervals.map((it) => ({
    item: it,
    start: Math.min(it.start, it.end),
    end: Math.max(it.start, it.end),
  }));

  // Sort by start coordinate ascending
  normalized.sort((a, b) => a.start - b.start);

  const tracks: { end: number }[] = [];
  const assignments: { item: T; track: number }[] = [];

  for (const seg of normalized) {
    let placed = false;
    for (let t = 0; t < tracks.length; t++) {
      if (tracks[t]!.end + minGap <= seg.start) {
        tracks[t]!.end = seg.end;
        assignments.push({ item: seg.item, track: t });
        placed = true;
        break;
      }
    }
    if (!placed) {
      tracks.push({ end: seg.end });
      assignments.push({ item: seg.item, track: tracks.length - 1 });
    }
  }

  const totalTracks = Math.max(1, tracks.length);
  return assignments.map((a) => {
    const offset = (a.track - (totalTracks - 1) / 2) * channelSpacing;
    return {
      item: a.item,
      track: a.track,
      offset,
      totalTracks,
    };
  });
}

/**
 * Aggregates multiple parallel connections between two nodes into a condensed bus trunk line
 * with breakout stems at source and target ports.
 */
export function computeBusBundle(
  sourceNodeId: string,
  targetNodeId: string,
  connections: { edgeId: string; source: PointLike; target: PointLike }[],
  options: { channelAxis?: "x" | "y" | undefined; trunkCoord?: number | undefined } = {},
): BusBundle {
  const edgeIds = connections.map((c) => c.edgeId);
  if (connections.length === 0) {
    return {
      id: `bus_${sourceNodeId}_${targetNodeId}`,
      sourceNodeId,
      targetNodeId,
      edgeIds: [],
      trunk: [
        { x: 0, y: 0 },
        { x: 0, y: 0 },
      ],
      stems: [],
    };
  }

  // 1. Compute centroid of source and target ports to determine dominant inter-block displacement
  const avgSourceX = connections.reduce((s, c) => s + c.source.x, 0) / connections.length;
  const avgTargetX = connections.reduce((s, c) => s + c.target.x, 0) / connections.length;
  const avgSourceY = connections.reduce((s, c) => s + c.source.y, 0) / connections.length;
  const avgTargetY = connections.reduce((s, c) => s + c.target.y, 0) / connections.length;

  const dx = Math.abs(avgTargetX - avgSourceX);
  const dy = Math.abs(avgTargetY - avgSourceY);

  // Select horizontal ("x") or vertical ("y") shared trunk orientation
  const axis = options.channelAxis ?? (dx >= dy ? "x" : "y");
  const stems: BusBundle["stems"] = [];

  if (axis === "x") {
    // 2a. Horizontal bus trunk at y = trunkY with vertical orthogonal breakout stems
    const trunkY = options.trunkCoord ?? Math.round((avgSourceY + avgTargetY) / 2);
    const minX = Math.min(...connections.flatMap((c) => [c.source.x, c.target.x]));
    const maxX = Math.max(...connections.flatMap((c) => [c.source.x, c.target.x]));

    for (const c of connections) {
      stems.push({
        edgeId: c.edgeId,
        sourceStem: [c.source, { x: c.source.x, y: trunkY }],
        targetStem: [{ x: c.target.x, y: trunkY }, c.target],
      });
    }

    return {
      id: `bus_${sourceNodeId}_${targetNodeId}`,
      sourceNodeId,
      targetNodeId,
      edgeIds,
      trunk: [
        { x: minX, y: trunkY },
        { x: maxX, y: trunkY },
      ],
      stems,
    };
  } else {
    // 2b. Vertical bus trunk at x = trunkX with horizontal orthogonal breakout stems
    const trunkX = options.trunkCoord ?? Math.round((avgSourceX + avgTargetX) / 2);
    const minY = Math.min(...connections.flatMap((c) => [c.source.y, c.target.y]));
    const maxY = Math.max(...connections.flatMap((c) => [c.source.y, c.target.y]));

    for (const c of connections) {
      stems.push({
        edgeId: c.edgeId,
        sourceStem: [c.source, { x: trunkX, y: c.source.y }],
        targetStem: [{ x: trunkX, y: c.target.y }, c.target],
      });
    }

    return {
      id: `bus_${sourceNodeId}_${targetNodeId}`,
      sourceNodeId,
      targetNodeId,
      edgeIds,
      trunk: [
        { x: trunkX, y: minY },
        { x: trunkX, y: maxY },
      ],
      stems,
    };
  }
}

/**
 * Computes an SVG path string for an orthogonal route with rounded corners (filleted arcs)
 * replacing sharp 90-degree corners with smooth CAD bends.
 */
export function computeFilletedOrthogonalPath(points: PointLike[], radius = 5): string {
  if (points.length < 2) {
    if (points.length === 1) return `M ${points[0]!.x} ${points[0]!.y}`;
    return "";
  }
  if (points.length === 2) {
    return `M ${points[0]!.x} ${points[0]!.y} L ${points[1]!.x} ${points[1]!.y}`;
  }

  let d = `M ${points[0]!.x} ${points[0]!.y}`;

  for (let i = 1; i < points.length - 1; i++) {
    const prev = points[i - 1]!;
    const curr = points[i]!;
    const next = points[i + 1]!;

    const len1 = Math.hypot(curr.x - prev.x, curr.y - prev.y);
    const len2 = Math.hypot(next.x - curr.x, next.y - curr.y);
    const r = Math.min(radius, len1 / 2, len2 / 2);

    if (r <= 0.5) {
      d += ` L ${curr.x} ${curr.y}`;
      continue;
    }

    const dx1 = (curr.x - prev.x) / len1;
    const dy1 = (curr.y - prev.y) / len1;
    const dx2 = (next.x - curr.x) / len2;
    const dy2 = (next.y - curr.y) / len2;

    const startX = curr.x - dx1 * r;
    const startY = curr.y - dy1 * r;
    const endX = curr.x + dx2 * r;
    const endY = curr.y + dy2 * r;

    d += ` L ${Number(startX.toFixed(1))} ${Number(startY.toFixed(1))}`;
    d += ` Q ${Number(curr.x.toFixed(1))} ${Number(curr.y.toFixed(1))}, ${Number(endX.toFixed(1))} ${Number(endY.toFixed(1))}`;
  }

  const last = points[points.length - 1]!;
  d += ` L ${last.x} ${last.y}`;
  return d;
}
