// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Generic Data-Driven Architecture Diagram Engine
 *
 * Implements the ModelScript academic publication look and feel (rose/plum,
 * peach/terracotta, stone/sand, numbered step badges, outer stage frames,
 * nested sub-cards, semantic arrows, and bottom legend bar) from a pure
 * declarative JSON/TS specification with zero hardcoded pixel coordinates.
 *
 * Shared between:
 *  - `<MsArchDiagram :spec="..." />` in VitePress (reactive CSS theme tokens)
 *  - Static SVG export (`renderArchDiagramSvg(spec, "light" | "dark")`) for READMEs
 */

export type ArchTone = "rose" | "peach" | "stone";
export type ArchEdgeKind = "primary" | "output" | "feedback";
export type ArchIconKind = "chip" | "bars" | "none";
export type ArchEdgeRoute = "auto" | "straight" | "orthogonal" | "bottom-loop";

export interface ArchSubCardSpec {
  title: string;
  subtitle?: string;
}

export interface ArchNodeSpec {
  id: string;
  title: string;
  subtitle?: string;
  detail?: string;
  tone: ArchTone;
  icon?: ArchIconKind;
  /** Optional side-by-side nested sub-cards inside the module (e.g. Salsa + Ontology). */
  children?: ArchSubCardSpec[];
  /** Optional minimum width override for this column (defaults to automatic). */
  minWidth?: number;
}

export interface ArchColumnSpec {
  /** Optional dashed sub-container label above the column stack. */
  title?: string;
  /** Render a dashed bounding box around this column stack. */
  dashed?: boolean;
  /** Explicit column width in SVG user units (optional; auto-sized if omitted). */
  width?: number;
  nodes: ArchNodeSpec[];
}

export interface ArchFrameSpec {
  id: string;
  title?: string;
  icon?: ArchIconKind;
  /** Render an outer rounded frame box (default: true when `title` is set). */
  framed?: boolean;
  columns: ArchColumnSpec[];
}

export interface ArchEdgeSpec {
  from: string;
  to: string;
  kind?: ArchEdgeKind;
  /** Optional numbered circular step badge placed on the edge. */
  step?: string | number;
  /** Optional short label rendered along the edge. */
  label?: string;
  route?: ArchEdgeRoute;
}

export interface ArchLegendItemSpec {
  type: "edge" | "tone";
  kind?: ArchEdgeKind;
  tone?: ArchTone;
  label: string;
}

export interface ArchDiagramSpec {
  ariaLabel: string;
  frames: ArchFrameSpec[];
  edges: ArchEdgeSpec[];
  /** Bottom legend items; set `legend: []` to hide, or omit to auto-generate. */
  legend?: ArchLegendItemSpec[];
  /** Optional layout spacing overrides. */
  layout?: {
    columnGap?: number;
    frameGap?: number;
    nodeGap?: number;
    padding?: number;
  };
}

export interface ArchThemePalette {
  bg: string;
  frameBg: string;
  frameStroke: string;
  dashedStroke: string;
  titleText: string;
  bodyText: string;
  mutedText: string;
  roseFill: string;
  roseInnerFill: string;
  roseStroke: string;
  roseTitle: string;
  peachFill: string;
  peachInnerFill: string;
  peachStroke: string;
  peachTitle: string;
  stoneFill: string;
  stoneInnerFill: string;
  stoneStroke: string;
  stoneTitle: string;
  badgeFill: string;
  badgeText: string;
  arrowPrimary: string;
  arrowOutput: string;
  arrowFeedback: string;
  chipFill: string;
}

/** Exact light/dark palette from `scripts/build/render-architecture-svg.ts`. */
export const ARCH_LIGHT_PALETTE: ArchThemePalette = {
  bg: "#FFFFFF",
  frameBg: "#FFFFFF",
  frameStroke: "#5A5558",
  dashedStroke: "#9A8C8E",
  titleText: "#1F1A1C",
  bodyText: "#3A3234",
  mutedText: "#5F5558",
  roseFill: "#F9E6EC",
  roseInnerFill: "#FDF4F7",
  roseStroke: "#9B4D6B",
  roseTitle: "#6B2742",
  peachFill: "#FDECE2",
  peachInnerFill: "#FFF6F0",
  peachStroke: "#C96A3B",
  peachTitle: "#8C3D18",
  stoneFill: "#F5F0EE",
  stoneInnerFill: "#FAF8F7",
  stoneStroke: "#8A7F7D",
  stoneTitle: "#2F2729",
  badgeFill: "#4A2B38",
  badgeText: "#FFFFFF",
  arrowPrimary: "#8C3B5A",
  arrowOutput: "#C96A3B",
  arrowFeedback: "#6B5B63",
  chipFill: "#8C3B5A",
};

export const ARCH_DARK_PALETTE: ArchThemePalette = {
  bg: "#0D1117",
  frameBg: "#161B22",
  frameStroke: "#484F58",
  dashedStroke: "#6E7681",
  titleText: "#F0F6FC",
  bodyText: "#E6EDF3",
  mutedText: "#9EA7B3",
  roseFill: "#2D1922",
  roseInnerFill: "#211219",
  roseStroke: "#C96B8C",
  roseTitle: "#F7C6D6",
  peachFill: "#2E1D15",
  peachInnerFill: "#231610",
  peachStroke: "#E08657",
  peachTitle: "#FAD4BE",
  stoneFill: "#1C2128",
  stoneInnerFill: "#161B22",
  stoneStroke: "#6E7681",
  stoneTitle: "#E6EDF3",
  badgeFill: "#D27798",
  badgeText: "#0D1117",
  arrowPrimary: "#D27798",
  arrowOutput: "#E08657",
  arrowFeedback: "#9E8C95",
  chipFill: "#D27798",
};

export interface LaidOutSubCard {
  x: number;
  y: number;
  w: number;
  h: number;
  title: string;
  subtitle?: string | undefined;
}

export interface LaidOutNode {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  cx: number;
  cy: number;
  colGlobalIdx: number;
  title: string;
  subtitle?: string | undefined;
  detail?: string | undefined;
  tone: ArchTone;
  icon: ArchIconKind;
  children: LaidOutSubCard[];
}

export interface LaidOutDashedGroup {
  x: number;
  y: number;
  w: number;
  h: number;
  title?: string | undefined;
}

export interface LaidOutFrame {
  id: string;
  x: number;
  y: number;
  w: number;
  h: number;
  title?: string | undefined;
  icon: ArchIconKind;
  framed: boolean;
  dashedGroups: LaidOutDashedGroup[];
}

export interface LaidOutEdge {
  id: string;
  d: string;
  kind: ArchEdgeKind;
  step?: string | undefined;
  badgeX?: number | undefined;
  badgeY?: number | undefined;
  label?: string | undefined;
  labelX?: number | undefined;
  labelY?: number | undefined;
}

export interface LaidOutLegendItem {
  x: number;
  y: number;
  type: "edge" | "tone";
  kind?: ArchEdgeKind | undefined;
  tone?: ArchTone | undefined;
  label: string;
}

export interface LaidOutArchDiagram {
  width: number;
  height: number;
  ariaLabel: string;
  frames: LaidOutFrame[];
  nodes: LaidOutNode[];
  edges: LaidOutEdge[];
  legend: LaidOutLegendItem[];
  legendY: number;
}

function estimateNodeWidth(node: ArchNodeSpec): number {
  if (node.minWidth) return node.minWidth;
  const titleW = node.title.length * 7.6 + (node.icon && node.icon !== "none" ? 42 : 28);
  const subW = node.subtitle ? node.subtitle.length * 6.0 + 28 : 0;
  const detW = node.detail ? node.detail.length * 5.8 + 28 : 0;
  let childrenW = 0;
  if (node.children && node.children.length > 0) {
    const perChild = Math.max(
      ...node.children.map((c) => Math.max(c.title.length * 6.8, (c.subtitle?.length ?? 0) * 5.8) + 24),
    );
    childrenW = node.children.length * perChild + (node.children.length - 1) * 10 + 24;
  }
  return Math.max(154, Math.min(420, Math.ceil(Math.max(titleW, subW, detW, childrenW))));
}

function estimateNodeHeight(node: ArchNodeSpec): number {
  if (node.children && node.children.length > 0) {
    const hasChildSub = node.children.some((c) => Boolean(c.subtitle));
    const childH = hasChildSub ? 44 : 32;
    return 34 + childH + 12;
  }
  if (node.subtitle && node.detail) return 72;
  if (node.subtitle) return 58;
  return 40;
}

function deriveDefaultLegend(spec: ArchDiagramSpec): ArchLegendItemSpec[] {
  const edgeKinds = new Set<ArchEdgeKind>();
  for (const e of spec.edges) edgeKinds.add(e.kind ?? "primary");
  const tones = new Set<ArchTone>();
  for (const f of spec.frames) {
    for (const c of f.columns) {
      for (const n of c.nodes) tones.add(n.tone);
    }
  }
  const items: ArchLegendItemSpec[] = [];
  if (edgeKinds.has("primary")) items.push({ type: "edge", kind: "primary", label: "Data / IR flow" });
  if (edgeKinds.has("output")) items.push({ type: "edge", kind: "output", label: "Solver / projection output" });
  if (edgeKinds.has("feedback")) items.push({ type: "edge", kind: "feedback", label: "Event / feedback path" });
  if (tones.has("rose")) items.push({ type: "tone", tone: "rose", label: "Frontend & Verification" });
  if (tones.has("peach")) items.push({ type: "tone", tone: "peach", label: "Solvers & Execution" });
  if (tones.has("stone")) items.push({ type: "tone", tone: "stone", label: "Inputs & Outputs" });
  return items;
}

/**
 * Computes deterministic, balanced SVG geometry for any `ArchDiagramSpec`.
 */
export function layoutArchDiagram(spec: ArchDiagramSpec): LaidOutArchDiagram {
  const pad = spec.layout?.padding ?? 18;
  const frameGap = spec.layout?.frameGap ?? 46;
  const colGap = spec.layout?.columnGap ?? 44;
  const nodeGap = spec.layout?.nodeGap ?? 16;
  const framePadX = 16;
  const framePadBottom = 18;
  const frameHeaderH = 38;
  const dashedPadX = 10;
  const dashedPadTop = 24;
  const dashedPadBottom = 12;

  const hasBottomLoop = spec.edges.some((e) => e.route === "bottom-loop");

  // 1. Pre-measure columns & frames
  interface MeasuredCol {
    spec: ArchColumnSpec;
    width: number;
    innerHeight: number;
    totalHeight: number;
    nodeHeights: number[];
    globalIdx: number;
  }
  interface MeasuredFrame {
    spec: ArchFrameSpec;
    framed: boolean;
    cols: MeasuredCol[];
    width: number;
    contentHeight: number;
  }

  let globalColCounter = 0;
  const measuredFrames: MeasuredFrame[] = spec.frames.map((frame) => {
    const framed = frame.framed ?? Boolean(frame.title);
    const cols: MeasuredCol[] = frame.columns.map((col) => {
      const nodeHeights = col.nodes.map(estimateNodeHeight);
      const colW =
        col.width ?? Math.max(col.title ? col.title.length * 6.8 + 20 : 0, ...col.nodes.map(estimateNodeWidth));
      const innerH = nodeHeights.reduce((a, b) => a + b, 0) + Math.max(0, nodeHeights.length - 1) * nodeGap;
      const totalH = col.dashed ? innerH + dashedPadTop + dashedPadBottom : innerH + (col.title ? 20 : 0);
      return {
        spec: col,
        width: colW + (col.dashed ? dashedPadX * 2 : 0),
        innerHeight: innerH,
        totalHeight: totalH,
        nodeHeights,
        globalIdx: globalColCounter++,
      };
    });

    const colsTotalW = cols.reduce((s, c) => s + c.width, 0) + Math.max(0, cols.length - 1) * colGap;
    const headerMinW = frame.title ? frame.title.length * 7.8 + 70 : 0;
    const width = Math.max(colsTotalW + (framed ? framePadX * 2 : 0), headerMinW);
    const contentHeight = Math.max(0, ...cols.map((c) => c.totalHeight));
    return { spec: frame, framed, cols, width, contentHeight };
  });

  const maxContentH = Math.max(80, ...measuredFrames.map((f) => f.contentHeight));
  const anyFramed = measuredFrames.some((f) => f.framed);
  const frameBoxH = maxContentH + (anyFramed ? frameHeaderH + framePadBottom + 8 : 16);

  // 2. Position frames, dashed groups, and nodes
  const laidOutFrames: LaidOutFrame[] = [];
  const laidOutNodes: LaidOutNode[] = [];
  const nodeById = new Map<string, LaidOutNode>();

  let curX = pad;
  const frameTopY = pad;

  for (const mf of measuredFrames) {
    const dashedGroups: LaidOutDashedGroup[] = [];
    const colsTotalW = mf.cols.reduce((s, c) => s + c.width, 0) + Math.max(0, mf.cols.length - 1) * colGap;
    let colX = curX + (mf.width - colsTotalW) / 2;
    const contentStartY = frameTopY + (mf.framed ? frameHeaderH + 4 : 8);

    for (const mc of mf.cols) {
      // Vertically center shorter columns inside the frame for visual balance
      const colTopY = contentStartY + (maxContentH - mc.totalHeight) / 2;
      const nodeX = colX + (mc.spec.dashed ? dashedPadX : 0);
      const nodeW = mc.width - (mc.spec.dashed ? dashedPadX * 2 : 0);

      if (mc.spec.dashed) {
        dashedGroups.push({
          x: colX,
          y: colTopY,
          w: mc.width,
          h: mc.totalHeight,
          title: mc.spec.title,
        });
      }

      let curNodeY = colTopY + (mc.spec.dashed ? dashedPadTop : mc.spec.title ? 20 : 0);
      for (let i = 0; i < mc.spec.nodes.length; i++) {
        const nSpec = mc.spec.nodes[i]!;
        const nH = mc.nodeHeights[i]!;

        const children: LaidOutSubCard[] = [];
        if (nSpec.children && nSpec.children.length > 0) {
          const padIn = 10;
          const gapIn = 10;
          const childW = (nodeW - padIn * 2 - gapIn * (nSpec.children.length - 1)) / nSpec.children.length;
          const childH = nH - 42;
          const childY = curNodeY + 30;
          nSpec.children.forEach((ch, ci) => {
            children.push({
              x: nodeX + padIn + ci * (childW + gapIn),
              y: childY,
              w: childW,
              h: childH,
              title: ch.title,
              subtitle: ch.subtitle,
            });
          });
        }

        const node: LaidOutNode = {
          id: nSpec.id,
          x: nodeX,
          y: curNodeY,
          w: nodeW,
          h: nH,
          cx: nodeX + nodeW / 2,
          cy: curNodeY + nH / 2,
          colGlobalIdx: mc.globalIdx,
          title: nSpec.title,
          subtitle: nSpec.subtitle,
          detail: nSpec.detail,
          tone: nSpec.tone,
          icon: nSpec.icon ?? "none",
          children,
        };
        laidOutNodes.push(node);
        nodeById.set(node.id, node);
        curNodeY += nH + nodeGap;
      }

      colX += mc.width + colGap;
    }

    laidOutFrames.push({
      id: mf.spec.id,
      x: curX,
      y: frameTopY,
      w: mf.width,
      h: frameBoxH,
      title: mf.spec.title,
      icon: mf.spec.icon ?? "none",
      framed: mf.framed,
      dashedGroups,
    });

    curX += mf.width + frameGap;
  }

  const totalWidth = Math.max(640, Math.ceil(curX - frameGap + pad));
  const loopChannelY = frameTopY + frameBoxH + 26;

  // 3. Route edges cleanly between node ports
  const laidOutEdges: LaidOutEdge[] = [];
  spec.edges.forEach((e, idx) => {
    const src = nodeById.get(e.from);
    const dst = nodeById.get(e.to);
    if (!src || !dst) return;

    const kind: ArchEdgeKind = e.kind ?? "primary";
    const route = e.route ?? "auto";
    let d = "";
    let badgeX: number | undefined;
    let badgeY: number | undefined;
    let labelX: number | undefined;
    let labelY: number | undefined;

    if (route === "bottom-loop") {
      const hasNodeBelowSrc = laidOutNodes.some((other) => other.colGlobalIdx === src.colGlobalIdx && other.y > src.y);
      const tx = dst.cx;
      const ty = dst.y + dst.h;
      if (hasNodeBelowSrc) {
        const sx = src.x + src.w;
        const sy = src.cy;
        const rx = totalWidth - pad + 4;
        d = `M ${sx.toFixed(1)} ${sy.toFixed(1)} L ${rx.toFixed(1)} ${sy.toFixed(1)} L ${rx.toFixed(1)} ${loopChannelY.toFixed(1)} L ${tx.toFixed(1)} ${loopChannelY.toFixed(1)} L ${tx.toFixed(1)} ${(ty + 3).toFixed(1)}`;
        badgeX = (rx + tx) / 2;
        badgeY = loopChannelY;
        labelX = (rx + tx) / 2;
        labelY = loopChannelY - 8;
      } else {
        const sx = src.cx;
        const sy = src.y + src.h;
        d = `M ${sx.toFixed(1)} ${sy.toFixed(1)} L ${sx.toFixed(1)} ${loopChannelY.toFixed(1)} L ${tx.toFixed(1)} ${loopChannelY.toFixed(1)} L ${tx.toFixed(1)} ${(ty + 3).toFixed(1)}`;
        badgeX = (sx + tx) / 2;
        badgeY = loopChannelY;
        labelX = (sx + tx) / 2;
        labelY = loopChannelY - 8;
      }
    } else if (src.colGlobalIdx === dst.colGlobalIdx) {
      // Same-column vertical edge
      const goingDown = dst.y >= src.y;
      const sx = src.cx;
      const sy = goingDown ? src.y + src.h : src.y;
      const ty = goingDown ? dst.y - 3 : dst.y + dst.h + 3;
      d = `M ${sx.toFixed(1)} ${sy.toFixed(1)} L ${sx.toFixed(1)} ${ty.toFixed(1)}`;
      badgeX = sx + 18;
      badgeY = (sy + ty) / 2;
      labelX = sx + (e.step !== undefined ? 34 : 12);
      labelY = (sy + ty) / 2 + 4;
    } else {
      // Cross-column left-to-right (or right-to-left) edge
      const ltr = dst.cx >= src.cx;
      const sx = ltr ? src.x + src.w : src.x;
      const sy = src.cy;
      const tx = ltr ? dst.x - 3 : dst.x + dst.w + 3;
      const ty = dst.cy;
      const midX = (sx + tx) / 2;

      if (route === "straight" || Math.abs(sy - ty) < 6) {
        d = `M ${sx.toFixed(1)} ${sy.toFixed(1)} L ${tx.toFixed(1)} ${ty.toFixed(1)}`;
        badgeX = midX;
        badgeY = (sy + ty) / 2;
        labelX = midX;
        labelY = (sy + ty) / 2 - (e.step !== undefined ? 16 : 8);
      } else {
        // Clean orthogonal Z-bend through gutter midpoint
        d = `M ${sx.toFixed(1)} ${sy.toFixed(1)} L ${midX.toFixed(1)} ${sy.toFixed(1)} L ${midX.toFixed(1)} ${ty.toFixed(1)} L ${tx.toFixed(1)} ${ty.toFixed(1)}`;
        badgeX = midX;
        badgeY = (sy + ty) / 2;
        labelX = midX;
        labelY = Math.min(sy, ty) - 7;
      }
    }

    laidOutEdges.push({
      id: `edge-${idx}-${e.from}-${e.to}`,
      d,
      kind,
      step: e.step !== undefined ? String(e.step) : undefined,
      badgeX,
      badgeY,
      label: e.label,
      labelX,
      labelY,
    });
  });

  // 4. Layout bottom legend bar (centered horizontally)
  const legendSpec = spec.legend !== undefined ? spec.legend : deriveDefaultLegend(spec);
  const legendY = hasBottomLoop ? loopChannelY + 22 : frameTopY + frameBoxH + 18;
  const laidOutLegend: LaidOutLegendItem[] = [];

  if (legendSpec.length > 0) {
    const itemWidths = legendSpec.map((item) => (item.type === "edge" ? 42 : 24) + item.label.length * 6.5 + 22);
    const totalLegendW = itemWidths.reduce((a, b) => a + b, 0) - 22;
    let lx = Math.max(pad + 8, (totalWidth - totalLegendW) / 2);
    legendSpec.forEach((item, i) => {
      laidOutLegend.push({
        x: lx,
        y: legendY,
        type: item.type,
        kind: item.kind,
        tone: item.tone,
        label: item.label,
      });
      lx += itemWidths[i]!;
    });
  }

  const totalHeight = Math.ceil(
    legendSpec.length > 0 ? legendY + 30 : hasBottomLoop ? loopChannelY + 22 : frameTopY + frameBoxH + pad,
  );

  return {
    width: totalWidth,
    height: totalHeight,
    ariaLabel: spec.ariaLabel,
    frames: laidOutFrames,
    nodes: laidOutNodes,
    edges: laidOutEdges,
    legend: laidOutLegend,
    legendY,
  };
}

function escapeXml(text: string): string {
  return text.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;").replaceAll('"', "&quot;");
}

/**
 * Pure static SVG renderer (for GitHub READMEs / CLI export) sharing the exact
 * same layout engine and palette as `<MsArchDiagram />`.
 */
export function renderArchDiagramSvg(spec: ArchDiagramSpec, mode: "light" | "dark"): string {
  const p = mode === "dark" ? ARCH_DARK_PALETTE : ARCH_LIGHT_PALETTE;
  const g = layoutArchDiagram(spec);

  const toneColors = (tone: ArchTone) => {
    if (tone === "rose") return { fill: p.roseFill, inner: p.roseInnerFill, stroke: p.roseStroke, title: p.roseTitle };
    if (tone === "peach")
      return { fill: p.peachFill, inner: p.peachInnerFill, stroke: p.peachStroke, title: p.peachTitle };
    return { fill: p.stoneFill, inner: p.stoneInnerFill, stroke: p.stoneStroke, title: p.stoneTitle };
  };

  const edgeStroke = (kind: ArchEdgeKind) =>
    kind === "output" ? p.arrowOutput : kind === "feedback" ? p.arrowFeedback : p.arrowPrimary;

  const framesSvg = g.frames
    .map((f) => {
      const parts: string[] = [];
      if (f.framed) {
        parts.push(
          `<rect x="${f.x}" y="${f.y}" width="${f.w}" height="${f.h}" rx="12" fill="${p.frameBg}" stroke="${p.frameStroke}" stroke-width="1.3" />`,
        );
      }
      if (f.icon === "chip" && f.title) {
        parts.push(
          `<g transform="translate(${f.x + 14}, ${f.y + 9})" stroke="${p.chipFill}" stroke-width="1.3" fill="none">` +
            `<rect x="4" y="4" width="14" height="14" rx="2.5" fill="${p.chipFill}" fill-opacity="0.16" />` +
            `<rect x="8" y="8" width="6" height="6" rx="1" fill="${p.chipFill}" />` +
            `<line x1="8" y1="1" x2="8" y2="4" /><line x1="14" y1="1" x2="14" y2="4" />` +
            `<line x1="8" y1="18" x2="8" y2="21" /><line x1="14" y1="18" x2="14" y2="21" />` +
            `<line x1="1" y1="8" x2="4" y2="8" /><line x1="1" y1="14" x2="4" y2="14" />` +
            `<line x1="18" y1="8" x2="21" y2="8" /><line x1="18" y1="14" x2="21" y2="14" /></g>`,
        );
      }
      if (f.title) {
        parts.push(
          `<text x="${f.x + f.w / 2 + (f.icon === "chip" ? 8 : 0)}" y="${f.y + 24}" text-anchor="middle" font-size="13.2" font-weight="700" fill="${p.titleText}">${escapeXml(f.title)}</text>`,
        );
      }
      for (const dg of f.dashedGroups) {
        parts.push(
          `<rect x="${dg.x}" y="${dg.y}" width="${dg.w}" height="${dg.h}" rx="8" fill="none" stroke="${p.dashedStroke}" stroke-width="1.15" stroke-dasharray="5,4" />`,
        );
        if (dg.title) {
          parts.push(
            `<text x="${dg.x + dg.w / 2}" y="${dg.y + 16}" text-anchor="middle" font-size="10.8" font-weight="600" fill="${p.mutedText}">${escapeXml(dg.title)}</text>`,
          );
        }
      }
      return parts.join("\n  ");
    })
    .join("\n  ");

  const nodesSvg = g.nodes
    .map((n) => {
      const tc = toneColors(n.tone);
      const parts: string[] = [
        `<rect x="${n.x}" y="${n.y}" width="${n.w}" height="${n.h}" rx="8" fill="${tc.fill}" stroke="${tc.stroke}" stroke-width="1.35" />`,
      ];
      if (n.icon === "bars") {
        parts.push(
          `<g transform="translate(${n.x + 14}, ${n.y + (n.h - 22) / 2})">` +
            `<rect x="0" y="10" width="4" height="12" rx="1" fill="${tc.stroke}" />` +
            `<rect x="6" y="4" width="4" height="18" rx="1" fill="${tc.title}" />` +
            `<rect x="12" y="8" width="4" height="14" rx="1" fill="${tc.stroke}" />` +
            `<rect x="18" y="1" width="4" height="21" rx="1" fill="${tc.title}" /></g>`,
        );
      }
      const textX = n.cx + (n.icon === "bars" ? 12 : 0);
      if (n.children.length > 0) {
        parts.push(
          `<text x="${n.cx}" y="${n.y + 20}" text-anchor="middle" font-size="12.5" font-weight="700" fill="${tc.title}">${escapeXml(n.title)}</text>`,
        );
        for (const ch of n.children) {
          parts.push(
            `<rect x="${ch.x}" y="${ch.y}" width="${ch.w}" height="${ch.h}" rx="6" fill="${tc.inner}" stroke="${tc.stroke}" stroke-width="1.05" />`,
          );
          parts.push(
            `<text x="${ch.x + ch.w / 2}" y="${ch.y + (ch.subtitle ? 18 : ch.h / 2 + 4)}" text-anchor="middle" font-size="11" font-weight="600" fill="${tc.title}">${escapeXml(ch.title)}</text>`,
          );
          if (ch.subtitle) {
            parts.push(
              `<text x="${ch.x + ch.w / 2}" y="${ch.y + 34}" text-anchor="middle" font-size="9.8" fill="${p.mutedText}">${escapeXml(ch.subtitle)}</text>`,
            );
          }
        }
      } else if (n.subtitle && n.detail) {
        parts.push(
          `<text x="${textX}" y="${n.y + 22}" text-anchor="middle" font-size="12.2" font-weight="700" fill="${tc.title}">${escapeXml(n.title)}</text>`,
          `<text x="${textX}" y="${n.y + 40}" text-anchor="middle" font-size="10.2" fill="${p.bodyText}">${escapeXml(n.subtitle)}</text>`,
          `<text x="${textX}" y="${n.y + 56}" text-anchor="middle" font-size="9.8" fill="${p.mutedText}">${escapeXml(n.detail)}</text>`,
        );
      } else if (n.subtitle) {
        parts.push(
          `<text x="${textX}" y="${n.y + 24}" text-anchor="middle" font-size="12.2" font-weight="700" fill="${tc.title}">${escapeXml(n.title)}</text>`,
          `<text x="${textX}" y="${n.y + 43}" text-anchor="middle" font-size="10.2" fill="${p.bodyText}">${escapeXml(n.subtitle)}</text>`,
        );
      } else {
        parts.push(
          `<text x="${n.cx}" y="${n.cy + 4}" text-anchor="middle" font-size="11.5" font-weight="600" fill="${tc.title}">${escapeXml(n.title)}</text>`,
        );
      }
      return parts.join("\n  ");
    })
    .join("\n  ");

  const edgesSvg = g.edges
    .map((e) => {
      const stroke = edgeStroke(e.kind);
      const dash = e.kind === "feedback" ? ` stroke-dasharray="5,4"` : "";
      const parts: string[] = [
        `<path d="${e.d}" fill="none" stroke="${stroke}" stroke-width="1.65"${dash} marker-end="url(#arch-arr-${e.kind}-${mode})" />`,
      ];
      if (e.step && e.badgeX !== undefined && e.badgeY !== undefined) {
        parts.push(
          `<circle cx="${e.badgeX}" cy="${e.badgeY}" r="10" fill="${p.badgeFill}" />`,
          `<text x="${e.badgeX}" y="${e.badgeY + 3.6}" text-anchor="middle" font-size="10.5" font-weight="700" fill="${p.badgeText}">${escapeXml(e.step)}</text>`,
        );
      }
      if (e.label && e.labelX !== undefined && e.labelY !== undefined) {
        parts.push(
          `<text x="${e.labelX}" y="${e.labelY}" text-anchor="middle" font-size="10" font-weight="600" fill="${p.mutedText}">${escapeXml(e.label)}</text>`,
        );
      }
      return parts.join("\n  ");
    })
    .join("\n  ");

  const legendSvg = g.legend
    .map((item) => {
      if (item.type === "edge") {
        const k = item.kind ?? "primary";
        const dash = k === "feedback" ? ` stroke-dasharray="4,3"` : "";
        return [
          `<line x1="${item.x}" y1="${item.y + 10}" x2="${item.x + 30}" y2="${item.y + 10}" stroke="${edgeStroke(k)}" stroke-width="1.8"${dash} marker-end="url(#arch-arr-${k}-${mode})" />`,
          `<text x="${item.x + 38}" y="${item.y + 14}" font-size="11" fill="${p.bodyText}">${escapeXml(item.label)}</text>`,
        ].join("\n  ");
      }
      const tc = toneColors(item.tone ?? "stone");
      return [
        `<rect x="${item.x}" y="${item.y + 2}" width="15" height="15" rx="3" fill="${tc.fill}" stroke="${tc.stroke}" stroke-width="1.2" />`,
        `<text x="${item.x + 22}" y="${item.y + 14}" font-size="11" fill="${p.bodyText}">${escapeXml(item.label)}</text>`,
      ].join("\n  ");
    })
    .join("\n  ");

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${g.width} ${g.height}" width="${g.width}" height="${g.height}" role="img" aria-label="${escapeXml(g.ariaLabel)}">
  <defs>
    <style>text { font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif; }</style>
    <marker id="arch-arr-primary-${mode}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="${p.arrowPrimary}" /></marker>
    <marker id="arch-arr-output-${mode}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="${p.arrowOutput}" /></marker>
    <marker id="arch-arr-feedback-${mode}" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse"><path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="${p.arrowFeedback}" /></marker>
  </defs>
  <rect x="0" y="0" width="${g.width}" height="${g.height}" rx="10" fill="${p.bg}" />
  ${framesSvg}
  ${nodesSvg}
  ${edgesSvg}
  ${legendSvg}
</svg>
`;
}
