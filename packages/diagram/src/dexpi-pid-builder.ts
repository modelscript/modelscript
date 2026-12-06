// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/diagram — DEXPI / ISA-5.1 Piping & Instrumentation Diagram (P&ID) Builder.
 *
 * Renders standard DEXPI / ISA-5.1 equipment symbols (Reactor, Vessel, DistillationColumn,
 * HeatExchanger, Pump, Valve, InstrumentBubble), orthogonal piping & signal lines,
 * and live thermodynamic stream-table overlays (T, P, molarFlow, vaporFraction).
 */

import { escapeXml } from "./utils/xml.js";

export type DexpiEquipmentKind =
  "Reactor" | "Vessel" | "DistillationColumn" | "HeatExchanger" | "Pump" | "Valve" | "InstrumentBubble" | (string & {});

export interface DexpiEquipmentInput {
  id: string;
  tag?: string | undefined;
  name?: string | undefined;
  kind: DexpiEquipmentKind;
  x?: number | undefined;
  y?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  setpoint?: string | undefined;
  subtitle?: string | undefined;
}

export interface DexpiPipingInput {
  id: string;
  from: string;
  to: string;
  label?: string | undefined;
  lineNumber?: string | undefined;
  kind?: "process" | "instrument" | "utility" | undefined;
  streamId?: string | undefined;
  T?: number | undefined;
  P?: number | undefined;
  molarFlow?: number | undefined;
  vaporFraction?: number | undefined;
  tUnit?: string | undefined;
  pUnit?: string | undefined;
  flowUnit?: string | undefined;
}

export interface DexpiStreamOverlay {
  streamId: string;
  pipingId?: string | undefined;
  label?: string | undefined;
  T?: number | undefined;
  P?: number | undefined;
  molarFlow?: number | undefined;
  vaporFraction?: number | undefined;
  tUnit?: string | undefined;
  pUnit?: string | undefined;
  flowUnit?: string | undefined;
}

export interface DexpiPidModel {
  title?: string | undefined;
  equipment: DexpiEquipmentInput[];
  piping: DexpiPipingInput[];
  streams?: DexpiStreamOverlay[] | undefined;
}

export interface DexpiPidRenderOptions {
  theme?: "dark" | "light" | undefined;
  showStreamTable?: boolean | undefined;
  showInlineOverlays?: boolean | undefined;
}

export interface DexpiPidNode {
  id: string;
  kind: DexpiEquipmentKind;
  tag: string;
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  setpoint?: string | undefined;
  subtitle?: string | undefined;
}

export interface DexpiPidEdge {
  id: string;
  from: string;
  to: string;
  label: string;
  kind: "process" | "instrument" | "utility";
  points: { x: number; y: number }[];
  streamOverlay?: DexpiStreamOverlay | undefined;
}

export interface DexpiPidDiagramResult {
  title: string;
  nodes: DexpiPidNode[];
  edges: DexpiPidEdge[];
  streamTable: DexpiStreamOverlay[];
  svg: string;
  width: number;
  height: number;
}

function defaultEquipmentSize(kind: DexpiEquipmentKind): { width: number; height: number } {
  switch (kind) {
    case "DistillationColumn":
      return { width: 64, height: 150 };
    case "Reactor":
      return { width: 72, height: 112 };
    case "Vessel":
      return { width: 68, height: 96 };
    case "HeatExchanger":
      return { width: 60, height: 60 };
    case "Pump":
      return { width: 52, height: 52 };
    case "Valve":
      return { width: 44, height: 38 };
    case "InstrumentBubble":
      return { width: 48, height: 48 };
    default:
      return { width: 70, height: 70 };
  }
}

function layoutEquipment(equipment: DexpiEquipmentInput[], piping: DexpiPipingInput[]): DexpiPidNode[] {
  if (equipment.length === 0) return [];

  const inDegree = new Map<string, number>();
  const adj = new Map<string, string[]>();
  const equipById = new Map<string, DexpiEquipmentInput>();

  for (const eq of equipment) {
    equipById.set(eq.id, eq);
    inDegree.set(eq.id, 0);
    adj.set(eq.id, []);
  }

  for (const pipe of piping) {
    if (pipe.from === pipe.to) continue;
    if (pipe.kind === "instrument") continue; // Place instrument bubbles relative to attached equipment
    if (adj.has(pipe.from) && inDegree.has(pipe.to)) {
      adj.get(pipe.from)!.push(pipe.to);
      inDegree.set(pipe.to, (inDegree.get(pipe.to) ?? 0) + 1);
    }
  }

  // Kahn's topological layering with cycle fallback
  const rank = new Map<string, number>();
  const queue: string[] = [];
  for (const eq of equipment) {
    if (eq.kind === "InstrumentBubble") continue;
    if ((inDegree.get(eq.id) ?? 0) === 0) {
      queue.push(eq.id);
      rank.set(eq.id, 0);
    }
  }

  const visited = new Set<string>();
  while (queue.length > 0) {
    const cur = queue.shift()!;
    visited.add(cur);
    const curRank = rank.get(cur) ?? 0;
    for (const nxt of adj.get(cur) ?? []) {
      rank.set(nxt, Math.max(rank.get(nxt) ?? 0, curRank + 1));
      const deg = (inDegree.get(nxt) ?? 1) - 1;
      inDegree.set(nxt, deg);
      if (deg <= 0 && !visited.has(nxt)) {
        queue.push(nxt);
      }
    }
  }

  let fallbackRank = 0;
  for (const eq of equipment) {
    if (eq.kind === "InstrumentBubble") continue;
    if (!rank.has(eq.id)) {
      rank.set(eq.id, fallbackRank++);
    }
  }

  // Group process equipment by rank
  const byRank = new Map<number, DexpiEquipmentInput[]>();
  for (const eq of equipment) {
    if (eq.kind === "InstrumentBubble") continue;
    const r = rank.get(eq.id) ?? 0;
    const list = byRank.get(r) ?? [];
    list.push(eq);
    byRank.set(r, list);
  }

  const sortedRanks = Array.from(byRank.keys()).sort((a, b) => a - b);
  const startX = 90;
  const rankStepX = 190;
  const centerY = 210;
  const rowStepY = 145;

  const placed = new Map<string, DexpiPidNode>();

  for (const r of sortedRanks) {
    const group = byRank.get(r)!;
    const colX = startX + r * rankStepX;
    for (let i = 0; i < group.length; i++) {
      const eq = group[i]!;
      const defSize = defaultEquipmentSize(eq.kind);
      const width = eq.width ?? defSize.width;
      const height = eq.height ?? defSize.height;
      const yOffset = (i - (group.length - 1) / 2) * rowStepY;
      const x = eq.x ?? colX - width / 2;
      const y = eq.y ?? centerY + yOffset - height / 2;
      placed.set(eq.id, {
        id: eq.id,
        kind: eq.kind,
        tag: eq.tag ?? eq.id,
        label: eq.name ?? eq.tag ?? eq.id,
        x,
        y,
        width,
        height,
        setpoint: eq.setpoint,
        subtitle: eq.subtitle,
      });
    }
  }

  // Place InstrumentBubbles above their connected process equipment
  let orphanBubbleIdx = 0;
  const bubbleOffsets = new Map<string, number>();
  for (const eq of equipment) {
    if (eq.kind !== "InstrumentBubble") continue;
    const defSize = defaultEquipmentSize(eq.kind);
    const width = eq.width ?? defSize.width;
    const height = eq.height ?? defSize.height;

    let anchor: DexpiPidNode | undefined;
    for (const pipe of piping) {
      if (pipe.from === eq.id && placed.has(pipe.to)) {
        anchor = placed.get(pipe.to);
        break;
      }
      if (pipe.to === eq.id && placed.has(pipe.from)) {
        anchor = placed.get(pipe.from);
        break;
      }
    }

    let x: number;
    let y: number;
    if (eq.x !== undefined && eq.y !== undefined) {
      x = eq.x;
      y = eq.y;
    } else if (anchor) {
      const slot = bubbleOffsets.get(anchor.id) ?? 0;
      bubbleOffsets.set(anchor.id, slot + 1);
      x = eq.x ?? anchor.x + anchor.width / 2 - width / 2 + slot * 62;
      y = eq.y ?? Math.max(70, anchor.y - height - 42);
    } else {
      x = eq.x ?? startX + orphanBubbleIdx * 80;
      y = eq.y ?? 75;
      orphanBubbleIdx++;
    }

    placed.set(eq.id, {
      id: eq.id,
      kind: eq.kind,
      tag: eq.tag ?? eq.id,
      label: eq.name ?? eq.tag ?? eq.id,
      x,
      y,
      width,
      height,
      setpoint: eq.setpoint,
      subtitle: eq.subtitle,
    });
  }

  return equipment.map((eq) => placed.get(eq.id)!);
}

function buildStreamOverlay(
  pipe: DexpiPipingInput,
  explicitMap: Map<string, DexpiStreamOverlay>,
): DexpiStreamOverlay | undefined {
  const fromExplicit = explicitMap.get(pipe.streamId ?? pipe.id);
  const T = pipe.T ?? fromExplicit?.T;
  const P = pipe.P ?? fromExplicit?.P;
  const molarFlow = pipe.molarFlow ?? fromExplicit?.molarFlow;
  const vaporFraction = pipe.vaporFraction ?? fromExplicit?.vaporFraction;

  if (T === undefined && P === undefined && molarFlow === undefined && vaporFraction === undefined) {
    return fromExplicit;
  }

  return {
    streamId: pipe.streamId ?? fromExplicit?.streamId ?? pipe.lineNumber ?? pipe.label ?? pipe.id,
    pipingId: pipe.id,
    label: pipe.label ?? fromExplicit?.label,
    T,
    P,
    molarFlow,
    vaporFraction,
    tUnit: pipe.tUnit ?? fromExplicit?.tUnit ?? "K",
    pUnit: pipe.pUnit ?? fromExplicit?.pUnit ?? "bar",
    flowUnit: pipe.flowUnit ?? fromExplicit?.flowUnit ?? "kmol/h",
  };
}

function computePipingPoints(from: DexpiPidNode, to: DexpiPidNode, isInstrument: boolean): { x: number; y: number }[] {
  const fromCx = from.x + from.width / 2;
  const fromCy = from.y + from.height / 2;
  const toCx = to.x + to.width / 2;
  const toCy = to.y + to.height / 2;

  if (isInstrument) {
    const startY = fromCy > toCy ? from.y : from.y + from.height;
    const endY = toCy > fromCy ? to.y : to.y + to.height;
    if (Math.abs(fromCx - toCx) < 4) {
      return [
        { x: fromCx, y: startY },
        { x: toCx, y: endY },
      ];
    }
    const midY = (startY + endY) / 2;
    return [
      { x: fromCx, y: startY },
      { x: fromCx, y: midY },
      { x: toCx, y: midY },
      { x: toCx, y: endY },
    ];
  }

  if (toCx >= fromCx) {
    const x1 = from.x + from.width;
    const y1 = fromCy;
    const x2 = to.x;
    const y2 = toCy;
    if (Math.abs(y1 - y2) < 4) {
      return [
        { x: x1, y: y1 },
        { x: x2, y: y2 },
      ];
    }
    const midX = (x1 + x2) / 2;
    return [
      { x: x1, y: y1 },
      { x: midX, y: y1 },
      { x: midX, y: y2 },
      { x: x2, y: y2 },
    ];
  }

  // Backward / recycle line routed below
  const x1 = from.x + from.width / 2;
  const y1 = from.y + from.height;
  const x2 = to.x + to.width / 2;
  const y2 = to.y + to.height;
  const routeY = Math.max(y1, y2) + 42;
  return [
    { x: x1, y: y1 },
    { x: x1, y: routeY },
    { x: x2, y: routeY },
    { x: x2, y: y2 },
  ];
}

function renderEquipmentSymbolSvg(node: DexpiPidNode, isDark: boolean): string {
  const { x, y, width: w, height: h, kind, tag, label, setpoint } = node;
  const cx = x + w / 2;
  const cy = y + h / 2;
  const fill = isDark ? "#0f172a" : "#ffffff";
  const stroke = kind === "InstrumentBubble" ? "#f59e0b" : "#38bdf8";
  const accent = isDark ? "#94a3b8" : "#475569";
  const textCol = isDark ? "#f8fafc" : "#0f172a";
  const parts: string[] = [];

  parts.push(`  <g class="dexpi-equipment" data-id="${escapeXml(node.id)}" data-kind="${escapeXml(kind)}">`);

  switch (kind) {
    case "DistillationColumn": {
      const capR = Math.min(w / 2, 16);
      const bodyTop = y + capR;
      const bodyBot = y + h - capR;
      parts.push(
        `    <path d="M ${x} ${bodyTop} A ${w / 2} ${capR} 0 0 1 ${x + w} ${bodyTop} L ${x + w} ${bodyBot} A ${w / 2} ${capR} 0 0 1 ${x} ${bodyBot} Z" fill="${fill}" stroke="${stroke}" stroke-width="2" />`,
      );
      parts.push(
        `    <line x1="${x}" y1="${bodyTop}" x2="${x + w}" y2="${bodyTop}" stroke="${accent}" stroke-width="1" />`,
      );
      parts.push(
        `    <line x1="${x}" y1="${bodyBot}" x2="${x + w}" y2="${bodyBot}" stroke="${accent}" stroke-width="1" />`,
      );
      const trayCount = 5;
      for (let t = 1; t <= trayCount; t++) {
        const ty = bodyTop + ((bodyBot - bodyTop) * t) / (trayCount + 1);
        const inset = t % 2 === 0 ? 10 : 6;
        parts.push(
          `    <line x1="${x + inset}" y1="${ty.toFixed(1)}" x2="${x + w - (t % 2 === 0 ? 6 : 10)}" y2="${ty.toFixed(1)}" stroke="${accent}" stroke-width="1.5" stroke-dasharray="4,2" />`,
        );
      }
      break;
    }
    case "Reactor": {
      const capR = 14;
      const bodyTop = y + capR;
      const bodyBot = y + h - capR;
      parts.push(
        `    <path d="M ${x} ${bodyTop} A ${w / 2} ${capR} 0 0 1 ${x + w} ${bodyTop} L ${x + w} ${bodyBot} A ${w / 2} ${capR} 0 0 1 ${x} ${bodyBot} Z" fill="${fill}" stroke="#10b981" stroke-width="2" />`,
      );
      // Agitator shaft + impeller blades
      parts.push(
        `    <line x1="${cx}" y1="${y - 8}" x2="${cx}" y2="${bodyBot - 12}" stroke="#10b981" stroke-width="1.8" />`,
      );
      parts.push(
        `    <rect x="${cx - 10}" y="${y - 14}" width="20" height="8" rx="2" fill="${fill}" stroke="#10b981" stroke-width="1.5" />`,
      );
      parts.push(
        `    <line x1="${cx - 16}" y1="${bodyBot - 16}" x2="${cx + 16}" y2="${bodyBot - 16}" stroke="#10b981" stroke-width="2" />`,
      );
      parts.push(
        `    <line x1="${cx - 12}" y1="${cy}" x2="${cx + 12}" y2="${cy}" stroke="${accent}" stroke-width="1.5" />`,
      );
      break;
    }
    case "Vessel": {
      const capR = 12;
      const bodyTop = y + capR;
      const bodyBot = y + h - capR;
      parts.push(
        `    <path d="M ${x} ${bodyTop} A ${w / 2} ${capR} 0 0 1 ${x + w} ${bodyTop} L ${x + w} ${bodyBot} A ${w / 2} ${capR} 0 0 1 ${x} ${bodyBot} Z" fill="${fill}" stroke="${stroke}" stroke-width="2" />`,
      );
      parts.push(
        `    <line x1="${x + 6}" y1="${cy + 10}" x2="${x + w - 6}" y2="${cy + 10}" stroke="${accent}" stroke-width="1.2" stroke-dasharray="3,2" />`,
      );
      break;
    }
    case "HeatExchanger": {
      const r = Math.min(w, h) / 2;
      parts.push(`    <circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}" stroke="#f97316" stroke-width="2" />`);
      parts.push(
        `    <polyline points="${x + 6},${cy} ${cx - 8},${cy - 10} ${cx + 8},${cy + 10} ${x + w - 6},${cy}" fill="none" stroke="#f97316" stroke-width="2" />`,
      );
      break;
    }
    case "Pump": {
      const r = Math.min(w, h) / 2 - 2;
      parts.push(
        `    <polygon points="${cx - r * 0.7},${cy + r} ${cx + r * 0.7},${cy + r} ${cx},${cy}" fill="none" stroke="${stroke}" stroke-width="1.5" />`,
      );
      parts.push(`    <circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}" stroke="${stroke}" stroke-width="2" />`);
      parts.push(
        `    <polygon points="${cx - 6},${cy - r} ${cx + r + 4},${cy - r} ${cx + r + 4},${cy - r + 8} ${cx},${cy - r + 8}" fill="${fill}" stroke="${stroke}" stroke-width="1.6" />`,
      );
      parts.push(
        `    <polygon points="${cx - 8},${cy - 7} ${cx + 10},${cy} ${cx - 8},${cy + 7}" fill="none" stroke="${accent}" stroke-width="1.5" />`,
      );
      break;
    }
    case "Valve": {
      const topY = y + 12;
      const botY = y + h;
      const midY = (topY + botY) / 2;
      // Bowtie valve body
      parts.push(
        `    <polygon points="${x},${topY} ${cx},${midY} ${x},${botY}" fill="${fill}" stroke="${stroke}" stroke-width="2" />`,
      );
      parts.push(
        `    <polygon points="${x + w},${topY} ${cx},${midY} ${x + w},${botY}" fill="${fill}" stroke="${stroke}" stroke-width="2" />`,
      );
      // Stem and diaphragm actuator dome
      parts.push(`    <line x1="${cx}" y1="${midY}" x2="${cx}" y2="${y + 4}" stroke="${stroke}" stroke-width="1.8" />`);
      parts.push(
        `    <path d="M ${cx - 11} ${y + 6} A 11 8 0 0 1 ${cx + 11} ${y + 6} Z" fill="${fill}" stroke="${stroke}" stroke-width="1.6" />`,
      );
      break;
    }
    case "InstrumentBubble": {
      const r = Math.min(w, h) / 2;
      parts.push(`    <circle cx="${cx}" cy="${cy}" r="${r}" fill="${fill}" stroke="#f59e0b" stroke-width="2" />`);
      parts.push(
        `    <line x1="${cx - r}" y1="${cy}" x2="${cx + r}" y2="${cy}" stroke="#f59e0b" stroke-width="1.4" />`,
      );
      const dashIdx = tag.indexOf("-");
      const topTag = dashIdx > 0 ? tag.slice(0, dashIdx) : tag.slice(0, 3);
      const botTag = dashIdx > 0 ? tag.slice(dashIdx + 1) : tag.slice(3);
      parts.push(
        `    <text x="${cx}" y="${cy - 4}" fill="${textCol}" font-size="10" font-weight="700" text-anchor="middle">${escapeXml(topTag)}</text>`,
      );
      if (botTag) {
        parts.push(
          `    <text x="${cx}" y="${cy + 12}" fill="#f59e0b" font-size="9" font-weight="600" text-anchor="middle">${escapeXml(botTag)}</text>`,
        );
      }
      if (setpoint) {
        parts.push(
          `    <text x="${cx}" y="${y - 5}" fill="${accent}" font-size="8.5" text-anchor="middle">${escapeXml(setpoint)}</text>`,
        );
      }
      parts.push(`  </g>`);
      return parts.join("\n");
    }
    default: {
      parts.push(
        `    <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="6" ry="6" fill="${fill}" stroke="${stroke}" stroke-width="2" />`,
      );
      break;
    }
  }

  parts.push(
    `    <text x="${cx}" y="${y + h + 15}" fill="${textCol}" font-size="11" font-weight="700" text-anchor="middle">${escapeXml(tag)}</text>`,
  );
  if (label && label !== tag) {
    parts.push(
      `    <text x="${cx}" y="${y + h + 27}" fill="${accent}" font-size="9" text-anchor="middle">${escapeXml(label)}</text>`,
    );
  }
  parts.push(`  </g>`);
  return parts.join("\n");
}

function formatOverlayCallout(o: DexpiStreamOverlay): string[] {
  const lines: string[] = [o.streamId];
  if (o.T !== undefined) lines.push(`T: ${o.T.toFixed(1)} ${o.tUnit ?? "K"}`);
  if (o.P !== undefined) lines.push(`P: ${o.P.toFixed(2)} ${o.pUnit ?? "bar"}`);
  if (o.molarFlow !== undefined) lines.push(`F: ${o.molarFlow.toFixed(1)} ${o.flowUnit ?? "kmol/h"}`);
  if (o.vaporFraction !== undefined) lines.push(`VF: ${o.vaporFraction.toFixed(2)}`);
  return lines;
}

/**
 * Builds a DEXPI / ISA-5.1 P&ID structured graph and standalone SVG with live stream-table overlays.
 */
export function buildDexpiPidDiagram(model: DexpiPidModel, options?: DexpiPidRenderOptions): DexpiPidDiagramResult {
  const title = model.title ?? "DEXPI / ISA-5.1 Piping & Instrumentation Diagram";
  const isDark = (options?.theme ?? "dark") === "dark";
  const showInlineOverlays = options?.showInlineOverlays !== false;

  const nodes = layoutEquipment(model.equipment, model.piping);
  const nodeMap = new Map<string, DexpiPidNode>();
  for (const n of nodes) nodeMap.set(n.id, n);

  const explicitStreamMap = new Map<string, DexpiStreamOverlay>();
  for (const s of model.streams ?? []) {
    explicitStreamMap.set(s.streamId, s);
    if (s.pipingId) explicitStreamMap.set(s.pipingId, s);
  }

  const edges: DexpiPidEdge[] = [];
  const streamTable: DexpiStreamOverlay[] = [];
  const seenStreams = new Set<string>();

  for (const pipe of model.piping) {
    const fromNode = nodeMap.get(pipe.from);
    const toNode = nodeMap.get(pipe.to);
    if (!fromNode || !toNode) continue;

    const kind =
      pipe.kind ??
      (fromNode.kind === "InstrumentBubble" || toNode.kind === "InstrumentBubble" ? "instrument" : "process");
    const points = computePipingPoints(fromNode, toNode, kind === "instrument");
    const streamOverlay = buildStreamOverlay(pipe, explicitStreamMap);

    if (streamOverlay && !seenStreams.has(streamOverlay.streamId)) {
      seenStreams.add(streamOverlay.streamId);
      streamTable.push(streamOverlay);
    }

    edges.push({
      id: pipe.id,
      from: pipe.from,
      to: pipe.to,
      label: pipe.lineNumber ?? pipe.label ?? pipe.id,
      kind,
      points,
      streamOverlay,
    });
  }

  // Include any explicit streams not directly tied to a piping segment
  for (const s of model.streams ?? []) {
    if (!seenStreams.has(s.streamId)) {
      seenStreams.add(s.streamId);
      streamTable.push(s);
    }
  }

  const showStreamTable = options?.showStreamTable ?? streamTable.length > 0;

  let maxX = 680;
  let maxY = 360;
  for (const n of nodes) {
    maxX = Math.max(maxX, n.x + n.width + 90);
    maxY = Math.max(maxY, n.y + n.height + 90);
  }
  for (const e of edges) {
    for (const pt of e.points) {
      maxX = Math.max(maxX, pt.x + 80);
      maxY = Math.max(maxY, pt.y + 80);
    }
  }

  const tableHeight = showStreamTable && streamTable.length > 0 ? 44 + streamTable.length * 22 + 24 : 0;
  const width = Math.max(760, Math.ceil(maxX));
  const height = Math.max(380, Math.ceil(maxY + tableHeight));

  const bg = isDark ? "#0b0f19" : "#f8fafc";
  const textColor = isDark ? "#f8fafc" : "#0f172a";
  const subTextColor = isDark ? "#94a3b8" : "#64748b";
  const cardBg = isDark ? "#111827" : "#ffffff";
  const cardBorder = isDark ? "#334155" : "#cbd5e1";

  const lines: string[] = [];
  lines.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" style="background:${bg};font-family:Inter,system-ui,sans-serif;">`,
  );
  lines.push(`  <defs>`);
  lines.push(
    `    <marker id="dexpi-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">`,
  );
  lines.push(`      <path d="M 0 1 L 10 5 L 0 9 z" fill="#38bdf8" />`);
  lines.push(`    </marker>`);
  lines.push(
    `    <marker id="dexpi-signal-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">`,
  );
  lines.push(`      <path d="M 0 1 L 10 5 L 0 9 z" fill="#f59e0b" />`);
  lines.push(`    </marker>`);
  lines.push(`  </defs>`);

  lines.push(`  <text x="36" y="34" fill="${textColor}" font-size="16" font-weight="700">${escapeXml(title)}</text>`);
  lines.push(
    `  <text x="36" y="50" fill="${subTextColor}" font-size="10">ISA-5.1 / DEXPI P&amp;ID Equipment, Piping &amp; Live Stream Overlays</text>`,
  );

  // Piping layer
  lines.push(`  <g id="dexpi-piping-layer">`);
  for (const edge of edges) {
    const d = edge.points.map((pt, idx) => `${idx === 0 ? "M" : "L"} ${pt.x.toFixed(1)} ${pt.y.toFixed(1)}`).join(" ");
    const isInst = edge.kind === "instrument";
    const stroke = isInst ? "#f59e0b" : edge.kind === "utility" ? "#a855f7" : "#38bdf8";
    const strokeWidth = isInst ? "1.5" : "2.4";
    const dash = isInst ? ` stroke-dasharray="5,4"` : "";
    const marker = isInst ? "url(#dexpi-signal-arrow)" : "url(#dexpi-arrow)";

    lines.push(
      `    <path d="${d}" fill="none" stroke="${stroke}" stroke-width="${strokeWidth}"${dash} marker-end="${marker}" data-pipe="${escapeXml(edge.id)}" />`,
    );

    const midPt = edge.points[Math.floor(edge.points.length / 2)] ?? edge.points[0]!;
    if (edge.label) {
      lines.push(
        `    <text x="${midPt.x.toFixed(1)}" y="${(midPt.y - 8).toFixed(1)}" fill="${subTextColor}" font-size="9" font-weight="600" text-anchor="middle">${escapeXml(edge.label)}</text>`,
      );
    }

    if (showInlineOverlays && edge.streamOverlay && !isInst) {
      const callout = formatOverlayCallout(edge.streamOverlay);
      const boxW = 94;
      const boxH = 8 + callout.length * 11;
      const bx = midPt.x - boxW / 2;
      const by = midPt.y + 8;
      lines.push(
        `    <g class="dexpi-stream-overlay" data-stream-overlay="${escapeXml(edge.streamOverlay.streamId)}">`,
      );
      lines.push(
        `      <rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${boxW}" height="${boxH}" rx="4" ry="4" fill="${cardBg}" fill-opacity="0.92" stroke="${cardBorder}" stroke-width="1" />`,
      );
      callout.forEach((line, idx) => {
        lines.push(
          `      <text x="${(bx + 6).toFixed(1)}" y="${(by + 12 + idx * 11).toFixed(1)}" fill="${idx === 0 ? "#38bdf8" : textColor}" font-size="8.5" font-weight="${idx === 0 ? "700" : "500"}">${escapeXml(line)}</text>`,
        );
      });
      lines.push(`    </g>`);
    }
  }
  lines.push(`  </g>`);

  // Equipment layer
  lines.push(`  <g id="dexpi-equipment-layer">`);
  for (const node of nodes) {
    lines.push(renderEquipmentSymbolSvg(node, isDark));
  }
  lines.push(`  </g>`);

  // Stream table overlay at bottom
  if (showStreamTable && streamTable.length > 0) {
    const tableX = 36;
    const tableW = width - 72;
    const tableY = height - tableHeight + 10;
    lines.push(`  <g id="dexpi-stream-table" transform="translate(${tableX}, ${tableY})">`);
    lines.push(
      `    <rect x="0" y="0" width="${tableW}" height="${tableHeight - 20}" rx="6" ry="6" fill="${cardBg}" stroke="${cardBorder}" stroke-width="1.2" />`,
    );
    lines.push(`    <text x="12" y="18" fill="${textColor}" font-size="11" font-weight="700">Live Stream Table</text>`);
    const cols = [12, 130, 260, 390, 540];
    const headers = ["Stream", "T (K)", "P (bar)", "molarFlow (kmol/h)", "vaporFraction"];
    headers.forEach((hText, i) => {
      lines.push(
        `    <text x="${cols[i]}" y="34" fill="${subTextColor}" font-size="9.5" font-weight="700">${escapeXml(hText)}</text>`,
      );
    });
    lines.push(`    <line x1="8" y1="39" x2="${tableW - 8}" y2="39" stroke="${cardBorder}" stroke-width="1" />`);
    streamTable.forEach((s, idx) => {
      const ry = 54 + idx * 20;
      const vals = [
        s.streamId,
        s.T !== undefined ? `${s.T.toFixed(1)}` : "—",
        s.P !== undefined ? `${s.P.toFixed(2)}` : "—",
        s.molarFlow !== undefined ? `${s.molarFlow.toFixed(2)}` : "—",
        s.vaporFraction !== undefined ? `${s.vaporFraction.toFixed(3)}` : "—",
      ];
      vals.forEach((v, cIdx) => {
        lines.push(
          `    <text x="${cols[cIdx]}" y="${ry}" fill="${cIdx === 0 ? "#38bdf8" : textColor}" font-size="9.5" font-weight="${cIdx === 0 ? "600" : "400"}">${escapeXml(v)}</text>`,
        );
      });
    });
    lines.push(`  </g>`);
  }

  lines.push(`</svg>`);
  const svg = `${lines.join("\n")}\n`;

  return {
    title,
    nodes,
    edges,
    streamTable,
    svg,
    width,
    height,
  };
}
