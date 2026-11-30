// SPDX-License-Identifier: AGPL-3.0-or-later

import { isEphemeralDiagramNode } from "./drop-placeholder.js";
import { isMinimapOpen, toggleMinimapHud, updateMinimapHud, type MinimapGraph } from "./minimap.js";
import { serializeInteractiveGraphSvg } from "./svg-renderer.js";

export type DiagramGridMode = "doubleMesh" | "dot" | "mesh" | "none";

export interface GridControlGraphLike {
  disposed?: boolean | undefined;
  options?: Record<string, unknown> | undefined;
  container?: HTMLElement | null | undefined;
  drawGrid(options: Record<string, unknown>): void;
  showGrid?: (() => void) | undefined;
  hideGrid?: (() => void) | undefined;
  setGridSize?: ((size: number) => void) | undefined;
  setSnapEnabled?: ((enabled: boolean) => void) | undefined;
  setSnapStep?: ((step: number) => void) | undefined;
}

export interface ExportableGraphLike {
  container?: { querySelector(selector: string): Element | null; style?: CSSStyleDeclaration } | null | undefined;
  options?: Record<string, unknown> | undefined;
  getNodes?: (() => unknown[]) | undefined;
  getEdges?: (() => unknown[]) | undefined;
  getCells?: (() => unknown[]) | undefined;
}

export interface MinimapControlGraphLike extends MinimapGraph {
  container?: HTMLElement | null | undefined;
}

function detectDarkBackground(bgColor?: string): boolean {
  if (!bgColor) return false;
  const c = bgColor.trim().toLowerCase();
  if (!c || c === "transparent" || c === "none") return false;
  if (c === "#ffffff" || c === "#fff" || c === "white" || c === "#f8fafc" || c === "#f1f5f9") return false;
  const hexMatch = /^#([0-9a-f]{3}|[0-9a-f]{6})$/.exec(c);
  if (hexMatch) {
    const hex = hexMatch[1]!;
    const r = hex.length === 3 ? parseInt(hex[0]! + hex[0]!, 16) : parseInt(hex.slice(0, 2), 16);
    const g = hex.length === 3 ? parseInt(hex[1]! + hex[1]!, 16) : parseInt(hex.slice(2, 4), 16);
    const b = hex.length === 3 ? parseInt(hex[2]! + hex[2]!, 16) : parseInt(hex.slice(4, 6), 16);
    return (0.299 * r + 0.587 * g + 0.114 * b) / 255 < 0.5;
  }
  const rgbMatch = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)/.exec(c);
  if (rgbMatch) {
    return (0.299 * Number(rgbMatch[1]) + 0.587 * Number(rgbMatch[2]) + 0.114 * Number(rgbMatch[3])) / 255 < 0.5;
  }
  return true;
}

/**
 * Dynamically switches the canvas background grid style on a target graph.
 */
export function setDiagramGridOnGraph(
  targetGraph: GridControlGraphLike | null | undefined,
  mode: DiagramGridMode,
  options?: { isDark?: boolean | undefined },
): void {
  if (!targetGraph || targetGraph.disposed) return;
  if (mode === "none") {
    targetGraph.hideGrid?.();
    return;
  }
  targetGraph.showGrid?.();
  const containerBg = targetGraph.container?.style?.backgroundColor;
  const rawBackground = targetGraph.options?.["background"];
  const optBgColor =
    rawBackground &&
    typeof rawBackground === "object" &&
    typeof (rawBackground as Record<string, unknown>)["color"] === "string"
      ? ((rawBackground as Record<string, unknown>)["color"] as string)
      : undefined;
  const bgColor = containerBg || optBgColor;
  const isDark = options?.isDark !== undefined ? options.isDark : detectDarkBackground(bgColor);
  const gridColor = isDark ? "rgba(255, 255, 255, 0.12)" : "rgba(15, 23, 42, 0.12)";
  if (mode === "dot") {
    targetGraph.drawGrid({
      type: "dot",
      args: { color: gridColor, thickness: 1.5 },
    });
  } else if (mode === "mesh") {
    targetGraph.drawGrid({
      type: "mesh",
      args: { color: gridColor, thickness: 1 },
    });
  } else if (mode === "doubleMesh") {
    targetGraph.drawGrid({
      type: "doubleMesh",
      args: [
        { color: "transparent", thickness: 0 },
        { color: gridColor, thickness: 1, factor: 10 },
      ],
    });
  }
}

/**
 * Toggles snap-to-grid on a target graph without distorting the rendered visual grid pitch.
 */
export function setDiagramSnapOnGraph(
  targetGraph: GridControlGraphLike | null | undefined,
  enabled: boolean,
  baseGridSize = 2,
): void {
  if (!targetGraph || targetGraph.disposed) return;
  if (typeof targetGraph.setSnapEnabled === "function") {
    targetGraph.setSnapEnabled(enabled);
    if (enabled && typeof targetGraph.setSnapStep === "function") {
      targetGraph.setSnapStep(baseGridSize);
    }
    return;
  }
  targetGraph.setGridSize?.(enabled ? baseGridSize : 1);
}

/**
 * Toggles the Minimap HUD for a container element and refreshes its radar viewport
 * from `targetGraph` when opened.
 */
export function toggleMinimapOnContainer(
  container: HTMLElement | null | undefined,
  targetGraph?: MinimapControlGraphLike | null | undefined,
): boolean {
  const c = container ?? targetGraph?.container;
  if (!c) return false;
  const isOpened = toggleMinimapHud(c);
  if (isOpened && targetGraph && !targetGraph.disposed) {
    const hud = c.querySelector("#modelscript-minimap-hud") as HTMLElement | null;
    if (hud) {
      updateMinimapHud(hud, targetGraph);
    }
  }
  return isOpened;
}

/**
 * Returns true if the Minimap HUD is currently visible inside the target container.
 */
export function isMinimapVisibleOnContainer(
  container: HTMLElement | null | undefined,
  fallbackContainer?: HTMLElement | null | undefined,
): boolean {
  const c = container ?? fallbackContainer;
  if (!c) return false;
  return isMinimapOpen(c);
}

interface ExportablePoint {
  x: number;
  y: number;
}

interface ExportableEndpointRef {
  cell?: string | undefined;
  x?: number | undefined;
  y?: number | undefined;
}

interface ExportableCellRecord {
  id?: string | undefined;
  x?: number | undefined;
  y?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  visible?: boolean | undefined;
  label?: string | undefined;
  source?: string | ExportableEndpointRef | undefined;
  target?: string | ExportableEndpointRef | undefined;
  vertices?: ExportablePoint[] | undefined;
  attrs?: Record<string, Record<string, unknown> | undefined> | undefined;
  getPosition?: (() => ExportablePoint | undefined) | undefined;
  getSize?: (() => { width: number; height: number } | undefined) | undefined;
  isVisible?: (() => boolean) | undefined;
  isEdge?: (() => boolean) | undefined;
  attr?: ((path: string) => unknown) | undefined;
  getAttrs?: (() => Record<string, Record<string, unknown> | undefined> | undefined) | undefined;
  getData?: (() => Record<string, unknown> | undefined) | undefined;
  getSourcePoint?: (() => ExportablePoint | null | undefined) | undefined;
  getTargetPoint?: (() => ExportablePoint | null | undefined) | undefined;
  getSourceCellId?: (() => string | undefined) | undefined;
  getTargetCellId?: (() => string | undefined) | undefined;
  getVertices?: (() => ExportablePoint[] | null | undefined) | undefined;
}

function escapeXmlText(value: unknown): string {
  if (value === null || value === undefined) return "";
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function readCellAttr(cell: ExportableCellRecord, path: string, group: string, key: string): unknown {
  if (typeof cell.attr === "function") {
    const val = cell.attr(path);
    if (val !== undefined) return val;
  }
  const attrs = typeof cell.getAttrs === "function" ? cell.getAttrs() : cell.attrs;
  return attrs?.[group]?.[key];
}

function readStringAttr(
  cell: ExportableCellRecord,
  path: string,
  group: string,
  key: string,
  fallback: string,
): string {
  const raw = readCellAttr(cell, path, group, key);
  return typeof raw === "string" && raw.trim().length > 0 ? raw.trim() : fallback;
}

function readNumberAttr(
  cell: ExportableCellRecord,
  path: string,
  group: string,
  key: string,
  fallback: number,
): number {
  const raw = readCellAttr(cell, path, group, key);
  return typeof raw === "number" && Number.isFinite(raw) ? raw : fallback;
}

function isSvgLayerEmpty(layer: Element | null): boolean {
  if (!layer) return true;
  const children = (layer as { children?: { length: number } }).children;
  if (children && typeof children.length === "number") return children.length === 0;
  const childNodes = (layer as { childNodes?: { length: number } }).childNodes;
  if (childNodes && typeof childNodes.length === "number") return childNodes.length === 0;
  return true;
}

function resolveEndpointRefPoint(
  endpoint: string | ExportableEndpointRef | undefined,
  explicitPt: ExportablePoint | null | undefined,
  cellId: string | undefined,
  nodeCenters: Map<string, ExportablePoint>,
): ExportablePoint | null {
  if (explicitPt && Number.isFinite(explicitPt.x) && Number.isFinite(explicitPt.y)) {
    if (explicitPt.x !== 0 || explicitPt.y !== 0 || (!cellId && typeof endpoint !== "string" && !endpoint?.cell)) {
      return explicitPt;
    }
  }
  if (endpoint && typeof endpoint === "object" && typeof endpoint.x === "number" && typeof endpoint.y === "number") {
    return { x: endpoint.x, y: endpoint.y };
  }
  const resolvedId = cellId || (typeof endpoint === "string" ? endpoint : endpoint?.cell);
  if (resolvedId && nodeCenters.has(resolvedId)) {
    return nodeCenters.get(resolvedId)!;
  }
  return explicitPt && Number.isFinite(explicitPt.x) && Number.isFinite(explicitPt.y) ? explicitPt : null;
}

function synthesizeGraphSvgString(
  rawNodes: unknown[],
  rawEdges: unknown[],
  options?: { background?: string | undefined; padding?: number | undefined },
): string {
  const padding = options?.padding ?? 24;
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;

  const includePoint = (x: number, y: number) => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
  };

  const nodeCenters = new Map<string, ExportablePoint>();
  const nodeMarkup: string[] = [];

  for (let i = 0; i < rawNodes.length; i++) {
    const node = rawNodes[i] as ExportableCellRecord | null | undefined;
    if (!node) continue;
    const id = typeof node.id === "string" ? node.id : "";
    if (id && isEphemeralDiagramNode(id)) continue;
    if (node.visible === false || node.isVisible?.() === false) continue;

    const pos =
      node.getPosition?.() ??
      (typeof node.x === "number" && typeof node.y === "number" ? { x: node.x, y: node.y } : undefined);
    if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.y)) continue;

    const size =
      node.getSize?.() ??
      (typeof node.width === "number" && typeof node.height === "number"
        ? { width: node.width, height: node.height }
        : undefined);
    const width = Math.max(1, size && Number.isFinite(size.width) ? size.width : 80);
    const height = Math.max(1, size && Number.isFinite(size.height) ? size.height : 40);

    includePoint(pos.x, pos.y);
    includePoint(pos.x + width, pos.y + height);
    if (id) {
      nodeCenters.set(id, { x: pos.x + width / 2, y: pos.y + height / 2 });
    }

    const fill = readStringAttr(node, "body/fill", "body", "fill", "#1e293b");
    const stroke = readStringAttr(node, "body/stroke", "body", "stroke", "#38bdf8");
    const strokeWidth = readNumberAttr(node, "body/strokeWidth", "body", "strokeWidth", 1.5);
    const rx = readNumberAttr(node, "body/rx", "body", "rx", 4);
    const ry = readNumberAttr(node, "body/ry", "body", "ry", 4);

    const rawLabel =
      readCellAttr(node, "label/text", "label", "text") ??
      readCellAttr(node, "text/text", "text", "text") ??
      node.label ??
      node.getData?.()?.["label"] ??
      id;
    const labelText =
      typeof rawLabel === "string" ? rawLabel : rawLabel !== undefined && rawLabel !== null ? String(rawLabel) : "";
    const labelFill = readStringAttr(node, "label/fill", "label", "fill", "#f8fafc");
    const fontSize = readNumberAttr(node, "label/fontSize", "label", "fontSize", 12);

    const cellAttr = id ? ` data-cell-id="${escapeXmlText(id)}"` : "";
    const rectXml = `<rect x="${pos.x}" y="${pos.y}" width="${width}" height="${height}" rx="${rx}" ry="${ry}" fill="${escapeXmlText(fill)}" stroke="${escapeXmlText(stroke)}" stroke-width="${strokeWidth}"/>`;
    const textXml = labelText
      ? `<text x="${pos.x + width / 2}" y="${pos.y + height / 2}" fill="${escapeXmlText(labelFill)}" font-size="${fontSize}" font-family="sans-serif" text-anchor="middle" dominant-baseline="central">${escapeXmlText(labelText)}</text>`
      : "";
    nodeMarkup.push(`<g${cellAttr}>${rectXml}${textXml}</g>`);
  }

  const edgeMarkup: string[] = [];
  for (let i = 0; i < rawEdges.length; i++) {
    const edge = rawEdges[i] as ExportableCellRecord | null | undefined;
    if (!edge) continue;
    if (edge.visible === false || edge.isVisible?.() === false) continue;

    const p1 = resolveEndpointRefPoint(edge.source, edge.getSourcePoint?.(), edge.getSourceCellId?.(), nodeCenters);
    const p2 = resolveEndpointRefPoint(edge.target, edge.getTargetPoint?.(), edge.getTargetCellId?.(), nodeCenters);
    const verts = edge.getVertices?.() ?? edge.vertices ?? [];
    const pts: ExportablePoint[] = [];
    if (p1 && Number.isFinite(p1.x) && Number.isFinite(p1.y)) pts.push(p1);
    for (let j = 0; j < verts.length; j++) {
      const v = verts[j];
      if (v && Number.isFinite(v.x) && Number.isFinite(v.y)) pts.push(v);
    }
    if (p2 && Number.isFinite(p2.x) && Number.isFinite(p2.y)) pts.push(p2);
    if (pts.length < 2) continue;

    for (let j = 0; j < pts.length; j++) {
      includePoint(pts[j]!.x, pts[j]!.y);
    }

    const stroke = readStringAttr(edge, "line/stroke", "line", "stroke", "#94a3b8");
    const strokeWidth = readNumberAttr(edge, "line/strokeWidth", "line", "strokeWidth", 1.5);
    const pointsAttr = pts.map((p) => `${p.x},${p.y}`).join(" ");
    const id = typeof edge.id === "string" ? edge.id : "";
    const cellAttr = id ? ` data-cell-id="${escapeXmlText(id)}"` : "";
    edgeMarkup.push(
      `<polyline${cellAttr} fill="none" points="${pointsAttr}" stroke="${escapeXmlText(stroke)}" stroke-width="${strokeWidth}" stroke-linecap="round" stroke-linejoin="round"/>`,
    );
  }

  const hasBounds = Number.isFinite(minX) && Number.isFinite(minY) && Number.isFinite(maxX) && Number.isFinite(maxY);
  const vbX = hasBounds ? Math.floor(minX - padding) : 0;
  const vbY = hasBounds ? Math.floor(minY - padding) : 0;
  const vbW = hasBounds ? Math.max(1, Math.ceil(maxX - minX + padding * 2)) : 800;
  const vbH = hasBounds ? Math.max(1, Math.ceil(maxY - minY + padding * 2)) : 600;

  const bgRect = options?.background
    ? `<rect x="${vbX}" y="${vbY}" width="${vbW}" height="${vbH}" fill="${escapeXmlText(options.background)}"/>`
    : "";

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="${vbX} ${vbY} ${vbW} ${vbH}" width="${vbW}" height="${vbH}">` +
    bgRect +
    `<g class="ms-edges-layer">${edgeMarkup.join("")}</g>` +
    `<g class="ms-nodes-layer">${nodeMarkup.join("")}</g>` +
    `</svg>`
  );
}

/**
 * Serializes a graph's SVG DOM element into a standalone, content-fitted XML string.
 * Falls back to synthesizing pure SVG XML from `getNodes()`/`getEdges()` when the SVG DOM
 * layers are empty (e.g., high-scale Canvas2D/WebGPU mode above 1500 nodes).
 */
export function exportGraphSvgString(
  targetGraph: ExportableGraphLike | null | undefined,
  options?: { background?: string | undefined; padding?: number | undefined },
): string {
  if (!targetGraph) return "";
  const svgElem = (targetGraph.container?.querySelector("svg.ms-graph-svg") ??
    targetGraph.container?.querySelector("svg")) as SVGSVGElement | null;
  const bg =
    options?.background ??
    (targetGraph.container?.style?.backgroundColor && targetGraph.container.style.backgroundColor !== "transparent"
      ? targetGraph.container.style.backgroundColor
      : undefined);

  const nodes = targetGraph.getNodes?.() ?? [];
  if (svgElem) {
    const nodesLayer = svgElem.querySelector(".ms-graph-nodes") ?? svgElem.querySelector(".ms-nodes-layer");
    const edgesLayer = svgElem.querySelector(".ms-graph-edges") ?? svgElem.querySelector(".ms-edges-layer");
    if (nodes.length > 0 && isSvgLayerEmpty(nodesLayer) && isSvgLayerEmpty(edgesLayer)) {
      const edges =
        targetGraph.getEdges?.() ??
        targetGraph.getCells?.().filter((c) => (c as ExportableCellRecord | null)?.isEdge?.() === true) ??
        [];
      return synthesizeGraphSvgString(nodes, edges, { background: bg, padding: options?.padding });
    }
    return serializeInteractiveGraphSvg(svgElem, { background: bg, padding: options?.padding });
  }

  if (nodes.length > 0) {
    const edges =
      targetGraph.getEdges?.() ??
      targetGraph.getCells?.().filter((c) => (c as ExportableCellRecord | null)?.isEdge?.() === true) ??
      [];
    return synthesizeGraphSvgString(nodes, edges, { background: bg, padding: options?.padding });
  }

  return "";
}

/**
 * Renders a graph's SVG onto an offscreen HTML5 canvas and exports a DPR-aware PNG data URL.
 */
export async function exportGraphPngDataUrl(
  targetGraph: ExportableGraphLike | null | undefined,
  scale?: number,
): Promise<string> {
  const resolvedScale = scale ?? Math.max(2, typeof window !== "undefined" ? window.devicePixelRatio || 2 : 2);
  const svgString = exportGraphSvgString(targetGraph);
  if (!svgString || typeof document === "undefined") return "";
  return new Promise((resolve) => {
    const img = new Image();
    const blob = new Blob([svgString], { type: "image/svg+xml;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    img.onload = () => {
      const canvas = document.createElement("canvas");
      canvas.width = (img.width || 800) * resolvedScale;
      canvas.height = (img.height || 600) * resolvedScale;
      const ctx = canvas.getContext("2d");
      if (ctx) {
        ctx.scale(resolvedScale, resolvedScale);
        ctx.drawImage(img, 0, 0);
      }
      URL.revokeObjectURL(url);
      resolve(canvas.toDataURL("image/png"));
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      resolve("");
    };
    img.src = url;
  });
}
