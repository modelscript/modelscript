// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/diagram — Humanities Diagram Builders.
 *
 * Provides 4 layered layout builders returning X6-compatible `RenderDiagramInput`
 * alongside light/dark standalone SVG renderers:
 *   1. `buildStemmaDiagram` / `renderStemmaDiagramSvg` — Stemma codicum DAG
 *      (archetype, extant witnesses, lost hyparchetypes, dashed contamination edges, siglum badges).
 *   2. `buildHarrisMatrixDiagram` / `renderHarrisMatrixDiagramSvg` — Archaeological
 *      Harris Matrix stratigraphic DAG with optional transitive reduction & period grouping.
 *   3. `buildDependencyTreeDiagram` / `renderDependencyTreeDiagramSvg` — CoNLL-U
 *      syntactic dependency arc graph (linear token baseline + labeled arcs + UPOS tags).
 *   4. `buildChronologyTimelineDiagram` / `renderChronologyTimelineDiagramSvg` — EDTF
 *      chronology interval timeline highlighting uncertain/approximate ranges (`~`/`?`)
 *      and anachronism conflict markers.
 */

import type { RenderDiagramEdgeInput, RenderDiagramInput, RenderDiagramNodeInput } from "./canvas-types.js";
import { escapeXml } from "./utils/xml.js";

// ============================================================================
// Shared Types & Theme Palette
// ============================================================================

export type HumanitiesTheme = "light" | "dark";

export interface HumanitiesSvgOptions {
  theme?: HumanitiesTheme | undefined;
  title?: string | undefined;
  width?: number | undefined;
  height?: number | undefined;
}

interface HumanitiesPalette {
  bg: string;
  headerBg: string;
  cardBg: string;
  cardAltBg: string;
  border: string;
  fg: string;
  muted: string;
  badgeBg: string;
  badgeBorder: string;
  edgeStroke: string;
  labelBg: string;
  accentPrimary: string;
  accentSecondary: string;
  accentAmber: string;
  accentRose: string;
  accentEmerald: string;
  accentViolet: string;
  laneBg: string;
  laneAltBg: string;
  laneBorder: string;
}

function getPalette(theme: HumanitiesTheme): HumanitiesPalette {
  if (theme === "dark") {
    return {
      bg: "#0f172a",
      headerBg: "#1e293b",
      cardBg: "#1e293b",
      cardAltBg: "#162032",
      border: "#334155",
      fg: "#f8fafc",
      muted: "#94a3b8",
      badgeBg: "#0f172a",
      badgeBorder: "#475569",
      edgeStroke: "#94a3b8",
      labelBg: "#0f172a",
      accentPrimary: "#38bdf8",
      accentSecondary: "#818cf8",
      accentAmber: "#f59e0b",
      accentRose: "#fb7185",
      accentEmerald: "#34d399",
      accentViolet: "#a78bfa",
      laneBg: "#131c31",
      laneAltBg: "#172238",
      laneBorder: "#334155",
    };
  }
  return {
    bg: "#ffffff",
    headerBg: "#f8fafc",
    cardBg: "#ffffff",
    cardAltBg: "#f8fafc",
    border: "#cbd5e1",
    fg: "#0f172a",
    muted: "#475569",
    badgeBg: "#f1f5f9",
    badgeBorder: "#cbd5e1",
    edgeStroke: "#475569",
    labelBg: "#ffffff",
    accentPrimary: "#0284c7",
    accentSecondary: "#4f46e5",
    accentAmber: "#d97706",
    accentRose: "#e11d48",
    accentEmerald: "#059669",
    accentViolet: "#7c3aed",
    laneBg: "#f8fafc",
    laneAltBg: "#f1f5f9",
    laneBorder: "#cbd5e1",
  };
}

function truncateText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  if (maxChars <= 1) return text.slice(0, maxChars);
  return `${text.slice(0, maxChars - 1)}…`;
}

function computeTopDownRanks(
  nodeIds: readonly string[],
  directedEdges: readonly { from: string; to: string }[],
): Map<string, number> {
  const validSet = new Set(nodeIds);
  const rank = new Map<string, number>();
  const adj = new Map<string, string[]>();
  const inDeg = new Map<string, number>();

  for (const id of nodeIds) {
    rank.set(id, 0);
    adj.set(id, []);
    inDeg.set(id, 0);
  }

  for (const e of directedEdges) {
    if (!validSet.has(e.from) || !validSet.has(e.to) || e.from === e.to) continue;
    adj.get(e.from)!.push(e.to);
    inDeg.set(e.to, (inDeg.get(e.to) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const id of nodeIds) {
    if ((inDeg.get(id) ?? 0) === 0) queue.push(id);
  }

  const visited = new Set<string>();
  let head = 0;
  while (head < queue.length) {
    const u = queue[head++]!;
    visited.add(u);
    const uRank = rank.get(u) ?? 0;
    for (const v of adj.get(u) ?? []) {
      const candidate = uRank + 1;
      if (candidate > (rank.get(v) ?? 0)) {
        rank.set(v, candidate);
      }
      const rem = (inDeg.get(v) ?? 0) - 1;
      inDeg.set(v, rem);
      if (rem === 0) queue.push(v);
    }
  }

  if (visited.size < nodeIds.length) {
    let maxAssigned = 0;
    for (const r of rank.values()) {
      if (r > maxAssigned) maxAssigned = r;
    }
    for (const id of nodeIds) {
      if (!visited.has(id)) {
        maxAssigned += 1;
        rank.set(id, maxAssigned);
      }
    }
  }

  return rank;
}

// ============================================================================
// 1. Stemma Codicum DAG Builder
// ============================================================================

export type StemmaWitnessKind = "archetype" | "hyparchetype" | "subarchetype" | "lost" | "extant";

export interface StemmaWitnessNode {
  readonly id: string;
  readonly siglum: string;
  readonly label?: string | undefined;
  readonly kind?: StemmaWitnessKind | undefined;
  readonly date?: string | undefined;
  readonly provenance?: string | undefined;
  readonly fragmentary?: boolean | undefined;
}

export type StemmaEdgeKind = "descent" | "contamination" | "conflation" | "correction";

export interface StemmaTransmissionEdge {
  readonly id?: string | undefined;
  readonly from: string;
  readonly to: string;
  readonly kind?: StemmaEdgeKind | undefined;
  readonly label?: string | undefined;
  readonly uncertain?: boolean | undefined;
}

export interface StemmaDiagramInput {
  readonly title?: string | undefined;
  readonly tradition?: string | undefined;
  readonly nodes: readonly StemmaWitnessNode[];
  readonly edges: readonly StemmaTransmissionEdge[];
  readonly theme?: HumanitiesTheme | undefined;
}

interface PositionedStemmaNode {
  id: string;
  siglum: string;
  label: string;
  kind: StemmaWitnessKind;
  date?: string | undefined;
  provenance?: string | undefined;
  fragmentary: boolean;
  rank: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ResolvedStemmaEdge {
  id: string;
  from: string;
  to: string;
  kind: StemmaEdgeKind;
  isContamination: boolean;
  uncertain: boolean;
  label?: string | undefined;
  vertices: { x: number; y: number }[];
}

interface StemmaLayoutModel {
  title: string;
  tradition?: string | undefined;
  nodes: PositionedStemmaNode[];
  edges: ResolvedStemmaEdge[];
  width: number;
  height: number;
}

const STEMMA_HEADER_H = 56;
const STEMMA_PAD_X = 40;
const STEMMA_PAD_Y = 32;
const STEMMA_NODE_W = 196;
const STEMMA_NODE_H = 82;
const STEMMA_COL_GAP = 42;
const STEMMA_ROW_GAP = 64;

function isContaminationEdge(kind: StemmaEdgeKind): boolean {
  return kind === "contamination" || kind === "conflation" || kind === "correction";
}

function computeStemmaLayout(input: StemmaDiagramInput): StemmaLayoutModel {
  const title = input.title ?? (input.tradition ? `Stemma Codicum — ${input.tradition}` : "Stemma Codicum");
  if (input.nodes.length === 0) {
    return {
      title,
      tradition: input.tradition,
      nodes: [],
      edges: [],
      width: 520,
      height: 220,
    };
  }

  const nodeIds = input.nodes.map((n) => n.id);
  const descentEdges = input.edges
    .filter((e) => !isContaminationEdge(e.kind ?? "descent"))
    .map((e) => ({ from: e.from, to: e.to }));

  const rankById = computeTopDownRanks(nodeIds, descentEdges);

  // Ensure explicit archetypes with no incoming descent sit at rank 0
  const layers = new Map<number, StemmaWitnessNode[]>();
  let maxRank = 0;
  for (const node of input.nodes) {
    const r = rankById.get(node.id) ?? 0;
    if (r > maxRank) maxRank = r;
    const list = layers.get(r);
    if (list) list.push(node);
    else layers.set(r, [node]);
  }

  let maxLayerCount = 1;
  for (const list of layers.values()) {
    if (list.length > maxLayerCount) maxLayerCount = list.length;
  }

  const totalContentWidth = maxLayerCount * STEMMA_NODE_W + Math.max(0, maxLayerCount - 1) * STEMMA_COL_GAP;
  const width = Math.max(540, STEMMA_PAD_X * 2 + totalContentWidth);
  const height = Math.max(
    260,
    STEMMA_HEADER_H + STEMMA_PAD_Y * 2 + (maxRank + 1) * STEMMA_NODE_H + maxRank * STEMMA_ROW_GAP + 40,
  );

  const positioned: PositionedStemmaNode[] = [];
  const nodeMap = new Map<string, PositionedStemmaNode>();

  for (let r = 0; r <= maxRank; r++) {
    const rowNodes = layers.get(r) ?? [];
    const rowWidth = rowNodes.length * STEMMA_NODE_W + Math.max(0, rowNodes.length - 1) * STEMMA_COL_GAP;
    const rowStartX = (width - rowWidth) / 2;
    const y = STEMMA_HEADER_H + STEMMA_PAD_Y + r * (STEMMA_NODE_H + STEMMA_ROW_GAP);

    for (let c = 0; c < rowNodes.length; c++) {
      const raw = rowNodes[c]!;
      const x = rowStartX + c * (STEMMA_NODE_W + STEMMA_COL_GAP);
      const pNode: PositionedStemmaNode = {
        id: raw.id,
        siglum: raw.siglum,
        label: raw.label ?? raw.siglum,
        kind: raw.kind ?? "extant",
        date: raw.date,
        provenance: raw.provenance,
        fragmentary: raw.fragmentary === true,
        rank: r,
        x,
        y,
        width: STEMMA_NODE_W,
        height: STEMMA_NODE_H,
      };
      positioned.push(pNode);
      nodeMap.set(pNode.id, pNode);
    }
  }

  const resolvedEdges: ResolvedStemmaEdge[] = [];
  input.edges.forEach((raw, idx) => {
    const src = nodeMap.get(raw.from);
    const tgt = nodeMap.get(raw.to);
    if (!src || !tgt) return;

    const kind: StemmaEdgeKind = raw.kind ?? "descent";
    const contamination = isContaminationEdge(kind);
    const vertices: { x: number; y: number }[] = [];

    if (contamination && src.rank === tgt.rank) {
      const midX = (src.x + src.width / 2 + tgt.x + tgt.width / 2) / 2;
      const archY = Math.min(src.y, tgt.y) - 28;
      vertices.push({ x: midX, y: archY });
    }

    resolvedEdges.push({
      id: raw.id ?? `stemma_edge_${idx}_${raw.from}_${raw.to}`,
      from: raw.from,
      to: raw.to,
      kind,
      isContamination: contamination,
      uncertain: raw.uncertain === true,
      label: raw.label,
      vertices,
    });
  });

  return {
    title,
    tradition: input.tradition,
    nodes: positioned,
    edges: resolvedEdges,
    width,
    height,
  };
}

function stemmaNodeAccent(kind: StemmaWitnessKind, palette: HumanitiesPalette): string {
  switch (kind) {
    case "archetype":
      return palette.accentAmber;
    case "hyparchetype":
    case "subarchetype":
      return palette.accentViolet;
    case "lost":
      return palette.muted;
    case "extant":
    default:
      return palette.accentPrimary;
  }
}

function stemmaKindBadgeText(kind: StemmaWitnessKind, fragmentary: boolean): string {
  const base =
    kind === "archetype"
      ? "ARCHETYPE"
      : kind === "hyparchetype"
        ? "HYPARCHETYPE"
        : kind === "subarchetype"
          ? "SUBARCHETYPE"
          : kind === "lost"
            ? "LOST"
            : "EXTANT";
  return fragmentary ? `${base} · FRAG` : base;
}

/**
 * Builds an X6-compatible `RenderDiagramInput` for a *stemma codicum* DAG,
 * with centered topological layering, witness siglum badges, and dashed contamination edges.
 */
export function buildStemmaDiagram(input: StemmaDiagramInput, options?: HumanitiesSvgOptions): RenderDiagramInput {
  const theme: HumanitiesTheme = options?.theme ?? input.theme ?? "light";
  const palette = getPalette(theme);
  const model = computeStemmaLayout(input);

  const nodes: RenderDiagramNodeInput[] = model.nodes.map((n) => {
    const accent = stemmaNodeAccent(n.kind, palette);
    const isLost = n.kind === "hyparchetype" || n.kind === "subarchetype" || n.kind === "lost";
    const siglumText = isLost && !n.siglum.startsWith("*") && n.kind === "lost" ? `*${n.siglum}` : n.siglum;
    const badgeText = stemmaKindBadgeText(n.kind, n.fragmentary);
    const subParts: string[] = [];
    if (n.date) subParts.push(n.date);
    if (n.provenance) subParts.push(n.provenance);
    const subtitleText = subParts.join(" · ");

    return {
      id: n.id,
      x: n.x,
      y: n.y,
      width: n.width,
      height: n.height,
      autoLayout: false,
      shape: "rect",
      properties: {
        className: `stemma-${n.kind}`,
        name: n.label,
        ...(subtitleText ? { description: subtitleText } : {}),
      },
      markup: [
        { tagName: "rect", selector: "body" },
        { tagName: "rect", selector: "siglumBg" },
        { tagName: "text", selector: "siglum" },
        { tagName: "text", selector: "badge" },
        { tagName: "text", selector: "label" },
        ...(subtitleText ? [{ tagName: "text", selector: "subtitle" }] : []),
      ],
      attrs: {
        body: {
          fill: isLost ? palette.cardAltBg : palette.cardBg,
          stroke: accent,
          strokeWidth: n.kind === "archetype" ? 2.5 : 1.75,
          ...(isLost ? { strokeDasharray: "6 3" } : {}),
          rx: n.kind === "archetype" ? 14 : 8,
          ry: n.kind === "archetype" ? 14 : 8,
          refWidth: "100%",
          refHeight: "100%",
        },
        siglumBg: {
          x: 10,
          y: 10,
          width: 34,
          height: 22,
          rx: 5,
          ry: 5,
          fill: accent,
          fillOpacity: 0.18,
          stroke: accent,
          strokeWidth: 1,
        },
        siglum: {
          text: siglumText,
          x: 27,
          y: 24.5,
          textAnchor: "middle",
          fontSize: 12,
          fontWeight: "700",
          fontFamily: "ui-serif, Georgia, serif",
          fill: accent,
        },
        badge: {
          text: badgeText,
          x: 52,
          y: 24,
          textAnchor: "start",
          fontSize: 9,
          fontWeight: "700",
          fontFamily: "ui-monospace, SFMono-Regular, monospace",
          fill: accent,
        },
        label: {
          text: truncateText(n.label, 24),
          x: 12,
          y: 48,
          textAnchor: "start",
          fontSize: 12.5,
          fontWeight: "600",
          fontFamily: "system-ui, -apple-system, sans-serif",
          fill: palette.fg,
        },
        ...(subtitleText
          ? {
              subtitle: {
                text: truncateText(subtitleText, 28),
                x: 12,
                y: 67,
                textAnchor: "start",
                fontSize: 10,
                fontFamily: "system-ui, -apple-system, sans-serif",
                fill: palette.muted,
              },
            }
          : {}),
      },
      data: {
        hasExplicitPosition: true,
        domain: "humanities",
        diagramKind: "stemma",
        witnessKind: n.kind,
        siglum: n.siglum,
        isLost,
        fragmentary: n.fragmentary,
        rank: n.rank,
        ...(n.date ? { date: n.date } : {}),
        ...(n.provenance ? { provenance: n.provenance } : {}),
      },
    };
  });

  const edges: RenderDiagramEdgeInput[] = model.edges.map((e) => {
    const stroke = e.isContamination ? palette.accentAmber : palette.edgeStroke;
    const isDashed = e.isContamination || e.uncertain;
    const dash = e.isContamination ? "6 4" : e.uncertain ? "3 3" : undefined;

    return {
      id: e.id,
      source: e.from,
      target: e.to,
      connector: e.isContamination ? "smooth" : "normal",
      router: "normal",
      ...(e.vertices.length > 0 ? { vertices: e.vertices } : {}),
      attrs: {
        line: {
          stroke,
          strokeWidth: e.isContamination ? 2 : 1.75,
          ...(isDashed && dash ? { strokeDasharray: dash } : {}),
          targetMarker: {
            name: "block",
            width: 8,
            height: 6,
            fill: stroke,
          },
        },
      },
      ...(e.label
        ? {
            labels: [
              {
                attrs: {
                  text: {
                    text: e.label,
                    fill: stroke,
                    fontSize: 10,
                    fontFamily: "system-ui, sans-serif",
                  },
                  rect: {
                    fill: palette.labelBg,
                    stroke,
                    rx: 4,
                    ry: 4,
                  },
                },
                position: 0.5,
              },
            ],
          }
        : {}),
      data: {
        domain: "humanities",
        diagramKind: "stemma",
        edgeKind: e.kind,
        isContamination: e.isContamination,
        uncertain: e.uncertain,
      },
    };
  });

  return {
    nodes,
    edges,
    diagramType: "Stemma",
    layout: "none",
    metadata: {
      title: model.title,
      ...(model.tradition ? { tradition: model.tradition } : {}),
      bounds: { width: model.width, height: model.height },
      totalWitnesses: model.nodes.length,
      extantCount: model.nodes.filter((n) => n.kind === "extant").length,
      lostCount: model.nodes.filter((n) => n.kind === "hyparchetype" || n.kind === "subarchetype" || n.kind === "lost")
        .length,
      contaminationCount: model.edges.filter((e) => e.isContamination).length,
    },
  };
}

/**
 * Renders a standalone light/dark SVG for a *stemma codicum* DAG.
 */
export function renderStemmaDiagramSvg(input: StemmaDiagramInput, options?: HumanitiesSvgOptions): string {
  const theme: HumanitiesTheme = options?.theme ?? input.theme ?? "light";
  const palette = getPalette(theme);
  const model = computeStemmaLayout(input);
  const title = options?.title ?? model.title;
  const width = options?.width ?? model.width;
  const height = options?.height ?? model.height;
  const nodeMap = new Map(model.nodes.map((n) => [n.id, n]));

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" data-diagram="stemma">`,
  );
  parts.push(
    `<defs>` +
      `<marker id="stemma-arrow-descent" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">` +
      `<path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="${palette.edgeStroke}"/>` +
      `</marker>` +
      `<marker id="stemma-arrow-contamination" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">` +
      `<path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="${palette.accentAmber}"/>` +
      `</marker>` +
      `</defs>`,
  );
  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="${palette.bg}"/>`);
  parts.push(`<rect x="0" y="0" width="${width}" height="${STEMMA_HEADER_H}" fill="${palette.headerBg}"/>`);
  parts.push(
    `<line x1="0" y1="${STEMMA_HEADER_H}" x2="${width}" y2="${STEMMA_HEADER_H}" stroke="${palette.border}" stroke-width="1"/>`,
  );
  parts.push(
    `<text x="${STEMMA_PAD_X}" y="25" font-family="system-ui, -apple-system, sans-serif" font-size="15" font-weight="700" fill="${palette.fg}">${escapeXml(title)}</text>`,
  );
  const subtitle = model.tradition
    ? `Tradition: ${model.tradition} · ${model.nodes.length} witnesses`
    : `${model.nodes.length} witnesses · ${model.edges.filter((e) => e.isContamination).length} contamination links`;
  parts.push(
    `<text x="${STEMMA_PAD_X}" y="43" font-family="ui-monospace, SFMono-Regular, monospace" font-size="10.5" fill="${palette.muted}">${escapeXml(subtitle)}</text>`,
  );

  // Edges
  parts.push(`<g data-layer="stemma-edges">`);
  for (const e of model.edges) {
    const src = nodeMap.get(e.from);
    const tgt = nodeMap.get(e.to);
    if (!src || !tgt) continue;

    const stroke = e.isContamination ? palette.accentAmber : palette.edgeStroke;
    const marker = e.isContamination ? "url(#stemma-arrow-contamination)" : "url(#stemma-arrow-descent)";
    const dashAttr = e.isContamination ? ' stroke-dasharray="6 4"' : e.uncertain ? ' stroke-dasharray="3 3"' : "";

    let d: string;
    let lx: number;
    let ly: number;

    if (e.isContamination && src.rank === tgt.rank) {
      const x1 = src.x + src.width / 2;
      const y1 = src.y;
      const x2 = tgt.x + tgt.width / 2;
      const y2 = tgt.y - 2;
      const ctrlY = Math.min(y1, y2) - 36;
      d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${x1.toFixed(1)} ${ctrlY.toFixed(1)}, ${x2.toFixed(1)} ${ctrlY.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      lx = (x1 + x2) / 2;
      ly = ctrlY + 6;
    } else if (e.isContamination) {
      const x1 = src.x + (tgt.x >= src.x ? src.width : 0);
      const y1 = src.y + src.height * 0.5;
      const x2 = tgt.x + (tgt.x >= src.x ? -2 : tgt.width + 2);
      const y2 = tgt.y + tgt.height * 0.5;
      const mx = (x1 + x2) * 0.5;
      d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} Q ${mx.toFixed(1)} ${(Math.min(y1, y2) - 22).toFixed(1)} ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      lx = mx;
      ly = (y1 + y2) * 0.5 - 12;
    } else {
      const x1 = src.x + src.width * 0.5;
      const y1 = src.y + src.height;
      const x2 = tgt.x + tgt.width * 0.5;
      const y2 = tgt.y - 2;
      const midY = (y1 + y2) * 0.5;
      d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${x1.toFixed(1)} ${midY.toFixed(1)}, ${x2.toFixed(1)} ${midY.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      lx = (x1 + x2) * 0.5;
      ly = midY - 4;
    }

    parts.push(
      `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${e.isContamination ? 2 : 1.75}"${dashAttr} marker-end="${marker}" data-edge-id="${escapeXml(e.id)}" data-contamination="${e.isContamination}"/>`,
    );
    if (e.label) {
      const txt = truncateText(e.label, 22);
      const pw = Math.max(44, txt.length * 6 + 12);
      parts.push(
        `<rect x="${(lx - pw / 2).toFixed(1)}" y="${(ly - 11).toFixed(1)}" width="${pw.toFixed(1)}" height="16" rx="4" fill="${palette.labelBg}" stroke="${stroke}" stroke-width="1"/>` +
          `<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" font-family="system-ui, sans-serif" font-size="9.5" font-weight="600" fill="${stroke}">${escapeXml(txt)}</text>`,
      );
    }
  }
  parts.push(`</g>`);

  // Nodes
  parts.push(`<g data-layer="stemma-nodes">`);
  for (const n of model.nodes) {
    const accent = stemmaNodeAccent(n.kind, palette);
    const isLost = n.kind === "hyparchetype" || n.kind === "subarchetype" || n.kind === "lost";
    const dashAttr = isLost ? ' stroke-dasharray="6 3"' : "";
    const rx = n.kind === "archetype" ? 14 : 8;
    const siglumText = n.kind === "lost" && !n.siglum.startsWith("*") ? `*${n.siglum}` : n.siglum;
    const badgeText = stemmaKindBadgeText(n.kind, n.fragmentary);
    const sigW = Math.max(32, siglumText.length * 9 + 14);
    const subParts: string[] = [];
    if (n.date) subParts.push(n.date);
    if (n.provenance) subParts.push(n.provenance);
    const subText = subParts.join(" · ");

    parts.push(
      `<g data-node-id="${escapeXml(n.id)}" data-witness-kind="${escapeXml(n.kind)}">` +
        `<rect x="${n.x.toFixed(1)}" y="${n.y.toFixed(1)}" width="${n.width}" height="${n.height}" rx="${rx}" ry="${rx}" fill="${isLost ? palette.cardAltBg : palette.cardBg}" stroke="${accent}" stroke-width="${n.kind === "archetype" ? 2.4 : 1.75}"${dashAttr}/>` +
        `<rect x="${(n.x + 10).toFixed(1)}" y="${(n.y + 10).toFixed(1)}" width="${sigW.toFixed(1)}" height="22" rx="5" fill="${accent}" fill-opacity="0.18" stroke="${accent}" stroke-width="1"/>` +
        `<text x="${(n.x + 10 + sigW * 0.5).toFixed(1)}" y="${(n.y + 24.5).toFixed(1)}" text-anchor="middle" font-family="ui-serif, Georgia, serif" font-size="12" font-weight="700" fill="${accent}">${escapeXml(siglumText)}</text>` +
        `<text x="${(n.x + 18 + sigW).toFixed(1)}" y="${(n.y + 24).toFixed(1)}" font-family="ui-monospace, SFMono-Regular, monospace" font-size="9" font-weight="700" fill="${accent}">${escapeXml(badgeText)}</text>` +
        `<text x="${(n.x + 12).toFixed(1)}" y="${(n.y + 50).toFixed(1)}" font-family="system-ui, -apple-system, sans-serif" font-size="12.5" font-weight="600" fill="${palette.fg}">${escapeXml(truncateText(n.label, 24))}</text>` +
        (subText
          ? `<text x="${(n.x + 12).toFixed(1)}" y="${(n.y + 68).toFixed(1)}" font-family="system-ui, sans-serif" font-size="10" fill="${palette.muted}">${escapeXml(truncateText(subText, 28))}</text>`
          : "") +
        `</g>`,
    );
  }
  parts.push(`</g>`);

  // Legend
  const legY = height - 16;
  parts.push(
    `<g data-layer="stemma-legend">` +
      `<line x1="${STEMMA_PAD_X}" y1="${legY - 4}" x2="${STEMMA_PAD_X + 24}" y2="${legY - 4}" stroke="${palette.edgeStroke}" stroke-width="1.8"/>` +
      `<text x="${STEMMA_PAD_X + 30}" y="${legY}" font-family="system-ui, sans-serif" font-size="9.5" fill="${palette.muted}">Direct descent</text>` +
      `<line x1="${STEMMA_PAD_X + 120}" y1="${legY - 4}" x2="${STEMMA_PAD_X + 144}" y2="${legY - 4}" stroke="${palette.accentAmber}" stroke-width="2" stroke-dasharray="6 4"/>` +
      `<text x="${STEMMA_PAD_X + 150}" y="${legY}" font-family="system-ui, sans-serif" font-size="9.5" fill="${palette.accentAmber}">Contamination / conflation</text>` +
      `<rect x="${STEMMA_PAD_X + 305}" y="${legY - 11}" width="16" height="11" rx="2" fill="none" stroke="${palette.accentViolet}" stroke-width="1.4" stroke-dasharray="4 2"/>` +
      `<text x="${STEMMA_PAD_X + 327}" y="${legY}" font-family="system-ui, sans-serif" font-size="9.5" fill="${palette.muted}">Lost / hyparchetype</text>` +
      `</g>`,
  );

  parts.push(`</svg>`);
  return parts.join("");
}

// ============================================================================
// 2. Harris Matrix Stratigraphic DAG Builder
// ============================================================================

export type HarrisUnitType = "deposit" | "cut" | "fill" | "structure" | "interface" | "natural";

export interface HarrisContextNode {
  readonly id: string;
  readonly unitNumber?: string | undefined;
  readonly label?: string | undefined;
  readonly type?: HarrisUnitType | undefined;
  readonly period?: string | undefined;
  readonly elevation?: string | undefined;
  readonly finds?: readonly string[] | undefined;
}

export type HarrisRelationType = "above" | "cuts" | "fills" | "abuts" | "contemporary" | "equals";

export interface HarrisStratigraphicEdge {
  readonly id?: string | undefined;
  readonly from: string;
  readonly to: string;
  readonly relation?: HarrisRelationType | undefined;
  readonly label?: string | undefined;
}

export interface HarrisPeriodGroup {
  readonly id: string;
  readonly name: string;
  readonly order?: number | undefined;
  readonly dateRange?: string | undefined;
}

export interface HarrisMatrixDiagramInput {
  readonly title?: string | undefined;
  readonly siteName?: string | undefined;
  readonly contexts: readonly HarrisContextNode[];
  readonly relations: readonly HarrisStratigraphicEdge[];
  readonly periods?: readonly HarrisPeriodGroup[] | undefined;
  readonly transitiveReduction?: boolean | undefined;
  readonly groupByPeriod?: boolean | undefined;
  readonly theme?: HumanitiesTheme | undefined;
}

interface PositionedHarrisNode {
  id: string;
  unitNumber: string;
  label: string;
  type: HarrisUnitType;
  period?: string | undefined;
  elevation?: string | undefined;
  finds: readonly string[];
  rank: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface PositionedHarrisPeriodBand {
  id: string;
  name: string;
  dateRange?: string | undefined;
  x: number;
  y: number;
  width: number;
  height: number;
  contextIds: string[];
}

interface ResolvedHarrisEdge {
  id: string;
  from: string;
  to: string;
  relation: HarrisRelationType;
  isHorizontal: boolean;
  label?: string | undefined;
}

interface HarrisLayoutModel {
  title: string;
  siteName?: string | undefined;
  nodes: PositionedHarrisNode[];
  edges: ResolvedHarrisEdge[];
  periodBands: PositionedHarrisPeriodBand[];
  removedTransitiveEdges: number;
  width: number;
  height: number;
}

const HARRIS_HEADER_H = 56;
const HARRIS_PAD_X = 36;
const HARRIS_PAD_Y = 28;
const HARRIS_NODE_W = 176;
const HARRIS_NODE_H = 68;
const HARRIS_COL_GAP = 36;
const HARRIS_ROW_GAP = 46;
const HARRIS_BAND_PAD_TOP = 34;
const HARRIS_BAND_PAD_BOTTOM = 18;
const HARRIS_BAND_GAP = 22;

function isContemporaryRelation(rel: HarrisRelationType): boolean {
  return rel === "contemporary" || rel === "equals";
}

/**
 * Performs transitive reduction on directed stratigraphic DAG edges:
 * drops `(u, v)` if there exists another directed path `u -> ... -> v`
 * (when `v` cannot reach `u`, protecting any cyclic inputs).
 */
function applyTransitiveReduction(
  nodeIds: readonly string[],
  edges: readonly { id: string; from: string; to: string; relation: HarrisRelationType; label?: string | undefined }[],
): {
  kept: typeof edges;
  removedCount: number;
} {
  const validSet = new Set(nodeIds);
  const directed: (typeof edges)[number][] = [];
  const nonDirected: (typeof edges)[number][] = [];
  const seenDirected = new Set<string>();
  let duplicateDropped = 0;

  for (const e of edges) {
    if (!validSet.has(e.from) || !validSet.has(e.to)) continue;
    if (isContemporaryRelation(e.relation) || e.from === e.to) {
      if (e.from !== e.to) nonDirected.push(e);
      continue;
    }
    const key = `${e.from}=>${e.to}`;
    if (seenDirected.has(key)) {
      duplicateDropped += 1;
      continue;
    }
    seenDirected.add(key);
    directed.push(e);
  }

  // Build adjacency for directed edges
  const adj = new Map<string, string[]>();
  for (const id of nodeIds) adj.set(id, []);
  for (const e of directed) {
    adj.get(e.from)!.push(e.to);
  }

  const canReachExcluding = (start: string, target: string, skipFrom: string, skipTo: string): boolean => {
    const visited = new Set<string>([start]);
    const stack: string[] = [start];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      for (const nxt of adj.get(cur) ?? []) {
        if (cur === skipFrom && nxt === skipTo) continue;
        if (nxt === target) return true;
        if (!visited.has(nxt)) {
          visited.add(nxt);
          stack.push(nxt);
        }
      }
    }
    return false;
  };

  const keptDirected: (typeof edges)[number][] = [];
  let transitiveDropped = 0;

  for (const e of directed) {
    const hasAlternatePath = canReachExcluding(e.from, e.to, e.from, e.to);
    const partOfCycle = canReachExcluding(e.to, e.from, "", "");
    if (hasAlternatePath && !partOfCycle) {
      transitiveDropped += 1;
    } else {
      keptDirected.push(e);
    }
  }

  return {
    kept: [...keptDirected, ...nonDirected],
    removedCount: transitiveDropped + duplicateDropped,
  };
}

function computeHarrisLayout(input: HarrisMatrixDiagramInput): HarrisLayoutModel {
  const title = input.title ?? (input.siteName ? `Harris Matrix — ${input.siteName}` : "Harris Matrix");
  if (input.contexts.length === 0) {
    return {
      title,
      siteName: input.siteName,
      nodes: [],
      edges: [],
      periodBands: [],
      removedTransitiveEdges: 0,
      width: 520,
      height: 220,
    };
  }

  const contextIds = input.contexts.map((c) => c.id);
  const rawEdges = input.relations.map((r, idx) => ({
    id: r.id ?? `harris_edge_${idx}_${r.from}_${r.to}`,
    from: r.from,
    to: r.to,
    relation: (r.relation ?? "above") as HarrisRelationType,
    label: r.label,
  }));

  const doReduce = input.transitiveReduction !== false;
  const { kept, removedCount } = doReduce
    ? applyTransitiveReduction(contextIds, rawEdges)
    : { kept: rawEdges, removedCount: 0 };

  const directedForRank = kept
    .filter((e) => !isContemporaryRelation(e.relation))
    .map((e) => ({ from: e.from, to: e.to }));

  const globalRanks = computeTopDownRanks(contextIds, directedForRank);

  // Align contemporary/equals contexts onto the same rank when possible
  for (const e of kept) {
    if (!isContemporaryRelation(e.relation)) continue;
    const rA = globalRanks.get(e.from) ?? 0;
    const rB = globalRanks.get(e.to) ?? 0;
    const aligned = Math.max(rA, rB);
    globalRanks.set(e.from, aligned);
    globalRanks.set(e.to, aligned);
  }

  const hasPeriods =
    input.groupByPeriod !== false &&
    (input.contexts.some((c) => Boolean(c.period)) || (input.periods?.length ?? 0) > 0);

  const positioned: PositionedHarrisNode[] = [];
  const periodBands: PositionedHarrisPeriodBand[] = [];

  if (hasPeriods) {
    const periodOrderMeta = new Map<string, { order: number; dateRange?: string | undefined }>();
    (input.periods ?? []).forEach((p, idx) => {
      periodOrderMeta.set(p.id, { order: p.order ?? idx, dateRange: p.dateRange });
      periodOrderMeta.set(p.name, { order: p.order ?? idx, dateRange: p.dateRange });
    });

    const grouped = new Map<string, HarrisContextNode[]>();
    for (const ctx of input.contexts) {
      const pKey = ctx.period ?? "Unassigned";
      const list = grouped.get(pKey);
      if (list) list.push(ctx);
      else grouped.set(pKey, [ctx]);
    }

    const periodKeys = Array.from(grouped.keys()).sort((a, b) => {
      const metaA = periodOrderMeta.get(a);
      const metaB = periodOrderMeta.get(b);
      if (metaA && metaB) return metaA.order - metaB.order;
      if (metaA) return -1;
      if (metaB) return 1;
      const minRankA = Math.min(...(grouped.get(a) ?? []).map((c) => globalRanks.get(c.id) ?? 0));
      const minRankB = Math.min(...(grouped.get(b) ?? []).map((c) => globalRanks.get(c.id) ?? 0));
      return minRankA - minRankB;
    });

    let maxCols = 1;
    const bandDetails: {
      key: string;
      rows: HarrisContextNode[][];
      dateRange?: string | undefined;
    }[] = [];

    for (const pKey of periodKeys) {
      const members = grouped.get(pKey) ?? [];
      const rowMap = new Map<number, HarrisContextNode[]>();
      for (const m of members) {
        const r = globalRanks.get(m.id) ?? 0;
        const list = rowMap.get(r);
        if (list) list.push(m);
        else rowMap.set(r, [m]);
      }
      const sortedRanks = Array.from(rowMap.keys()).sort((a, b) => a - b);
      const rows = sortedRanks.map((r) => {
        const items = rowMap.get(r)!;
        if (items.length > maxCols) maxCols = items.length;
        return items;
      });
      bandDetails.push({
        key: pKey,
        rows,
        dateRange: periodOrderMeta.get(pKey)?.dateRange,
      });
    }

    const innerContentW = maxCols * HARRIS_NODE_W + Math.max(0, maxCols - 1) * HARRIS_COL_GAP;
    const bandW = Math.max(460, innerContentW + 64);
    const width = Math.max(540, HARRIS_PAD_X * 2 + bandW);
    const bandX = (width - bandW) / 2;
    let curY = HARRIS_HEADER_H + HARRIS_PAD_Y;

    bandDetails.forEach((band, bandIdx) => {
      const rowCount = Math.max(1, band.rows.length);
      const bandH =
        HARRIS_BAND_PAD_TOP +
        rowCount * HARRIS_NODE_H +
        Math.max(0, rowCount - 1) * HARRIS_ROW_GAP +
        HARRIS_BAND_PAD_BOTTOM;

      const contextIdsInBand: string[] = [];
      band.rows.forEach((rowNodes, rowIdx) => {
        const rowW = rowNodes.length * HARRIS_NODE_W + Math.max(0, rowNodes.length - 1) * HARRIS_COL_GAP;
        const startX = bandX + (bandW - rowW) / 2;
        const ny = curY + HARRIS_BAND_PAD_TOP + rowIdx * (HARRIS_NODE_H + HARRIS_ROW_GAP);

        rowNodes.forEach((ctx, colIdx) => {
          const nx = startX + colIdx * (HARRIS_NODE_W + HARRIS_COL_GAP);
          contextIdsInBand.push(ctx.id);
          positioned.push({
            id: ctx.id,
            unitNumber: ctx.unitNumber ?? ctx.id,
            label: ctx.label ?? `Context ${ctx.unitNumber ?? ctx.id}`,
            type: ctx.type ?? "deposit",
            period: ctx.period,
            elevation: ctx.elevation,
            finds: ctx.finds ?? [],
            rank: globalRanks.get(ctx.id) ?? 0,
            x: nx,
            y: ny,
            width: HARRIS_NODE_W,
            height: HARRIS_NODE_H,
          });
        });
      });

      periodBands.push({
        id: `period_band_${bandIdx}_${band.key.replace(/\W+/g, "_")}`,
        name: band.key,
        dateRange: band.dateRange,
        x: bandX,
        y: curY,
        width: bandW,
        height: bandH,
        contextIds: contextIdsInBand,
      });

      curY += bandH + HARRIS_BAND_GAP;
    });

    const height = Math.max(260, curY - HARRIS_BAND_GAP + HARRIS_PAD_Y + 24);
    const resolvedEdges: ResolvedHarrisEdge[] = kept.map((e) => ({
      id: e.id,
      from: e.from,
      to: e.to,
      relation: e.relation,
      isHorizontal: isContemporaryRelation(e.relation),
      label: e.label ?? (e.relation !== "above" ? e.relation : undefined),
    }));

    return {
      title,
      siteName: input.siteName,
      nodes: positioned,
      edges: resolvedEdges,
      periodBands,
      removedTransitiveEdges: removedCount,
      width,
      height,
    };
  }

  // Non-grouped pure stratigraphic matrix
  const rowMap = new Map<number, HarrisContextNode[]>();
  let maxRank = 0;
  let maxCols = 1;
  for (const ctx of input.contexts) {
    const r = globalRanks.get(ctx.id) ?? 0;
    if (r > maxRank) maxRank = r;
    const list = rowMap.get(r);
    if (list) list.push(ctx);
    else rowMap.set(r, [ctx]);
  }
  for (const list of rowMap.values()) {
    if (list.length > maxCols) maxCols = list.length;
  }

  const width = Math.max(520, HARRIS_PAD_X * 2 + maxCols * HARRIS_NODE_W + Math.max(0, maxCols - 1) * HARRIS_COL_GAP);
  const height = Math.max(
    260,
    HARRIS_HEADER_H + HARRIS_PAD_Y * 2 + (maxRank + 1) * HARRIS_NODE_H + maxRank * HARRIS_ROW_GAP + 28,
  );

  for (let r = 0; r <= maxRank; r++) {
    const rowNodes = rowMap.get(r) ?? [];
    const rowW = rowNodes.length * HARRIS_NODE_W + Math.max(0, rowNodes.length - 1) * HARRIS_COL_GAP;
    const startX = (width - rowW) / 2;
    const ny = HARRIS_HEADER_H + HARRIS_PAD_Y + r * (HARRIS_NODE_H + HARRIS_ROW_GAP);

    rowNodes.forEach((ctx, c) => {
      const nx = startX + c * (HARRIS_NODE_W + HARRIS_COL_GAP);
      positioned.push({
        id: ctx.id,
        unitNumber: ctx.unitNumber ?? ctx.id,
        label: ctx.label ?? `Context ${ctx.unitNumber ?? ctx.id}`,
        type: ctx.type ?? "deposit",
        period: ctx.period,
        elevation: ctx.elevation,
        finds: ctx.finds ?? [],
        rank: r,
        x: nx,
        y: ny,
        width: HARRIS_NODE_W,
        height: HARRIS_NODE_H,
      });
    });
  }

  const resolvedEdges: ResolvedHarrisEdge[] = kept.map((e) => ({
    id: e.id,
    from: e.from,
    to: e.to,
    relation: e.relation,
    isHorizontal: isContemporaryRelation(e.relation),
    label: e.label ?? (e.relation !== "above" ? e.relation : undefined),
  }));

  return {
    title,
    siteName: input.siteName,
    nodes: positioned,
    edges: resolvedEdges,
    periodBands: [],
    removedTransitiveEdges: removedCount,
    width,
    height,
  };
}

function harrisUnitAccent(type: HarrisUnitType, palette: HumanitiesPalette): string {
  switch (type) {
    case "cut":
    case "interface":
      return palette.accentRose;
    case "structure":
      return palette.accentAmber;
    case "fill":
      return palette.accentPrimary;
    case "natural":
      return palette.accentEmerald;
    case "deposit":
    default:
      return palette.accentSecondary;
  }
}

/**
 * Builds an X6-compatible `RenderDiagramInput` for an archaeological Harris Matrix
 * stratigraphic DAG with optional transitive reduction and period swimlane grouping.
 */
export function buildHarrisMatrixDiagram(
  input: HarrisMatrixDiagramInput,
  options?: HumanitiesSvgOptions,
): RenderDiagramInput {
  const theme: HumanitiesTheme = options?.theme ?? input.theme ?? "light";
  const palette = getPalette(theme);
  const model = computeHarrisLayout(input);

  const periodParentByContext = new Map<string, string>();
  const bandNodes: RenderDiagramNodeInput[] = model.periodBands.map((band, idx) => {
    for (const cid of band.contextIds) {
      periodParentByContext.set(cid, band.id);
    }
    const bandTitle = band.dateRange ? `${band.name} (${band.dateRange})` : band.name;
    return {
      id: band.id,
      x: band.x,
      y: band.y,
      width: band.width,
      height: band.height,
      zIndex: -5,
      autoLayout: false,
      shape: "rect",
      markup: [
        { tagName: "rect", selector: "body" },
        { tagName: "text", selector: "label" },
      ],
      attrs: {
        body: {
          fill: idx % 2 === 0 ? palette.laneBg : palette.laneAltBg,
          stroke: palette.laneBorder,
          strokeWidth: 1.5,
          strokeDasharray: "4 4",
          rx: 8,
          ry: 8,
          refWidth: "100%",
          refHeight: "100%",
        },
        label: {
          text: bandTitle,
          x: 14,
          y: 20,
          textAnchor: "start",
          fontSize: 11.5,
          fontWeight: "700",
          fontFamily: "system-ui, sans-serif",
          fill: palette.muted,
        },
      },
      data: {
        hasExplicitPosition: true,
        domain: "humanities",
        diagramKind: "harris-matrix",
        isPeriodGroup: true,
        periodName: band.name,
        ...(band.dateRange ? { dateRange: band.dateRange } : {}),
        contextIds: band.contextIds,
      },
    };
  });

  const contextNodes: RenderDiagramNodeInput[] = model.nodes.map((n) => {
    const accent = harrisUnitAccent(n.type, palette);
    const isCut = n.type === "cut" || n.type === "interface";
    const metaParts: string[] = [];
    if (n.elevation) metaParts.push(n.elevation);
    if (n.finds.length > 0) metaParts.push(`${n.finds.length} finds`);
    const subtitle = metaParts.join(" · ");
    const parentId = periodParentByContext.get(n.id);

    return {
      id: n.id,
      x: n.x,
      y: n.y,
      width: n.width,
      height: n.height,
      autoLayout: false,
      shape: "rect",
      ...(parentId ? { parent: parentId } : {}),
      properties: {
        className: `harris-${n.type}`,
        name: n.label,
        ...(subtitle ? { description: subtitle } : {}),
      },
      markup: [
        { tagName: "rect", selector: "body" },
        { tagName: "text", selector: "unitBadge" },
        { tagName: "text", selector: "label" },
        ...(subtitle ? [{ tagName: "text", selector: "subtitle" }] : []),
      ],
      attrs: {
        body: {
          fill: palette.cardBg,
          stroke: accent,
          strokeWidth: 1.75,
          ...(isCut ? { strokeDasharray: "5 3" } : {}),
          rx: isCut ? 0 : 4,
          ry: isCut ? 0 : 4,
          refWidth: "100%",
          refHeight: "100%",
        },
        unitBadge: {
          text: `[${n.unitNumber}] ${n.type.toUpperCase()}`,
          x: 10,
          y: 18,
          textAnchor: "start",
          fontSize: 9.5,
          fontWeight: "700",
          fontFamily: "ui-monospace, SFMono-Regular, monospace",
          fill: accent,
        },
        label: {
          text: truncateText(n.label, 22),
          x: 10,
          y: 38,
          textAnchor: "start",
          fontSize: 12,
          fontWeight: "600",
          fontFamily: "system-ui, sans-serif",
          fill: palette.fg,
        },
        ...(subtitle
          ? {
              subtitle: {
                text: truncateText(subtitle, 26),
                x: 10,
                y: 55,
                textAnchor: "start",
                fontSize: 9.5,
                fontFamily: "system-ui, sans-serif",
                fill: palette.muted,
              },
            }
          : {}),
      },
      data: {
        hasExplicitPosition: true,
        domain: "humanities",
        diagramKind: "harris-matrix",
        unitNumber: n.unitNumber,
        unitType: n.type,
        rank: n.rank,
        ...(n.period ? { period: n.period } : {}),
        ...(n.elevation ? { elevation: n.elevation } : {}),
        finds: n.finds,
      },
    };
  });

  const edges: RenderDiagramEdgeInput[] = model.edges.map((e) => {
    const stroke = e.isHorizontal
      ? palette.accentViolet
      : e.relation === "cuts"
        ? palette.accentRose
        : palette.edgeStroke;

    return {
      id: e.id,
      source: e.from,
      target: e.to,
      connector: "normal",
      router: e.isHorizontal ? "normal" : { name: "manhattan" },
      attrs: {
        line: {
          stroke,
          strokeWidth: 1.75,
          ...(e.isHorizontal ? { strokeDasharray: "4 3" } : {}),
          ...(e.isHorizontal
            ? {}
            : {
                targetMarker: {
                  name: "block",
                  width: 7,
                  height: 5,
                  fill: stroke,
                },
              }),
        },
      },
      ...(e.label
        ? {
            labels: [
              {
                attrs: {
                  text: {
                    text: e.label,
                    fill: stroke,
                    fontSize: 9.5,
                    fontFamily: "system-ui, sans-serif",
                  },
                  rect: {
                    fill: palette.labelBg,
                    stroke,
                    rx: 4,
                    ry: 4,
                  },
                },
                position: 0.5,
              },
            ],
          }
        : {}),
      data: {
        domain: "humanities",
        diagramKind: "harris-matrix",
        relation: e.relation,
        isHorizontal: e.isHorizontal,
      },
    };
  });

  return {
    nodes: [...bandNodes, ...contextNodes],
    edges,
    diagramType: "HarrisMatrix",
    layout: "none",
    metadata: {
      title: model.title,
      ...(model.siteName ? { siteName: model.siteName } : {}),
      bounds: { width: model.width, height: model.height },
      contextCount: model.nodes.length,
      periodCount: model.periodBands.length,
      removedTransitiveEdges: model.removedTransitiveEdges,
      transitiveReduction: input.transitiveReduction !== false,
    },
  };
}

/**
 * Renders a standalone light/dark SVG for an archaeological Harris Matrix stratigraphic DAG.
 */
export function renderHarrisMatrixDiagramSvg(input: HarrisMatrixDiagramInput, options?: HumanitiesSvgOptions): string {
  const theme: HumanitiesTheme = options?.theme ?? input.theme ?? "light";
  const palette = getPalette(theme);
  const model = computeHarrisLayout(input);
  const title = options?.title ?? model.title;
  const width = options?.width ?? model.width;
  const height = options?.height ?? model.height;
  const nodeMap = new Map(model.nodes.map((n) => [n.id, n]));

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" data-diagram="harris-matrix">`,
  );
  parts.push(
    `<defs>` +
      `<marker id="harris-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">` +
      `<path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="${palette.edgeStroke}"/>` +
      `</marker>` +
      `<marker id="harris-arrow-cuts" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">` +
      `<path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="${palette.accentRose}"/>` +
      `</marker>` +
      `</defs>`,
  );
  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="${palette.bg}"/>`);
  parts.push(`<rect x="0" y="0" width="${width}" height="${HARRIS_HEADER_H}" fill="${palette.headerBg}"/>`);
  parts.push(
    `<line x1="0" y1="${HARRIS_HEADER_H}" x2="${width}" y2="${HARRIS_HEADER_H}" stroke="${palette.border}" stroke-width="1"/>`,
  );
  parts.push(
    `<text x="${HARRIS_PAD_X}" y="25" font-family="system-ui, -apple-system, sans-serif" font-size="15" font-weight="700" fill="${palette.fg}">${escapeXml(title)}</text>`,
  );
  const subParts: string[] = [`${model.nodes.length} contexts`, `${model.edges.length} relations`];
  if (model.removedTransitiveEdges > 0) {
    subParts.push(`${model.removedTransitiveEdges} transitive reduced`);
  }
  if (model.periodBands.length > 0) {
    subParts.push(`${model.periodBands.length} periods`);
  }
  parts.push(
    `<text x="${HARRIS_PAD_X}" y="43" font-family="ui-monospace, SFMono-Regular, monospace" font-size="10.5" fill="${palette.muted}">${escapeXml(subParts.join(" · "))}</text>`,
  );

  // Period bands
  if (model.periodBands.length > 0) {
    parts.push(`<g data-layer="harris-periods">`);
    model.periodBands.forEach((band, idx) => {
      const bandLabel = band.dateRange ? `${band.name} (${band.dateRange})` : band.name;
      parts.push(
        `<g data-period-id="${escapeXml(band.id)}">` +
          `<rect x="${band.x.toFixed(1)}" y="${band.y.toFixed(1)}" width="${band.width.toFixed(1)}" height="${band.height.toFixed(1)}" rx="8" fill="${idx % 2 === 0 ? palette.laneBg : palette.laneAltBg}" stroke="${palette.laneBorder}" stroke-width="1.25" stroke-dasharray="5 4"/>` +
          `<text x="${(band.x + 14).toFixed(1)}" y="${(band.y + 20).toFixed(1)}" font-family="system-ui, sans-serif" font-size="11.5" font-weight="700" fill="${palette.muted}">${escapeXml(bandLabel)}</text>` +
          `</g>`,
      );
    });
    parts.push(`</g>`);
  }

  // Edges
  parts.push(`<g data-layer="harris-edges">`);
  for (const e of model.edges) {
    const src = nodeMap.get(e.from);
    const tgt = nodeMap.get(e.to);
    if (!src || !tgt) continue;

    if (e.isHorizontal) {
      const left = src.x <= tgt.x ? src : tgt;
      const right = src.x <= tgt.x ? tgt : src;
      const x1 = left.x + left.width;
      const y1 = left.y + left.height * 0.5;
      const x2 = right.x;
      const y2 = right.y + right.height * 0.5;
      const mx = (x1 + x2) * 0.5;
      const my = (y1 + y2) * 0.5;
      parts.push(
        `<line x1="${x1.toFixed(1)}" y1="${(y1 - 2.5).toFixed(1)}" x2="${x2.toFixed(1)}" y2="${(y2 - 2.5).toFixed(1)}" stroke="${palette.accentViolet}" stroke-width="1.5"/>` +
          `<line x1="${x1.toFixed(1)}" y1="${(y1 + 2.5).toFixed(1)}" x2="${x2.toFixed(1)}" y2="${(y2 + 2.5).toFixed(1)}" stroke="${palette.accentViolet}" stroke-width="1.5"/>` +
          `<text x="${mx.toFixed(1)}" y="${(my - 7).toFixed(1)}" text-anchor="middle" font-family="ui-monospace, monospace" font-size="9.5" font-weight="700" fill="${palette.accentViolet}">${escapeXml(e.label ?? "=")}</text>`,
      );
      continue;
    }

    const stroke = e.relation === "cuts" ? palette.accentRose : palette.edgeStroke;
    const marker = e.relation === "cuts" ? "url(#harris-arrow-cuts)" : "url(#harris-arrow)";
    const x1 = src.x + src.width * 0.5;
    const y1 = src.y + src.height;
    const x2 = tgt.x + tgt.width * 0.5;
    const y2 = tgt.y - 2;
    const midY = (y1 + y2) * 0.5;
    const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} L ${x1.toFixed(1)} ${midY.toFixed(1)} L ${x2.toFixed(1)} ${midY.toFixed(1)} L ${x2.toFixed(1)} ${y2.toFixed(1)}`;
    parts.push(
      `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="1.75" marker-end="${marker}" data-edge-id="${escapeXml(e.id)}" data-relation="${escapeXml(e.relation)}"/>`,
    );
    if (e.label) {
      const lx = (x1 + x2) * 0.5;
      const ly = midY - 4;
      const pw = Math.max(36, e.label.length * 6 + 10);
      parts.push(
        `<rect x="${(lx - pw / 2).toFixed(1)}" y="${(ly - 10).toFixed(1)}" width="${pw.toFixed(1)}" height="14" rx="3" fill="${palette.labelBg}" stroke="${stroke}" stroke-width="0.9"/>` +
          `<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" text-anchor="middle" font-family="ui-monospace, monospace" font-size="9" font-weight="600" fill="${stroke}">${escapeXml(e.label)}</text>`,
      );
    }
  }
  parts.push(`</g>`);

  // Context Boxes
  parts.push(`<g data-layer="harris-contexts">`);
  for (const n of model.nodes) {
    const accent = harrisUnitAccent(n.type, palette);
    const isCut = n.type === "cut" || n.type === "interface";
    const rx = isCut ? 0 : 4;
    const dash = isCut ? ' stroke-dasharray="5 3"' : "";
    const metaParts: string[] = [];
    if (n.elevation) metaParts.push(n.elevation);
    if (n.finds.length > 0) metaParts.push(`${n.finds.length} finds`);
    const sub = metaParts.join(" · ");

    parts.push(
      `<g data-node-id="${escapeXml(n.id)}" data-unit-type="${escapeXml(n.type)}">` +
        `<rect x="${n.x.toFixed(1)}" y="${n.y.toFixed(1)}" width="${n.width}" height="${n.height}" rx="${rx}" fill="${palette.cardBg}" stroke="${accent}" stroke-width="1.75"${dash}/>` +
        `<text x="${(n.x + 10).toFixed(1)}" y="${(n.y + 18).toFixed(1)}" font-family="ui-monospace, SFMono-Regular, monospace" font-size="9.5" font-weight="700" fill="${accent}">${escapeXml(`[${n.unitNumber}] ${n.type.toUpperCase()}`)}</text>` +
        `<text x="${(n.x + 10).toFixed(1)}" y="${(n.y + 38).toFixed(1)}" font-family="system-ui, sans-serif" font-size="12" font-weight="600" fill="${palette.fg}">${escapeXml(truncateText(n.label, 22))}</text>` +
        (sub
          ? `<text x="${(n.x + 10).toFixed(1)}" y="${(n.y + 56).toFixed(1)}" font-family="system-ui, sans-serif" font-size="9.5" fill="${palette.muted}">${escapeXml(truncateText(sub, 26))}</text>`
          : "") +
        `</g>`,
    );
  }
  parts.push(`</g>`);
  parts.push(`</svg>`);
  return parts.join("");
}

// ============================================================================
// 3. CoNLL-U Syntactic Dependency Tree Builder
// ============================================================================

export interface DependencyTokenNode {
  readonly id: number;
  readonly form: string;
  readonly lemma?: string | undefined;
  readonly upos: string;
  readonly xpos?: string | undefined;
  readonly feats?: string | Record<string, string> | undefined;
  readonly head: number;
  readonly deprel: string;
}

export interface DependencyTreeDiagramInput {
  readonly title?: string | undefined;
  readonly sentId?: string | undefined;
  readonly text?: string | undefined;
  readonly tokens: readonly DependencyTokenNode[];
  readonly showRootNode?: boolean | undefined;
  readonly theme?: HumanitiesTheme | undefined;
}

interface PositionedTokenNode {
  nodeId: string;
  tokenId: number;
  form: string;
  lemma?: string | undefined;
  upos: string;
  deprel: string;
  head: number;
  index: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ResolvedDependencyArc {
  id: string;
  sourceNodeId: string;
  targetNodeId: string;
  headId: number;
  depId: number;
  deprel: string;
  isRootArc: boolean;
  isNonProjective: boolean;
  span: number;
  apexY: number;
  x1: number;
  y1: number;
  x2: number;
  y2: number;
}

interface DependencyLayoutModel {
  title: string;
  sentId?: string | undefined;
  sentenceText: string;
  rootNode?: { id: string; x: number; y: number; width: number; height: number } | undefined;
  tokens: PositionedTokenNode[];
  arcs: ResolvedDependencyArc[];
  baselineY: number;
  width: number;
  height: number;
}

const DEP_HEADER_H = 56;
const DEP_PAD_X = 36;
const DEP_TOKEN_H = 68;
const DEP_TOKEN_GAP = 22;
const DEP_ROOT_W = 76;
const DEP_ROOT_H = 30;
const DEP_ARC_STEP = 34;

function uposAccentColor(upos: string, palette: HumanitiesPalette): string {
  const u = upos.toUpperCase();
  if (u === "VERB" || u === "AUX") return palette.accentPrimary;
  if (u === "NOUN" || u === "PROPN" || u === "PRON") return palette.accentEmerald;
  if (u === "ADJ" || u === "ADV" || u === "NUM") return palette.accentAmber;
  if (u === "ADP" || u === "DET" || u === "CCONJ" || u === "SCONJ" || u === "PART") return palette.accentViolet;
  if (u === "PUNCT") return palette.muted;
  return palette.accentSecondary;
}

function computeDependencyLayout(input: DependencyTreeDiagramInput): DependencyLayoutModel {
  const sentenceText = input.text ?? input.tokens.map((t) => t.form).join(" ");
  const title = input.title ?? (input.sentId ? `Dependency Tree — ${input.sentId}` : "CoNLL-U Dependency Tree");
  if (input.tokens.length === 0) {
    return {
      title,
      sentId: input.sentId,
      sentenceText,
      tokens: [],
      arcs: [],
      baselineY: 140,
      width: 520,
      height: 220,
    };
  }

  const sortedTokens = [...input.tokens].sort((a, b) => a.id - b.id);
  const indexByTokenId = new Map<number, number>();
  sortedTokens.forEach((t, idx) => indexByTokenId.set(t.id, idx));

  let maxSpan = 1;
  for (const t of sortedTokens) {
    if (t.head > 0 && indexByTokenId.has(t.head)) {
      const span = Math.abs(indexByTokenId.get(t.id)! - indexByTokenId.get(t.head)!);
      if (span > maxSpan) maxSpan = span;
    }
  }

  const showRoot = input.showRootNode !== false;
  const arcSpace = Math.max(84, maxSpan * DEP_ARC_STEP + 38);
  const rootArea = showRoot ? DEP_ROOT_H + 26 : 16;
  const baselineY = DEP_HEADER_H + 22 + rootArea + arcSpace;

  let curX = DEP_PAD_X;
  const tokens: PositionedTokenNode[] = [];
  const tokenById = new Map<number, PositionedTokenNode>();

  sortedTokens.forEach((t, idx) => {
    const maxLen = Math.max(t.form.length, t.upos.length + 2, t.lemma ? t.lemma.length : 0);
    const w = Math.max(82, Math.min(176, maxLen * 8.5 + 28));
    const pTok: PositionedTokenNode = {
      nodeId: `tok_${t.id}`,
      tokenId: t.id,
      form: t.form,
      lemma: t.lemma,
      upos: t.upos,
      deprel: t.deprel,
      head: t.head,
      index: idx,
      x: curX,
      y: baselineY,
      width: w,
      height: DEP_TOKEN_H,
    };
    tokens.push(pTok);
    tokenById.set(t.id, pTok);
    curX += w + DEP_TOKEN_GAP;
  });

  const width = Math.max(540, curX - DEP_TOKEN_GAP + DEP_PAD_X);
  const height = baselineY + DEP_TOKEN_H + 34;

  // Determine root position aligned above the first root token (or centered)
  const rootTarget = tokens.find((t) => t.head === 0) ?? tokens[0]!;
  const rootX = Math.max(
    DEP_PAD_X,
    Math.min(width - DEP_PAD_X - DEP_ROOT_W, rootTarget.x + rootTarget.width / 2 - DEP_ROOT_W / 2),
  );
  const rootY = DEP_HEADER_H + 18;
  const rootNode = showRoot ? { id: "tok_root", x: rootX, y: rootY, width: DEP_ROOT_W, height: DEP_ROOT_H } : undefined;

  // Detect non-projective crossing arcs among non-root edges
  const nonRootEdges = tokens
    .filter((t) => t.head > 0 && tokenById.has(t.head))
    .map((t) => {
      const h = tokenById.get(t.head)!;
      return {
        depId: t.tokenId,
        lo: Math.min(h.index, t.index),
        hi: Math.max(h.index, t.index),
      };
    });

  const nonProjectiveSet = new Set<number>();
  for (let i = 0; i < nonRootEdges.length; i++) {
    for (let j = i + 1; j < nonRootEdges.length; j++) {
      const a = nonRootEdges[i]!;
      const b = nonRootEdges[j]!;
      const crosses = (a.lo < b.lo && b.lo < a.hi && a.hi < b.hi) || (b.lo < a.lo && a.lo < b.hi && b.hi < a.hi);
      if (crosses) {
        nonProjectiveSet.add(a.depId);
        nonProjectiveSet.add(b.depId);
      }
    }
  }

  const arcs: ResolvedDependencyArc[] = [];
  for (const tok of tokens) {
    if (tok.head === 0) {
      if (rootNode) {
        arcs.push({
          id: `dep_0_${tok.tokenId}`,
          sourceNodeId: rootNode.id,
          targetNodeId: tok.nodeId,
          headId: 0,
          depId: tok.tokenId,
          deprel: tok.deprel || "root",
          isRootArc: true,
          isNonProjective: false,
          span: 0,
          apexY: (rootNode.y + rootNode.height + tok.y) / 2,
          x1: rootNode.x + rootNode.width / 2,
          y1: rootNode.y + rootNode.height,
          x2: tok.x + tok.width / 2,
          y2: tok.y - 2,
        });
      }
      continue;
    }

    const headTok = tokenById.get(tok.head);
    if (!headTok) continue;
    const span = Math.abs(tok.index - headTok.index);
    const arcHeight = Math.max(32, span * DEP_ARC_STEP);
    const apexY = baselineY - arcHeight;
    const x1 = headTok.x + headTok.width / 2 + (tok.index > headTok.index ? 8 : -8);
    const x2 = tok.x + tok.width / 2;

    arcs.push({
      id: `dep_${headTok.tokenId}_${tok.tokenId}`,
      sourceNodeId: headTok.nodeId,
      targetNodeId: tok.nodeId,
      headId: headTok.tokenId,
      depId: tok.tokenId,
      deprel: tok.deprel,
      isRootArc: false,
      isNonProjective: nonProjectiveSet.has(tok.tokenId),
      span,
      apexY,
      x1,
      y1: baselineY,
      x2,
      y2: baselineY - 2,
    });
  }

  return {
    title,
    sentId: input.sentId,
    sentenceText,
    rootNode,
    tokens,
    arcs,
    baselineY,
    width,
    height,
  };
}

/**
 * Builds an X6-compatible `RenderDiagramInput` for a CoNLL-U syntactic dependency tree
 * with a linear token baseline, UPOS badges, and span-scaled labeled dependency arcs.
 */
export function buildDependencyTreeDiagram(
  input: DependencyTreeDiagramInput,
  options?: HumanitiesSvgOptions,
): RenderDiagramInput {
  const theme: HumanitiesTheme = options?.theme ?? input.theme ?? "light";
  const palette = getPalette(theme);
  const model = computeDependencyLayout(input);

  const nodes: RenderDiagramNodeInput[] = [];
  if (model.rootNode) {
    nodes.push({
      id: model.rootNode.id,
      x: model.rootNode.x,
      y: model.rootNode.y,
      width: model.rootNode.width,
      height: model.rootNode.height,
      autoLayout: false,
      shape: "rect",
      markup: [
        { tagName: "rect", selector: "body" },
        { tagName: "text", selector: "label" },
      ],
      attrs: {
        body: {
          fill: palette.accentSecondary,
          fillOpacity: 0.16,
          stroke: palette.accentSecondary,
          strokeWidth: 1.75,
          rx: 14,
          ry: 14,
          refWidth: "100%",
          refHeight: "100%",
        },
        label: {
          text: "ROOT",
          x: model.rootNode.width / 2,
          y: 19,
          textAnchor: "middle",
          fontSize: 11,
          fontWeight: "700",
          fontFamily: "ui-monospace, SFMono-Regular, monospace",
          fill: palette.accentSecondary,
        },
      },
      data: {
        hasExplicitPosition: true,
        domain: "humanities",
        diagramKind: "dependency-tree",
        isRoot: true,
      },
    });
  }

  for (const tok of model.tokens) {
    const accent = uposAccentColor(tok.upos, palette);
    const subText = tok.lemma ? tok.lemma : `#${tok.tokenId}`;
    nodes.push({
      id: tok.nodeId,
      x: tok.x,
      y: tok.y,
      width: tok.width,
      height: tok.height,
      autoLayout: false,
      shape: "rect",
      properties: {
        className: `upos-${tok.upos}`,
        name: tok.form,
        description: `${tok.upos} (${tok.deprel})`,
      },
      markup: [
        { tagName: "rect", selector: "body" },
        { tagName: "text", selector: "upos" },
        { tagName: "text", selector: "label" },
        { tagName: "text", selector: "lemma" },
      ],
      attrs: {
        body: {
          fill: palette.cardBg,
          stroke: accent,
          strokeWidth: 1.75,
          rx: 8,
          ry: 8,
          refWidth: "100%",
          refHeight: "100%",
        },
        upos: {
          text: `${tok.tokenId} · ${tok.upos}`,
          x: tok.width / 2,
          y: 16,
          textAnchor: "middle",
          fontSize: 9.5,
          fontWeight: "700",
          fontFamily: "ui-monospace, SFMono-Regular, monospace",
          fill: accent,
        },
        label: {
          text: tok.form,
          x: tok.width / 2,
          y: 38,
          textAnchor: "middle",
          fontSize: 13.5,
          fontWeight: "700",
          fontFamily: "system-ui, sans-serif",
          fill: palette.fg,
        },
        lemma: {
          text: subText,
          x: tok.width / 2,
          y: 56,
          textAnchor: "middle",
          fontSize: 9.5,
          fontFamily: "system-ui, sans-serif",
          fill: palette.muted,
        },
      },
      data: {
        hasExplicitPosition: true,
        domain: "humanities",
        diagramKind: "dependency-tree",
        tokenId: tok.tokenId,
        form: tok.form,
        upos: tok.upos,
        deprel: tok.deprel,
        head: tok.head,
        ...(tok.lemma ? { lemma: tok.lemma } : {}),
      },
    });
  }

  const edges: RenderDiagramEdgeInput[] = model.arcs.map((arc) => {
    const stroke = arc.isRootArc
      ? palette.accentSecondary
      : arc.isNonProjective
        ? palette.accentRose
        : palette.accentPrimary;

    const vertices = arc.isRootArc
      ? undefined
      : [
          { x: arc.x1 + (arc.x2 - arc.x1) * 0.25, y: arc.apexY },
          { x: arc.x1 + (arc.x2 - arc.x1) * 0.75, y: arc.apexY },
        ];

    return {
      id: arc.id,
      source: arc.sourceNodeId,
      target: arc.targetNodeId,
      connector: "smooth",
      router: "normal",
      ...(vertices ? { vertices } : {}),
      attrs: {
        line: {
          stroke,
          strokeWidth: arc.isRootArc ? 2 : 1.75,
          ...(arc.isNonProjective ? { strokeDasharray: "5 3" } : {}),
          targetMarker: {
            name: "block",
            width: 7,
            height: 5,
            fill: stroke,
          },
        },
      },
      labels: [
        {
          attrs: {
            text: {
              text: arc.deprel,
              fill: stroke,
              fontSize: 10,
              fontFamily: "ui-monospace, SFMono-Regular, monospace",
            },
            rect: {
              fill: palette.labelBg,
              stroke,
              rx: 4,
              ry: 4,
            },
          },
          position: 0.5,
        },
      ],
      data: {
        domain: "humanities",
        diagramKind: "dependency-tree",
        deprel: arc.deprel,
        headId: arc.headId,
        depId: arc.depId,
        span: arc.span,
        isRootArc: arc.isRootArc,
        isNonProjective: arc.isNonProjective,
      },
    };
  });

  return {
    nodes,
    edges,
    diagramType: "DependencyTree",
    layout: "none",
    metadata: {
      title: model.title,
      ...(model.sentId ? { sentId: model.sentId } : {}),
      sentenceText: model.sentenceText,
      bounds: { width: model.width, height: model.height },
      tokenCount: model.tokens.length,
      nonProjectiveArcCount: model.arcs.filter((a) => a.isNonProjective).length,
    },
  };
}

/**
 * Renders a standalone light/dark SVG for a CoNLL-U syntactic dependency arc graph.
 */
export function renderDependencyTreeDiagramSvg(
  input: DependencyTreeDiagramInput,
  options?: HumanitiesSvgOptions,
): string {
  const theme: HumanitiesTheme = options?.theme ?? input.theme ?? "light";
  const palette = getPalette(theme);
  const model = computeDependencyLayout(input);
  const title = options?.title ?? model.title;
  const width = options?.width ?? model.width;
  const height = options?.height ?? model.height;

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" data-diagram="dependency-tree">`,
  );
  parts.push(
    `<defs>` +
      `<marker id="dep-arrow-primary" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">` +
      `<path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="${palette.accentPrimary}"/>` +
      `</marker>` +
      `<marker id="dep-arrow-root" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">` +
      `<path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="${palette.accentSecondary}"/>` +
      `</marker>` +
      `<marker id="dep-arrow-nonproj" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">` +
      `<path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="${palette.accentRose}"/>` +
      `</marker>` +
      `</defs>`,
  );

  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="${palette.bg}"/>`);
  parts.push(`<rect x="0" y="0" width="${width}" height="${DEP_HEADER_H}" fill="${palette.headerBg}"/>`);
  parts.push(
    `<line x1="0" y1="${DEP_HEADER_H}" x2="${width}" y2="${DEP_HEADER_H}" stroke="${palette.border}" stroke-width="1"/>`,
  );
  parts.push(
    `<text x="${DEP_PAD_X}" y="24" font-family="system-ui, -apple-system, sans-serif" font-size="15" font-weight="700" fill="${palette.fg}">${escapeXml(title)}</text>`,
  );
  parts.push(
    `<text x="${DEP_PAD_X}" y="42" font-family="system-ui, sans-serif" font-size="11" fill="${palette.muted}">${escapeXml(truncateText(model.sentenceText, 88))}</text>`,
  );

  // Baseline rule
  parts.push(
    `<line x1="${DEP_PAD_X - 8}" y1="${model.baselineY}" x2="${width - DEP_PAD_X + 8}" y2="${model.baselineY}" stroke="${palette.border}" stroke-width="1" stroke-dasharray="3 3"/>`,
  );

  // Root node
  if (model.rootNode) {
    const r = model.rootNode;
    parts.push(
      `<g data-node-id="${escapeXml(r.id)}">` +
        `<rect x="${r.x.toFixed(1)}" y="${r.y.toFixed(1)}" width="${r.width}" height="${r.height}" rx="14" fill="${palette.accentSecondary}" fill-opacity="0.16" stroke="${palette.accentSecondary}" stroke-width="1.75"/>` +
        `<text x="${(r.x + r.width / 2).toFixed(1)}" y="${(r.y + 19).toFixed(1)}" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, monospace" font-size="11" font-weight="700" fill="${palette.accentSecondary}">ROOT</text>` +
        `</g>`,
    );
  }

  // Arcs
  parts.push(`<g data-layer="dependency-arcs">`);
  for (const arc of model.arcs) {
    const stroke = arc.isRootArc
      ? palette.accentSecondary
      : arc.isNonProjective
        ? palette.accentRose
        : palette.accentPrimary;
    const marker = arc.isRootArc
      ? "url(#dep-arrow-root)"
      : arc.isNonProjective
        ? "url(#dep-arrow-nonproj)"
        : "url(#dep-arrow-primary)";
    const dash = arc.isNonProjective ? ' stroke-dasharray="5 3"' : "";

    let d: string;
    let labelX: number;
    let labelY: number;

    if (arc.isRootArc) {
      const midY = (arc.y1 + arc.y2) * 0.5;
      d = `M ${arc.x1.toFixed(1)} ${arc.y1.toFixed(1)} C ${arc.x1.toFixed(1)} ${midY.toFixed(1)}, ${arc.x2.toFixed(1)} ${midY.toFixed(1)}, ${arc.x2.toFixed(1)} ${arc.y2.toFixed(1)}`;
      labelX = (arc.x1 + arc.x2) * 0.5;
      labelY = midY;
    } else {
      const c1x = arc.x1 + (arc.x2 - arc.x1) * 0.15;
      const c2x = arc.x1 + (arc.x2 - arc.x1) * 0.85;
      d = `M ${arc.x1.toFixed(1)} ${arc.y1.toFixed(1)} C ${c1x.toFixed(1)} ${arc.apexY.toFixed(1)}, ${c2x.toFixed(1)} ${arc.apexY.toFixed(1)}, ${arc.x2.toFixed(1)} ${arc.y2.toFixed(1)}`;
      labelX = (arc.x1 + arc.x2) * 0.5;
      labelY = 0.25 * arc.y1 + 0.75 * arc.apexY;
    }

    const lblW = Math.max(36, arc.deprel.length * 6.5 + 12);
    parts.push(
      `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${arc.isRootArc ? 2 : 1.75}"${dash} marker-end="${marker}" data-deprel="${escapeXml(arc.deprel)}" data-non-projective="${arc.isNonProjective}"/>` +
        `<rect x="${(labelX - lblW / 2).toFixed(1)}" y="${(labelY - 10).toFixed(1)}" width="${lblW.toFixed(1)}" height="16" rx="4" fill="${palette.labelBg}" stroke="${stroke}" stroke-width="1"/>` +
        `<text x="${labelX.toFixed(1)}" y="${(labelY + 1).toFixed(1)}" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, monospace" font-size="9.5" font-weight="700" fill="${stroke}">${escapeXml(arc.deprel)}</text>`,
    );
  }
  parts.push(`</g>`);

  // Token cards
  parts.push(`<g data-layer="dependency-tokens">`);
  for (const tok of model.tokens) {
    const accent = uposAccentColor(tok.upos, palette);
    const uposLabel = `${tok.tokenId} · ${tok.upos}`;
    const pillW = Math.min(tok.width - 12, Math.max(44, uposLabel.length * 6 + 10));
    parts.push(
      `<g data-node-id="${escapeXml(tok.nodeId)}" data-upos="${escapeXml(tok.upos)}">` +
        `<rect x="${tok.x.toFixed(1)}" y="${tok.y.toFixed(1)}" width="${tok.width}" height="${tok.height}" rx="8" fill="${palette.cardBg}" stroke="${accent}" stroke-width="1.75"/>` +
        `<rect x="${(tok.x + (tok.width - pillW) / 2).toFixed(1)}" y="${(tok.y + 6).toFixed(1)}" width="${pillW.toFixed(1)}" height="16" rx="4" fill="${accent}" fill-opacity="0.16"/>` +
        `<text x="${(tok.x + tok.width / 2).toFixed(1)}" y="${(tok.y + 17.5).toFixed(1)}" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, monospace" font-size="9.5" font-weight="700" fill="${accent}">${escapeXml(uposLabel)}</text>` +
        `<text x="${(tok.x + tok.width / 2).toFixed(1)}" y="${(tok.y + 40).toFixed(1)}" text-anchor="middle" font-family="system-ui, sans-serif" font-size="13.5" font-weight="700" fill="${palette.fg}">${escapeXml(tok.form)}</text>` +
        (tok.lemma
          ? `<text x="${(tok.x + tok.width / 2).toFixed(1)}" y="${(tok.y + 57).toFixed(1)}" text-anchor="middle" font-family="system-ui, sans-serif" font-size="9.5" fill="${palette.muted}">${escapeXml(tok.lemma)}</text>`
          : "") +
        `</g>`,
    );
  }
  parts.push(`</g>`);
  parts.push(`</svg>`);
  return parts.join("");
}

// ============================================================================
// 4. EDTF Chronology Timeline Builder
// ============================================================================

export interface ParsedEdtfInterval {
  readonly raw: string;
  readonly startYear: number;
  readonly endYear: number;
  readonly isInterval: boolean;
  readonly isApproximate: boolean;
  readonly isUncertain: boolean;
  readonly isOpenStart: boolean;
  readonly isOpenEnd: boolean;
}

export interface ChronologyEventInput {
  readonly id: string;
  readonly label: string;
  readonly edtf: string;
  readonly startYear?: number | undefined;
  readonly endYear?: number | undefined;
  readonly lane?: string | undefined;
  readonly description?: string | undefined;
  readonly beforeIds?: readonly string[] | undefined;
  readonly conflictsWith?: readonly string[] | undefined;
}

export interface ChronologyConstraintInput {
  readonly id?: string | undefined;
  readonly from: string;
  readonly to: string;
  readonly kind?: "precedes" | "contemporary" | "anachronism" | undefined;
  readonly label?: string | undefined;
}

export interface ChronologyTimelineDiagramInput {
  readonly title?: string | undefined;
  readonly events: readonly ChronologyEventInput[];
  readonly constraints?: readonly ChronologyConstraintInput[] | undefined;
  readonly theme?: HumanitiesTheme | undefined;
}

interface PositionedChronologyEvent {
  id: string;
  label: string;
  edtf: string;
  parsed: ParsedEdtfInterval;
  lane: string;
  description?: string | undefined;
  hasAnachronism: boolean;
  rowIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface ResolvedChronologyConstraint {
  id: string;
  from: string;
  to: string;
  kind: "precedes" | "contemporary" | "anachronism";
  isAnachronism: boolean;
  label?: string | undefined;
}

interface ChronologyLayoutModel {
  title: string;
  minYear: number;
  maxYear: number;
  axisY: number;
  ticks: { year: number; label: string; x: number }[];
  events: PositionedChronologyEvent[];
  constraints: ResolvedChronologyConstraint[];
  anachronismCount: number;
  width: number;
  height: number;
}

const TIMELINE_HEADER_H = 56;
const TIMELINE_PAD_X = 48;
const TIMELINE_AXIS_H = 38;
const TIMELINE_EVENT_H = 56;
const TIMELINE_ROW_GAP = 16;
const TIMELINE_MIN_SPAN_W = 168;

function parseEdtfDateBound(
  token: string,
  bound: "start" | "end",
): {
  year: number;
  approximate: boolean;
  uncertain: boolean;
  open: boolean;
} {
  const trimmed = token.trim();
  if (trimmed === ".." || trimmed === "") {
    return { year: 0, approximate: false, uncertain: true, open: true };
  }

  const approximate = trimmed.includes("~") || trimmed.includes("%");
  const uncertain = trimmed.includes("?") || trimmed.includes("%");
  const cleaned = trimmed.replace(/[~?%]/g, "").replace(/^Y/i, "");

  // Handle unspecified digits like 181X or 18XX or -04XX
  const neg = cleaned.startsWith("-");
  const unsigned = neg ? cleaned.slice(1) : cleaned;
  const parts = unsigned.split("-");
  const yearPart = parts[0] ?? "0";

  if (/x/i.test(yearPart)) {
    const lowStr = yearPart.replace(/x/gi, "0");
    const highStr = yearPart.replace(/x/gi, "9");
    const lowNum = Number(lowStr);
    const highNum = Number(highStr);
    const rawVal = bound === "start" ? (neg ? -highNum : lowNum) : neg ? -lowNum : highNum;
    return {
      year: Number.isFinite(rawVal) ? rawVal : 0,
      approximate,
      uncertain: true,
      open: false,
    };
  }

  const baseYearNum = Number(yearPart);
  const signedYear = (neg ? -1 : 1) * (Number.isFinite(baseYearNum) ? baseYearNum : 0);

  let frac = 0;
  if (parts[1] && !/x/i.test(parts[1])) {
    const month = Math.max(1, Math.min(12, Number(parts[1]) || 1));
    frac += (month - 1) / 12;
    if (parts[2] && !/x/i.test(parts[2])) {
      const day = Math.max(1, Math.min(31, Number(parts[2]) || 1));
      frac += (day - 1) / 365;
    } else if (bound === "end") {
      frac += 1 / 12;
    }
  } else if (parts[1] && /x/i.test(parts[1]) && bound === "end") {
    frac += 1;
  }

  return {
    year: Number((signedYear + frac).toFixed(4)),
    approximate,
    uncertain,
    open: false,
  };
}

/**
 * Parses an EDTF (Extended Date/Time Format) date or interval string into
 * numeric bounds and uncertainty (`?`) / approximation (`~`, `%`) flags.
 */
export function parseEdtfExpression(edtf: string): ParsedEdtfInterval {
  const raw = edtf.trim();
  const slashIdx = raw.indexOf("/");
  if (slashIdx >= 0) {
    const leftStr = raw.slice(0, slashIdx);
    const rightStr = raw.slice(slashIdx + 1);
    const s = parseEdtfDateBound(leftStr, "start");
    const e = parseEdtfDateBound(rightStr, "end");
    const startYear = s.open ? (e.open ? 0 : e.year - 50) : s.year;
    const endYear = e.open ? (s.open ? 50 : s.year + 50) : Math.max(startYear, e.year);

    return {
      raw,
      startYear,
      endYear,
      isInterval: true,
      isApproximate: s.approximate || e.approximate,
      isUncertain: s.uncertain || e.uncertain,
      isOpenStart: s.open,
      isOpenEnd: e.open,
    };
  }

  const s = parseEdtfDateBound(raw, "start");
  const e = parseEdtfDateBound(raw, "end");
  return {
    raw,
    startYear: s.year,
    endYear: Math.max(s.year, e.year),
    isInterval: Math.abs(e.year - s.year) > 1e-3,
    isApproximate: s.approximate,
    isUncertain: s.uncertain,
    isOpenStart: false,
    isOpenEnd: false,
  };
}

function formatYearTick(year: number): string {
  const rounded = Math.round(year);
  if (rounded < 0) return `${Math.abs(rounded)} BCE`;
  return `${rounded} CE`;
}

function computeChronologyLayout(input: ChronologyTimelineDiagramInput): ChronologyLayoutModel {
  const title = input.title ?? "EDTF Chronology Timeline";
  if (input.events.length === 0) {
    return {
      title,
      minYear: 0,
      maxYear: 100,
      axisY: 110,
      ticks: [],
      events: [],
      constraints: [],
      anachronismCount: 0,
      width: 640,
      height: 220,
    };
  }

  const parsedMap = new Map<string, ParsedEdtfInterval>();
  let minY = Infinity;
  let maxY = -Infinity;

  for (const ev of input.events) {
    const base = parseEdtfExpression(ev.edtf);
    const parsed: ParsedEdtfInterval = {
      ...base,
      startYear: ev.startYear ?? base.startYear,
      endYear: ev.endYear ?? Math.max(ev.startYear ?? base.startYear, base.endYear),
    };
    parsedMap.set(ev.id, parsed);
    if (parsed.startYear < minY) minY = parsed.startYear;
    if (parsed.endYear > maxY) maxY = parsed.endYear;
  }

  const rawSpan = Math.max(1, maxY - minY);
  const padYears = Math.max(5, rawSpan * 0.08);
  const minYear = Math.floor(minY - padYears);
  const maxYear = Math.ceil(maxY + padYears);
  const totalSpan = Math.max(1, maxYear - minYear);

  const width = Math.max(760, Math.min(1280, 680 + input.events.length * 48));
  const plotLeft = TIMELINE_PAD_X;
  const plotRight = width - TIMELINE_PAD_X;
  const plotW = plotRight - plotLeft;

  const yearToX = (year: number): number => plotLeft + ((year - minYear) / totalSpan) * plotW;

  // Evaluate constraints & detect anachronisms
  const rawConstraints: {
    id: string;
    from: string;
    to: string;
    kind: "precedes" | "contemporary" | "anachronism";
    label?: string | undefined;
  }[] = [];

  input.events.forEach((ev) => {
    for (const targetId of ev.beforeIds ?? []) {
      rawConstraints.push({
        id: `before_${ev.id}_${targetId}`,
        from: ev.id,
        to: targetId,
        kind: "precedes",
        label: "precedes",
      });
    }
    for (const targetId of ev.conflictsWith ?? []) {
      rawConstraints.push({
        id: `conflict_${ev.id}_${targetId}`,
        from: ev.id,
        to: targetId,
        kind: "anachronism",
        label: "anachronism",
      });
    }
  });

  (input.constraints ?? []).forEach((c, idx) => {
    rawConstraints.push({
      id: c.id ?? `constraint_${idx}_${c.from}_${c.to}`,
      from: c.from,
      to: c.to,
      kind: c.kind ?? "precedes",
      label: c.label,
    });
  });

  const anachronismEventIds = new Set<string>();
  const resolvedConstraints: ResolvedChronologyConstraint[] = [];

  for (const c of rawConstraints) {
    const pFrom = parsedMap.get(c.from);
    const pTo = parsedMap.get(c.to);
    if (!pFrom || !pTo) continue;

    let isAnachronism = c.kind === "anachronism";
    if (c.kind === "precedes" && pFrom.startYear > pTo.endYear) {
      isAnachronism = true;
    } else if (c.kind === "contemporary" && (pFrom.endYear < pTo.startYear || pTo.endYear < pFrom.startYear)) {
      isAnachronism = true;
    }

    if (isAnachronism) {
      anachronismEventIds.add(c.from);
      anachronismEventIds.add(c.to);
    }

    resolvedConstraints.push({
      id: c.id,
      from: c.from,
      to: c.to,
      kind: c.kind,
      isAnachronism,
      label: c.label ?? (isAnachronism ? "ANACHRONISM" : c.kind),
    });
  }

  // Sort chronologically and pack into non-overlapping horizontal tracks
  const sorted = [...input.events].sort((a, b) => {
    const pa = parsedMap.get(a.id)!;
    const pb = parsedMap.get(b.id)!;
    if (pa.startYear !== pb.startYear) return pa.startYear - pb.startYear;
    return pa.endYear - pb.endYear;
  });

  const trackRightEdges: number[] = [];
  const axisY = TIMELINE_HEADER_H + TIMELINE_AXIS_H;
  const firstTrackY = axisY + 24;

  const positionedEvents: PositionedChronologyEvent[] = [];
  for (const ev of sorted) {
    const parsed = parsedMap.get(ev.id)!;
    const hasAnachronism = anachronismEventIds.has(ev.id);
    const xStart = yearToX(parsed.startYear);
    const xEnd = yearToX(parsed.endYear);
    const flags: string[] = [];
    if (parsed.isApproximate) flags.push("~APPROX");
    if (parsed.isUncertain) flags.push("?UNCERTAIN");
    if (hasAnachronism) flags.push("⚠ ANACHRONISM");
    const badgeStr = `${ev.edtf}${flags.length > 0 ? ` · ${flags.join(" ")}` : ""}`;
    const minTextW = Math.max(
      TIMELINE_MIN_SPAN_W,
      Math.ceil(badgeStr.length * 6.2 + 28),
      Math.ceil(ev.label.length * 7.2 + 28),
    );
    const rawW = Math.min(plotW, Math.max(minTextW, xEnd - xStart));
    const clampedX = Math.max(plotLeft, Math.min(plotRight - rawW, xStart));

    let rowIdx = 0;
    while (rowIdx < trackRightEdges.length && (trackRightEdges[rowIdx] ?? -Infinity) > clampedX - 16) {
      rowIdx += 1;
    }
    trackRightEdges[rowIdx] = clampedX + rawW;

    positionedEvents.push({
      id: ev.id,
      label: ev.label,
      edtf: ev.edtf,
      parsed,
      lane: ev.lane ?? "General",
      description: ev.description,
      hasAnachronism,
      rowIndex: rowIdx,
      x: clampedX,
      y: firstTrackY + rowIdx * (TIMELINE_EVENT_H + TIMELINE_ROW_GAP),
      width: rawW,
      height: TIMELINE_EVENT_H,
    });
  }

  const trackCount = Math.max(1, trackRightEdges.length);
  const height = Math.max(
    260,
    firstTrackY + trackCount * TIMELINE_EVENT_H + Math.max(0, trackCount - 1) * TIMELINE_ROW_GAP + 44,
  );

  const tickCount = 6;
  const ticks: { year: number; label: string; x: number }[] = [];
  for (let i = 0; i <= tickCount; i++) {
    const year = minYear + (totalSpan * i) / tickCount;
    ticks.push({
      year,
      label: formatYearTick(year),
      x: yearToX(year),
    });
  }

  return {
    title,
    minYear,
    maxYear,
    axisY,
    ticks,
    events: positionedEvents,
    constraints: resolvedConstraints,
    anachronismCount: resolvedConstraints.filter((c) => c.isAnachronism).length,
    width,
    height,
  };
}

function chronologyBadgeText(ev: PositionedChronologyEvent): string {
  const flags: string[] = [];
  if (ev.parsed.isApproximate) flags.push("~APPROX");
  if (ev.parsed.isUncertain) flags.push("?UNCERTAIN");
  if (ev.hasAnachronism) flags.push("⚠ ANACHRONISM");
  const flagStr = flags.length > 0 ? ` · ${flags.join(" ")}` : "";
  return `${ev.edtf}${flagStr}`;
}

function chronologyAccent(ev: PositionedChronologyEvent, palette: HumanitiesPalette): string {
  if (ev.hasAnachronism) return palette.accentRose;
  if (ev.parsed.isUncertain && ev.parsed.isApproximate) return palette.accentViolet;
  if (ev.parsed.isUncertain || ev.parsed.isApproximate) return palette.accentAmber;
  return palette.accentPrimary;
}

/**
 * Builds an X6-compatible `RenderDiagramInput` for an EDTF chronology timeline
 * highlighting uncertain/approximate ranges (`~`/`?`) and anachronism conflict markers.
 */
export function buildChronologyTimelineDiagram(
  input: ChronologyTimelineDiagramInput,
  options?: HumanitiesSvgOptions,
): RenderDiagramInput {
  const theme: HumanitiesTheme = options?.theme ?? input.theme ?? "light";
  const palette = getPalette(theme);
  const model = computeChronologyLayout(input);

  const nodes: RenderDiagramNodeInput[] = model.events.map((ev) => {
    const accent = chronologyAccent(ev, palette);
    const isFuzzy = ev.parsed.isApproximate || ev.parsed.isUncertain;
    const badge = chronologyBadgeText(ev);

    return {
      id: ev.id,
      x: ev.x,
      y: ev.y,
      width: ev.width,
      height: ev.height,
      autoLayout: false,
      shape: "rect",
      properties: {
        className: ev.hasAnachronism
          ? "chronology-anachronism"
          : isFuzzy
            ? "chronology-uncertain"
            : "chronology-certain",
        name: ev.label,
        description: badge,
      },
      markup: [
        { tagName: "rect", selector: "body" },
        { tagName: "text", selector: "edtf" },
        { tagName: "text", selector: "label" },
      ],
      attrs: {
        body: {
          fill: ev.hasAnachronism ? (theme === "dark" ? "#3b1219" : "#fff1f2") : palette.cardBg,
          stroke: accent,
          strokeWidth: ev.hasAnachronism ? 2.2 : 1.75,
          ...(isFuzzy ? { strokeDasharray: "5 3" } : {}),
          rx: 8,
          ry: 8,
          refWidth: "100%",
          refHeight: "100%",
        },
        edtf: {
          text: truncateText(badge, Math.max(14, Math.floor((ev.width - 16) / 5.5))),
          x: 10,
          y: 18,
          textAnchor: "start",
          fontSize: 9.5,
          fontWeight: "700",
          fontFamily: "ui-monospace, SFMono-Regular, monospace",
          fill: accent,
        },
        label: {
          text: truncateText(ev.label, Math.max(12, Math.floor((ev.width - 18) / 6.5))),
          x: 10,
          y: 39,
          textAnchor: "start",
          fontSize: 12,
          fontWeight: "600",
          fontFamily: "system-ui, sans-serif",
          fill: palette.fg,
        },
      },
      data: {
        hasExplicitPosition: true,
        domain: "humanities",
        diagramKind: "chronology-timeline",
        edtf: ev.edtf,
        startYear: ev.parsed.startYear,
        endYear: ev.parsed.endYear,
        isApproximate: ev.parsed.isApproximate,
        isUncertain: ev.parsed.isUncertain,
        hasAnachronism: ev.hasAnachronism,
        lane: ev.lane,
        rowIndex: ev.rowIndex,
      },
    };
  });

  const edges: RenderDiagramEdgeInput[] = model.constraints.map((c) => {
    const stroke = c.isAnachronism ? palette.accentRose : palette.edgeStroke;
    return {
      id: c.id,
      source: c.from,
      target: c.to,
      connector: "smooth",
      router: "normal",
      attrs: {
        line: {
          stroke,
          strokeWidth: c.isAnachronism ? 2.2 : 1.5,
          ...(c.isAnachronism ? { strokeDasharray: "6 3" } : {}),
          targetMarker: {
            name: "block",
            width: 7,
            height: 5,
            fill: stroke,
          },
        },
      },
      ...(c.label
        ? {
            labels: [
              {
                attrs: {
                  text: {
                    text: c.label,
                    fill: stroke,
                    fontSize: 9.5,
                    fontFamily: "ui-monospace, SFMono-Regular, monospace",
                  },
                  rect: {
                    fill: palette.labelBg,
                    stroke,
                    rx: 4,
                    ry: 4,
                  },
                },
                position: 0.5,
              },
            ],
          }
        : {}),
      data: {
        domain: "humanities",
        diagramKind: "chronology-timeline",
        constraintKind: c.kind,
        isAnachronism: c.isAnachronism,
      },
    };
  });

  return {
    nodes,
    edges,
    diagramType: "ChronologyTimeline",
    layout: "none",
    metadata: {
      title: model.title,
      minYear: model.minYear,
      maxYear: model.maxYear,
      bounds: { width: model.width, height: model.height },
      eventCount: model.events.length,
      uncertainCount: model.events.filter((e) => e.parsed.isUncertain || e.parsed.isApproximate).length,
      anachronismCount: model.anachronismCount,
      ticks: model.ticks,
    },
  };
}

/**
 * Renders a standalone light/dark SVG for an EDTF chronology interval timeline.
 */
export function renderChronologyTimelineDiagramSvg(
  input: ChronologyTimelineDiagramInput,
  options?: HumanitiesSvgOptions,
): string {
  const theme: HumanitiesTheme = options?.theme ?? input.theme ?? "light";
  const palette = getPalette(theme);
  const model = computeChronologyLayout(input);
  const title = options?.title ?? model.title;
  const width = options?.width ?? model.width;
  const height = options?.height ?? model.height;
  const eventMap = new Map(model.events.map((e) => [e.id, e]));

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" data-diagram="chronology-timeline">`,
  );
  parts.push(
    `<defs>` +
      `<marker id="chrono-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6.5" markerHeight="6.5" orient="auto-start-reverse">` +
      `<path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="${palette.edgeStroke}"/>` +
      `</marker>` +
      `<marker id="chrono-arrow-conflict" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">` +
      `<path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="${palette.accentRose}"/>` +
      `</marker>` +
      `</defs>`,
  );

  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="${palette.bg}"/>`);
  parts.push(`<rect x="0" y="0" width="${width}" height="${TIMELINE_HEADER_H}" fill="${palette.headerBg}"/>`);
  parts.push(
    `<line x1="0" y1="${TIMELINE_HEADER_H}" x2="${width}" y2="${TIMELINE_HEADER_H}" stroke="${palette.border}" stroke-width="1"/>`,
  );
  parts.push(
    `<text x="${TIMELINE_PAD_X}" y="25" font-family="system-ui, -apple-system, sans-serif" font-size="15" font-weight="700" fill="${palette.fg}">${escapeXml(title)}</text>`,
  );
  const uncertainCount = model.events.filter((e) => e.parsed.isApproximate || e.parsed.isUncertain).length;
  const sub = `${model.events.length} EDTF intervals · ${uncertainCount} uncertain/approx · ${model.anachronismCount} anachronism conflicts`;
  parts.push(
    `<text x="${TIMELINE_PAD_X}" y="43" font-family="ui-monospace, SFMono-Regular, monospace" font-size="10.5" fill="${model.anachronismCount > 0 ? palette.accentRose : palette.muted}">${escapeXml(sub)}</text>`,
  );

  // Axis & Grid ticks
  parts.push(
    `<line x1="${TIMELINE_PAD_X}" y1="${model.axisY}" x2="${width - TIMELINE_PAD_X}" y2="${model.axisY}" stroke="${palette.border}" stroke-width="1.5"/>`,
  );
  for (const tick of model.ticks) {
    parts.push(
      `<line x1="${tick.x.toFixed(1)}" y1="${model.axisY - 5}" x2="${tick.x.toFixed(1)}" y2="${height - 28}" stroke="${palette.border}" stroke-opacity="0.45" stroke-width="1" stroke-dasharray="3 3"/>` +
        `<text x="${tick.x.toFixed(1)}" y="${model.axisY - 9}" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, monospace" font-size="9.5" font-weight="600" fill="${palette.muted}">${escapeXml(tick.label)}</text>`,
    );
  }

  // Constraint & anachronism edges
  parts.push(`<g data-layer="chronology-constraints">`);
  for (const c of model.constraints) {
    const src = eventMap.get(c.from);
    const tgt = eventMap.get(c.to);
    if (!src || !tgt) continue;

    const stroke = c.isAnachronism ? palette.accentRose : palette.edgeStroke;
    const marker = c.isAnachronism ? "url(#chrono-arrow-conflict)" : "url(#chrono-arrow)";
    const dash = c.isAnachronism ? ' stroke-dasharray="6 3"' : "";
    const x1 = src.x + src.width * 0.5;
    const y1 = src.y + src.height;
    const x2 = tgt.x + tgt.width * 0.5;
    const y2 = tgt.y;
    const midY = (y1 + y2) * 0.5;
    const d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${x1.toFixed(1)} ${midY.toFixed(1)}, ${x2.toFixed(1)} ${midY.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
    parts.push(
      `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="${c.isAnachronism ? 2.2 : 1.5}"${dash} marker-end="${marker}" data-constraint-id="${escapeXml(c.id)}" data-anachronism="${c.isAnachronism}"/>`,
    );
    if (c.label) {
      const lx = (x1 + x2) * 0.5;
      const ly = midY;
      const pw = Math.max(48, c.label.length * 6.2 + 12);
      parts.push(
        `<rect x="${(lx - pw / 2).toFixed(1)}" y="${(ly - 8).toFixed(1)}" width="${pw.toFixed(1)}" height="15" rx="4" fill="${palette.labelBg}" stroke="${stroke}" stroke-width="1"/>` +
          `<text x="${lx.toFixed(1)}" y="${(ly + 2.5).toFixed(1)}" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, monospace" font-size="9" font-weight="700" fill="${stroke}">${escapeXml(c.label)}</text>`,
      );
    }
  }
  parts.push(`</g>`);

  // Event cards
  parts.push(`<g data-layer="chronology-events">`);
  for (const ev of model.events) {
    const accent = chronologyAccent(ev, palette);
    const isFuzzy = ev.parsed.isApproximate || ev.parsed.isUncertain;
    const dash = isFuzzy ? ' stroke-dasharray="5 3"' : "";
    const badge = chronologyBadgeText(ev);
    const fillBg = ev.hasAnachronism ? (theme === "dark" ? "#3b1219" : "#fff1f2") : palette.cardBg;

    parts.push(
      `<g data-node-id="${escapeXml(ev.id)}" data-edtf="${escapeXml(ev.edtf)}" data-approximate="${ev.parsed.isApproximate}" data-uncertain="${ev.parsed.isUncertain}" data-anachronism="${ev.hasAnachronism}">` +
        `<rect x="${ev.x.toFixed(1)}" y="${ev.y.toFixed(1)}" width="${ev.width.toFixed(1)}" height="${ev.height}" rx="8" fill="${fillBg}" stroke="${accent}" stroke-width="${ev.hasAnachronism ? 2.2 : 1.75}"${dash}/>` +
        `<rect x="${ev.x.toFixed(1)}" y="${(ev.y + 6).toFixed(1)}" width="4" height="${ev.height - 12}" rx="2" fill="${accent}"/>` +
        `<text x="${(ev.x + 12).toFixed(1)}" y="${(ev.y + 18).toFixed(1)}" font-family="ui-monospace, SFMono-Regular, monospace" font-size="9.5" font-weight="700" fill="${accent}">${escapeXml(truncateText(badge, Math.max(14, Math.floor((ev.width - 18) / 5.5))))}</text>` +
        `<text x="${(ev.x + 12).toFixed(1)}" y="${(ev.y + 39).toFixed(1)}" font-family="system-ui, sans-serif" font-size="12" font-weight="600" fill="${palette.fg}">${escapeXml(truncateText(ev.label, Math.max(12, Math.floor((ev.width - 18) / 6.5))))}</text>` +
        `</g>`,
    );
  }
  parts.push(`</g>`);

  // Legend
  const legY = height - 14;
  parts.push(
    `<g data-layer="chronology-legend">` +
      `<rect x="${TIMELINE_PAD_X}" y="${legY - 10}" width="14" height="10" rx="2" fill="none" stroke="${palette.accentPrimary}" stroke-width="1.5"/>` +
      `<text x="${TIMELINE_PAD_X + 20}" y="${legY}" font-family="system-ui, sans-serif" font-size="9.5" fill="${palette.muted}">Certain</text>` +
      `<rect x="${TIMELINE_PAD_X + 75}" y="${legY - 10}" width="14" height="10" rx="2" fill="none" stroke="${palette.accentAmber}" stroke-width="1.5" stroke-dasharray="4 2"/>` +
      `<text x="${TIMELINE_PAD_X + 95}" y="${legY}" font-family="system-ui, sans-serif" font-size="9.5" fill="${palette.accentAmber}">Approximate (~) / Uncertain (?)</text>` +
      `<rect x="${TIMELINE_PAD_X + 280}" y="${legY - 10}" width="14" height="10" rx="2" fill="none" stroke="${palette.accentRose}" stroke-width="2"/>` +
      `<text x="${TIMELINE_PAD_X + 300}" y="${legY}" font-family="system-ui, sans-serif" font-size="9.5" fill="${palette.accentRose}">Anachronism conflict</text>` +
      `</g>`,
  );

  parts.push(`</svg>`);
  return parts.join("");
}

// ============================================================================
// Generic RenderDiagramInput -> SVG Helper
// ============================================================================

/**
 * Renders any Humanities `RenderDiagramInput` (produced by `buildStemmaDiagram`,
 * `buildHarrisMatrixDiagram`, `buildDependencyTreeDiagram`, or
 * `buildChronologyTimelineDiagram`) into a standalone light/dark SVG document.
 */
export function renderHumanitiesDiagramSvg(diagram: RenderDiagramInput, options?: HumanitiesSvgOptions): string {
  const theme: HumanitiesTheme = options?.theme ?? "light";
  const palette = getPalette(theme);
  const metaBounds = diagram.metadata?.["bounds"] as { width?: number; height?: number } | undefined;

  let maxRight = metaBounds?.width ?? 520;
  let maxBottom = metaBounds?.height ?? 240;
  const nodeMap = new Map<string, { x: number; y: number; width: number; height: number }>();

  for (const n of diagram.nodes) {
    const x = n.x ?? 0;
    const y = n.y ?? 0;
    const w = n.width ?? 160;
    const h = n.height ?? 64;
    nodeMap.set(n.id, { x, y, width: w, height: h });
    maxRight = Math.max(maxRight, x + w + 32);
    maxBottom = Math.max(maxBottom, y + h + 32);
  }

  const width = options?.width ?? Math.ceil(maxRight);
  const height = options?.height ?? Math.ceil(maxBottom);
  const title =
    options?.title ??
    (typeof diagram.metadata?.["title"] === "string" ? diagram.metadata["title"] : undefined) ??
    diagram.diagramType ??
    "Humanities Diagram";

  const parts: string[] = [];
  parts.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" data-diagram-type="${escapeXml(diagram.diagramType ?? "Humanities")}">`,
  );
  parts.push(
    `<defs>` +
      `<marker id="hum-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">` +
      `<path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="${palette.edgeStroke}"/>` +
      `</marker>` +
      `</defs>`,
  );
  parts.push(`<rect x="0" y="0" width="${width}" height="${height}" fill="${palette.bg}"/>`);
  parts.push(`<rect x="0" y="0" width="${width}" height="52" fill="${palette.headerBg}"/>`);
  parts.push(`<line x1="0" y1="52" x2="${width}" y2="52" stroke="${palette.border}" stroke-width="1"/>`);
  parts.push(
    `<text x="32" y="32" font-family="system-ui, sans-serif" font-size="15" font-weight="700" fill="${palette.fg}">${escapeXml(title)}</text>`,
  );

  // Render background/group nodes first (zIndex < 0), then foreground nodes
  const sortedNodes = [...diagram.nodes].sort((a, b) => (a.zIndex ?? 0) - (b.zIndex ?? 0));

  const renderEdges = () => {
    for (const e of diagram.edges) {
      const srcId = typeof e.source === "string" ? e.source : e.source.cell;
      const tgtId = typeof e.target === "string" ? e.target : e.target.cell;
      const src = nodeMap.get(srcId);
      const tgt = nodeMap.get(tgtId);
      if (!src || !tgt) continue;

      const line = e.attrs?.line as Record<string, unknown> | undefined;
      const stroke = typeof line?.["stroke"] === "string" ? line["stroke"] : palette.edgeStroke;
      const strokeW = typeof line?.["strokeWidth"] === "number" ? line["strokeWidth"] : 1.75;
      const dash =
        typeof line?.["strokeDasharray"] === "string"
          ? ` stroke-dasharray="${escapeXml(line["strokeDasharray"])}"`
          : "";

      const x1 = src.x + src.width * 0.5;
      const y1 = src.y + src.height * 0.5;
      const x2 = tgt.x + tgt.width * 0.5;
      const y2 = tgt.y + tgt.height * 0.5;

      let d = `M ${x1.toFixed(1)} ${y1.toFixed(1)}`;
      if (e.vertices && e.vertices.length > 0) {
        for (const v of e.vertices) {
          d += ` L ${v.x.toFixed(1)} ${v.y.toFixed(1)}`;
        }
      }
      d += ` L ${x2.toFixed(1)} ${y2.toFixed(1)}`;
      parts.push(
        `<path d="${d}" fill="none" stroke="${escapeXml(stroke)}" stroke-width="${strokeW}"${dash} marker-end="url(#hum-arrow)"/>`,
      );
      const lblText = e.labels?.[0]?.attrs?.text?.text;
      if (lblText) {
        const lx = e.vertices?.[0]?.x ?? (x1 + x2) * 0.5;
        const ly = e.vertices?.[0]?.y ?? (y1 + y2) * 0.5;
        parts.push(
          `<text x="${lx.toFixed(1)}" y="${(ly - 6).toFixed(1)}" text-anchor="middle" font-family="system-ui, sans-serif" font-size="10" font-weight="600" fill="${escapeXml(stroke)}">${escapeXml(lblText)}</text>`,
        );
      }
    }
  };

  for (const n of sortedNodes) {
    if ((n.zIndex ?? 0) >= 0) continue;
    const x = n.x ?? 0;
    const y = n.y ?? 0;
    const w = n.width ?? 160;
    const h = n.height ?? 64;
    const body = n.attrs?.["body"] as Record<string, unknown> | undefined;
    const fill = typeof body?.["fill"] === "string" ? body["fill"] : palette.laneBg;
    const stroke = typeof body?.["stroke"] === "string" ? body["stroke"] : palette.laneBorder;
    const lbl = n.attrs?.["label"] as Record<string, unknown> | undefined;
    const text = typeof lbl?.["text"] === "string" ? lbl["text"] : n.id;
    parts.push(
      `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w}" height="${h}" rx="8" fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-dasharray="4 4"/>` +
        `<text x="${(x + 12).toFixed(1)}" y="${(y + 20).toFixed(1)}" font-family="system-ui, sans-serif" font-size="11" font-weight="700" fill="${palette.muted}">${escapeXml(text)}</text>`,
    );
  }

  renderEdges();

  for (const n of sortedNodes) {
    if ((n.zIndex ?? 0) < 0) continue;
    const x = n.x ?? 0;
    const y = n.y ?? 0;
    const w = n.width ?? 160;
    const h = n.height ?? 64;
    const body = n.attrs?.["body"] as Record<string, unknown> | undefined;
    const fill = typeof body?.["fill"] === "string" ? body["fill"] : palette.cardBg;
    const stroke = typeof body?.["stroke"] === "string" ? body["stroke"] : palette.border;
    const rx = typeof body?.["rx"] === "number" ? body["rx"] : 6;
    const dash =
      typeof body?.["strokeDasharray"] === "string" ? ` stroke-dasharray="${escapeXml(body["strokeDasharray"])}"` : "";
    const lbl = n.attrs?.["label"] as Record<string, unknown> | undefined;
    const text = typeof lbl?.["text"] === "string" ? lbl["text"] : (n.properties?.name ?? n.id);
    parts.push(
      `<g data-node-id="${escapeXml(n.id)}">` +
        `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w}" height="${h}" rx="${rx}" fill="${escapeXml(fill)}" stroke="${escapeXml(stroke)}" stroke-width="1.75"${dash}/>` +
        `<text x="${(x + 12).toFixed(1)}" y="${(y + h * 0.55).toFixed(1)}" font-family="system-ui, sans-serif" font-size="12" font-weight="600" fill="${palette.fg}">${escapeXml(text)}</text>` +
        `</g>`,
    );
  }

  parts.push(`</svg>`);
  return parts.join("");
}
