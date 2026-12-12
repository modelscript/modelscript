// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  doesPolylineViolatePortOrBox,
  getNodeBBox,
  getPortOutwardNormal,
  resolveNodePortWorldPoint,
  segmentIntersectsRect,
} from "./geometry.js";
import { computeOrthogonalRoute } from "./orthogonal-route.js";
import { pruneOrthogonalLoops, simplifyCollinearPoints } from "./polyline-cleanup.js";
import type { PointLike, RectLike, RouterEdgeLike, RouterGraphLike, RouterNodeLike } from "./types.js";

/**
 * Pushes coincident trunk segments on peer edges sharing the same electrical net so shared
 * schematic buses (such as ground rails) slide together as a unified corridor.
 */
function pushCoincidentNetTrunks(
  g: RouterGraphLike | null | undefined,
  primaryEdge: RouterEdgeLike,
  axis: "x" | "y",
  oldCoord: number,
  newCoord: number,
): void {
  if (typeof g?.getEdges !== "function") return;
  const allEdges: RouterEdgeLike[] = g.getEdges() || [];
  if (allEdges.length <= 1) return;

  const getPortKey = (e: RouterEdgeLike, end: "source" | "target"): string | undefined => {
    const cellId =
      end === "source"
        ? typeof e.getSourceCellId === "function"
          ? e.getSourceCellId()
          : e.source?.cell
        : typeof e.getTargetCellId === "function"
          ? e.getTargetCellId()
          : e.target?.cell;
    const portId =
      end === "source"
        ? typeof e.getSourcePortId === "function"
          ? e.getSourcePortId()
          : e.source?.port
        : typeof e.getTargetPortId === "function"
          ? e.getTargetPortId()
          : e.target?.port;
    return cellId && portId ? `${cellId}.${portId}` : undefined;
  };

  // Union-Find over port keys to identify edges in the same electrical net
  const parent = new Map<string, string>();
  const find = (k: string): string => {
    let root = k;
    while (parent.has(root) && parent.get(root) !== root) root = parent.get(root)!;
    let curr = k;
    while (curr !== root) {
      const nxt = parent.get(curr)!;
      parent.set(curr, root);
      curr = nxt;
    }
    return root;
  };
  const union = (a: string, b: string) => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent.set(rb, ra);
  };

  for (const e of allEdges) {
    const sk = getPortKey(e, "source");
    const tk = getPortKey(e, "target");
    if (sk && !parent.has(sk)) parent.set(sk, sk);
    if (tk && !parent.has(tk)) parent.set(tk, tk);
    if (sk && tk) union(sk, tk);
  }

  const primaryKey = getPortKey(primaryEdge, "source") ?? getPortKey(primaryEdge, "target");
  if (!primaryKey) return;
  const netRoot = find(primaryKey);

  for (const otherEdge of allEdges) {
    if (otherEdge === primaryEdge || otherEdge.id === primaryEdge.id) continue;
    const ok = getPortKey(otherEdge, "source") ?? getPortKey(otherEdge, "target");
    if (!ok || find(ok) !== netRoot) continue;

    const verts: PointLike[] = typeof otherEdge.getVertices === "function" ? otherEdge.getVertices() || [] : [];
    if (verts.length < 2) continue;

    const updated = verts.map((v: PointLike) => ({ ...v }));
    let changed = false;
    for (let i = 0; i < updated.length - 1; i++) {
      const a = updated[i]!;
      const b = updated[i + 1]!;
      if (axis === "y" && Math.abs(a.y - b.y) <= 1.5 && Math.abs(a.y - oldCoord) <= 1.5) {
        a.y = newCoord;
        b.y = newCoord;
        changed = true;
      } else if (axis === "x" && Math.abs(a.x - b.x) <= 1.5 && Math.abs(a.x - oldCoord) <= 1.5) {
        a.x = newCoord;
        b.x = newCoord;
        changed = true;
      }
    }

    if (changed && typeof otherEdge.setVertices === "function") {
      const sId =
        typeof otherEdge.getSourceCellId === "function" ? otherEdge.getSourceCellId() : otherEdge.source?.cell;
      const tId =
        typeof otherEdge.getTargetCellId === "function" ? otherEdge.getTargetCellId() : otherEdge.target?.cell;
      const sPort =
        typeof otherEdge.getSourcePortId === "function" ? otherEdge.getSourcePortId() : otherEdge.source?.port;
      const tPort =
        typeof otherEdge.getTargetPortId === "function" ? otherEdge.getTargetPortId() : otherEdge.target?.port;
      const sNode = typeof g?.getCellById === "function" ? g.getCellById(sId) : null;
      const tNode = typeof g?.getCellById === "function" ? g.getCellById(tId) : null;
      const sPt = resolveNodePortWorldPoint(
        sNode,
        sPort,
        typeof otherEdge.getSourcePoint === "function" ? otherEdge.getSourcePoint() : null,
      );
      const tPt = resolveNodePortWorldPoint(
        tNode,
        tPort,
        typeof otherEdge.getTargetPoint === "function" ? otherEdge.getTargetPoint() : null,
      );
      const sNorm = getPortOutwardNormal(sNode, sPort, sPt);
      const tNorm = getPortOutwardNormal(tNode, tPort, tPt);
      const sBox = getNodeBBox(sNode);
      const tBox = getNodeBBox(tNode);
      if (!sPt || !tPt || !doesPolylineViolatePortOrBox(sPt, tPt, updated, sNorm, tNorm, sBox, tBox)) {
        otherEdge.setVertices(updated, { ignoreSnap: true });
      }
    }
  }
}

/**
 * Translates terminal departure/entry stubs on connected edges when a node is moved,
 * preserving orthogonal highway corridors, pushing trunks ahead of outward port normals,
 * injecting doglegs for 0/1-vertex collinear wires, and re-routing when self-impalement occurs.
 */
export function translateConnectedEdgeStubs(
  g: RouterGraphLike | null | undefined,
  node: RouterNodeLike,
  dx: number,
  dy: number,
  options?: { forceReroute?: boolean; minStub?: number },
): void {
  if (dx === 0 && dy === 0 && !options?.forceReroute) return;
  const connectedEdges =
    typeof g?.getConnectedEdges === "function"
      ? g.getConnectedEdges(node)
      : typeof g?.getEdges === "function"
        ? g.getEdges().filter((e) => {
            const sId =
              typeof e.getSourceCellId === "function"
                ? e.getSourceCellId()
                : typeof e.getSource === "function"
                  ? e.getSource()?.cell
                  : e.source?.cell;
            const tId =
              typeof e.getTargetCellId === "function"
                ? e.getTargetCellId()
                : typeof e.getTarget === "function"
                  ? e.getTarget()?.cell
                  : e.target?.cell;
            return sId === node.id || tId === node.id;
          })
        : [];
  if (!connectedEdges || connectedEdges.length === 0) return;

  const minStub = options?.minStub ?? 10;

  for (const edge of connectedEdges) {
    const routerObj =
      typeof (edge as { getRouter?: () => unknown }).getRouter === "function"
        ? (edge as { getRouter: () => { name?: string } | string | undefined }).getRouter()
        : (edge as { router?: { name?: string } | string | undefined }).router;
    const routerName = typeof routerObj === "string" ? routerObj : routerObj?.name;
    if (routerName === "normal") {
      // Straight / piecewise-polyline geographic edges (e.g. EPANET pipes):
      // preserve existing polyline vertices and let the terminal segment track the moved node directly.
      continue;
    }

    const vertices: PointLike[] = typeof edge.getVertices === "function" ? edge.getVertices() || [] : [];

    const sourceId =
      typeof edge.getSourceCellId === "function"
        ? edge.getSourceCellId()
        : typeof edge.getSource === "function"
          ? edge.getSource()?.cell
          : edge.source?.cell;
    const targetId =
      typeof edge.getTargetCellId === "function"
        ? edge.getTargetCellId()
        : typeof edge.getTarget === "function"
          ? edge.getTarget()?.cell
          : edge.target?.cell;
    const sourcePortId =
      typeof edge.getSourcePortId === "function"
        ? edge.getSourcePortId()
        : typeof edge.getSource === "function"
          ? edge.getSource()?.port
          : edge.source?.port;
    const targetPortId =
      typeof edge.getTargetPortId === "function"
        ? edge.getTargetPortId()
        : typeof edge.getTarget === "function"
          ? edge.getTarget()?.port
          : edge.target?.port;

    const isSource = sourceId === node.id;
    const isTarget = targetId === node.id;

    if (isSource && isTarget) {
      // Self-loop: translate all vertices
      const newVertices = vertices.map((v: PointLike) => ({ x: v.x + dx, y: v.y + dy }));
      if (typeof edge.setVertices === "function") edge.setVertices(newVertices, { ignoreSnap: true });
      continue;
    }

    const srcNode = isSource
      ? node
      : typeof g?.getCellById === "function"
        ? g.getCellById(sourceId)
        : typeof edge.getSourceCell === "function"
          ? edge.getSourceCell()
          : null;
    const tgtNode = isTarget
      ? node
      : typeof g?.getCellById === "function"
        ? g.getCellById(targetId)
        : typeof edge.getTargetCell === "function"
          ? edge.getTargetCell()
          : null;

    const rawSrcPt = typeof edge.getSourcePoint === "function" ? edge.getSourcePoint() : null;
    const rawTgtPt = typeof edge.getTargetPoint === "function" ? edge.getTargetPoint() : null;
    const srcPt = resolveNodePortWorldPoint(srcNode, sourcePortId, rawSrcPt);
    const tgtPt = resolveNodePortWorldPoint(tgtNode, targetPortId, rawTgtPt);

    const srcNormal = getPortOutwardNormal(srcNode, sourcePortId, srcPt);
    const tgtNormal = getPortOutwardNormal(tgtNode, targetPortId, tgtPt);
    const srcBox = getNodeBBox(srcNode);
    const tgtBox = getNodeBBox(tgtNode);

    const getOtherObstacles = (): RectLike[] => {
      const obs: RectLike[] = [];
      if (typeof g?.getNodes === "function") {
        for (const n of g.getNodes()) {
          if (!n || n.id === sourceId || n.id === targetId) continue;
          if (
            typeof n.id === "string" &&
            (n.id.startsWith("solder_dot_") ||
              n.id.startsWith("wire_crossing_") ||
              n.id.startsWith("__seq_stem_") ||
              n.id.startsWith("__alignment_guide_") ||
              n.id === "__diagram_background__" ||
              n.id === "__diagram_axes__")
          ) {
            continue;
          }
          const b = getNodeBBox(n);
          if (b) obs.push(b);
        }
      }
      return obs;
    };

    if (options?.forceReroute && srcPt && tgtPt && typeof edge.setVertices === "function") {
      const rerouted = computeOrthogonalRoute(srcPt, tgtPt, getOtherObstacles(), {
        sourceSide: srcNormal?.side,
        targetSide: tgtNormal?.side,
        sourceBox: srcBox ?? undefined,
        targetBox: tgtBox ?? undefined,
        stubLength: minStub,
      });
      edge.setVertices(rerouted, { ignoreSnap: true });
      continue;
    }

    // Case 0: 0-vertex straight edge pulled off-axis
    if (vertices.length === 0) {
      if (!srcPt || !tgtPt) continue;
      const offAxis = Math.abs(srcPt.x - tgtPt.x) > 0.5 && Math.abs(srcPt.y - tgtPt.y) > 0.5;
      const violatesPortOrBox =
        (srcNormal || tgtNormal || srcBox || tgtBox) &&
        doesPolylineViolatePortOrBox(srcPt, tgtPt, [], srcNormal, tgtNormal, srcBox, tgtBox, {
          allowTangential: true,
          boxInset: 3,
        });
      if (offAxis || violatesPortOrBox) {
        let injected: PointLike[] | null = null;

        // 0a. If outward port normals are perpendicular, try a clean 1-bend L-corner first
        if (srcNormal && tgtNormal) {
          const perpNormals = (srcNormal.nx !== 0 && tgtNormal.ny !== 0) || (srcNormal.ny !== 0 && tgtNormal.nx !== 0);
          if (perpNormals) {
            const lCorner: PointLike[] =
              srcNormal.nx !== 0 ? [{ x: tgtPt.x, y: srcPt.y }] : [{ x: srcPt.x, y: tgtPt.y }];
            if (
              !doesPolylineViolatePortOrBox(srcPt, tgtPt, lCorner, srcNormal, tgtNormal, srcBox, tgtBox, {
                allowTangential: false,
                boxInset: 3,
              })
            ) {
              injected = lCorner;
            }
          }
        }

        // 0b. Try a minimal-disturbance 2-bend symmetric Z-dogleg along the prior wire axis
        if (!injected) {
          const prevSrcX = isSource ? srcPt.x - dx : srcPt.x;
          const prevSrcY = isSource ? srcPt.y - dy : srcPt.y;
          const prevTgtX = isTarget ? tgtPt.x - dx : tgtPt.x;
          const prevTgtY = isTarget ? tgtPt.y - dy : tgtPt.y;
          const wasVertical = Math.abs(prevSrcX - prevTgtX) <= Math.abs(prevSrcY - prevTgtY);
          const zCandidate: PointLike[] = wasVertical
            ? [
                { x: srcPt.x, y: Math.round((srcPt.y + tgtPt.y) / 2) },
                { x: tgtPt.x, y: Math.round((srcPt.y + tgtPt.y) / 2) },
              ]
            : [
                { x: Math.round((srcPt.x + tgtPt.x) / 2), y: srcPt.y },
                { x: Math.round((srcPt.x + tgtPt.x) / 2), y: tgtPt.y },
              ];
          const zIntersectsOther = (() => {
            const otherObs = getOtherObstacles();
            if (otherObs.length === 0) return false;
            const fullZ = [srcPt, ...zCandidate, tgtPt];
            for (let i = 0; i < fullZ.length - 1; i++) {
              if (otherObs.some((r) => segmentIntersectsRect(fullZ[i]!, fullZ[i + 1]!, r, 4))) return true;
            }
            return false;
          })();
          if (
            !zIntersectsOther &&
            ((!srcNormal && !tgtNormal && !srcBox && !tgtBox) ||
              !doesPolylineViolatePortOrBox(srcPt, tgtPt, zCandidate, srcNormal, tgtNormal, srcBox, tgtBox, {
                allowTangential: true,
                boxInset: 3,
              }))
          ) {
            injected = zCandidate;
          }
        }

        // 0c. Fallback to obstacle-avoiding orthogonal route if simple L/Z bends impale a box or exit backward
        if (!injected) {
          injected = computeOrthogonalRoute(srcPt, tgtPt, getOtherObstacles(), {
            sourceSide: srcNormal?.side,
            targetSide: tgtNormal?.side,
            sourceBox: srcBox ?? undefined,
            targetBox: tgtBox ?? undefined,
            stubLength: minStub,
          });
        }

        if (typeof edge.setVertices === "function") {
          edge.setVertices(injected, { ignoreSnap: true });
        }
      }
      continue;
    }

    let modified = false;
    let newVertices: PointLike[] = vertices.map((v: PointLike) => ({ ...v }));

    // Case 1: 1-vertex edge (either collinear 3-point wire or 90-degree L-bend)
    if (newVertices.length === 1) {
      const v0 = newVertices[0]!;
      const prevSrcX = (srcPt?.x ?? v0.x) - (isSource ? dx : 0);
      const prevSrcY = (srcPt?.y ?? v0.y) - (isSource ? dy : 0);
      const prevTgtX = (tgtPt?.x ?? v0.x) - (isTarget ? dx : 0);
      const prevTgtY = (tgtPt?.y ?? v0.y) - (isTarget ? dy : 0);

      const wasCollinearV =
        Boolean(srcPt && tgtPt) &&
        Math.abs(prevSrcX - v0.x) <= 1.5 &&
        Math.abs(prevTgtX - v0.x) <= 1.5 &&
        Math.abs(prevSrcY - v0.y) > 1.5 &&
        Math.abs(prevTgtY - v0.y) > 1.5;
      const wasCollinearH =
        Boolean(srcPt && tgtPt) &&
        Math.abs(prevSrcY - v0.y) <= 1.5 &&
        Math.abs(prevTgtY - v0.y) <= 1.5 &&
        Math.abs(prevSrcX - v0.x) > 1.5 &&
        Math.abs(prevTgtX - v0.x) > 1.5;

      if (wasCollinearV && srcPt && tgtPt && Math.abs(srcPt.x - tgtPt.x) > 0.5) {
        const midY = Math.round((srcPt.y + tgtPt.y) / 2);
        newVertices = [
          { x: srcPt.x, y: midY },
          { x: tgtPt.x, y: midY },
        ];
        modified = true;
      } else if (wasCollinearH && srcPt && tgtPt && Math.abs(srcPt.y - tgtPt.y) > 0.5) {
        const midX = Math.round((srcPt.x + tgtPt.x) / 2);
        newVertices = [
          { x: midX, y: srcPt.y },
          { x: midX, y: tgtPt.y },
        ];
        modified = true;
      } else {
        if (isSource) {
          let isHorizontal: boolean;
          if (tgtPt) {
            const tgtLegDx = Math.abs(tgtPt.x - v0.x);
            const tgtLegDy = Math.abs(tgtPt.y - v0.y);
            if (tgtLegDx <= 1.5 && tgtLegDy > 1.5) {
              isHorizontal = true;
            } else if (tgtLegDy <= 1.5 && tgtLegDx > 1.5) {
              isHorizontal = false;
            } else {
              const scoreHV = Math.abs(prevSrcX - v0.x) + Math.abs(tgtPt.y - v0.y);
              const scoreVH = Math.abs(prevSrcY - v0.y) + Math.abs(tgtPt.x - v0.x);
              isHorizontal = scoreHV >= scoreVH;
            }
          } else {
            isHorizontal = Math.abs(prevSrcX - v0.x) >= Math.abs(prevSrcY - v0.y);
          }
          if (isHorizontal) {
            v0.y += dy;
          } else {
            v0.x += dx;
          }
          modified = true;
        }
        if (isTarget) {
          let isHorizontal: boolean;
          if (srcPt) {
            const srcLegDx = Math.abs(srcPt.x - v0.x);
            const srcLegDy = Math.abs(srcPt.y - v0.y);
            if (srcLegDy <= 1.5 && srcLegDx > 1.5) {
              isHorizontal = false; // first leg is horizontal -> target leg is vertical
            } else if (srcLegDx <= 1.5 && srcLegDy > 1.5) {
              isHorizontal = true; // first leg is vertical -> target leg is horizontal
            } else {
              const scoreHV = Math.abs(srcPt.x - v0.x) + Math.abs(prevTgtY - v0.y);
              const scoreVH = Math.abs(srcPt.y - v0.y) + Math.abs(prevTgtX - v0.x);
              isHorizontal = scoreVH > scoreHV;
            }
          } else {
            isHorizontal = Math.abs(prevTgtX - v0.x) >= Math.abs(prevTgtY - v0.y);
          }
          if (isHorizontal) {
            v0.y += dy;
          } else {
            v0.x += dx;
          }
          modified = true;
        }
      }
    } else {
      // Case 2: 2+ vertices (stub + trunk + ...)
      if (isSource) {
        const v0 = newVertices[0]!;
        const v1 = newVertices[1]!;
        const prevSrcX = (srcPt?.x ?? v0.x) - dx;
        const prevSrcY = (srcPt?.y ?? v0.y) - dy;
        const nextDx = Math.abs(v1.x - v0.x);
        const nextDy = Math.abs(v1.y - v0.y);
        const isHorizontal =
          nextDx + nextDy > 0.5 ? nextDy > nextDx : Math.abs(prevSrcX - v0.x) >= Math.abs(prevSrcY - v0.y);
        if (isHorizontal) {
          v0.y += dy;
        } else {
          v0.x += dx;
        }
        modified = true;
      }

      if (isTarget) {
        const lastIdx = newVertices.length - 1;
        const vLast = newVertices[lastIdx]!;
        const vPrev = newVertices[lastIdx - 1]!;
        const prevTgtX = (tgtPt?.x ?? vLast.x) - dx;
        const prevTgtY = (tgtPt?.y ?? vLast.y) - dy;
        const prevDx = Math.abs(vLast.x - vPrev.x);
        const prevDy = Math.abs(vLast.y - vPrev.y);
        const isHorizontal =
          prevDx + prevDy > 0.5 ? prevDy > prevDx : Math.abs(prevTgtX - vLast.x) >= Math.abs(prevTgtY - vLast.y);
        if (isHorizontal) {
          vLast.y += dy;
        } else {
          vLast.x += dx;
        }
        modified = true;
      }

      // Trunk Pushing: when a port with a known outward normal moves along its normal past a perpendicular trunk,
      // push the trunk segment ahead of the port by `minStub` (and slide coincident net trunks).
      if (isSource && srcNormal && srcPt && newVertices.length >= 2) {
        const v0 = newVertices[0]!;
        const v1 = newVertices[1]!;
        if (
          srcNormal.ny !== 0 &&
          dy * srcNormal.ny > 0 &&
          Math.abs(v0.x - srcPt.x) <= 1.5 &&
          Math.abs(v0.y - v1.y) <= 1.5 &&
          Math.abs(v1.x - v0.x) > 1.5
        ) {
          const signedStub = (v0.y - srcPt.y) * srcNormal.ny;
          if (signedStub < minStub) {
            const oldTrunkY = v0.y;
            const newTrunkY = srcPt.y + srcNormal.ny * minStub;
            const tgtOk =
              newVertices.length > 2 ||
              !tgtNormal ||
              !tgtPt ||
              tgtNormal.ny === 0 ||
              (newTrunkY - tgtPt.y) * tgtNormal.ny >= minStub - 0.5;
            if (tgtOk) {
              v0.x = srcPt.x;
              v0.y = newTrunkY;
              v1.y = newTrunkY;
              pushCoincidentNetTrunks(g, edge, "y", oldTrunkY, newTrunkY);
            }
          }
        } else if (
          srcNormal.nx !== 0 &&
          dx * srcNormal.nx > 0 &&
          Math.abs(v0.y - srcPt.y) <= 1.5 &&
          Math.abs(v0.x - v1.x) <= 1.5 &&
          Math.abs(v1.y - v0.y) > 1.5
        ) {
          const signedStub = (v0.x - srcPt.x) * srcNormal.nx;
          if (signedStub < minStub) {
            const oldTrunkX = v0.x;
            const newTrunkX = srcPt.x + srcNormal.nx * minStub;
            const tgtOk =
              newVertices.length > 2 ||
              !tgtNormal ||
              !tgtPt ||
              tgtNormal.nx === 0 ||
              (newTrunkX - tgtPt.x) * tgtNormal.nx >= minStub - 0.5;
            if (tgtOk) {
              v0.y = srcPt.y;
              v0.x = newTrunkX;
              v1.x = newTrunkX;
              pushCoincidentNetTrunks(g, edge, "x", oldTrunkX, newTrunkX);
            }
          }
        }
      }

      if (isTarget && tgtNormal && tgtPt && newVertices.length >= 2) {
        const lastIdx = newVertices.length - 1;
        const vLast = newVertices[lastIdx]!;
        const vPrev = newVertices[lastIdx - 1]!;
        if (
          tgtNormal.ny !== 0 &&
          dy * tgtNormal.ny > 0 &&
          Math.abs(vLast.x - tgtPt.x) <= 1.5 &&
          Math.abs(vLast.y - vPrev.y) <= 1.5 &&
          Math.abs(vLast.x - vPrev.x) > 1.5
        ) {
          const signedStub = (vLast.y - tgtPt.y) * tgtNormal.ny;
          if (signedStub < minStub) {
            const oldTrunkY = vLast.y;
            const newTrunkY = tgtPt.y + tgtNormal.ny * minStub;
            const srcOk =
              newVertices.length > 2 ||
              !srcNormal ||
              !srcPt ||
              srcNormal.ny === 0 ||
              (newTrunkY - srcPt.y) * srcNormal.ny >= minStub - 0.5;
            if (srcOk) {
              vLast.x = tgtPt.x;
              vLast.y = newTrunkY;
              vPrev.y = newTrunkY;
              pushCoincidentNetTrunks(g, edge, "y", oldTrunkY, newTrunkY);
            }
          }
        } else if (
          tgtNormal.nx !== 0 &&
          dx * tgtNormal.nx > 0 &&
          Math.abs(vLast.y - tgtPt.y) <= 1.5 &&
          Math.abs(vLast.x - vPrev.x) <= 1.5 &&
          Math.abs(vLast.y - vPrev.y) > 1.5
        ) {
          const signedStub = (vLast.x - tgtPt.x) * tgtNormal.nx;
          if (signedStub < minStub) {
            const oldTrunkX = vLast.x;
            const newTrunkX = tgtPt.x + tgtNormal.nx * minStub;
            const srcOk =
              newVertices.length > 2 ||
              !srcNormal ||
              !srcPt ||
              srcNormal.nx === 0 ||
              (newTrunkX - srcPt.x) * srcNormal.nx >= minStub - 0.5;
            if (srcOk) {
              vLast.y = tgtPt.y;
              vLast.x = newTrunkX;
              vPrev.x = newTrunkX;
              pushCoincidentNetTrunks(g, edge, "x", oldTrunkX, newTrunkX);
            }
          }
        }
      }
    }

    // Collinear Straight-Line Collapse:
    // When two connected ports align horizontally or vertically and all intermediate vertices lie
    // along that same axis without impaling any component body, collapse the jog into a 0-bend wire.
    if (srcPt && tgtPt && (newVertices.length >= 2 || (newVertices.length === 1 && Boolean(srcNormal || tgtNormal)))) {
      const alignedH = Math.abs(srcPt.y - tgtPt.y) <= 0.5 && newVertices.every((v) => Math.abs(v.y - srcPt.y) <= 1.5);
      const alignedV = Math.abs(srcPt.x - tgtPt.x) <= 0.5 && newVertices.every((v) => Math.abs(v.x - srcPt.x) <= 1.5);

      let canCollapse = false;
      if (newVertices.length >= 2) {
        canCollapse = alignedH || alignedV;
      } else if (newVertices.length === 1) {
        // For a 1-vertex L-bend, only collapse when the ports align along the axis of the attached leg.
        // If the moving port crosses the perpendicular leg's coordinate, the attached stub simply
        // crosses through 0 length and reverses direction without collapsing the L-bend.
        const v0 = newVertices[0]!;
        const attachedIsHorizontal = isSource ? Math.abs(srcPt.y - v0.y) <= 1.5 : Math.abs(tgtPt.y - v0.y) <= 1.5;
        canCollapse = (alignedH && attachedIsHorizontal) || (alignedV && !attachedIsHorizontal);
      }

      const collidesWithOtherObstacle = getOtherObstacles().some((r) => segmentIntersectsRect(srcPt, tgtPt, r, 4));
      if (
        canCollapse &&
        !collidesWithOtherObstacle &&
        !doesPolylineViolatePortOrBox(srcPt, tgtPt, [], srcNormal, tgtNormal, srcBox, tgtBox, {
          allowTangential: true,
          boxInset: 3,
        })
      ) {
        newVertices = [];
        modified = true;
      }
    }

    // Self-Impalement & Backward Port-Normal Violation Auto-Reroute:
    // When node/port geometry is available and the translated route exits strictly backward through a port
    // or crosses its own source/target component bounding box, compute a clean port-aware orthogonal route.
    if (
      srcPt &&
      tgtPt &&
      (srcNormal || tgtNormal || srcBox || tgtBox) &&
      doesPolylineViolatePortOrBox(srcPt, tgtPt, newVertices, srcNormal, tgtNormal, srcBox, tgtBox, {
        allowTangential: true,
        boxInset: 3,
      })
    ) {
      newVertices = computeOrthogonalRoute(srcPt, tgtPt, getOtherObstacles(), {
        sourceSide: srcNormal?.side,
        targetSide: tgtNormal?.side,
        sourceBox: srcBox ?? undefined,
        targetBox: tgtBox ?? undefined,
        stubLength: minStub,
      });
      modified = true;
    } else if (srcPt && tgtPt) {
      // Third-Party Obstacle Auto-Reroute:
      // If the translated wire impales an unrelated component that the node was dragged across,
      // re-route cleanly around the obstacle.
      const fullPolyline = [srcPt, ...newVertices, tgtPt];
      const otherObs = getOtherObstacles();
      let intersectsOther = false;
      for (let i = 0; i < fullPolyline.length - 1; i++) {
        if (otherObs.some((r) => segmentIntersectsRect(fullPolyline[i]!, fullPolyline[i + 1]!, r, 4))) {
          intersectsOther = true;
          break;
        }
      }
      if (intersectsOther) {
        newVertices = computeOrthogonalRoute(srcPt, tgtPt, otherObs, {
          sourceSide: srcNormal?.side,
          targetSide: tgtNormal?.side,
          sourceBox: srcBox ?? undefined,
          targetBox: tgtBox ?? undefined,
          stubLength: minStub,
        });
        modified = true;
      }
    }

    if (modified && typeof edge.setVertices === "function") {
      if (srcPt && tgtPt && newVertices.length >= 3) {
        const cleaned = simplifyCollinearPoints(
          pruneOrthogonalLoops([srcPt, ...newVertices, tgtPt], {
            obstacles: getOtherObstacles(),
            sourceBox: srcBox ?? undefined,
            targetBox: tgtBox ?? undefined,
            sourceNormal: srcNormal ?? undefined,
            targetNormal: tgtNormal ?? undefined,
          }),
          0.5,
        );
        newVertices = cleaned.length > 2 ? cleaned.slice(1, -1) : [];
      }
      edge.setVertices(newVertices, { ignoreSnap: true });
    }
  }
}
