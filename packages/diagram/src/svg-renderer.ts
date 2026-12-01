// SPDX-License-Identifier: AGPL-3.0-or-later

import { adaptColorForDarkMode, isLightPaperColor } from "./color-inversion.js";
import {
  computeFilletedOrthogonalPath,
  computeJumpoverPath,
  computeOrthogonalRoute,
  computeSmoothBezierPath,
  healOrthogonalVertices,
  type JumpoverOptions,
  type JumpoverSegment,
  type PointLike,
} from "./port-router.js";
import type {
  ComponentPropertyData,
  DiagramData,
  DiagramEdge,
  DiagramEdgeEndpoint,
  DiagramEdgeLabel,
  DiagramEdgeMarker,
  DiagramNode,
  DiagramNodeData,
  SvgExportOptions,
  X6Markup,
} from "./protocol.js";
import { escapeXml } from "./utils/xml.js";

type LooseEdgeEndpoint =
  | string
  | {
      cell?: string | undefined;
      port?: string | undefined;
      x?: number | undefined;
      y?: number | undefined;
    };

export type RawGraphCellEndpoint =
  | string
  | {
      cell?: string | undefined;
      port?: string | undefined;
      anchor?: string | { name: string; args?: { dx?: number; dy?: number } } | undefined;
      connectionPoint?: { name: string } | undefined;
      x?: number | undefined;
      y?: number | undefined;
    };

export interface RawGraphCell {
  id: string;
  shape?: string | undefined;
  source?: RawGraphCellEndpoint | undefined;
  target?: RawGraphCellEndpoint | undefined;
  vertices?: { x: number; y: number }[] | undefined;
  connector?: string | undefined;
  router?: string | { name: string; args?: Record<string, unknown> | undefined } | undefined;
  zIndex?: number | undefined;
  label?: string | undefined;
  labels?: DiagramEdgeLabel[] | undefined;
  x?: number | undefined;
  y?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  angle?: number | undefined;
  opacity?: number | undefined;
  markup?: X6Markup | undefined;
  ports?: DiagramNode["ports"] | undefined;
  attrs?:
    | {
        line?:
          | {
              stroke?: string | undefined;
              strokeWidth?: number | undefined;
              strokeDasharray?: string | undefined;
              targetMarker?: DiagramEdgeMarker | undefined;
              sourceMarker?: DiagramEdgeMarker | undefined;
              [key: string]: unknown;
            }
          | undefined;
        body?:
          | {
              fill?: string | undefined;
              stroke?: string | undefined;
              strokeWidth?: number | undefined;
              rx?: number | undefined;
              ry?: number | undefined;
              [key: string]: unknown;
            }
          | undefined;
        label?:
          | {
              text?: string | undefined;
              fill?: string | undefined;
              fontSize?: number | undefined;
              [key: string]: unknown;
            }
          | undefined;
        [key: string]: Record<string, unknown> | undefined;
      }
    | undefined;
  data?: DiagramNodeData | undefined;
  properties?: ComponentPropertyData | undefined;
}

function stripGuillemets(s: string): string {
  let start = 0;
  while (start < s.length && (s[start] === "«" || s[start] === "<")) start++;
  let end = s.length;
  while (end > start && (s[end - 1] === "»" || s[end - 1] === ">")) end--;
  return s.slice(start, end);
}

function isDarkSurfaceColor(color: string): boolean {
  const c = color.trim().toLowerCase();
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(c);
  if (!hexMatch) return false;
  let hex = hexMatch[1]!;
  if (hex.length === 3) hex = hex[0]! + hex[0]! + hex[1]! + hex[1]! + hex[2]! + hex[2]!;
  const r = parseInt(hex.slice(0, 2), 16) / 255;
  const g = parseInt(hex.slice(2, 4), 16) / 255;
  const b = parseInt(hex.slice(4, 6), 16) / 255;
  const lum = 0.2126 * r + 0.7152 * g + 0.0722 * b;
  return lum < 0.16;
}

function isFinitePointEndpoint(ep: unknown): ep is { x: number; y: number } {
  return (
    typeof ep === "object" &&
    ep !== null &&
    typeof (ep as { x?: unknown }).x === "number" &&
    Number.isFinite((ep as { x: number }).x) &&
    typeof (ep as { y?: unknown }).y === "number" &&
    Number.isFinite((ep as { y: number }).y)
  );
}

/**
 * Normalizes a raw X6/domain edge endpoint to a canonical DiagramEdgeEndpoint,
 * preserving `{ x, y }` point coordinates when no non-empty `cell` id is present.
 */
function toDiagramEdgeEndpoint(ep: RawGraphCellEndpoint | undefined): DiagramEdgeEndpoint {
  if (typeof ep === "string") {
    return {
      cell: ep,
      port: "",
      anchor: "center",
      connectionPoint: { name: "boundary" },
    };
  }
  if (typeof ep === "object" && ep !== null) {
    if (typeof ep.cell === "string" && ep.cell.length > 0) {
      return {
        cell: ep.cell,
        port: ep.port ?? "",
        anchor: ep.anchor ?? "center",
        connectionPoint: ep.connectionPoint ?? { name: "boundary" },
      };
    }
    if (typeof ep.x === "number" && typeof ep.y === "number") {
      return { x: ep.x, y: ep.y };
    }
  }
  return {
    cell: "",
    port: "",
    anchor: "center",
    connectionPoint: { name: "boundary" },
  };
}

function resolvePortWorldPoint(node: DiagramNode, px: number, py: number, nw: number, nh: number): PointLike {
  const nx = node.x ?? 0;
  const ny = node.y ?? 0;
  const angleDeg = node.angle ?? 0;
  if (!angleDeg) {
    return { x: nx + px, y: ny + py };
  }
  const cx = nw / 2;
  const cy = nh / 2;
  const rad = (angleDeg * Math.PI) / 180;
  const cos = Math.cos(rad);
  const sin = Math.sin(rad);
  const dx = px - cx;
  const dy = py - cy;
  return {
    x: nx + cx + dx * cos - dy * sin,
    y: ny + cy + dx * sin + dy * cos,
  };
}

function resolveEdgeEndpointPoint(endpoint: LooseEdgeEndpoint | undefined, node: DiagramNode | undefined): PointLike {
  if (node) {
    const w = node.width ?? 120;
    const h = node.height ?? 60;
    if (typeof endpoint === "object" && endpoint !== null && endpoint.port && node.ports?.items) {
      const pt = node.ports.items.find((p) => p.id === endpoint.port);
      if (pt?.args) {
        return resolvePortWorldPoint(node, pt.args.x ?? w / 2, pt.args.y ?? h / 2, w, h);
      }
    }
    return { x: (node.x ?? 0) + w / 2, y: (node.y ?? 0) + h / 2 };
  }
  if (isFinitePointEndpoint(endpoint)) {
    return { x: endpoint.x, y: endpoint.y };
  }
  return { x: 0, y: 0 };
}

/**
 * Headless SVG Serializer for ModelScript Polyglot Diagrams.
 * Renders DiagramData into a standalone, pure SVG XML string with zero DOM dependencies.
 */
export function renderPolyglotDiagramToSvg(diagram: DiagramData, options: SvgExportOptions = {}): string {
  const isBlueprint = options.theme === "blueprint";
  const isDark = options.theme !== "light" && !isBlueprint;
  const padding = options.padding ?? 40;
  const rawIdPrefix = options.idPrefix ? options.idPrefix.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32) : "";
  const scopedId = (base: string) => (rawIdPrefix ? `${base}-${rawIdPrefix}` : base);
  const bgColor = options.background ?? (isBlueprint ? "#1e3a8a" : isDark ? "#0f172a" : "#ffffff");
  const textColor = isBlueprint ? "#ffffff" : isDark ? "#f8fafc" : "#0f172a";
  const mutedTextColor = isBlueprint ? "#bfdbfe" : isDark ? "#94a3b8" : "#64748b";
  const borderColor = isBlueprint ? "#93c5fd" : isDark ? "#334155" : "#cbd5e1";
  const defaultNodeFill = isBlueprint ? "#172554" : isDark ? "#1e293b" : "#f1f5f9";
  const defaultEdgeStroke = isBlueprint ? "#93c5fd" : isDark ? "#38bdf8" : "#0284c7";

  // 1. Calculate bounding box enclosing all nodes and edges
  // If multiple nodes are stacked at (0, 0), assign size-aware non-overlapping grid coordinates
  const unplacedNodes = diagram.nodes.filter((n) => (n.x ?? 0) === 0 && (n.y ?? 0) === 0);
  const resolvedCoords = new Map<string, { x: number; y: number }>();
  if (unplacedNodes.length > 1) {
    const cols = Math.max(1, Math.ceil(Math.sqrt(unplacedNodes.length)));
    const rows = Math.ceil(unplacedNodes.length / cols);
    const colWidths = new Array<number>(cols).fill(120);
    const rowHeights = new Array<number>(rows).fill(60);
    unplacedNodes.forEach((n, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      colWidths[col] = Math.max(colWidths[col]!, n.width ?? 120);
      rowHeights[row] = Math.max(rowHeights[row]!, n.height ?? 60);
    });
    const gapX = 56;
    const gapY = 56;
    const colX: number[] = [];
    let curX = 80;
    for (let c = 0; c < cols; c++) {
      colX.push(curX);
      curX += colWidths[c]! + gapX;
    }
    const rowY: number[] = [];
    let curY = 80;
    for (let r = 0; r < rows; r++) {
      rowY.push(curY);
      curY += rowHeights[r]! + gapY;
    }
    unplacedNodes.forEach((n, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      resolvedCoords.set(n.id, { x: colX[col]!, y: rowY[row]! });
    });
  }

  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const nodeMap = new Map<string, DiagramNode>();

  for (const node of diagram.nodes) {
    const override = resolvedCoords.get(node.id);
    const effectiveNode = override ? { ...node, x: override.x, y: override.y } : node;
    nodeMap.set(node.id, effectiveNode);
    const nx = effectiveNode.x ?? 0;
    const ny = effectiveNode.y ?? 0;
    const nw = effectiveNode.width ?? 120;
    const nh = effectiveNode.height ?? 60;

    minX = Math.min(minX, nx);
    minY = Math.min(minY, ny);
    maxX = Math.max(maxX, nx + nw);
    maxY = Math.max(maxY, ny + nh);
  }

  // Include edges (point endpoints and vertices) in bounds
  for (const edge of diagram.edges) {
    for (const ep of [edge.source as LooseEdgeEndpoint | undefined, edge.target as LooseEdgeEndpoint | undefined]) {
      const epCellId = typeof ep === "string" ? ep : ep?.cell;
      if ((!epCellId || !nodeMap.has(epCellId)) && isFinitePointEndpoint(ep)) {
        minX = Math.min(minX, ep.x);
        minY = Math.min(minY, ep.y);
        maxX = Math.max(maxX, ep.x);
        maxY = Math.max(maxY, ep.y);
      }
    }
    if (edge.vertices) {
      for (const v of edge.vertices) {
        if (Number.isFinite(v.x) && Number.isFinite(v.y)) {
          minX = Math.min(minX, v.x);
          minY = Math.min(minY, v.y);
          maxX = Math.max(maxX, v.x);
          maxY = Math.max(maxY, v.y);
        }
      }
    }
  }

  if (!isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 800;
    maxY = 600;
  }

  const viewBoxX = Math.floor(minX - padding);
  const viewBoxY = Math.floor(minY - padding);
  const viewBoxW = Math.ceil(maxX - minX + padding * 2);
  const viewBoxH = Math.ceil(maxY - minY + padding * 2);

  // 2. Prepare SVG Defs (Markers, Filters, Procedural 3D Gradients)
  const defs: string[] = [];
  defs.push(`
    <style>
      text { font-family: 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; }
      .node-title { font-size: 13px; font-weight: 600; }
      .node-stereotype { font-size: 10px; font-weight: 500; text-transform: uppercase; letter-spacing: 0.05em; }
      .compartment-header { font-size: 10px; font-weight: 600; font-style: italic; }
      .compartment-row { font-size: 11px; }
      .edge-label { font-size: 11px; font-weight: 500; }
    </style>
    <filter id="${scopedId("shadow")}" x="-5%" y="-5%" width="115%" height="115%">
      <feDropShadow dx="0" dy="2" stdDeviation="3" flood-color="#000000" flood-opacity="${isDark ? "0.4" : "0.1"}"/>
    </filter>
    <!-- Procedural 3D Shaders (Modelica / Physical parities) -->
    <linearGradient id="${scopedId("grad-cylinder-horizontal")}" x1="0%" y1="0%" x2="0%" y2="100%">
      <stop offset="0%" stop-color="#0f172a" stop-opacity="0.8"/>
      <stop offset="25%" stop-color="#ffffff" stop-opacity="0.45"/>
      <stop offset="55%" stop-color="${defaultEdgeStroke}" stop-opacity="0.9"/>
      <stop offset="85%" stop-color="#0284c7" stop-opacity="1.0"/>
      <stop offset="100%" stop-color="#0f172a" stop-opacity="0.95"/>
    </linearGradient>
    <linearGradient id="${scopedId("grad-cylinder-vertical")}" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#0f172a" stop-opacity="0.8"/>
      <stop offset="25%" stop-color="#ffffff" stop-opacity="0.45"/>
      <stop offset="55%" stop-color="${defaultEdgeStroke}" stop-opacity="0.9"/>
      <stop offset="85%" stop-color="#0284c7" stop-opacity="1.0"/>
      <stop offset="100%" stop-color="#0f172a" stop-opacity="0.95"/>
    </linearGradient>
    <radialGradient id="${scopedId("grad-sphere")}" cx="35%" cy="35%" r="65%">
      <stop offset="0%" stop-color="#ffffff" stop-opacity="0.85"/>
      <stop offset="40%" stop-color="${defaultEdgeStroke}" stop-opacity="0.9"/>
      <stop offset="80%" stop-color="#0284c7" stop-opacity="1.0"/>
      <stop offset="100%" stop-color="#0f172a" stop-opacity="0.95"/>
    </radialGradient>
    <!-- Arrowhead Markers -->
    <marker id="${scopedId("marker-classic")}" viewBox="0 0 10 10" refX="10" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
      <path d="M 0 1 L 10 5 L 0 9 z" fill="${defaultEdgeStroke}"/>
    </marker>
    <marker id="${scopedId("marker-hollow-triangle")}" viewBox="0 0 12 12" refX="12" refY="6" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
      <polygon points="1,1 11,6 1,11" fill="${isDark ? "#1e293b" : "#ffffff"}" stroke="${defaultEdgeStroke}" stroke-width="1.5"/>
    </marker>
    <marker id="${scopedId("marker-diamond")}" viewBox="0 0 12 12" refX="12" refY="6" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
      <polygon points="1,6 6,1 11,6 6,11" fill="${defaultEdgeStroke}"/>
    </marker>
    <marker id="${scopedId("marker-hollow-diamond")}" viewBox="0 0 12 12" refX="12" refY="6" markerWidth="8" markerHeight="8" orient="auto-start-reverse">
      <polygon points="1,6 6,1 11,6 6,11" fill="${isDark ? "#1e293b" : "#ffffff"}" stroke="${defaultEdgeStroke}" stroke-width="1.5"/>
    </marker>
  `);

  const bodyParts: string[] = [];

  // 3. Background rectangle
  bodyParts.push(`<rect x="${viewBoxX}" y="${viewBoxY}" width="${viewBoxW}" height="${viewBoxH}" fill="${bgColor}"/>`);

  // Render coordinate system bounds and axes if configured
  if (diagram.coordinateSystem) {
    const cs = diagram.coordinateSystem;
    if (cs.boundsStyle?.visible === true) {
      const boundsStroke = cs.boundsStyle.stroke ?? "#999";
      const boundsDash = cs.boundsStyle.strokeDasharray ? ` stroke-dasharray="${cs.boundsStyle.strokeDasharray}"` : "";
      const boundsWidth = cs.boundsStyle.strokeWidth ?? 1;
      const boundsFill = cs.boundsStyle.fill ?? "none";
      bodyParts.push(
        `<rect id="__diagram_bounds__" x="${cs.x}" y="${cs.y}" width="${cs.width}" height="${cs.height}" fill="${boundsFill}" stroke="${boundsStroke}" stroke-width="${boundsWidth}"${boundsDash} vector-effect="non-scaling-stroke"/>`,
      );
      if (cs.boundsStyle.headerText) {
        const text = escapeXml(cs.boundsStyle.headerText);
        const badgeW = Math.min(cs.width, Math.max(80, text.length * 7 + 16));
        bodyParts.push(
          `<rect x="${cs.x}" y="${cs.y}" width="${badgeW}" height="20" fill="${isDark ? "#1e293b" : "#f1f5f9"}" stroke="${boundsStroke}" stroke-width="1"/>`,
          `<text x="${cs.x + 8}" y="${cs.y + 14}" fill="${isDark ? "#94a3b8" : "#475569"}" font-size="10.5" font-family="Inter, system-ui, sans-serif" font-weight="600">${text}</text>`,
        );
      }
    }

    if (cs.axesStyle?.visible === true) {
      const axisStroke = cs.axesStyle.stroke ?? "#999";
      const axisWidth = cs.axesStyle.strokeWidth ?? 1;
      const axisDash = cs.axesStyle.strokeDasharray ? ` stroke-dasharray="${cs.axesStyle.strokeDasharray}"` : "";
      const boundsOnly = cs.axesStyle.boundsOnly === true;
      const ox = cs.axesStyle.origin?.[0] ?? 0;
      const oy = cs.axesStyle.origin?.[1] ?? 0;

      const minX = boundsOnly ? cs.x : viewBoxX;
      const maxX = boundsOnly ? cs.x + cs.width : viewBoxX + viewBoxW;
      const minY = boundsOnly ? cs.y : viewBoxY;
      const maxY = boundsOnly ? cs.y + cs.height : viewBoxY + viewBoxH;

      bodyParts.push(
        `<g id="__diagram_axes__">`,
        `<line x1="${minX}" y1="${oy}" x2="${maxX}" y2="${oy}" stroke="${axisStroke}" stroke-width="${axisWidth}"${axisDash} vector-effect="non-scaling-stroke"/>`,
        `<line x1="${ox}" y1="${minY}" x2="${ox}" y2="${maxY}" stroke="${axisStroke}" stroke-width="${axisWidth}"${axisDash} vector-effect="non-scaling-stroke"/>`,
      );

      if (cs.axesStyle.xLabel) {
        bodyParts.push(
          `<text x="${maxX - 4}" y="${oy - 6}" text-anchor="end" fill="${axisStroke}" font-size="10" font-family="Inter, system-ui, sans-serif">${escapeXml(cs.axesStyle.xLabel)}</text>`,
        );
      }
      if (cs.axesStyle.yLabel) {
        bodyParts.push(
          `<text x="${ox + 6}" y="${minY + 12}" text-anchor="start" fill="${axisStroke}" font-size="10" font-family="Inter, system-ui, sans-serif">${escapeXml(cs.axesStyle.yLabel)}</text>`,
        );
      }
      bodyParts.push(`</g>`);
    }
  }

  // 4. Collect edge segments for jumpover obstacle detection
  const edgeSegments: JumpoverSegment[] = [];
  const edgePaths: {
    edge: DiagramEdge;
    points: PointLike[];
    stroke: string;
    strokeWidth: number;
    dash?: string | undefined;
    markerEnd?: string | undefined;
    markerStart?: string | undefined;
  }[] = [];

  for (const edge of diagram.edges) {
    const srcEndpoint = edge.source as LooseEdgeEndpoint | undefined;
    const tgtEndpoint = edge.target as LooseEdgeEndpoint | undefined;
    const srcId = typeof srcEndpoint === "string" ? srcEndpoint : srcEndpoint?.cell;
    const tgtId = typeof tgtEndpoint === "string" ? tgtEndpoint : tgtEndpoint?.cell;

    const srcNode = srcId ? nodeMap.get(srcId) : undefined;
    const tgtNode = tgtId ? nodeMap.get(tgtId) : undefined;

    const pSrc = resolveEdgeEndpointPoint(srcEndpoint, srcNode);
    const pTgt = resolveEdgeEndpointPoint(tgtEndpoint, tgtNode);

    const isSmoothEdge =
      edge.connector === "smooth" ||
      edge.connector === "bezier" ||
      edge.style?.connector === "smooth" ||
      edge.style?.connector === "bezier" ||
      edge.router === "bezier" ||
      edge.style?.router === "bezier";

    const points: PointLike[] = [pSrc];
    if (edge.vertices && edge.vertices.length > 0) {
      const healed = isSmoothEdge ? edge.vertices : healOrthogonalVertices(pSrc, pTgt, edge.vertices);
      for (const v of healed) {
        points.push({ x: v.x, y: v.y });
      }
      points.push(pTgt);
    } else {
      const routerName = typeof edge.router === "string" ? edge.router : edge.router?.name;
      if (
        !isSmoothEdge &&
        (routerName === "port-orthogonal-astar" ||
          routerName === "manhattan" ||
          routerName === "orthogonal" ||
          routerName === undefined)
      ) {
        const obstacles = diagram.nodes
          .filter(
            (n) =>
              n.id !== srcId &&
              n.id !== tgtId &&
              !n.id.startsWith("solder_dot_") &&
              !n.id.startsWith("wire_crossing_") &&
              !n.id.startsWith("__") &&
              !n.id.startsWith("comp_") &&
              !n.data?.["compartmentId"] &&
              !n.data?.["isContainer"],
          )
          .map((n) => ({ x: n.x ?? 0, y: n.y ?? 0, width: n.width ?? 120, height: n.height ?? 60 }));
        const sourceBox = srcNode
          ? { x: srcNode.x ?? 0, y: srcNode.y ?? 0, width: srcNode.width ?? 120, height: srcNode.height ?? 60 }
          : undefined;
        const targetBox = tgtNode
          ? { x: tgtNode.x ?? 0, y: tgtNode.y ?? 0, width: tgtNode.width ?? 120, height: tgtNode.height ?? 60 }
          : undefined;
        const waypoints = computeOrthogonalRoute(pSrc, pTgt, obstacles, { sourceBox, targetBox });
        points.push(...waypoints);
      }
      points.push(pTgt);
    }

    const connectorObj =
      typeof edge.connector === "object" && edge.connector !== null
        ? (edge.connector as { name?: string; args?: JumpoverOptions })
        : undefined;
    const connectorName =
      typeof edge.connector === "string"
        ? edge.connector
        : (connectorObj?.name ?? (edge.style?.connector as string | undefined));
    const isEdgeJumpover = connectorName === "jumpover";

    // Register segments
    for (let i = 0; i < points.length - 1; i++) {
      edgeSegments.push({
        p1: points[i]!,
        p2: points[i + 1]!,
        edgeId: edge.id,
        hasJumpover: isEdgeJumpover,
      });
    }

    const stroke = (edge.attrs?.line?.stroke as string) || defaultEdgeStroke;
    const strokeWidth = (edge.attrs?.line?.strokeWidth as number) || 1.5;
    const dash = (edge.attrs?.line?.strokeDasharray as string) || undefined;

    let markerEnd: string | undefined;
    let markerStart: string | undefined;
    const targetMarker = edge.attrs?.line?.targetMarker;
    if (targetMarker) {
      const name = typeof targetMarker === "string" ? targetMarker : targetMarker.name;
      if (name === "classic" || name === "block") markerEnd = `url(#${scopedId("marker-classic")})`;
      else if (name === "hollow-triangle") markerEnd = `url(#${scopedId("marker-hollow-triangle")})`;
      else if (name === "diamond") markerEnd = `url(#${scopedId("marker-diamond")})`;
      else if (name === "hollow-diamond") markerEnd = `url(#${scopedId("marker-hollow-diamond")})`;
    }
    const sourceMarker = edge.attrs?.line?.sourceMarker;
    if (sourceMarker) {
      const name = typeof sourceMarker === "string" ? sourceMarker : sourceMarker.name;
      if (name === "diamond") markerStart = `url(#${scopedId("marker-diamond")})`;
      else if (name === "hollow-diamond") markerStart = `url(#${scopedId("marker-hollow-diamond")})`;
    }

    edgePaths.push({ edge, points, stroke, strokeWidth, dash, markerEnd, markerStart });
  }

  // Collect solder dot positions to suppress wire jumpover arcs over connected junctions
  const solderDots: PointLike[] = [];
  for (const node of diagram.nodes) {
    if (typeof node.id === "string" && node.id.startsWith("solder_dot_")) {
      const nx = node.x ?? 0;
      const ny = node.y ?? 0;
      const nw = node.width ?? 6;
      const nh = node.height ?? 6;
      solderDots.push({ x: nx + nw / 2, y: ny + nh / 2 });
    }
  }

  // 5. Render Edges (with jumpover crossing, rounded orthogonal fillets, and smooth Bezier support)
  bodyParts.push(`<g id="edges">`);
  for (const ep of edgePaths) {
    const connectorObj =
      typeof ep.edge.connector === "object" && ep.edge.connector !== null
        ? (ep.edge.connector as { name?: string; args?: JumpoverOptions })
        : undefined;
    const connectorName =
      typeof ep.edge.connector === "string"
        ? ep.edge.connector
        : (connectorObj?.name ?? (ep.edge.style?.connector as string | undefined));
    const isJumpover = connectorName === "jumpover";
    const isSmooth =
      connectorName === "smooth" ||
      connectorName === "bezier" ||
      ep.edge.router === "bezier" ||
      ep.edge.style?.router === "bezier";
    const isRounded = connectorName === "rounded" || connectorName === "fillet";

    let d = "";
    if (isJumpover) {
      // Find obstacles from other edges
      const obstacles = edgeSegments.filter((s) => s.edgeId !== ep.edge.id);
      const jArgs = connectorObj?.args;
      d = computeJumpoverPath(ep.points, obstacles, {
        radius: jArgs?.radius ?? 5,
        axis: jArgs?.axis ?? "both",
        horizontalHop: jArgs?.horizontalHop ?? "up",
        verticalHop: jArgs?.verticalHop ?? "right",
        edgeId: ep.edge.id,
        solderDots,
      });
    } else if (isSmooth) {
      d = computeSmoothBezierPath(ep.points);
    } else if (isRounded && ep.points.length >= 3) {
      const radius = connectorObj?.args?.radius ?? 8;
      d = computeFilletedOrthogonalPath(ep.points, radius);
    } else {
      d = `M ${ep.points[0]!.x} ${ep.points[0]!.y}`;
      for (let i = 1; i < ep.points.length; i++) {
        d += ` L ${ep.points[i]!.x} ${ep.points[i]!.y}`;
      }
    }

    let edgeSvg = `<path d="${d}" stroke="${ep.stroke}" stroke-width="${ep.strokeWidth}" fill="none" stroke-linejoin="round" stroke-linecap="round"`;
    if (ep.dash) edgeSvg += ` stroke-dasharray="${ep.dash}"`;
    if (ep.markerEnd) edgeSvg += ` marker-end="${ep.markerEnd}"`;
    if (ep.markerStart) edgeSvg += ` marker-start="${ep.markerStart}"`;
    edgeSvg += `/>`;
    bodyParts.push(edgeSvg);

    // Edge label if present
    if (ep.edge.labels && ep.edge.labels.length > 0) {
      const midIdx = Math.floor(ep.points.length / 2);
      const lp = ep.points[midIdx]!;
      const labelText = ep.edge.labels[0]?.attrs?.text?.text || "";
      if (labelText) {
        const textStr = escapeXml(String(labelText));
        const badgeW = textStr.length * 6.5 + 16;
        const badgeH = 18;
        bodyParts.push(
          `<rect x="${lp.x - badgeW / 2}" y="${lp.y - 15}" width="${badgeW}" height="${badgeH}" rx="4" fill="${isDark ? "#1e293b" : "#ffffff"}" stroke="${borderColor}" stroke-width="1"/>`,
          `<text x="${lp.x}" y="${lp.y - 3}" text-anchor="middle" fill="${textColor}" class="edge-label">${textStr}</text>`,
        );
      }
    }
  }
  bodyParts.push(`</g>`);

  // 6. Render Nodes
  bodyParts.push(`<g id="nodes">`);
  for (const rawNode of diagram.nodes) {
    const node = nodeMap.get(rawNode.id) ?? rawNode;
    const nx = node.x ?? 0;
    const ny = node.y ?? 0;
    const nw = node.width ?? 120;
    const nh = node.height ?? 60;

    const markupChildren: X6Markup[] = Array.isArray(node.markup)
      ? node.markup
      : Array.isArray(node.markup?.children)
        ? node.markup.children
        : [];
    const markupRect = markupChildren.find((c) => c.tagName === "rect");

    let fill = (node.attrs?.body?.fill as string) || (markupRect?.attrs?.["fill"] as string) || defaultNodeFill;
    if (isDark && fill !== "none" && fill !== "transparent" && !fill.startsWith("url(") && isLightPaperColor(fill)) {
      fill = adaptColorForDarkMode(fill, { isDark: true, targetBg: bgColor }, "fill");
    } else if (
      !isDark &&
      !isBlueprint &&
      fill !== "none" &&
      fill !== "transparent" &&
      !fill.startsWith("url(") &&
      !node.id.startsWith("solder_dot_") &&
      node.shape !== "circle" &&
      isDarkSurfaceColor(fill)
    ) {
      fill = "#f1f5f9";
    }

    if (node.id.startsWith("solder_dot_") || node.shape === "circle") {
      const r = nw / 2;
      bodyParts.push(
        `<circle id="${escapeXml(node.id)}" cx="${nx + r}" cy="${ny + r}" r="${r}" fill="${escapeXml(fill)}" stroke="none"/>`,
      );
      continue;
    }
    const fillPattern = (node.attrs?.body?.fillPattern as string) || (node.data?.fillPattern as string);
    if (fillPattern === "HorizontalCylinder") {
      fill = `url(#${scopedId("grad-cylinder-horizontal")})`;
    } else if (fillPattern === "VerticalCylinder") {
      fill = `url(#${scopedId("grad-cylinder-vertical")})`;
    } else if (fillPattern === "Sphere") {
      fill = `url(#${scopedId("grad-sphere")})`;
    }

    const stroke = (node.attrs?.body?.stroke as string) || (markupRect?.attrs?.["stroke"] as string) || borderColor;
    const strokeWidth =
      (node.attrs?.body?.strokeWidth as number) || (markupRect?.attrs?.["stroke-width"] as number) || 1.5;
    const rx = (node.attrs?.body?.rx as number) || (markupRect?.attrs?.["rx"] as number) || 6;
    const ry = (node.attrs?.body?.ry as number) || (markupRect?.attrs?.["ry"] as number) || 6;
    const labelText =
      (node.attrs?.label?.text as string) ||
      (node.properties?.name as string) ||
      (node.properties?.description as string) ||
      node.id;
    const headerText = node.attrs?.header?.text as string | undefined;
    const stereotype =
      (headerText ? stripGuillemets(headerText) : "") ||
      (node.data?.ruleName as string) ||
      (node.properties?.className as string);
    const multiplicity = (node.data?.multiplicity as number) || 1;
    const rawIconUrl =
      (node.attrs?.icon?.href as string) ||
      (node.attrs?.icon?.["xlink:href"] as string) ||
      (node.data?.icon as string) ||
      (node.properties?.icon as string);
    const iconUrl = typeof rawIconUrl === "string" && rawIconUrl.trim().length > 0 ? rawIconUrl.trim() : undefined;

    const angle = typeof node.angle === "number" && Number.isFinite(node.angle) ? node.angle : 0;
    const rotAttr = angle !== 0 ? ` rotate(${angle}, ${nw / 2}, ${nh / 2})` : "";
    const safeFill = escapeXml(fill);
    const safeStroke = escapeXml(stroke);

    bodyParts.push(
      `<g id="${escapeXml(node.id)}" transform="translate(${nx}, ${ny})${rotAttr}" filter="url(#${scopedId("shadow")})">`,
    );

    // 2.5D Multiplicity Cascade: Stacked background card shadows
    if (multiplicity > 1) {
      bodyParts.push(
        `<rect x="6" y="-6" width="${nw}" height="${nh}" rx="${rx}" ry="${ry}" fill="${safeFill}" stroke="${safeStroke}" stroke-width="${strokeWidth}" opacity="0.4"/>`,
      );
      bodyParts.push(
        `<rect x="3" y="-3" width="${nw}" height="${nh}" rx="${rx}" ry="${ry}" fill="${safeFill}" stroke="${safeStroke}" stroke-width="${strokeWidth}" opacity="0.7"/>`,
      );
    }

    // Main node rectangle
    bodyParts.push(
      `<rect width="${nw}" height="${nh}" rx="${rx}" ry="${ry}" fill="${safeFill}" stroke="${safeStroke}" stroke-width="${strokeWidth}"/>`,
    );

    // Double border for defined classes (Graffoo / VOWL notation)
    const innerBorder = node.attrs?.["innerBorder"] as Record<string, unknown> | undefined;
    if (innerBorder) {
      const ibStroke = (innerBorder["stroke"] as string) || stroke;
      const ibStrokeWidth = (innerBorder["strokeWidth"] as number) || 1.25;
      bodyParts.push(
        `<rect x="3.5" y="3.5" width="${Math.max(0, nw - 7)}" height="${Math.max(0, nh - 7)}" rx="${Math.max(0, rx - 2)}" ry="${Math.max(0, ry - 2)}" fill="none" stroke="${escapeXml(ibStroke)}" stroke-width="${ibStrokeWidth}"/>`,
      );
    }

    // Bitmap raster / vector image embedding if present (allow safe data: URIs only)
    if (iconUrl && /^data:image\/(png|jpeg|jpg|webp|gif|svg\+xml);/i.test(iconUrl)) {
      const imgW = Math.min(nw - 16, 48);
      const imgH = Math.min(nh - 16, 48);
      bodyParts.push(
        `<image href="${escapeXml(iconUrl)}" x="${(nw - imgW) / 2}" y="${stereotype ? 20 : (nh - imgH) / 2}" width="${imgW}" height="${imgH}" preserveAspectRatio="xMidYMid meet"/>`,
      );
    }

    // Multi-compartment table check
    const sections = (node.data?.sections as { header: string; entries: string[] }[]) || [];
    if (sections.length > 0) {
      let curY = 24;
      // Two-tone header band with rounded top corners
      bodyParts.push(
        `<path d="M 0 ${rx} A ${rx} ${ry} 0 0 1 ${rx} 0 L ${nw - rx} 0 A ${rx} ${ry} 0 0 1 ${nw} ${rx} L ${nw} 34 L 0 34 Z" fill="${escapeXml(fill)}" stroke="none"/>`,
      );
      if (stereotype) {
        bodyParts.push(
          `<text x="${nw / 2}" y="14" text-anchor="middle" fill="${stroke}" class="node-stereotype">«${escapeXml(stereotype.toLowerCase())}»</text>`,
        );
      }
      bodyParts.push(
        `<text x="${nw / 2}" y="${curY}" text-anchor="middle" fill="${textColor}" class="node-title">${escapeXml(labelText)}</text>`,
      );
      curY += 10;

      // Divider below title
      bodyParts.push(`<line x1="0" y1="${curY}" x2="${nw}" y2="${curY}" stroke="${stroke}" stroke-width="1"/>`);
      curY += 4;

      for (const sec of sections) {
        curY += 14;
        bodyParts.push(
          `<text x="${nw / 2}" y="${curY}" text-anchor="middle" fill="${mutedTextColor}" class="compartment-header">«${escapeXml(sec.header.toLowerCase())}»</text>`,
        );
        for (const entry of sec.entries) {
          curY += 18;
          bodyParts.push(
            `<text x="16" y="${curY}" fill="${textColor}" class="compartment-row">${escapeXml(entry)}</text>`,
          );
        }
        curY += 6;
        bodyParts.push(
          `<line x1="0" y1="${curY}" x2="${nw}" y2="${curY}" stroke="${borderColor}" stroke-width="0.5"/>`,
        );
      }
    } else if (node.attrs?.tab) {
      const tabW = (node.attrs.tab.width as number) || 120;
      const tabH = (node.attrs.tab.height as number) || 32;
      let tabFill = (node.attrs.tab.fill as string) || (isDark ? "#1e293b" : "#f1f5f9");
      if (isDark && isLightPaperColor(tabFill)) {
        tabFill = adaptColorForDarkMode(tabFill, { isDark: true, targetBg: bgColor }, "fill");
      } else if (!isDark && !isBlueprint && isDarkSurfaceColor(tabFill)) {
        tabFill = "#f1f5f9";
      }
      const tabStroke = (node.attrs.tab.stroke as string) || stroke;
      const tabRx = (node.attrs.tab.rx as number) || 4;
      bodyParts.push(
        `<rect x="0" y="0" width="${tabW}" height="${tabH}" rx="${tabRx}" ry="${tabRx}" fill="${escapeXml(tabFill)}" stroke="${escapeXml(tabStroke)}" stroke-width="${strokeWidth}"/>`,
      );
      const stText = (node.attrs?.tabStereotype?.text as string) || (stereotype ? `«${stereotype.toLowerCase()}»` : "");
      if (stText) {
        bodyParts.push(
          `<text x="10" y="13" fill="${escapeXml(tabStroke)}" class="node-stereotype" font-size="9" font-style="italic">${escapeXml(stText)}</text>`,
        );
      }
      const titleText = (node.attrs?.tabLabel?.text as string) || labelText;
      bodyParts.push(
        `<text x="10" y="25" fill="${textColor}" class="node-title" font-size="11" font-weight="bold">${escapeXml(titleText)}</text>`,
      );
    } else if (!iconUrl) {
      // Standard Node Label (when no icon is centered)
      if (stereotype) {
        bodyParts.push(
          `<text x="${nw / 2}" y="${nh / 2 - 8}" text-anchor="middle" fill="${mutedTextColor}" class="node-stereotype">«${escapeXml(stereotype.toLowerCase())}»</text>`,
        );
        bodyParts.push(
          `<text x="${nw / 2}" y="${nh / 2 + 10}" text-anchor="middle" fill="${textColor}" class="node-title">${escapeXml(labelText)}</text>`,
        );
      } else {
        bodyParts.push(
          `<text x="${nw / 2}" y="${nh / 2 + 4}" text-anchor="middle" fill="${textColor}" class="node-title">${escapeXml(labelText)}</text>`,
        );
      }
    }

    // Ports
    if (node.ports?.items) {
      for (const port of node.ports.items) {
        const px = port.args?.x ?? (port.group === "in" || port.group === "left" ? 0 : nw);
        const py = port.args?.y ?? nh / 2;
        const isConj = port.isConjugated;
        const portFill = isConj ? stroke : isBlueprint ? "#172554" : isDark ? "#1e293b" : "#ffffff";
        const portStroke = isBlueprint ? "#93c5fd" : stroke;
        bodyParts.push(
          `<rect x="${px - 4.5}" y="${py - 4.5}" width="9" height="9" fill="${portFill}" stroke="${portStroke}" stroke-width="1.5" rx="1" ry="1"/>`,
        );

        // Directional arrow indicator
        const dir =
          port.direction ??
          (port.group === "in" || port.group === "left"
            ? "in"
            : port.group === "out" || port.group === "right"
              ? "out"
              : undefined);
        const arrowColor = isConj ? "#ffffff" : portStroke;
        if (dir === "in") {
          // Pointing into the block
          const d =
            px <= 5
              ? `M ${px - 2} ${py - 2.5} L ${px + 2} ${py} L ${px - 2} ${py + 2.5} Z`
              : `M ${px + 2} ${py - 2.5} L ${px - 2} ${py} L ${px + 2} ${py + 2.5} Z`;
          bodyParts.push(`<path d="${d}" fill="${arrowColor}"/>`);
        } else if (dir === "out") {
          // Pointing out of the block
          const d =
            px <= 5
              ? `M ${px + 2} ${py - 2.5} L ${px - 2} ${py} L ${px + 2} ${py + 2.5} Z`
              : `M ${px - 2} ${py - 2.5} L ${px + 2} ${py} L ${px - 2} ${py + 2.5} Z`;
          bodyParts.push(`<path d="${d}" fill="${arrowColor}"/>`);
        } else if (dir === "inout") {
          bodyParts.push(
            `<polygon points="${px},${py - 2.5} ${px + 2.5},${py} ${px},${py + 2.5} ${px - 2.5},${py}" fill="${arrowColor}"/>`,
          );
        }
      }
    }

    bodyParts.push(`</g>`);
  }
  bodyParts.push(`</g>`);

  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${viewBoxX} ${viewBoxY} ${viewBoxW} ${viewBoxH}" width="${viewBoxW}" height="${viewBoxH}" style="background-color: ${bgColor};">
  <defs>${defs.join("\n")}</defs>
  ${bodyParts.join("\n  ")}
</svg>`;
}

export const renderDiagramDataToSvg = renderPolyglotDiagramToSvg;

/**
 * Adapts an AntV X6 or domain visualizer cell graph into canonical DiagramData.
 */
export function cellsToDiagramData(graph: { title?: string | undefined; cells: RawGraphCell[] }): DiagramData {
  const nodes: DiagramNode[] = [];
  const edges: DiagramEdge[] = [];
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  for (const cell of graph.cells) {
    if (cell.shape === "edge" || (cell.source && cell.target)) {
      const src = toDiagramEdgeEndpoint(cell.source);
      const tgt = toDiagramEdgeEndpoint(cell.target);

      for (const ep of [src, tgt]) {
        if (!("cell" in ep) && isFinitePointEndpoint(ep)) {
          minX = Math.min(minX, ep.x);
          minY = Math.min(minY, ep.y);
          maxX = Math.max(maxX, ep.x);
          maxY = Math.max(maxY, ep.y);
        }
      }
      if (cell.vertices) {
        for (const v of cell.vertices) {
          if (Number.isFinite(v.x) && Number.isFinite(v.y)) {
            minX = Math.min(minX, v.x);
            minY = Math.min(minY, v.y);
            maxX = Math.max(maxX, v.x);
            maxY = Math.max(maxY, v.y);
          }
        }
      }

      const edgeAttrs = cell.attrs ?? {};
      const lineAttrs = edgeAttrs.line ?? {};

      edges.push({
        id: cell.id,
        source: src,
        target: tgt,
        vertices: cell.vertices,
        connector: cell.connector,
        router: cell.router ?? "port-orthogonal-astar",
        zIndex: cell.zIndex ?? 2,
        attrs: {
          line: {
            stroke: lineAttrs.stroke ?? "#38bdf8",
            strokeWidth: lineAttrs.strokeWidth ?? 1.8,
            strokeDasharray: lineAttrs.strokeDasharray,
            targetMarker: lineAttrs.targetMarker ?? { name: "classic", width: 8, height: 6 },
            sourceMarker: lineAttrs.sourceMarker,
            "vector-effect": "non-scaling-stroke",
            "pointer-events": "stroke",
          },
        },
        labels: cell.label ? [{ attrs: { text: { text: cell.label } } }] : cell.labels,
        data: cell.data,
      });
    } else {
      const nx = cell.x ?? 0;
      const ny = cell.y ?? 0;
      const nw = cell.width ?? 100;
      const nh = cell.height ?? 60;

      minX = Math.min(minX, nx);
      minY = Math.min(minY, ny);
      maxX = Math.max(maxX, nx + nw);
      maxY = Math.max(maxY, ny + nh);

      const cellAttrs = cell.attrs ?? {};
      const bodyAttrs = cellAttrs.body ?? {};
      const labelAttrs = cellAttrs.label ?? {};

      nodes.push({
        id: cell.id,
        shape: cell.shape,
        x: nx,
        y: ny,
        width: nw,
        height: nh,
        angle: cell.angle ?? 0,
        opacity: cell.opacity ?? 1,
        zIndex: cell.zIndex ?? 1,
        markup: cell.markup ?? [
          { tagName: cell.shape === "circle" ? "circle" : "rect", selector: "body" },
          {
            tagName: "text",
            selector: "label",
            attrs: { refX: 0.5, refY: 0.5, "text-anchor": "middle", "dominant-baseline": "central" },
          },
        ],
        ports: cell.ports ?? { items: [], groups: {} },
        attrs: {
          body: {
            fill: bodyAttrs.fill ?? "#1e293b",
            stroke: bodyAttrs.stroke ?? "#38bdf8",
            strokeWidth: bodyAttrs.strokeWidth ?? 1.8,
            rx: bodyAttrs.rx ?? (cell.shape === "circle" ? nw / 2 : 6),
            ry: bodyAttrs.ry ?? (cell.shape === "circle" ? nh / 2 : 6),
          },
          label: {
            text: labelAttrs.text ?? cell.label ?? cell.id,
            fill: labelAttrs.fill ?? "#f8fafc",
            fontSize: labelAttrs.fontSize ?? 11,
          },
        },
        data: cell.data,
        properties: cell.properties,
      });
    }
  }

  if (!isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = 800;
    maxY = 600;
  }

  return {
    nodes,
    edges,
    coordinateSystem: {
      x: minX,
      y: minY,
      width: Math.max(100, maxX - minX),
      height: Math.max(100, maxY - minY),
      grid: {
        type: "dot",
        x: 20,
        y: 20,
        visible: true,
      },
      axesStyle: {
        visible: false,
      },
      boundsStyle: {
        visible: false,
      },
    },
    diagramBackground: null,
  };
}

/**
 * Headless SVG Serializer for cell graphs.
 */
export function renderCellsSvg(
  graph: { title?: string | undefined; cells: RawGraphCell[] },
  options: SvgExportOptions = {},
): string {
  const diagram = cellsToDiagramData(graph);
  return renderPolyglotDiagramToSvg(diagram, options);
}

/**
 * Serializes a live UnifiedGraph SVG DOM node into a clean, self-contained standalone SVG
 * with a normalized `viewBox`, explicit `xmlns`, and optional solid background rect
 * so exported schematics are never clipped or unstyled in external SVG viewers.
 */
export function serializeInteractiveGraphSvg(
  svgEl: SVGSVGElement,
  options: { background?: string | undefined; padding?: number | undefined } = {},
): string {
  const padding = options.padding ?? 24;
  const clone = svgEl.cloneNode(true) as SVGSVGElement;
  clone.setAttribute("xmlns", "http://www.w3.org/2000/svg");
  clone.setAttribute("xmlns:xlink", "http://www.w3.org/1999/xlink");

  // Strip interactive-only layers (tools, guides, marquee, wire preview) and background grid rect from clone
  clone.querySelectorAll(".ms-tools-layer, .ms-edge-tools, .ms-alignment-guides, .ms-marquee-rect").forEach((el) => {
    el.remove();
  });
  clone.querySelectorAll(':scope > rect[width="100%"][height="100%"]').forEach((el) => {
    el.remove();
  });
  clone.querySelectorAll(".ms-edge-halo").forEach((el) => {
    (el as SVGElement).style.display = "none";
  });

  // Compute tight content bounds from the live edges + nodes layers before resetting transform on the clone
  const liveViewport = (svgEl.querySelector(".ms-canvas-viewport") ??
    svgEl.querySelector(".x6-graph-svg-viewport")) as SVGGraphicsElement | null;
  const cloneViewport = (clone.querySelector(".ms-canvas-viewport") ??
    clone.querySelector(".x6-graph-svg-viewport")) as SVGGElement | null;
  let vbX = 0;
  let vbY = 0;
  let vbW = Math.max(1, svgEl.clientWidth || 800);
  let vbH = Math.max(1, svgEl.clientHeight || 600);

  const measureBBox = (): { x: number; y: number; width: number; height: number } | null => {
    const layers = [
      svgEl.querySelector(".ms-edges-layer") as SVGGraphicsElement | null,
      svgEl.querySelector(".ms-nodes-layer") as SVGGraphicsElement | null,
    ].filter((el): el is SVGGraphicsElement => Boolean(el && typeof el.getBBox === "function"));
    if (layers.length > 0) {
      let minX = Infinity;
      let minY = Infinity;
      let maxX = -Infinity;
      let maxY = -Infinity;
      for (const layer of layers) {
        try {
          const b = layer.getBBox();
          if (Number.isFinite(b.x) && Number.isFinite(b.y) && (b.width > 0 || b.height > 0)) {
            minX = Math.min(minX, b.x);
            minY = Math.min(minY, b.y);
            maxX = Math.max(maxX, b.x + b.width);
            maxY = Math.max(maxY, b.y + b.height);
          }
        } catch {
          // Detached layer
        }
      }
      if (Number.isFinite(minX) && maxX > minX && maxY > minY) {
        return { x: minX, y: minY, width: maxX - minX, height: maxY - minY };
      }
    }
    if (liveViewport && typeof liveViewport.getBBox === "function") {
      try {
        const b = liveViewport.getBBox();
        if (Number.isFinite(b.width) && Number.isFinite(b.height) && b.width > 0 && b.height > 0) {
          return { x: b.x, y: b.y, width: b.width, height: b.height };
        }
      } catch {
        // Detached viewport
      }
    }
    return null;
  };

  const bbox = measureBBox();
  if (bbox) {
    vbX = Math.floor(bbox.x - padding);
    vbY = Math.floor(bbox.y - padding);
    vbW = Math.ceil(bbox.width + padding * 2);
    vbH = Math.ceil(bbox.height + padding * 2);
    if (cloneViewport) {
      cloneViewport.removeAttribute("transform");
    }
  }

  clone.setAttribute("viewBox", `${vbX} ${vbY} ${vbW} ${vbH}`);
  clone.setAttribute("width", String(vbW));
  clone.setAttribute("height", String(vbH));
  clone.removeAttribute("style");

  if (options.background && typeof document !== "undefined") {
    const bgRect = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    bgRect.setAttribute("x", String(vbX));
    bgRect.setAttribute("y", String(vbY));
    bgRect.setAttribute("width", String(vbW));
    bgRect.setAttribute("height", String(vbH));
    bgRect.setAttribute("fill", options.background);
    clone.insertBefore(bgRect, clone.firstChild);
  }

  const serializer = new XMLSerializer();
  return serializer.serializeToString(clone);
}
