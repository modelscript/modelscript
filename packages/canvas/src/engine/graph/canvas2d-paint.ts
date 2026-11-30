// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CameraController } from "../../core/camera.js";
import type { Scissor3DPortalManager } from "../../renderers/scissor-3d-manager.js";
import type { ScissorSnapshotBaker } from "../../renderers/snapshot-baker.js";
import type { WebGpuSchematicRenderer } from "../../renderers/webgpu-renderer.js";
import type { WorldPoint } from "../../schema/canvas-document.js";
import { paintCanvasPlot } from "../../widgets/canvas-plot.js";
import { paintCanvasTable, paintStickyBadge } from "../../widgets/canvas-table.js";
import { AnimationPropKind, type CompiledAnimationUpdate } from "../animation-engine.js";
import { paintGlyphToCanvas2D, type Canvas2DContextLike } from "../glyph-compiler.js";
import type { SoaSceneGraph } from "../soa-scene.js";
import type { UnifiedCell } from "./cell.js";
import { isDarkColorString, samplePointAlongPolyline } from "./geometry.js";
import type { EdgeRenderPathResult, UnifiedCanvasWidgetSpec } from "./types.js";

export interface Canvas2DPaintContext {
  width: number;
  height: number;
  bgColor: string;
  activeRenderMode: "svg" | "canvas2d";
  camera: CameraController;
  scene: SoaSceneGraph;
  cells: ReadonlyMap<string, UnifiedCell>;
  widgets: ReadonlyMap<string, UnifiedCanvasWidgetSpec>;
  portal3DManager: Scissor3DPortalManager;
  snapshotBaker: ScissorSnapshotBaker;
  webGpuRenderer: WebGpuSchematicRenderer;
  getEdges: () => UnifiedCell[];
  computeEdgeRenderPath: (edge: UnifiedCell) => EdgeRenderPathResult;
}

const edgePath2DCache = new WeakMap<UnifiedCell, { d: string; path: Path2D }>();

function parseLineDash(raw: string | undefined): number[] {
  if (typeof raw !== "string" || raw.trim().length === 0) return [];
  return raw
    .trim()
    .split(/[\s,]+/)
    .map(Number)
    .filter((n) => Number.isFinite(n) && n >= 0);
}

function resolveTerminalFromPoint(
  tip: WorldPoint,
  routePoints: WorldPoint[],
  fallback: WorldPoint,
  fromEnd: boolean,
): WorldPoint {
  if (fromEnd) {
    for (let i = routePoints.length - 1; i >= 0; i--) {
      const pt = routePoints[i]!;
      if (Math.hypot(tip.x - pt.x, tip.y - pt.y) > 1e-6) return pt;
    }
  } else {
    for (let i = 0; i < routePoints.length; i++) {
      const pt = routePoints[i]!;
      if (Math.hypot(tip.x - pt.x, tip.y - pt.y) > 1e-6) return pt;
    }
  }
  return fallback;
}

/**
 * Renders an edge endpoint marker (filled/open triangle, classic/async, diamond, or circle)
 * oriented along the terminal segment tangent from `from` to `tip`.
 */
export function paintEdgeMarker(
  ctx: Canvas2DContextLike,
  tip: WorldPoint,
  from: WorldPoint,
  marker: unknown,
  stroke: string,
  lineWidth: number,
): void {
  if (!marker) return;
  const markerObj = typeof marker === "object" && marker !== null ? (marker as Record<string, unknown>) : null;
  const rawName =
    typeof marker === "string"
      ? marker.trim().toLowerCase()
      : markerObj
        ? String(markerObj["name"] ?? markerObj["type"] ?? "block")
            .trim()
            .toLowerCase()
        : "block";
  if (!rawName || rawName === "none") return;

  const dx = tip.x - from.x;
  const dy = tip.y - from.y;
  const dist = Math.hypot(dx, dy);
  if (dist <= 1e-6) return;

  const ux = dx / dist;
  const uy = dy / dist;
  const nx = -uy;
  const ny = ux;

  const markerLen =
    markerObj && typeof markerObj["width"] === "number" && Number.isFinite(markerObj["width"])
      ? Math.max(1, markerObj["width"])
      : markerObj && typeof markerObj["size"] === "number" && Number.isFinite(markerObj["size"])
        ? Math.max(1, markerObj["size"])
        : Math.max(8, lineWidth * 4);
  const markerW =
    markerObj && typeof markerObj["height"] === "number" && Number.isFinite(markerObj["height"])
      ? Math.max(1, markerObj["height"])
      : markerObj && typeof markerObj["size"] === "number" && Number.isFinite(markerObj["size"])
        ? Math.max(1, markerObj["size"] * 0.8)
        : markerLen * 0.8;
  const halfW = markerW / 2;

  const rawFill = markerObj && typeof markerObj["fill"] === "string" ? markerObj["fill"] : undefined;
  const markerStroke = markerObj && typeof markerObj["stroke"] === "string" ? markerObj["stroke"] : stroke;
  const isOpen =
    rawName === "open" ||
    rawName === "vee" ||
    markerObj?.["open"] === true ||
    rawFill === "none" ||
    rawFill === "transparent";
  const fillColor = rawFill && rawFill !== "none" && rawFill !== "transparent" ? rawFill : stroke;

  const backX = tip.x - ux * markerLen;
  const backY = tip.y - uy * markerLen;

  ctx.save();
  if (rawName === "circle") {
    const r = Math.min(markerLen, markerW) * 0.45;
    const cx = tip.x - ux * r;
    const cy = tip.y - uy * r;
    ctx.beginPath();
    ctx.arc(cx, cy, r, 0, Math.PI * 2);
    if (!isOpen) {
      ctx.fillStyle = fillColor;
      ctx.fill();
    }
    ctx.strokeStyle = markerStroke;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  } else if (rawName === "diamond") {
    const midX = tip.x - ux * (markerLen * 0.5);
    const midY = tip.y - uy * (markerLen * 0.5);
    ctx.beginPath();
    ctx.moveTo(tip.x, tip.y);
    ctx.lineTo(midX + nx * halfW, midY + ny * halfW);
    ctx.lineTo(backX, backY);
    ctx.lineTo(midX - nx * halfW, midY - ny * halfW);
    ctx.closePath();
    if (!isOpen) {
      ctx.fillStyle = fillColor;
      ctx.fill();
    }
    if (isOpen || (markerObj && typeof markerObj["stroke"] === "string")) {
      ctx.strokeStyle = markerStroke;
      ctx.lineWidth = lineWidth;
      ctx.stroke();
    }
  } else if (isOpen) {
    ctx.beginPath();
    ctx.moveTo(backX + nx * halfW, backY + ny * halfW);
    ctx.lineTo(tip.x, tip.y);
    ctx.lineTo(backX - nx * halfW, backY - ny * halfW);
    ctx.strokeStyle = markerStroke;
    ctx.lineWidth = lineWidth;
    ctx.stroke();
  } else if (rawName === "classic" || rawName === "async") {
    const notchX = tip.x - ux * (markerLen * 0.75);
    const notchY = tip.y - uy * (markerLen * 0.75);
    ctx.beginPath();
    ctx.moveTo(tip.x, tip.y);
    ctx.lineTo(backX + nx * halfW, backY + ny * halfW);
    ctx.lineTo(notchX, notchY);
    ctx.lineTo(backX - nx * halfW, backY - ny * halfW);
    ctx.closePath();
    ctx.fillStyle = fillColor;
    ctx.fill();
  } else {
    ctx.beginPath();
    ctx.moveTo(tip.x, tip.y);
    ctx.lineTo(backX + nx * halfW, backY + ny * halfW);
    ctx.lineTo(backX - nx * halfW, backY - ny * halfW);
    ctx.closePath();
    ctx.fillStyle = fillColor;
    ctx.fill();
  }
  ctx.restore();
}

export function paintSceneToCanvas2D(
  ctx: Canvas2DContextLike,
  host: Canvas2DPaintContext,
  options: { dark?: boolean | undefined } = {},
): {
  drawnNodes: number;
  drawnEdges: number;
  drawnWidgets: number;
  drawnFrozenPortals: number;
} {
  const cam = host.camera.getState();
  const visibleRect = host.camera.getVisibleWorldBounds({ width: host.width, height: host.height }, 64);
  const visibleNodes = host.scene.queryVisibleNodes(visibleRect);

  ctx.save();
  ctx.translate(cam.tx, cam.ty);
  ctx.scale(cam.zoom, cam.zoom);

  const vMinX = visibleRect.x;
  const vMinY = visibleRect.y;
  const vMaxX = visibleRect.x + visibleRect.width;
  const vMaxY = visibleRect.y + visibleRect.height;

  let drawnEdges = 0;
  for (const edge of host.getEdges()) {
    const { d, sourcePt, targetPt, routePoints, stroke, strokeWidth, strokeDasharray, sourceMarker, targetMarker } =
      host.computeEdgeRenderPath(edge);
    if (!d) continue;
    // Frustum-cull offscreen edges
    let eMinX = Math.min(sourcePt.x, targetPt.x);
    let eMaxX = Math.max(sourcePt.x, targetPt.x);
    let eMinY = Math.min(sourcePt.y, targetPt.y);
    let eMaxY = Math.max(sourcePt.y, targetPt.y);
    for (const rp of routePoints) {
      if (rp.x < eMinX) eMinX = rp.x;
      if (rp.x > eMaxX) eMaxX = rp.x;
      if (rp.y < eMinY) eMinY = rp.y;
      if (rp.y > eMaxY) eMaxY = rp.y;
    }
    if (eMaxX < vMinX || eMinX > vMaxX || eMaxY < vMinY || eMinY > vMaxY) continue;

    const scaledLineWidth = strokeWidth / Math.max(0.25, cam.zoom);
    if (typeof Path2D !== "undefined") {
      let cached = edgePath2DCache.get(edge);
      if (!cached || cached.d !== d) {
        cached = { d, path: new Path2D(d) };
        edgePath2DCache.set(edge, cached);
      }
      ctx.strokeStyle = stroke;
      ctx.lineWidth = scaledLineWidth;
      const dashSegs = parseLineDash(strokeDasharray);
      const hasDash = dashSegs.length > 0 && typeof ctx.setLineDash === "function";
      if (hasDash) ctx.setLineDash!(dashSegs);
      ctx.stroke(cached.path);
      if (hasDash) ctx.setLineDash!([]);
    }

    if (sourceMarker) {
      const fromPt = resolveTerminalFromPoint(sourcePt, routePoints, targetPt, false);
      paintEdgeMarker(ctx, sourcePt, fromPt, sourceMarker, stroke, scaledLineWidth);
    }
    if (targetMarker) {
      const fromPt = resolveTerminalFromPoint(targetPt, routePoints, sourcePt, true);
      paintEdgeMarker(ctx, targetPt, fromPt, targetMarker, stroke, scaledLineWidth);
    }

    if (cam.zoom >= 0.35) {
      const rawLabels =
        (
          edge as {
            getLabels?: () => Array<{
              attrs?: {
                label?: { text?: string | undefined } | undefined;
                text?:
                  { text?: string | undefined; fill?: string | undefined; fontSize?: number | undefined } | undefined;
                rect?: { fill?: string | undefined; stroke?: string | undefined } | undefined;
              };
              position?: number | { distance?: number | undefined } | undefined;
            }>;
          }
        ).getLabels?.() ?? edge.labels;

      if (Array.isArray(rawLabels) && rawLabels.length > 0) {
        const pts = [sourcePt, ...routePoints, targetPt];
        for (const rawLabel of rawLabels) {
          if (!rawLabel || typeof rawLabel !== "object") continue;
          const lbl = rawLabel as {
            attrs?: {
              label?: { text?: string | undefined } | undefined;
              text?:
                { text?: string | undefined; fill?: string | undefined; fontSize?: number | undefined } | undefined;
              rect?: { fill?: string | undefined; stroke?: string | undefined } | undefined;
            };
            position?: number | { distance?: number | undefined } | undefined;
          };
          const text = (lbl.attrs?.text?.text ?? lbl.attrs?.label?.text ?? "").trim();
          if (!text) continue;

          const frac =
            typeof lbl.position === "number"
              ? lbl.position <= 1 && lbl.position >= 0
                ? lbl.position
                : 0.5
              : typeof lbl.position?.distance === "number" && lbl.position.distance <= 1 && lbl.position.distance >= 0
                ? lbl.position.distance
                : 0.5;
          const midPt = samplePointAlongPolyline(pts, frac);
          const fontSize = lbl.attrs?.text?.fontSize ?? 11;
          const padX = 5;

          ctx.save();
          ctx.font = `500 ${fontSize}px sans-serif`;
          const measuredW =
            typeof ctx.measureText === "function" ? ctx.measureText(text).width : text.length * (fontSize * 0.62);
          const boxW = Math.max(18, measuredW + padX * 2);
          const boxH = fontSize + 6;
          const bx = midPt.x - boxW / 2;
          const by = midPt.y - boxH / 2;

          ctx.beginPath();
          if (typeof ctx.roundRect === "function") {
            ctx.roundRect(bx, by, boxW, boxH, 3);
          } else {
            ctx.rect(bx, by, boxW, boxH);
          }
          ctx.fillStyle = lbl.attrs?.rect?.fill ?? "rgba(15, 23, 42, 0.85)";
          ctx.fill();
          if (lbl.attrs?.rect?.stroke) {
            ctx.strokeStyle = lbl.attrs.rect.stroke;
            ctx.lineWidth = 1 / Math.max(0.25, cam.zoom);
            ctx.stroke();
          }

          ctx.fillStyle = lbl.attrs?.text?.fill ?? "#e2e8f0";
          ctx.textAlign = "center";
          ctx.textBaseline = "middle";
          ctx.fillText(text, midPt.x, midPt.y);
          ctx.restore();
        }
      }
    }
    drawnEdges++;
  }

  let drawnNodes = 0;
  const lodMinimal = cam.zoom < 0.2;
  for (const summary of visibleNodes) {
    const cell = host.cells.get(summary.id);
    const glyph = cell?.getCompiledGlyph();
    if (!cell || !glyph) continue;
    ctx.save();
    const cx = summary.x + summary.width / 2;
    const cy = summary.y + summary.height / 2;
    ctx.translate(cx, cy);
    if (summary.angleDeg !== 0) ctx.rotate((summary.angleDeg * Math.PI) / 180);
    if (summary.flipX || summary.flipY) {
      ctx.scale(summary.flipX ? -1 : 1, summary.flipY ? -1 : 1);
    }
    ctx.translate(-summary.width / 2, -summary.height / 2);
    paintGlyphToCanvas2D(ctx, glyph, summary.width, summary.height, {
      lodMinimal,
      scale: cam.zoom,
    });
    ctx.restore();
    drawnNodes++;
  }

  // Stamp offscreen-baked 3D LOD snapshots at 0 GPU cost for zoomed-out / idle portals
  const portalRects = host.portal3DManager.computeFrameScissorRects(host.camera, {
    width: host.width,
    height: host.height,
  });
  const drawnFrozenPortals = host.snapshotBaker.paintFrozenSnapshots(
    ctx,
    portalRects
      .filter((r) => !r.renderLive)
      .map((r) => {
        const cell = host.cells.get(r.portalId);
        return {
          portalId: r.portalId,
          x: cell?.x ?? r.cssX,
          y: cell?.y ?? r.cssY,
          width: cell?.width ?? r.cssWidth,
          height: cell?.height ?? r.cssHeight,
          snapshotFrozen: true,
          label: `${r.kind.toUpperCase()} (Frozen LOD)`,
        };
      }),
  );

  let drawnWidgets = 0;
  for (const w of host.widgets.values()) {
    if (w.kind === "plot" && w.plot) {
      paintCanvasPlot(
        ctx,
        { ...w.plot, tetherTarget: w.plot.tetherTarget ?? w.tetherTarget, dark: w.plot.dark ?? options.dark },
        w.bounds.x,
        w.bounds.y,
        w.bounds.width,
        w.bounds.height,
      );
      drawnWidgets++;
    } else if (w.kind === "table" && w.table) {
      paintCanvasTable(
        ctx,
        { ...w.table, dark: w.table.dark ?? options.dark },
        w.bounds.x,
        w.bounds.y,
        w.bounds.width,
        w.bounds.height,
      );
      drawnWidgets++;
    } else if (w.kind === "sticky" && w.sticky) {
      paintStickyBadge(
        ctx,
        { ...w.sticky, tetherTarget: w.sticky.tetherTarget ?? w.tetherTarget, dark: w.sticky.dark ?? options.dark },
        w.bounds.x,
        w.bounds.y,
        w.bounds.width,
        w.bounds.height,
      );
      drawnWidgets++;
    }
  }

  ctx.restore();
  return { drawnNodes, drawnEdges, drawnWidgets, drawnFrozenPortals };
}

export function renderWidgetCanvasDom(
  widgetCanvasEl: HTMLCanvasElement | null,
  disposed: boolean,
  host: Canvas2DPaintContext,
): void {
  if (!widgetCanvasEl || disposed) return;
  if (host.widgets.size === 0 || (host.activeRenderMode === "canvas2d" && !host.webGpuRenderer.isReady())) {
    widgetCanvasEl.style.display = "none";
    return;
  }
  widgetCanvasEl.style.display = "block";
  const dpr = typeof window !== "undefined" ? Math.max(1, window.devicePixelRatio || 1) : 1;
  const targetW = Math.max(1, Math.round(host.width * dpr));
  const targetH = Math.max(1, Math.round(host.height * dpr));
  if (widgetCanvasEl.width !== targetW || widgetCanvasEl.height !== targetH) {
    widgetCanvasEl.width = targetW;
    widgetCanvasEl.height = targetH;
  }
  const ctx = widgetCanvasEl.getContext("2d");
  if (!ctx) return;
  const cam = host.camera.getState();
  const isDark = isDarkColorString(host.bgColor);
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, host.width, host.height);
  ctx.translate(cam.tx, cam.ty);
  ctx.scale(cam.zoom, cam.zoom);
  const ctxLike = ctx as unknown as Canvas2DContextLike;
  for (const w of host.widgets.values()) {
    if (w.kind === "plot" && w.plot) {
      paintCanvasPlot(
        ctxLike,
        { ...w.plot, tetherTarget: w.plot.tetherTarget ?? w.tetherTarget, dark: w.plot.dark ?? isDark },
        w.bounds.x,
        w.bounds.y,
        w.bounds.width,
        w.bounds.height,
      );
    } else if (w.kind === "table" && w.table) {
      paintCanvasTable(
        ctxLike,
        { ...w.table, dark: w.table.dark ?? isDark },
        w.bounds.x,
        w.bounds.y,
        w.bounds.width,
        w.bounds.height,
      );
    } else if (w.kind === "sticky" && w.sticky) {
      paintStickyBadge(
        ctxLike,
        { ...w.sticky, tetherTarget: w.sticky.tetherTarget ?? w.tetherTarget, dark: w.sticky.dark ?? isDark },
        w.bounds.x,
        w.bounds.y,
        w.bounds.width,
        w.bounds.height,
      );
    }
  }
  ctx.restore();
}

export function renderCanvas2DFrame(
  canvas2DEl: HTMLCanvasElement,
  webGpuCanvasEl: HTMLCanvasElement | null,
  widgetCanvasEl: HTMLCanvasElement | null,
  disposed: boolean,
  host: Canvas2DPaintContext,
): void {
  const dpr = typeof window !== "undefined" ? Math.max(1, window.devicePixelRatio || 1) : 1;
  const targetW = Math.max(1, Math.round(host.width * dpr));
  const targetH = Math.max(1, Math.round(host.height * dpr));

  // Attempt zero-overhead WebGPU instanced submission first when enabled & ready
  if (host.webGpuRenderer.isReady() && webGpuCanvasEl) {
    if (webGpuCanvasEl.width !== targetW || webGpuCanvasEl.height !== targetH) {
      webGpuCanvasEl.width = targetW;
      webGpuCanvasEl.height = targetH;
    }
    webGpuCanvasEl.style.display = "block";
    const gpuRes = host.webGpuRenderer.renderFrame(host.scene, host.camera, {
      width: host.width,
      height: host.height,
    });
    if (gpuRes.rendered) {
      canvas2DEl.style.display = "none";
      renderWidgetCanvasDom(widgetCanvasEl, disposed, host);
      return;
    }
  }

  canvas2DEl.style.display = "block";
  if (canvas2DEl.width !== targetW || canvas2DEl.height !== targetH) {
    canvas2DEl.width = targetW;
    canvas2DEl.height = targetH;
  }
  const ctx = canvas2DEl.getContext("2d");
  if (!ctx) return;
  ctx.save();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, host.width, host.height);
  const isDark = isDarkColorString(host.bgColor);
  paintSceneToCanvas2D(ctx as unknown as Canvas2DContextLike, host, { dark: isDark });
  ctx.restore();
}

export function applyAnimationUpdateToCell(cell: UnifiedCell, upd: CompiledAnimationUpdate): void {
  if (upd.propKind === AnimationPropKind.FILL_COLOR && upd.color) {
    cell.attr(`${upd.selector}/fill`, upd.color);
  } else if (upd.propKind === AnimationPropKind.STROKE_COLOR && upd.color) {
    cell.attr(`${upd.selector}/stroke`, upd.color);
  } else if (upd.propKind === AnimationPropKind.ROTATION) {
    cell.rotate(upd.numericValue, { absolute: true });
  } else if (upd.propKind === AnimationPropKind.OPACITY) {
    cell.attr(`${upd.selector}/opacity`, Math.max(0, Math.min(1, upd.normalized)));
  } else if (upd.propKind === AnimationPropKind.VISIBLE) {
    cell.setVisible(upd.numericValue > 0.5);
  } else if (upd.propKind === AnimationPropKind.TEXT && upd.formattedValue !== undefined) {
    cell.attr(`${upd.selector}/text`, upd.formattedValue);
  } else if (upd.propKind === AnimationPropKind.FLOW_SPEED) {
    cell.attr(`${upd.selector}/stroke-dashoffset`, -upd.numericValue);
  } else if (upd.propKind === AnimationPropKind.STROKE_WIDTH) {
    cell.attr(`${upd.selector}/stroke-width`, Math.max(0.5, upd.numericValue));
  } else if (upd.propKind === AnimationPropKind.FILL_LEVEL) {
    const n = Math.max(0, Math.min(1, upd.normalized));
    const h = cell.height || 1;
    cell.attr(`${upd.selector}/transform`, `translate(0, ${(h * (1 - n)).toFixed(2)}) scale(1, ${n.toFixed(3)})`);
  }
}

export function createWebGpuCanvasEl(rootEl: HTMLElement | null): HTMLCanvasElement | null {
  if (typeof document === "undefined" || !rootEl) return null;
  const gpuCanvas = document.createElement("canvas");
  gpuCanvas.className = "ms-webgpu-layer";
  gpuCanvas.style.position = "absolute";
  gpuCanvas.style.inset = "0";
  gpuCanvas.style.width = "100%";
  gpuCanvas.style.height = "100%";
  gpuCanvas.style.pointerEvents = "none";
  gpuCanvas.style.display = "none";
  rootEl.insertBefore(gpuCanvas, rootEl.firstChild);
  return gpuCanvas;
}

export function resolveDesiredRenderMode(
  preference: "auto" | "svg" | "canvas2d",
  nodeCount: number,
  highScaleThreshold: number,
): "svg" | "canvas2d" {
  if (preference === "canvas2d") return "canvas2d";
  if (preference === "svg") return "svg";
  return nodeCount > highScaleThreshold ? "canvas2d" : "svg";
}

export function applyRenderModeToDom(params: {
  desired: "svg" | "canvas2d";
  canvas2DEl: HTMLCanvasElement | null;
  webGpuCanvasEl: HTMLCanvasElement | null;
  webGpuReady: boolean;
  nodesG: SVGGElement | null;
  edgesG: SVGGElement | null;
  cells: ReadonlyMap<string, UnifiedCell>;
  scheduleCanvas2DRender: () => void;
  rebuildCellDom: (cell: UnifiedCell) => void;
}): void {
  const {
    desired,
    canvas2DEl,
    webGpuCanvasEl,
    webGpuReady,
    nodesG,
    edgesG,
    cells,
    scheduleCanvas2DRender,
    rebuildCellDom,
  } = params;
  if (canvas2DEl) canvas2DEl.style.display = desired === "canvas2d" ? "block" : "none";
  if (webGpuCanvasEl) webGpuCanvasEl.style.display = desired === "canvas2d" && webGpuReady ? "block" : "none";
  if (nodesG && edgesG) {
    if (desired === "canvas2d") {
      nodesG.innerHTML = "";
      edgesG.innerHTML = "";
      scheduleCanvas2DRender();
    } else {
      for (const c of cells.values()) rebuildCellDom(c);
    }
  }
}
