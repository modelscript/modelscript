// SPDX-License-Identifier: AGPL-3.0-or-later

import { healOrthogonalVertices } from "@modelscript/diagram/port-router";
import type { DiagramEdge, DiagramNode, DiagramPort } from "@modelscript/diagram/protocol";
import { computeSolderDots, solderDotToDiagramNode, type EdgePath } from "@modelscript/diagram/solder-dots";
import { convertPoint } from "../svg.js";
import { LinePattern, Smooth, type ILine, type IPoint, type ModelicaClassInstance, type ModelicaComponentInstance } from "../types.js";
import { inferModelicaDomainColor, splitComponentRef } from "./ports-and-domains.js";
import type { DataConnectEquationLike } from "./shared.js";
import { buildMarker } from "./x6-styling.js";

function getPortItems(node: DiagramNode | undefined): DiagramPort[] | undefined {
  if (!node?.ports) return undefined;
  return Array.isArray(node.ports) ? node.ports : node.ports.items;
}

export function buildDiagramEdges(
  classInstance: ModelicaClassInstance,
  nodes: DiagramNode[],
  components: ModelicaComponentInstance[],
  connectEquations: DataConnectEquationLike[],
): DiagramEdge[] {
  const edges: DiagramEdge[] = [];

  // Precompute world port centers and declared port sets so vector-port subscripts (e.g. set1.u[1], gain.y[1]) bind to X6 ports
  const portWorldMap = new Map<string, { x: number; y: number }>();
  const nodePortIdsMap = new Map<string, Set<string>>();
  for (const node of nodes) {
    const nx = node.x ?? 0;
    const ny = node.y ?? 0;
    const nw = node.width ?? 0;
    const nh = node.height ?? 0;
    const angleDeg = node.angle ?? 0;
    const portItems = getPortItems(node);
    if (!portItems) continue;
    const idSet = new Set<string>();
    for (const p of portItems) {
      if (p?.id) idSet.add(p.id);
      if (!p.id || !p.args || typeof p.args.x !== "number" || typeof p.args.y !== "number") continue;
      let wx = nx + p.args.x;
      let wy = ny + p.args.y;
      if (angleDeg) {
        const cx = nw / 2;
        const cy = nh / 2;
        const rad = (angleDeg * Math.PI) / 180;
        const cos = Math.cos(rad);
        const sin = Math.sin(rad);
        const dx = p.args.x - cx;
        const dy = p.args.y - cy;
        wx = nx + cx + dx * cos - dy * sin;
        wy = ny + cy + dx * sin + dy * cos;
      }
      portWorldMap.set(`${node.id}.${p.id}`, { x: wx, y: wy });
    }
    nodePortIdsMap.set(node.id, idSet);
  }

  const resolvePortAnchor = (
    cellId: string,
    portRef: string,
    explicitPt: { x: number; y: number } | undefined,
  ): string | { name: string; args?: { dx?: number; dy?: number } } => {
    if (!explicitPt || !cellId || !portRef) return "center";
    const basePort = portRef.replace(/\[.*\]$/, "");
    const portPos = portWorldMap.get(`${cellId}.${portRef}`) ?? portWorldMap.get(`${cellId}.${basePort}`);
    if (!portPos) return "center";
    const dx = Math.round((explicitPt.x - portPos.x) * 100) / 100;
    const dy = Math.round((explicitPt.y - portPos.y) * 100) / 100;
    if ((Math.abs(dx) > 0.05 || Math.abs(dy) > 0.05) && Math.abs(dx) < 10 && Math.abs(dy) < 10) {
      return { name: "center", args: { dx, dy } };
    }
    return "center";
  };

  const resolveNodePortId = (cellId: string, rawPort: string): string => {
    if (!cellId || !rawPort) return rawPort;
    const idSet = nodePortIdsMap.get(cellId);
    if (!idSet || idSet.has(rawPort)) return rawPort;
    const brIdx = rawPort.indexOf("[");
    if (brIdx >= 0) {
      const basePort = rawPort.slice(0, brIdx).trim();
      if (idSet.has(basePort)) return basePort;
    }
    return rawPort;
  };

  // Build edges from connect equations
  const nodeIds = new Set(nodes.map((n) => n.id));
  const allCompNames = new Set(components.map((c) => c.name));

  for (const connectEquation of connectEquations) {
    let c1 = connectEquation.componentReference1?.parts?.map((c) => c.identifier?.text ?? c.text ?? "");
    let c2 = connectEquation.componentReference2?.parts?.map((c) => c.identifier?.text ?? c.text ?? "");
    if ((!c1 || c1.length === 0) && connectEquation.lhs) {
      c1 = typeof connectEquation.lhs === "string" ? splitComponentRef(connectEquation.lhs) : undefined;
    }
    if ((!c2 || c2.length === 0) && connectEquation.rhs) {
      c2 = typeof connectEquation.rhs === "string" ? splitComponentRef(connectEquation.rhs) : undefined;
    }
    if (!c1 || !c2 || c1.length === 0 || c2.length === 0) continue;
    const c1Head = c1[0]!;
    const c2Head = c2[0]!;
    const baseC1 = c1Head.indexOf("[") >= 0 ? c1Head.slice(0, c1Head.indexOf("[")).trim() : c1Head.trim();
    const baseC2 = c2Head.indexOf("[") >= 0 ? c2Head.slice(0, c2Head.indexOf("[")).trim() : c2Head.trim();
    const isC1Valid = nodeIds.has(baseC1) || allCompNames.has(baseC1) || c1.length === 1;
    const isC2Valid = nodeIds.has(baseC2) || allCompNames.has(baseC2) || c2.length === 1;
    if (!isC1Valid || !isC2Valid) continue;

    const line: ILine | null =
      typeof connectEquation.annotation === "function" ? (connectEquation.annotation("Line") as ILine | null) : null;
    let strokeColor = `rgb(${line?.color?.[0] ?? 0}, ${line?.color?.[1] ?? 0}, ${line?.color?.[2] ?? 255})`;
    if (!line?.color) {
      const srcName = c1 ? c1.join(".") : "";
      const tgtName = c2 ? c2.join(".") : "";
      const [r, g, b] = inferModelicaDomainColor(srcName, tgtName, classInstance);
      strokeColor = `rgb(${r}, ${g}, ${b})`;
    }
    const strokeWidth = (line?.thickness ?? 0.25) * 2;
    const stroke = line?.visible === false || line?.pattern === LinePattern.NONE ? "none" : strokeColor;

    let strokeDasharray: string | undefined;
    switch (line?.pattern) {
      case LinePattern.DASH:
        strokeDasharray = "4, 2";
        break;
      case LinePattern.DASH_DOT:
        strokeDasharray = "4, 2, 1, 2";
        break;
      case LinePattern.DASH_DOT_DOT:
        strokeDasharray = "4, 2, 1, 2, 1, 2";
        break;
      case LinePattern.DOT:
        strokeDasharray = "1, 2";
        break;
    }

    const sourceMarker = buildMarker(line?.arrow?.[0], strokeColor, strokeWidth);
    const targetMarker = buildMarker(line?.arrow?.[1], strokeColor, strokeWidth);

    const hasExplicitBends = Boolean(line?.points && line.points.length > 2);
    const explicitLinePoints =
      line?.points && line.points.length >= 2
        ? line.points.map((p: IPoint) => convertPoint(p)).map((p: [number, number]) => ({ x: p[0], y: p[1] }))
        : null;

    const isC1TopLevelNode = c1.length === 1 && nodeIds.has(baseC1);
    const isC2TopLevelNode = c2.length === 1 && nodeIds.has(baseC2);
    const srcCell = c1.length > 1 ? baseC1 : isC1TopLevelNode ? baseC1 : "";
    const rawSrcPort = c1.length > 1 ? (c1[1] ?? "") : isC1TopLevelNode ? "" : c1Head;
    const srcPort = resolveNodePortId(srcCell, rawSrcPort);
    const tgtCell = c2.length > 1 ? baseC2 : isC2TopLevelNode ? baseC2 : "";
    const rawTgtPort = c2.length > 1 ? (c2[1] ?? "") : isC2TopLevelNode ? "" : c2Head;
    const tgtPort = resolveNodePortId(tgtCell, rawTgtPort);

    edges.push({
      id: `${c1.join(".")}-${c2.join(".")}`,
      zIndex: 1,
      source: {
        cell: srcCell,
        port: srcPort,
        anchor: resolvePortAnchor(srcCell, rawSrcPort, explicitLinePoints?.[0]),
        connectionPoint: { name: "anchor" },
      },
      target: {
        cell: tgtCell,
        port: tgtPort,
        anchor: resolvePortAnchor(tgtCell, rawTgtPort, explicitLinePoints?.[explicitLinePoints.length - 1]),
        connectionPoint: { name: "anchor" },
      },
      vertices: line?.points
        ?.slice(1, -1)
        ?.map((p: IPoint) => convertPoint(p))
        .map((p: [number, number]) => ({ x: p[0], y: p[1] })),
      router: hasExplicitBends ? undefined : { name: "port-orthogonal-astar" },
      connector: line?.smooth === Smooth.BEZIER ? "smooth" : "normal",
      data: explicitLinePoints ? { points: explicitLinePoints } : undefined,
      attrs: {
        line: {
          stroke,
          strokeWidth,
          strokeDasharray,
          sourceMarker,
          targetMarker,
          "vector-effect": "non-scaling-stroke",
          "pointer-events": "stroke",
        },
      },
    });
  }

  return edges;
}

export function healEdgesAndAppendSolderDots(nodes: DiagramNode[], edges: DiagramEdge[]): void {
  const resolveWorldPortPoint = (node: DiagramNode, px: number, py: number): { x: number; y: number } => {
    const nx = node.x ?? 0;
    const ny = node.y ?? 0;
    const width = node.width ?? 0;
    const height = node.height ?? 0;
    const nodeWithFlip = node as DiagramNode & { flipX?: boolean; flipY?: boolean };
    const flipX = Boolean(node.data?.["flipX"] || nodeWithFlip.flipX);
    const flipY = Boolean(node.data?.["flipY"] || nodeWithFlip.flipY);
    const lx = flipX ? width - px : px;
    const ly = flipY ? height - py : py;

    const angleDeg = node.angle ?? 0;
    if (!angleDeg) {
      return { x: nx + lx, y: ny + ly };
    }
    const cx = width / 2;
    const cy = height / 2;
    const rad = (angleDeg * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const dx = lx - cx;
    const dy = ly - cy;
    return {
      x: nx + cx + dx * cos - dy * sin,
      y: ny + cy + dx * sin + dy * cos,
    };
  };

  const validEdgePaths: EdgePath[] = [];
  const knownPortPoints: { x: number; y: number }[] = [];
  for (const node of nodes) {
    const portItems = getPortItems(node);
    if (portItems) {
      for (const p of portItems) {
        if (p.args && typeof p.args.x === "number" && typeof p.args.y === "number") {
          knownPortPoints.push(resolveWorldPortPoint(node, p.args.x, p.args.y));
        }
      }
    }
  }
  const componentBoxes = nodes
    .filter((n) => !n.id.startsWith("solder_dot_") && !n.id.startsWith("wire_crossing_"))
    .map((n) => {
      const angle = n.angle ?? 0;
      const w = n.width ?? 0;
      const h = n.height ?? 0;
      if (!angle) {
        return { x: n.x ?? 0, y: n.y ?? 0, width: w, height: h };
      }
      const rad = (Math.abs(angle) * Math.PI) / 180;
      const cos = Math.abs(Math.cos(rad));
      const sin = Math.abs(Math.sin(rad));
      const rotW = w * cos + h * sin;
      const rotH = w * sin + h * cos;
      const cx = (n.x ?? 0) + w / 2;
      const cy = (n.y ?? 0) + h / 2;
      return { x: cx - rotW / 2, y: cy - rotH / 2, width: rotW, height: rotH };
    });

  const segmentImpalesAnyComponent = (a: { x: number; y: number }, b: { x: number; y: number }): boolean => {
    const minX = Math.min(a.x, b.x);
    const maxX = Math.max(a.x, b.x);
    const minY = Math.min(a.y, b.y);
    const maxY = Math.max(a.y, b.y);
    const shrink = 2;
    for (const box of componentBoxes) {
      if (box.width <= shrink * 2 || box.height <= shrink * 2) continue;
      const bx0 = box.x + shrink;
      const bx1 = box.x + box.width - shrink;
      const by0 = box.y + shrink;
      const by1 = box.y + box.height - shrink;
      if (maxX > bx0 && minX < bx1 && maxY > by0 && minY < by1) {
        return true;
      }
    }
    return false;
  };

  for (const edge of edges) {
    const srcEndpoint = "cell" in edge.source ? edge.source : null;
    const tgtEndpoint = "cell" in edge.target ? edge.target : null;
    const srcNode = srcEndpoint ? nodes.find((n) => n.id === srcEndpoint.cell) : undefined;
    const srcPortItems = getPortItems(srcNode);
    const srcPort = srcEndpoint ? srcPortItems?.find((p) => p.id === srcEndpoint.port) : undefined;
    const srcPt =
      srcNode && srcPort?.args && typeof srcPort.args.x === "number" && typeof srcPort.args.y === "number"
        ? resolveWorldPortPoint(srcNode, srcPort.args.x, srcPort.args.y)
        : null;

    const tgtNode = tgtEndpoint ? nodes.find((n) => n.id === tgtEndpoint.cell) : undefined;
    const tgtPortItems = getPortItems(tgtNode);
    const tgtPort = tgtEndpoint ? tgtPortItems?.find((p) => p.id === tgtEndpoint.port) : undefined;
    const tgtPt =
      tgtNode && tgtPort?.args && typeof tgtPort.args.x === "number" && typeof tgtPort.args.y === "number"
        ? resolveWorldPortPoint(tgtNode, tgtPort.args.x, tgtPort.args.y)
        : null;

    const edgeData = edge.data as { points?: { x: number; y: number }[] | undefined } | undefined;
    const explicitPts = edgeData?.points;
    const p0 = explicitPts && explicitPts.length >= 2 ? explicitPts[0]! : null;
    const pN = explicitPts && explicitPts.length >= 2 ? explicitPts[explicitPts.length - 1]! : null;
    const healSrc = srcPt ?? p0;
    const healTgt = tgtPt ?? pN;

    // If an explicit 2-point Line(points={{x1,y1},{x2,y2}}) is a clean, non-degenerate, axis-aligned wire
    // matching its ports and not impaling any component interior, lock it as author-committed geometry
    // (router: undefined) so adding other connections or components never dynamically reroutes it.
    if (
      explicitPts &&
      explicitPts.length === 2 &&
      p0 &&
      pN &&
      healSrc &&
      healTgt &&
      Math.hypot(p0.x - pN.x, p0.y - pN.y) > 1 &&
      (!srcPt || Math.hypot(srcPt.x - p0.x, srcPt.y - p0.y) <= 8) &&
      (!tgtPt || Math.hypot(tgtPt.x - pN.x, tgtPt.y - pN.y) <= 8) &&
      (Math.abs(healSrc.x - healTgt.x) <= 2 || Math.abs(healSrc.y - healTgt.y) <= 2) &&
      !segmentImpalesAnyComponent(healSrc, healTgt)
    ) {
      delete edge.router;
    }

    if (healSrc && healTgt && edge.vertices && edge.vertices.length > 0 && edge.connector !== "smooth") {
      edge.vertices = healOrthogonalVertices(healSrc, healTgt, edge.vertices);
    }

    const intermediate = edge.vertices ?? [];
    let pathPoints: { x: number; y: number }[] | null = null;
    if (healSrc && healTgt) {
      pathPoints = [healSrc, ...intermediate, healTgt];
    } else if (explicitPts) {
      pathPoints = explicitPts;
    }

    if (pathPoints && pathPoints.length >= 2) {
      const sourceKey =
        srcEndpoint?.cell && srcEndpoint?.port
          ? `${srcEndpoint.cell}.${srcEndpoint.port}`
          : srcEndpoint?.cell
            ? String(srcEndpoint.cell)
            : undefined;
      const targetKey =
        tgtEndpoint?.cell && tgtEndpoint?.port
          ? `${tgtEndpoint.cell}.${tgtEndpoint.port}`
          : tgtEndpoint?.cell
            ? String(tgtEndpoint.cell)
            : undefined;
      validEdgePaths.push({
        id: edge.id,
        points: pathPoints,
        color: (edge.attrs?.line?.stroke as string) || "#1890ff",
        sourceKey,
        targetKey,
      });
    }
  }
  if (validEdgePaths.length > 0) {
    const precomputedDots = computeSolderDots(validEdgePaths, {
      cellSize: 40,
      tolerance: 3.0,
      portPoints: knownPortPoints,
      componentBoxes,
    });
    for (const dot of precomputedDots) {
      nodes.push(solderDotToDiagramNode(dot, 1.8));
    }
  }
}
