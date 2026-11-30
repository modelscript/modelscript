// SPDX-License-Identifier: AGPL-3.0-or-later

import { isEphemeralDiagramNode } from "./drop-placeholder.js";

export interface ViewportCullingGraphNode {
  id: string;
  getPosition?: (() => { x: number; y: number } | undefined) | undefined;
  getSize?: (() => { width: number; height: number } | undefined) | undefined;
}

export interface ViewportCullingGraphEdge {
  id: string;
  getSourcePoint?: (() => { x: number; y: number } | null | undefined) | undefined;
  getTargetPoint?: (() => { x: number; y: number } | null | undefined) | undefined;
  getVertices?: (() => { x: number; y: number }[] | null | undefined) | undefined;
}

export interface ViewportCullingGraph<
  TNode extends ViewportCullingGraphNode = ViewportCullingGraphNode,
  TEdge extends ViewportCullingGraphEdge = ViewportCullingGraphEdge,
> {
  disposed?: boolean | undefined;
  container?: HTMLElement | { clientWidth?: number; clientHeight?: number } | null | undefined;
  getWidth?: (() => number) | undefined;
  getHeight?: (() => number) | undefined;
  getNodes: () => TNode[];
  getEdges?: (() => TEdge[]) | undefined;
  scale?: (() => { sx: number; sy: number }) | undefined;
  translate?: (() => { tx: number; ty: number }) | undefined;
  findViewByCell?:
    | ((
        cell: TNode | TEdge,
      ) => { container?: unknown; routePoints?: { x: number; y: number }[] | undefined } | null | undefined)
    | undefined;
}

export type DiagramLodTier = "full" | "medium" | "low";

/**
 * Resolves the Level-of-Detail (LOD) rendering tier from the current zoom scale.
 * - `full` (>= 0.65): all labels, ports, compartments, and shadows visible
 * - `medium` (0.2 - 0.65): strip expensive SVG filter shadows
 * - `low` (< 0.2): strip shadows and hide micro-labels/port badges for smooth macro panning
 */
export function resolveDiagramLodTier(scale: number): DiagramLodTier {
  if (!Number.isFinite(scale) || scale >= 0.65) return "full";
  if (scale >= 0.2) return "medium";
  return "low";
}

export interface SpatialBounds {
  minX: number;
  minY: number;
  maxX: number;
  maxY: number;
}

/**
 * Lightweight uniform-grid spatial index for O(K_visible) viewport frustum queries
 * on large diagrams (>250 nodes/edges).
 */
export class SpatialGridIndex<T> {
  private readonly cellSize: number;
  private readonly buckets = new Map<string, T[]>();
  private readonly oversized: { item: T; bounds: SpatialBounds }[] = [];
  private static readonly MAX_SPAN = 64;

  constructor(cellSize = 256) {
    this.cellSize = Math.max(32, cellSize);
  }

  public clear(): void {
    this.buckets.clear();
    this.oversized.length = 0;
  }

  public insert(item: T, bounds: SpatialBounds): void {
    const x0 = Math.floor(bounds.minX / this.cellSize);
    const y0 = Math.floor(bounds.minY / this.cellSize);
    const x1 = Math.floor(bounds.maxX / this.cellSize);
    const y1 = Math.floor(bounds.maxY / this.cellSize);
    if (x1 - x0 > SpatialGridIndex.MAX_SPAN || y1 - y0 > SpatialGridIndex.MAX_SPAN) {
      this.oversized.push({ item, bounds });
      return;
    }
    for (let gx = x0; gx <= x1; gx++) {
      for (let gy = y0; gy <= y1; gy++) {
        const key = `${gx},${gy}`;
        let bucket = this.buckets.get(key);
        if (!bucket) {
          bucket = [];
          this.buckets.set(key, bucket);
        }
        bucket.push(item);
      }
    }
  }

  public query(bounds: SpatialBounds): Set<T> {
    const out = new Set<T>();
    const x0 = Math.floor(bounds.minX / this.cellSize);
    const y0 = Math.floor(bounds.minY / this.cellSize);
    const x1 = Math.floor(bounds.maxX / this.cellSize);
    const y1 = Math.floor(bounds.maxY / this.cellSize);
    if (x1 - x0 > SpatialGridIndex.MAX_SPAN || y1 - y0 > SpatialGridIndex.MAX_SPAN) {
      // Very zoomed out: return all items
      for (const bucket of this.buckets.values()) {
        for (const item of bucket) out.add(item);
      }
      for (const entry of this.oversized) out.add(entry.item);
      return out;
    }
    for (let gx = x0; gx <= x1; gx++) {
      for (let gy = y0; gy <= y1; gy++) {
        const bucket = this.buckets.get(`${gx},${gy}`);
        if (!bucket) continue;
        for (const item of bucket) {
          out.add(item);
        }
      }
    }
    for (const entry of this.oversized) {
      if (
        entry.bounds.minX <= bounds.maxX &&
        entry.bounds.maxX >= bounds.minX &&
        entry.bounds.minY <= bounds.maxY &&
        entry.bounds.maxY >= bounds.minY
      ) {
        out.add(entry.item);
      }
    }
    return out;
  }
}

/** Per-graph pending RAF handles so multiple mounted diagrams never drop each other's culling passes. */
const viewportCullRafs = new WeakMap<object, number>();
const culledGraphs = new WeakSet<object>();

export interface ViewportCullingOptions {
  detachOffscreenDom?: boolean | undefined;
}

interface ViewportCullingCache<
  TNode extends ViewportCullingGraphNode = ViewportCullingGraphNode,
  TEdge extends ViewportCullingGraphEdge = ViewportCullingGraphEdge,
> {
  index: SpatialGridIndex<TNode | TEdge>;
  signature: string;
  prevVisible: Set<TNode | TEdge>;
  allTracked: Set<TNode | TEdge>;
  detachedParents: Map<HTMLElement, Node>;
  detachedCells: Map<TNode | TEdge, HTMLElement>;
  prevDetach: boolean;
}

const viewportCullingCache = new WeakMap<object, ViewportCullingCache>();

function reattachDetachedElements(cache: ViewportCullingCache | undefined): void {
  if (!cache || cache.detachedParents.size === 0) return;
  for (const [el, parent] of cache.detachedParents) {
    if (typeof (parent as { appendChild?: unknown }).appendChild === "function") {
      parent.appendChild(el);
    }
    if (el.style) {
      el.style.visibility = "";
    }
  }
  cache.detachedParents.clear();
  cache.detachedCells.clear();
}

/**
 * Invalidates the cached spatial culling index for a graph instance so the next
 * culling pass performs a full rebuild.
 */
export function invalidateViewportCullingIndex(g: object): void {
  if (g) {
    reattachDetachedElements(viewportCullingCache.get(g));
    viewportCullingCache.delete(g);
  }
}

function mixSignatureInt(h1: number, h2: number, v: number): [number, number] {
  const i = v | 0;
  return [Math.imul(h1 ^ i, 16777619) >>> 0, Math.imul(h2 ^ (i + 0x9e3779b9), 2246822519) >>> 0];
}

function mixSignatureNum(h1: number, h2: number, n: number): [number, number] {
  if (!Number.isFinite(n)) {
    return mixSignatureInt(h1, h2, 0x7fffffff);
  }
  const q = Math.round(n * 16);
  [h1, h2] = mixSignatureInt(h1, h2, q | 0);
  return mixSignatureInt(h1, h2, Math.floor(q / 4294967296) | 0);
}

function mixSignatureStr(h1: number, h2: number, s: string): [number, number] {
  const len = s.length;
  [h1, h2] = mixSignatureInt(h1, h2, len);
  if (len > 0) {
    [h1, h2] = mixSignatureInt(h1, h2, s.charCodeAt(0));
    [h1, h2] = mixSignatureInt(h1, h2, s.charCodeAt(len - 1));
  }
  return [h1, h2];
}

function scanGeometry<TNode extends ViewportCullingGraphNode, TEdge extends ViewportCullingGraphEdge>(
  g: ViewportCullingGraph<TNode, TEdge>,
  nodes: TNode[],
  edges: TEdge[],
  cacheToPopulate?: ViewportCullingCache<TNode, TEdge>,
): string {
  if (cacheToPopulate) {
    cacheToPopulate.index.clear();
    cacheToPopulate.allTracked.clear();
  }

  let h1 = 2166136261 >>> 0;
  let h2 = 0x9e3779b9 >>> 0;
  let trackedNodeCount = 0;
  let trackedEdgeCount = 0;

  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]!;
    if (isEphemeralDiagramNode(node.id)) continue;
    const pos = node.getPosition?.();
    const size = node.getSize?.();
    if (!pos || !size) continue;
    trackedNodeCount++;
    const w = size.width || 0;
    const h = size.height || 0;
    [h1, h2] = mixSignatureStr(h1, h2, node.id);
    [h1, h2] = mixSignatureNum(h1, h2, pos.x);
    [h1, h2] = mixSignatureNum(h1, h2, pos.y);
    [h1, h2] = mixSignatureNum(h1, h2, w);
    [h1, h2] = mixSignatureNum(h1, h2, h);

    if (cacheToPopulate) {
      cacheToPopulate.allTracked.add(node);
      cacheToPopulate.index.insert(node, {
        minX: pos.x,
        minY: pos.y,
        maxX: pos.x + w,
        maxY: pos.y + h,
      });
    }
  }

  for (let i = 0; i < edges.length; i++) {
    const edge = edges[i]!;
    const src = edge.getSourcePoint?.();
    const tgt = edge.getTargetPoint?.();
    const verts = edge.getVertices?.() ?? [];
    const routePts = g.findViewByCell?.(edge)?.routePoints ?? [];
    if (!src && !tgt && verts.length === 0 && routePts.length === 0) continue;

    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    const includePoint = (pt: { x: number; y: number } | null | undefined) => {
      if (!pt || !Number.isFinite(pt.x) || !Number.isFinite(pt.y)) return;
      if (pt.x < minX) minX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y > maxY) maxY = pt.y;
    };
    includePoint(src);
    includePoint(tgt);
    for (let j = 0; j < verts.length; j++) includePoint(verts[j]);
    for (let j = 0; j < routePts.length; j++) includePoint(routePts[j]);
    if (!Number.isFinite(minX)) continue;

    trackedEdgeCount++;
    [h1, h2] = mixSignatureStr(h1, h2, edge.id);
    if (src) {
      [h1, h2] = mixSignatureNum(h1, h2, src.x);
      [h1, h2] = mixSignatureNum(h1, h2, src.y);
    } else {
      [h1, h2] = mixSignatureInt(h1, h2, -1);
    }
    if (tgt) {
      [h1, h2] = mixSignatureNum(h1, h2, tgt.x);
      [h1, h2] = mixSignatureNum(h1, h2, tgt.y);
    } else {
      [h1, h2] = mixSignatureInt(h1, h2, -2);
    }
    [h1, h2] = mixSignatureInt(h1, h2, verts.length);
    for (let j = 0; j < verts.length; j++) {
      const v = verts[j]!;
      [h1, h2] = mixSignatureNum(h1, h2, v.x);
      [h1, h2] = mixSignatureNum(h1, h2, v.y);
    }
    [h1, h2] = mixSignatureInt(h1, h2, routePts.length);
    for (let j = 0; j < routePts.length; j++) {
      const rp = routePts[j]!;
      [h1, h2] = mixSignatureNum(h1, h2, rp.x);
      [h1, h2] = mixSignatureNum(h1, h2, rp.y);
    }

    if (cacheToPopulate) {
      cacheToPopulate.allTracked.add(edge);
      cacheToPopulate.index.insert(edge, { minX, minY, maxX, maxY });
    }
  }

  const signature = `${trackedNodeCount}:${trackedEdgeCount}:${h1}:${h2}`;
  if (cacheToPopulate) {
    cacheToPopulate.signature = signature;
  }
  return signature;
}

function escapeAttrValue(value: string): string {
  if (typeof CSS !== "undefined" && typeof CSS.escape === "function") {
    return CSS.escape(value);
  }
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function findCellElement<TNode extends ViewportCullingGraphNode, TEdge extends ViewportCullingGraphEdge>(
  g: ViewportCullingGraph<TNode, TEdge>,
  cell: TNode | TEdge,
): HTMLElement | null {
  const view = g.findViewByCell?.(cell);
  if (view?.container) {
    return view.container as HTMLElement;
  }
  if (!g.container || typeof (g.container as HTMLElement).querySelector !== "function") {
    return null;
  }
  try {
    return (g.container as HTMLElement).querySelector(
      `[data-cell-id="${escapeAttrValue(cell.id)}"]`,
    ) as HTMLElement | null;
  } catch {
    return null;
  }
}

/**
 * Schedules a debounced viewport culling pass for large diagrams (>250 nodes).
 * Temporarily hides SVG nodes and edges completely outside the container viewport to ensure 60fps
 * panning and zooming in massive models.
 */
export function scheduleViewportCulling<
  TNode extends ViewportCullingGraphNode,
  TEdge extends ViewportCullingGraphEdge = ViewportCullingGraphEdge,
>(g: ViewportCullingGraph<TNode, TEdge>) {
  if (!g || g.disposed) return;
  if (typeof document === "undefined") return;
  if (viewportCullRafs.has(g)) return;

  const rafId = requestAnimationFrame(() => {
    viewportCullRafs.delete(g);
    if (!g || g.disposed) return;
    performViewportCulling(g);
  });
  viewportCullRafs.set(g, rafId);
}

/**
 * Evaluates node and edge bounding boxes against the current visible viewport rectangle in graph coordinates
 * and hides or detaches elements outside the viewport buffer for large diagrams (>250 nodes).
 */
export function performViewportCulling<
  TNode extends ViewportCullingGraphNode,
  TEdge extends ViewportCullingGraphEdge = ViewportCullingGraphEdge,
>(g: ViewportCullingGraph<TNode, TEdge>, options?: ViewportCullingOptions) {
  if (!g || g.disposed || typeof document === "undefined") return;
  const container = g.container;
  if (!container) return;

  const { sx, sy } = typeof g.scale === "function" ? g.scale() : { sx: 1, sy: 1 };
  const lodTier = resolveDiagramLodTier(Math.min(sx, sy));
  if (typeof (container as HTMLElement).setAttribute === "function") {
    if ((container as HTMLElement).getAttribute("data-diagram-lod") !== lodTier) {
      (container as HTMLElement).setAttribute("data-diagram-lod", lodTier);
    }
  }

  const nodes = g.getNodes();
  const edges = typeof g.getEdges === "function" ? g.getEdges() : [];
  if (nodes.length <= 250) {
    reattachDetachedElements(viewportCullingCache.get(g));
    viewportCullingCache.delete(g);
    if (culledGraphs.has(g)) {
      culledGraphs.delete(g);
      for (const node of nodes) {
        if (isEphemeralDiagramNode(node.id)) continue;
        const el = findCellElement(g, node);
        if (el && el.style.visibility === "hidden") {
          el.style.visibility = "";
        }
      }
      for (const edge of edges) {
        const el = findCellElement(g, edge);
        if (el && el.style.visibility === "hidden") {
          el.style.visibility = "";
        }
      }
    }
    return;
  }
  culledGraphs.add(g);

  const shouldDetach =
    options?.detachOffscreenDom === true || (options?.detachOffscreenDom !== false && nodes.length > 500);

  const width = (typeof g.getWidth === "function" ? g.getWidth() : 0) || (container as HTMLElement).clientWidth || 800;
  const height =
    (typeof g.getHeight === "function" ? g.getHeight() : 0) || (container as HTMLElement).clientHeight || 600;
  const { tx, ty } = typeof g.translate === "function" ? g.translate() : { tx: 0, ty: 0 };

  const buffer = 150;
  const visibleBounds: SpatialBounds = {
    minX: -tx / sx - buffer,
    minY: -ty / sy - buffer,
    maxX: (-tx + width) / sx + buffer,
    maxY: (-ty + height) / sy + buffer,
  };

  let cache = viewportCullingCache.get(g) as ViewportCullingCache<TNode, TEdge> | undefined;
  let isRebuild = false;
  if (!cache) {
    cache = {
      index: new SpatialGridIndex<TNode | TEdge>(256),
      signature: "",
      prevVisible: new Set<TNode | TEdge>(),
      allTracked: new Set<TNode | TEdge>(),
      detachedParents: new Map<HTMLElement, Node>(),
      detachedCells: new Map<TNode | TEdge, HTMLElement>(),
      prevDetach: shouldDetach,
    };
    scanGeometry(g, nodes, edges, cache);
    viewportCullingCache.set(g, cache as ViewportCullingCache);
    isRebuild = true;
  } else {
    const signature = scanGeometry(g, nodes, edges);
    if (signature !== cache.signature) {
      reattachDetachedElements(cache as ViewportCullingCache);
      scanGeometry(g, nodes, edges, cache);
      isRebuild = true;
    } else if (cache.prevDetach !== shouldDetach) {
      if (!shouldDetach) {
        reattachDetachedElements(cache as ViewportCullingCache);
      }
      isRebuild = true;
    }
    cache.prevDetach = shouldDetach;
  }

  const nextVisible = cache.index.query(visibleBounds);

  const setCellVisible = (cell: TNode | TEdge, visible: boolean) => {
    const el = findCellElement(g, cell) ?? cache.detachedCells.get(cell) ?? null;
    if (!el) return;
    if (visible) {
      if (cache.detachedParents.has(el)) {
        const parent = cache.detachedParents.get(el)!;
        if (typeof (parent as { appendChild?: unknown }).appendChild === "function") {
          parent.appendChild(el);
        }
        cache.detachedParents.delete(el);
        cache.detachedCells.delete(cell);
        if (el.style) {
          el.style.visibility = "";
        }
      } else if (el.style.visibility === "hidden") {
        el.style.visibility = "";
      }
      return;
    }

    if (shouldDetach) {
      if (cache.detachedParents.has(el)) return;
      const parent = el.parentNode;
      if (parent && typeof (parent as { removeChild?: unknown }).removeChild === "function") {
        cache.detachedParents.set(el, parent);
        cache.detachedCells.set(cell, el);
        parent.removeChild(el);
        return;
      }
    }

    if (el.style.visibility !== "hidden") {
      el.style.visibility = "hidden";
    }
  };

  if (isRebuild) {
    for (const cell of cache.allTracked) {
      setCellVisible(cell, nextVisible.has(cell));
    }
  } else {
    for (const cell of cache.prevVisible) {
      if (!nextVisible.has(cell)) {
        setCellVisible(cell, false);
      }
    }
    for (const cell of nextVisible) {
      if (!cache.prevVisible.has(cell)) {
        setCellVisible(cell, true);
      }
    }
  }

  cache.prevVisible = nextVisible;
}
