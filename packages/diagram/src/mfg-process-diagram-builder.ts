// SPDX-License-Identifier: AGPL-3.0-or-later

import { escapeXml } from "./utils/xml.js";

/**
 * @modelscript/diagram — Manufacturing Process Plan Diagram Builder.
 *
 * Computes a layered left-to-right DAG layout for UMP machining, inspection,
 * and joining operations (with dashed amber rework loops) and renders clean
 * light/dark SVG process-plan diagrams with UMP/tool/material tags and KPI badges.
 */

export interface MfgDiagramNode {
  readonly id: string;
  readonly kind: "ump" | "inspect" | "join";
  readonly label: string;
  readonly umpPackage?: string | undefined;
  readonly toolPackage?: string | undefined;
  readonly materialPackage?: string | undefined;
  readonly cycleTimeSec?: number | undefined;
  readonly energyKwh?: number | undefined;
  readonly co2Kg?: number | undefined;
  readonly inSpec?: boolean | undefined;
}

export interface MfgDiagramEdge {
  readonly fromId: string;
  readonly toId: string;
  readonly kind: "flow" | "rework";
  readonly label?: string | undefined;
}

export interface MfgProcessDiagramModel {
  readonly planId: string;
  readonly planName: string;
  readonly nodes: readonly (MfgDiagramNode & { x: number; y: number; width: number; height: number })[];
  readonly edges: readonly MfgDiagramEdge[];
  readonly width: number;
  readonly height: number;
}

const NODE_WIDTH = 284;
const NODE_HEIGHT = 138;
const PADDING_X = 40;
const PADDING_Y = 32;
const HEADER_HEIGHT = 58;
const COL_GAP = 84;
const ROW_GAP = 36;
const REWORK_BOTTOM_RESERVE = 56;

/**
 * Computes topological layer ranks for nodes using `"flow"` edges only,
 * preventing `"rework"` feedback loops from introducing cycles.
 */
function computeLayerRanks(nodes: readonly MfgDiagramNode[], edges: readonly MfgDiagramEdge[]): Map<string, number> {
  const rankById = new Map<string, number>();
  const nodeIds = new Set<string>();
  const adj = new Map<string, string[]>();
  const inDegree = new Map<string, number>();

  for (const node of nodes) {
    nodeIds.add(node.id);
    rankById.set(node.id, 0);
    adj.set(node.id, []);
    inDegree.set(node.id, 0);
  }

  for (const edge of edges) {
    if (edge.kind !== "flow") continue;
    if (!nodeIds.has(edge.fromId) || !nodeIds.has(edge.toId) || edge.fromId === edge.toId) continue;
    adj.get(edge.fromId)?.push(edge.toId);
    inDegree.set(edge.toId, (inDegree.get(edge.toId) ?? 0) + 1);
  }

  const queue: string[] = [];
  for (const node of nodes) {
    if ((inDegree.get(node.id) ?? 0) === 0) {
      queue.push(node.id);
    }
  }

  const visited = new Set<string>();
  let head = 0;
  while (head < queue.length) {
    const u = queue[head++]!;
    visited.add(u);
    const uRank = rankById.get(u) ?? 0;
    for (const v of adj.get(u) ?? []) {
      const nextRank = uRank + 1;
      if (nextRank > (rankById.get(v) ?? 0)) {
        rankById.set(v, nextRank);
      }
      const rem = (inDegree.get(v) ?? 0) - 1;
      inDegree.set(v, rem);
      if (rem === 0) {
        queue.push(v);
      }
    }
  }

  // Fallback for any nodes participating in a flow cycle
  if (visited.size < nodes.length) {
    let fallbackRank = 0;
    for (const r of rankById.values()) {
      if (r > fallbackRank) fallbackRank = r;
    }
    for (const node of nodes) {
      if (!visited.has(node.id)) {
        rankById.set(node.id, fallbackRank);
        fallbackRank += 1;
      }
    }
  }

  return rankById;
}

/**
 * Builds a positioned manufacturing process-plan graph model from operation nodes and flow/rework edges.
 */
export function buildManufacturingProcessGraph(input: {
  planId: string;
  planName: string;
  nodes: readonly MfgDiagramNode[];
  edges: readonly MfgDiagramEdge[];
}): MfgProcessDiagramModel {
  if (input.nodes.length === 0) {
    return {
      planId: input.planId,
      planName: input.planName,
      nodes: [],
      edges: [...input.edges],
      width: 480,
      height: 220,
    };
  }

  const rankById = computeLayerRanks(input.nodes, input.edges);
  const columns = new Map<number, MfgDiagramNode[]>();
  let maxRank = 0;

  for (const node of input.nodes) {
    const rank = rankById.get(node.id) ?? 0;
    if (rank > maxRank) maxRank = rank;
    const list = columns.get(rank);
    if (list) {
      list.push(node);
    } else {
      columns.set(rank, [node]);
    }
  }

  const positioned: (MfgDiagramNode & { x: number; y: number; width: number; height: number })[] = [];
  let maxRowCount = 1;

  for (let rank = 0; rank <= maxRank; rank++) {
    const colNodes = columns.get(rank) ?? [];
    if (colNodes.length > maxRowCount) maxRowCount = colNodes.length;
    const x = PADDING_X + rank * (NODE_WIDTH + COL_GAP);
    for (let row = 0; row < colNodes.length; row++) {
      const node = colNodes[row]!;
      const y = HEADER_HEIGHT + PADDING_Y + row * (NODE_HEIGHT + ROW_GAP);
      positioned.push({
        ...node,
        x,
        y,
        width: NODE_WIDTH,
        height: NODE_HEIGHT,
      });
    }
  }

  const hasRework = input.edges.some((e) => e.kind === "rework");
  const width = Math.max(480, PADDING_X * 2 + (maxRank + 1) * NODE_WIDTH + maxRank * COL_GAP);
  const height = Math.max(
    260,
    HEADER_HEIGHT +
      PADDING_Y * 2 +
      maxRowCount * NODE_HEIGHT +
      Math.max(0, maxRowCount - 1) * ROW_GAP +
      (hasRework ? REWORK_BOTTOM_RESERVE : 0),
  );

  return {
    planId: input.planId,
    planName: input.planName,
    nodes: positioned,
    edges: [...input.edges],
    width,
    height,
  };
}

interface ThemePalette {
  bg: string;
  headerBg: string;
  cardBg: string;
  cardBorder: string;
  fg: string;
  muted: string;
  tagBg: string;
  tagBorder: string;
  flowStroke: string;
  reworkStroke: string;
  labelBg: string;
  umpAccent: string;
  inspectAccent: string;
  joinAccent: string;
  passColor: string;
  failColor: string;
}

function getThemePalette(theme: "light" | "dark"): ThemePalette {
  if (theme === "light") {
    return {
      bg: "#ffffff",
      headerBg: "#f8fafc",
      cardBg: "#f8fafc",
      cardBorder: "#cbd5e1",
      fg: "#0f172a",
      muted: "#475569",
      tagBg: "#e2e8f0",
      tagBorder: "#cbd5e1",
      flowStroke: "#475569",
      reworkStroke: "#d97706",
      labelBg: "#ffffff",
      umpAccent: "#0284c7",
      inspectAccent: "#059669",
      joinAccent: "#7c3aed",
      passColor: "#16a34a",
      failColor: "#dc2626",
    };
  }
  return {
    bg: "#0f172a",
    headerBg: "#1e293b",
    cardBg: "#1e293b",
    cardBorder: "#334155",
    fg: "#f8fafc",
    muted: "#94a3b8",
    tagBg: "#0f172a",
    tagBorder: "#334155",
    flowStroke: "#94a3b8",
    reworkStroke: "#f59e0b",
    labelBg: "#0f172a",
    umpAccent: "#38bdf8",
    inspectAccent: "#34d399",
    joinAccent: "#a78bfa",
    passColor: "#4ade80",
    failColor: "#f87171",
  };
}

function truncateText(text: string, maxChars: number): string {
  return text.length > maxChars ? `${text.slice(0, maxChars - 1)}…` : text;
}

function nodeAccentColor(node: MfgDiagramNode, palette: ThemePalette): string {
  if (node.kind === "inspect") {
    return node.inSpec === false ? palette.failColor : palette.inspectAccent;
  }
  if (node.kind === "join") return palette.joinAccent;
  return palette.umpAccent;
}

function renderPillRows(
  items: readonly { text: string; color?: string }[],
  startX: number,
  startY: number,
  maxRightX: number,
  rowStep: number,
  palette: ThemePalette,
): { svg: string; nextY: number } {
  const parts: string[] = [];
  let cursorX = startX;
  let cursorY = startY;
  const maxWidth = maxRightX - startX;
  for (const item of items) {
    const label = truncateText(item.text, 38);
    const pillW = Math.min(maxWidth, Math.max(40, label.length * 5.8 + 12));
    if (cursorX > startX && cursorX + pillW > maxRightX) {
      cursorX = startX;
      cursorY += rowStep;
    }
    const stroke = item.color ?? palette.tagBorder;
    const textFill = item.color ?? palette.muted;
    parts.push(
      `<rect x="${cursorX.toFixed(1)}" y="${cursorY.toFixed(1)}" width="${pillW.toFixed(1)}" height="17" rx="4" fill="${palette.tagBg}" stroke="${stroke}" stroke-width="1"/>` +
        `<text x="${(cursorX + 6).toFixed(1)}" y="${(cursorY + 11.8).toFixed(1)}" font-family="ui-monospace, SFMono-Regular, monospace" font-size="9.5" fill="${textFill}">${escapeXml(label)}</text>`,
    );
    cursorX += pillW + 5;
  }
  return { svg: parts.join(""), nextY: items.length > 0 ? cursorY + rowStep : startY };
}

function renderEdgeSvg(
  edge: MfgDiagramEdge,
  nodeMap: ReadonlyMap<string, MfgDiagramNode & { x: number; y: number; width: number; height: number }>,
  bottomReworkTrackY: number,
  palette: ThemePalette,
): string {
  const from = nodeMap.get(edge.fromId);
  const to = nodeMap.get(edge.toId);
  if (!from || !to) return "";

  const isRework = edge.kind === "rework";
  const stroke = isRework ? palette.reworkStroke : palette.flowStroke;
  const dashAttr = isRework ? ' stroke-dasharray="6 4"' : "";
  const marker = isRework ? "url(#mfg-arrow-rework)" : "url(#mfg-arrow-flow)";

  let d: string;
  let labelX: number;
  let labelY: number;

  if (isRework) {
    const x1 = from.x + from.width * 0.5;
    const y1 = from.y + from.height;
    const x2 = to.x + to.width * 0.5;
    const y2 = to.y + to.height;
    const arcY = Math.max(y1, y2, bottomReworkTrackY) + 34;
    d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${x1.toFixed(1)} ${arcY.toFixed(1)}, ${x2.toFixed(1)} ${arcY.toFixed(1)}, ${x2.toFixed(1)} ${(y2 + 2).toFixed(1)}`;
    labelX = (x1 + x2) * 0.5;
    labelY = arcY - 12;
  } else if (to.x >= from.x + from.width - 8) {
    const x1 = from.x + from.width;
    const y1 = from.y + from.height * 0.5;
    const x2 = to.x - 2;
    const y2 = to.y + to.height * 0.5;
    const dx = Math.max(28, (x2 - x1) * 0.45);
    d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${(x1 + dx).toFixed(1)} ${y1.toFixed(1)}, ${(x2 - dx).toFixed(1)} ${y2.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
    labelX = (x1 + x2) * 0.5;
    labelY = (y1 + y2) * 0.5 - 8;
  } else {
    const x1 = from.x + from.width * 0.5;
    const y1 = from.y + from.height;
    const x2 = to.x + to.width * 0.5;
    const y2 = to.y - 2;
    const midY = (y1 + y2) * 0.5;
    d = `M ${x1.toFixed(1)} ${y1.toFixed(1)} C ${x1.toFixed(1)} ${midY.toFixed(1)}, ${x2.toFixed(1)} ${midY.toFixed(1)}, ${x2.toFixed(1)} ${y2.toFixed(1)}`;
    labelX = (x1 + x2) * 0.5;
    labelY = midY - 6;
  }

  let out = `<path d="${d}" fill="none" stroke="${stroke}" stroke-width="2"${dashAttr} marker-end="${marker}"/>`;
  if (edge.label) {
    const text = truncateText(edge.label, 22);
    const pillW = Math.max(40, text.length * 6 + 12);
    out +=
      `<rect x="${(labelX - pillW * 0.5).toFixed(1)}" y="${(labelY - 11).toFixed(1)}" width="${pillW.toFixed(1)}" height="16" rx="4" fill="${palette.labelBg}" stroke="${stroke}" stroke-width="1"/>` +
      `<text x="${labelX.toFixed(1)}" y="${labelY.toFixed(1)}" text-anchor="middle" font-family="system-ui, sans-serif" font-size="9.5" font-weight="600" fill="${stroke}">${escapeXml(text)}</text>`;
  }
  return out;
}

function renderNodeCardSvg(
  node: MfgDiagramNode & { x: number; y: number; width: number; height: number },
  palette: ThemePalette,
): string {
  const accent = nodeAccentColor(node, palette);
  const kindLabel = node.kind.toUpperCase();
  const innerLeft = node.x + 12;
  const innerRight = node.x + node.width - 10;

  const pkgTags: { text: string; color?: string }[] = [];
  if (node.umpPackage) pkgTags.push({ text: `UMP: ${node.umpPackage}` });
  if (node.toolPackage) pkgTags.push({ text: `Tool: ${node.toolPackage}` });
  if (node.materialPackage) pkgTags.push({ text: `Mat: ${node.materialPackage}` });

  const kpiBadges: { text: string; color?: string }[] = [];
  if (node.cycleTimeSec !== undefined) kpiBadges.push({ text: `${node.cycleTimeSec}s` });
  if (node.energyKwh !== undefined) kpiBadges.push({ text: `${node.energyKwh} kWh` });
  if (node.co2Kg !== undefined) kpiBadges.push({ text: `${node.co2Kg} kg CO2` });
  if (node.inSpec !== undefined) {
    kpiBadges.push({
      text: node.inSpec ? "IN SPEC" : "OUT OF SPEC",
      color: node.inSpec ? palette.passColor : palette.failColor,
    });
  }

  const kindW = Math.max(44, kindLabel.length * 6.5 + 12);
  const titleText = truncateText(node.label, 28);
  const tagRow =
    pkgTags.length > 0
      ? renderPillRows(pkgTags, innerLeft, node.y + 54, innerRight, 21, palette)
      : { svg: "", nextY: node.y + 56 };
  const kpiStartY = Math.max(tagRow.nextY + 2, node.y + 98);
  const kpiRow =
    kpiBadges.length > 0
      ? renderPillRows(kpiBadges, innerLeft, kpiStartY, innerRight, 21, palette)
      : { svg: "", nextY: kpiStartY };

  return (
    `<g data-node-id="${escapeXml(node.id)}">` +
    `<rect x="${node.x}" y="${node.y}" width="${node.width}" height="${node.height}" rx="10" ry="10" fill="${palette.cardBg}" stroke="${palette.cardBorder}" stroke-width="1.5"/>` +
    `<rect x="${node.x}" y="${node.y + 8}" width="4" height="${node.height - 16}" rx="2" fill="${accent}"/>` +
    `<rect x="${innerLeft}" y="${node.y + 10}" width="${kindW.toFixed(1)}" height="17" rx="4" fill="${accent}" fill-opacity="0.16" stroke="${accent}" stroke-width="1"/>` +
    `<text x="${(innerLeft + kindW * 0.5).toFixed(1)}" y="${node.y + 21.8}" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, monospace" font-size="9.5" font-weight="700" fill="${accent}">${escapeXml(kindLabel)}</text>` +
    `<text x="${innerLeft}" y="${node.y + 44}" font-family="system-ui, -apple-system, sans-serif" font-size="13" font-weight="600" fill="${palette.fg}">${escapeXml(titleText)}</text>` +
    tagRow.svg +
    kpiRow.svg +
    `</g>`
  );
}

/**
 * Generates a standalone SVG manufacturing process plan diagram with rounded operation cards,
 * UMP/tool/material tags, cycle/energy/CO2 KPI badges, directed flow edges, and dashed amber rework loops.
 */
export function buildManufacturingProcessDiagramSvg(input: {
  planId: string;
  planName: string;
  nodes: readonly MfgDiagramNode[];
  edges: readonly MfgDiagramEdge[];
  theme?: "light" | "dark" | undefined;
}): string {
  const palette = getThemePalette(input.theme === "light" ? "light" : "dark");
  const model = buildManufacturingProcessGraph(input);
  const nodeMap = new Map<string, MfgDiagramNode & { x: number; y: number; width: number; height: number }>();
  let maxBottomY = HEADER_HEIGHT + PADDING_Y;

  for (const n of model.nodes) {
    nodeMap.set(n.id, n);
    if (n.y + n.height > maxBottomY) maxBottomY = n.y + n.height;
  }

  const defs =
    `<defs>` +
    `<marker id="mfg-arrow-flow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">` +
    `<path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="${palette.flowStroke}"/>` +
    `</marker>` +
    `<marker id="mfg-arrow-rework" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">` +
    `<path d="M 0 1.5 L 9 5 L 0 8.5 z" fill="${palette.reworkStroke}"/>` +
    `</marker>` +
    `</defs>`;

  const header =
    `<rect x="0" y="0" width="${model.width}" height="${HEADER_HEIGHT}" fill="${palette.headerBg}"/>` +
    `<line x1="0" y1="${HEADER_HEIGHT}" x2="${model.width}" y2="${HEADER_HEIGHT}" stroke="${palette.cardBorder}" stroke-width="1"/>` +
    `<text x="${PADDING_X}" y="26" font-family="system-ui, -apple-system, sans-serif" font-size="15" font-weight="700" fill="${palette.fg}">${escapeXml(model.planName)}</text>` +
    `<text x="${PADDING_X}" y="44" font-family="ui-monospace, SFMono-Regular, monospace" font-size="11" fill="${palette.muted}">Process Plan: ${escapeXml(model.planId)}</text>`;

  const edgesSvg = model.edges.map((e) => renderEdgeSvg(e, nodeMap, maxBottomY, palette)).join("");
  const nodesSvg = model.nodes.map((n) => renderNodeCardSvg(n, palette)).join("");

  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${model.width} ${model.height}" width="${model.width}" height="${model.height}">` +
    defs +
    `<rect x="0" y="0" width="${model.width}" height="${model.height}" fill="${palette.bg}"/>` +
    header +
    edgesSvg +
    nodesSvg +
    `</svg>`
  );
}
