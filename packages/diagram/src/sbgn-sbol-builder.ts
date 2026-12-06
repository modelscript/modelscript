// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/diagram — SBOL Visual & SBGN Process Description Diagram Builder.
 *
 * 1. `buildSbolVisualDiagram(construct)`: Renders SBOL Visual 5'->3' genetic circuit schematics
 *    with standard glyphs (promoter, rbs, cds, terminator, operator, scar) on a DNA backbone
 *    and regulatory repression/activation arcs.
 * 2. `buildSbgnProcessDiagram(network)`: Renders SBGN Process Description glyphs
 *    (macromolecule, simple chemical, process square) and consumption, production,
 *    catalysis, and inhibition arcs.
 */

import { escapeXml } from "./utils/xml.js";

// ============================================================================
// Part 1: SBOL Visual 5' -> 3' Genetic Circuit Schematic
// ============================================================================

export type SbolGlyphRole = "promoter" | "rbs" | "cds" | "terminator" | "operator" | "scar";

export interface SbolVisualPartInput {
  id: string;
  label?: string | undefined;
  name?: string | undefined;
  role: SbolGlyphRole | (string & {});
  orientation?: "inline" | "reverseComplement" | undefined;
  color?: string | undefined;
}

export interface SbolRegulationInput {
  id?: string | undefined;
  from: string;
  to: string;
  type: "repression" | "activation" | "inhibition" | "stimulation";
  label?: string | undefined;
}

export interface SbolConstructInput {
  id?: string | undefined;
  name?: string | undefined;
  title?: string | undefined;
  parts: SbolVisualPartInput[];
  regulations?: SbolRegulationInput[] | undefined;
}

export interface SbolVisualOptions {
  theme?: "dark" | "light" | undefined;
}

export interface SbolVisualNode {
  id: string;
  role: SbolGlyphRole;
  label: string;
  orientation: "inline" | "reverseComplement";
  orderIndex: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SbolVisualEdge {
  id: string;
  from: string;
  to: string;
  type: "repression" | "activation";
  label?: string | undefined;
  pathD: string;
}

export interface SbolVisualDiagramResult {
  title: string;
  nodes: SbolVisualNode[];
  edges: SbolVisualEdge[];
  svg: string;
  width: number;
  height: number;
}

function normalizeSbolRole(raw: string): SbolGlyphRole {
  const lower = raw.trim().toLowerCase();
  if (lower === "promoter" || lower === "so:0000167") return "promoter";
  if (lower === "rbs" || lower === "so:0000139" || lower.includes("ribosome")) return "rbs";
  if (lower === "cds" || lower === "so:0000316" || lower.includes("coding")) return "cds";
  if (lower === "terminator" || lower === "so:0000141") return "terminator";
  if (lower === "operator" || lower === "so:0000057") return "operator";
  if (lower === "scar" || lower === "so:0001953" || lower === "so:0000804") return "scar";
  return "cds";
}

function sbolPartSize(role: SbolGlyphRole): { width: number; height: number } {
  switch (role) {
    case "promoter":
      return { width: 48, height: 42 };
    case "rbs":
      return { width: 34, height: 24 };
    case "cds":
      return { width: 88, height: 34 };
    case "terminator":
      return { width: 38, height: 36 };
    case "operator":
      return { width: 30, height: 26 };
    case "scar":
      return { width: 22, height: 22 };
  }
}

function defaultSbolColor(role: SbolGlyphRole): string {
  switch (role) {
    case "promoter":
      return "#38bdf8";
    case "rbs":
      return "#a855f7";
    case "cds":
      return "#10b981";
    case "terminator":
      return "#ef4444";
    case "operator":
      return "#f59e0b";
    case "scar":
      return "#94a3b8";
  }
}

function renderSbolGlyphSvg(node: SbolVisualNode, backboneY: number, color: string, isDark: boolean): string {
  const { x, width: w, height: h, role, orientation, label } = node;
  const cx = x + w / 2;
  const fill = isDark ? "#0f172a" : "#ffffff";
  const textCol = isDark ? "#f8fafc" : "#0f172a";
  const subCol = isDark ? "#94a3b8" : "#64748b";
  const reverse = orientation === "reverseComplement";

  const lines: string[] = [];
  lines.push(`  <g class="sbol-glyph" data-id="${escapeXml(node.id)}" data-role="${escapeXml(role)}">`);

  switch (role) {
    case "promoter": {
      const topY = backboneY - 30;
      const dir = reverse ? -1 : 1;
      const endX = cx + dir * 20;
      lines.push(
        `    <path d="M ${cx} ${backboneY} L ${cx} ${topY} L ${endX} ${topY}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />`,
      );
      lines.push(
        `    <polyline points="${endX - dir * 7},${topY - 6} ${endX},${topY} ${endX - dir * 7},${topY + 6}" fill="none" stroke="${color}" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" />`,
      );
      break;
    }
    case "rbs": {
      const r = 13;
      lines.push(
        `    <path d="M ${cx - r} ${backboneY} A ${r} ${r} 0 0 1 ${cx + r} ${backboneY} Z" fill="${color}" fill-opacity="0.28" stroke="${color}" stroke-width="2.2" />`,
      );
      break;
    }
    case "cds": {
      const halfH = h / 2;
      const tip = 14;
      const left = x + 4;
      const right = x + w - 4;
      const poly = reverse
        ? `${right},${backboneY - halfH} ${left + tip},${backboneY - halfH} ${left},${backboneY} ${left + tip},${backboneY + halfH} ${right},${backboneY + halfH}`
        : `${left},${backboneY - halfH} ${right - tip},${backboneY - halfH} ${right},${backboneY} ${right - tip},${backboneY + halfH} ${left},${backboneY + halfH}`;
      lines.push(
        `    <polygon points="${poly}" fill="${color}" fill-opacity="0.22" stroke="${color}" stroke-width="2.2" stroke-linejoin="round" />`,
      );
      lines.push(
        `    <text x="${cx}" y="${backboneY + 4}" fill="${textCol}" font-size="10.5" font-weight="700" text-anchor="middle">${escapeXml(label)}</text>`,
      );
      break;
    }
    case "terminator": {
      const topY = backboneY - 26;
      lines.push(
        `    <line x1="${cx}" y1="${backboneY}" x2="${cx}" y2="${topY}" stroke="${color}" stroke-width="2.6" />`,
      );
      lines.push(
        `    <line x1="${cx - 14}" y1="${topY}" x2="${cx + 14}" y2="${topY}" stroke="${color}" stroke-width="3" stroke-linecap="round" />`,
      );
      break;
    }
    case "operator": {
      const bw = 24;
      const bh = 20;
      lines.push(
        `    <rect x="${cx - bw / 2}" y="${backboneY - bh / 2}" width="${bw}" height="${bh}" rx="2" ry="2" fill="${fill}" stroke="${color}" stroke-width="2.2" />`,
      );
      break;
    }
    case "scar": {
      lines.push(`    <circle cx="${cx}" cy="${backboneY}" r="7" fill="${fill}" stroke="${color}" stroke-width="2" />`);
      lines.push(
        `    <line x1="${cx - 4}" y1="${backboneY - 4}" x2="${cx + 4}" y2="${backboneY + 4}" stroke="${color}" stroke-width="1.6" />`,
      );
      lines.push(
        `    <line x1="${cx + 4}" y1="${backboneY - 4}" x2="${cx - 4}" y2="${backboneY + 4}" stroke="${color}" stroke-width="1.6" />`,
      );
      break;
    }
  }

  // Label below DNA backbone (except CDS which already displays inside its block arrow)
  if (role !== "cds") {
    lines.push(
      `    <text x="${cx}" y="${backboneY + 26}" fill="${textCol}" font-size="10" font-weight="600" text-anchor="middle">${escapeXml(label)}</text>`,
    );
  } else {
    lines.push(
      `    <text x="${cx}" y="${backboneY + 30}" fill="${subCol}" font-size="8.5" text-anchor="middle">CDS</text>`,
    );
  }
  lines.push(`  </g>`);
  return lines.join("\n");
}

/**
 * Renders an SBOL Visual 5'->3' genetic circuit schematic on a DNA backbone with regulatory arcs.
 */
export function buildSbolVisualDiagram(
  construct: SbolConstructInput,
  options?: SbolVisualOptions,
): SbolVisualDiagramResult {
  const title = construct.title ?? construct.name ?? construct.id ?? "SBOL Visual Genetic Construct";
  const isDark = (options?.theme ?? "dark") === "dark";

  const regs = construct.regulations ?? [];
  const arcBaseClearance = regs.length > 0 ? 78 + Math.min(regs.length, 4) * 26 : 45;
  const backboneY = 76 + arcBaseClearance;
  const partGap = 24;

  let curX = 76;
  const nodes: SbolVisualNode[] = [];
  const nodeMap = new Map<string, SbolVisualNode>();
  const colorMap = new Map<string, string>();

  construct.parts.forEach((part, idx) => {
    const role = normalizeSbolRole(part.role);
    const { width, height } = sbolPartSize(role);
    const orientation = part.orientation ?? "inline";
    const node: SbolVisualNode = {
      id: part.id,
      role,
      label: part.label ?? part.name ?? part.id,
      orientation,
      orderIndex: idx,
      x: curX,
      y: backboneY - height / 2,
      width,
      height,
    };
    nodes.push(node);
    nodeMap.set(node.id, node);
    colorMap.set(node.id, part.color ?? defaultSbolColor(role));
    curX += width + partGap;
  });

  const backboneStartX = 48;
  const backboneEndX = Math.max(curX + 20, 420);
  const width = Math.max(520, backboneEndX + 52);
  const height = backboneY + 86;

  const edges: SbolVisualEdge[] = [];
  regs.forEach((reg, idx) => {
    const src = nodeMap.get(reg.from);
    const tgt = nodeMap.get(reg.to);
    if (!src || !tgt) return;

    const x1 = src.x + src.width / 2;
    const x2 = tgt.x + tgt.width / 2;
    const yStart = backboneY - 24;
    const yEnd = backboneY - 34;
    const arcHeight = 44 + (idx % 4) * 26;
    const ctrlY = yStart - arcHeight;
    const pathD = `M ${x1.toFixed(1)} ${yStart.toFixed(1)} C ${x1.toFixed(1)} ${ctrlY.toFixed(1)}, ${x2.toFixed(1)} ${ctrlY.toFixed(1)}, ${x2.toFixed(1)} ${yEnd.toFixed(1)}`;
    const normType = reg.type === "inhibition" || reg.type === "repression" ? "repression" : "activation";

    edges.push({
      id: reg.id ?? `reg_${idx}_${reg.from}_to_${reg.to}`,
      from: reg.from,
      to: reg.to,
      type: normType,
      label: reg.label,
      pathD,
    });
  });

  const bg = isDark ? "#0b0f19" : "#f8fafc";
  const textColor = isDark ? "#f8fafc" : "#0f172a";
  const subTextColor = isDark ? "#94a3b8" : "#64748b";
  const backboneColor = isDark ? "#64748b" : "#475569";

  const lines: string[] = [];
  lines.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" style="background:${bg};font-family:Inter,system-ui,sans-serif;">`,
  );
  lines.push(`  <defs>`);
  lines.push(
    `    <marker id="sbol-activation" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">`,
  );
  lines.push(`      <path d="M 0 1 L 10 5 L 0 9 z" fill="#10b981" />`);
  lines.push(`    </marker>`);
  lines.push(
    `    <marker id="sbol-repression" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">`,
  );
  lines.push(`      <line x1="5" y1="1" x2="5" y2="9" stroke="#ef4444" stroke-width="2.4" />`);
  lines.push(`    </marker>`);
  lines.push(`  </defs>`);

  lines.push(`  <text x="32" y="34" fill="${textColor}" font-size="16" font-weight="700">${escapeXml(title)}</text>`);
  lines.push(
    `  <text x="32" y="50" fill="${subTextColor}" font-size="10">SBOL Visual 5&apos; → 3&apos; Genetic Construct &amp; Regulatory Interactions</text>`,
  );

  // 5' -> 3' DNA Backbone
  lines.push(`  <g id="sbol-backbone">`);
  lines.push(
    `    <line x1="${backboneStartX}" y1="${backboneY}" x2="${backboneEndX}" y2="${backboneY}" stroke="${backboneColor}" stroke-width="3" stroke-linecap="round" />`,
  );
  lines.push(
    `    <text x="${backboneStartX - 18}" y="${backboneY + 4}" fill="${subTextColor}" font-size="11" font-weight="700">5&apos;</text>`,
  );
  lines.push(
    `    <text x="${backboneEndX + 12}" y="${backboneY + 4}" fill="${subTextColor}" font-size="11" font-weight="700">3&apos;</text>`,
  );
  lines.push(`  </g>`);

  // Regulatory arcs
  lines.push(`  <g id="sbol-regulations">`);
  for (const edge of edges) {
    const isRep = edge.type === "repression";
    const stroke = isRep ? "#ef4444" : "#10b981";
    const marker = isRep ? "url(#sbol-repression)" : "url(#sbol-activation)";
    lines.push(
      `    <path d="${edge.pathD}" fill="none" stroke="${stroke}" stroke-width="2" stroke-dasharray="${isRep ? "5,3" : "none"}" marker-end="${marker}" data-reg-type="${edge.type}" />`,
    );
    if (edge.label) {
      const src = nodeMap.get(edge.from)!;
      const tgt = nodeMap.get(edge.to)!;
      const lx = (src.x + src.width / 2 + tgt.x + tgt.width / 2) / 2;
      const ly = backboneY - 62;
      lines.push(
        `    <text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" fill="${stroke}" font-size="9" font-weight="600" text-anchor="middle">${escapeXml(edge.label)}</text>`,
      );
    }
  }
  lines.push(`  </g>`);

  // Glyphs
  lines.push(`  <g id="sbol-parts">`);
  for (const node of nodes) {
    lines.push(renderSbolGlyphSvg(node, backboneY, colorMap.get(node.id) ?? "#38bdf8", isDark));
  }
  lines.push(`  </g>`);

  lines.push(`</svg>`);
  return {
    title,
    nodes,
    edges,
    svg: `${lines.join("\n")}\n`,
    width,
    height,
  };
}

// ============================================================================
// Part 2: SBGN Process Description Diagram
// ============================================================================

export type SbgnNodeKind =
  "macromolecule" | "simple_chemical" | "process" | "nucleic_acid_feature" | "complex" | "source_sink";

export type SbgnArcKind = "consumption" | "production" | "catalysis" | "inhibition" | "stimulation";

export interface SbgnSpeciesInput {
  id: string;
  label?: string | undefined;
  name?: string | undefined;
  kind: Exclude<SbgnNodeKind, "process">;
  compartment?: string | undefined;
  stateVariable?: string | undefined;
  x?: number | undefined;
  y?: number | undefined;
}

export interface SbgnParticipantRef {
  species: string;
  stoichiometry?: number | undefined;
}

export interface SbgnModifierInput {
  species: string;
  kind: "catalysis" | "inhibition" | "stimulation";
}

export interface SbgnProcessInput {
  id: string;
  label?: string | undefined;
  name?: string | undefined;
  reversible?: boolean | undefined;
  reactants: (string | SbgnParticipantRef)[];
  products: (string | SbgnParticipantRef)[];
  modifiers?: SbgnModifierInput[] | undefined;
  x?: number | undefined;
  y?: number | undefined;
}

export interface SbgnNetworkInput {
  id?: string | undefined;
  name?: string | undefined;
  title?: string | undefined;
  species: SbgnSpeciesInput[];
  processes: SbgnProcessInput[];
}

export interface SbgnProcessOptions {
  theme?: "dark" | "light" | undefined;
}

export interface SbgnProcessNode {
  id: string;
  kind: SbgnNodeKind;
  label: string;
  compartment?: string | undefined;
  stateVariable?: string | undefined;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface SbgnProcessEdge {
  id: string;
  from: string;
  to: string;
  kind: SbgnArcKind;
  label?: string | undefined;
}

export interface SbgnProcessDiagramResult {
  title: string;
  nodes: SbgnProcessNode[];
  edges: SbgnProcessEdge[];
  svg: string;
  width: number;
  height: number;
}

function normalizeParticipantRef(ref: string | SbgnParticipantRef): SbgnParticipantRef {
  return typeof ref === "string" ? { species: ref, stoichiometry: 1 } : ref;
}

function sbgnSpeciesSize(kind: Exclude<SbgnNodeKind, "process">, label: string): { width: number; height: number } {
  if (kind === "simple_chemical") {
    const d = Math.max(48, Math.min(76, label.length * 6 + 24));
    return { width: d, height: d };
  }
  if (kind === "source_sink") {
    return { width: 32, height: 32 };
  }
  return {
    width: Math.max(116, Math.min(200, label.length * 7 + 30)),
    height: 44,
  };
}

function rectAnchor(from: SbgnProcessNode, to: SbgnProcessNode): { x1: number; y1: number; x2: number; y2: number } {
  const c1x = from.x + from.width / 2;
  const c1y = from.y + from.height / 2;
  const c2x = to.x + to.width / 2;
  const c2y = to.y + to.height / 2;
  const dx = c2x - c1x;
  const dy = c2y - c1y;

  if (Math.abs(dx) >= Math.abs(dy)) {
    return dx >= 0
      ? { x1: from.x + from.width, y1: c1y, x2: to.x, y2: c2y }
      : { x1: from.x, y1: c1y, x2: to.x + to.width, y2: c2y };
  }
  return dy >= 0
    ? { x1: c1x, y1: from.y + from.height, x2: c2x, y2: to.y }
    : { x1: c1x, y1: from.y, x2: to.x + to.width / 2, y2: to.y + to.height };
}

/**
 * Renders an SBGN Process Description diagram with macromolecule, simple_chemical,
 * process square glyphs, and catalysis/inhibition/consumption/production arcs.
 */
export function buildSbgnProcessDiagram(
  network: SbgnNetworkInput,
  options?: SbgnProcessOptions,
): SbgnProcessDiagramResult {
  const title = network.title ?? network.name ?? network.id ?? "SBGN Process Description";
  const isDark = (options?.theme ?? "dark") === "dark";

  const nodes: SbgnProcessNode[] = [];
  const edges: SbgnProcessEdge[] = [];
  const nodeMap = new Map<string, SbgnProcessNode>();

  const speciesMap = new Map<string, SbgnSpeciesInput>();
  for (const sp of network.species) {
    speciesMap.set(sp.id, sp);
  }

  // Classify modifiers vs reaction backbone participants
  const modifierOnlyIds = new Set<string>();
  const participantIds = new Set<string>();
  for (const proc of network.processes) {
    for (const r of proc.reactants) participantIds.add(normalizeParticipantRef(r).species);
    for (const p of proc.products) participantIds.add(normalizeParticipantRef(p).species);
  }
  for (const proc of network.processes) {
    for (const m of proc.modifiers ?? []) {
      if (!participantIds.has(m.species)) {
        modifierOnlyIds.add(m.species);
      }
    }
  }

  // Assign topological ranks across alternating species -> process -> species graph
  const graphAdj = new Map<string, string[]>();
  const graphInDeg = new Map<string, number>();

  for (const sp of network.species) {
    if (modifierOnlyIds.has(sp.id)) continue;
    graphAdj.set(`sp:${sp.id}`, []);
    graphInDeg.set(`sp:${sp.id}`, 0);
  }
  for (const proc of network.processes) {
    graphAdj.set(`pr:${proc.id}`, []);
    graphInDeg.set(`pr:${proc.id}`, 0);
  }

  for (const proc of network.processes) {
    const pKey = `pr:${proc.id}`;
    for (const r of proc.reactants) {
      const rKey = `sp:${normalizeParticipantRef(r).species}`;
      if (graphAdj.has(rKey)) {
        graphAdj.get(rKey)!.push(pKey);
        graphInDeg.set(pKey, (graphInDeg.get(pKey) ?? 0) + 1);
      }
    }
    for (const p of proc.products) {
      const prodKey = `sp:${normalizeParticipantRef(p).species}`;
      if (graphInDeg.has(prodKey)) {
        graphAdj.get(pKey)!.push(prodKey);
        graphInDeg.set(prodKey, (graphInDeg.get(prodKey) ?? 0) + 1);
      }
    }
  }

  const rankMap = new Map<string, number>();
  const q: string[] = [];
  for (const [key, deg] of graphInDeg.entries()) {
    if (deg === 0) {
      q.push(key);
      rankMap.set(key, 0);
    }
  }

  const seen = new Set<string>();
  while (q.length > 0) {
    const cur = q.shift()!;
    seen.add(cur);
    const curR = rankMap.get(cur) ?? 0;
    for (const nxt of graphAdj.get(cur) ?? []) {
      rankMap.set(nxt, Math.max(rankMap.get(nxt) ?? 0, curR + 1));
      const nextDeg = (graphInDeg.get(nxt) ?? 1) - 1;
      graphInDeg.set(nxt, nextDeg);
      if (nextDeg <= 0 && !seen.has(nxt)) q.push(nxt);
    }
  }

  for (const key of graphInDeg.keys()) {
    if (!rankMap.has(key)) rankMap.set(key, 0);
  }

  const rankColumns = new Map<number, string[]>();
  for (const [key, r] of rankMap.entries()) {
    const list = rankColumns.get(r) ?? [];
    list.push(key);
    rankColumns.set(r, list);
  }

  const hasModifiers = modifierOnlyIds.size > 0;
  const startX = 64;
  const colStepX = 140;
  const backboneCenterY = hasModifiers ? 240 : 185;
  const rowStepY = 86;

  const sortedCols = Array.from(rankColumns.keys()).sort((a, b) => a - b);
  for (const colIdx of sortedCols) {
    const items = rankColumns.get(colIdx)!;
    const colCenterX = startX + colIdx * colStepX + 60;

    items.forEach((key, rowIdx) => {
      const yOffset = (rowIdx - (items.length - 1) / 2) * rowStepY;
      if (key.startsWith("sp:")) {
        const spId = key.slice(3);
        const sp = speciesMap.get(spId)!;
        const label = sp.label ?? sp.name ?? sp.id;
        const { width, height } = sbgnSpeciesSize(sp.kind, label);
        const node: SbgnProcessNode = {
          id: sp.id,
          kind: sp.kind,
          label,
          compartment: sp.compartment,
          stateVariable: sp.stateVariable,
          x: sp.x ?? colCenterX - width / 2,
          y: sp.y ?? backboneCenterY + yOffset - height / 2,
          width,
          height,
        };
        nodes.push(node);
        nodeMap.set(node.id, node);
      } else {
        const procId = key.slice(3);
        const proc = network.processes.find((p) => p.id === procId)!;
        const label = proc.label ?? proc.name ?? proc.id;
        const size = 24;
        const node: SbgnProcessNode = {
          id: proc.id,
          kind: "process",
          label,
          x: proc.x ?? colCenterX - size / 2,
          y: proc.y ?? backboneCenterY + yOffset - size / 2,
          width: size,
          height: size,
        };
        nodes.push(node);
        nodeMap.set(node.id, node);
      }
    });
  }

  // Place modifier-only species directly above their regulated process square
  const modSlots = new Map<string, number>();
  for (const sp of network.species) {
    if (!modifierOnlyIds.has(sp.id)) continue;
    const label = sp.label ?? sp.name ?? sp.id;
    const { width, height } = sbgnSpeciesSize(sp.kind, label);

    let anchorProc: SbgnProcessNode | undefined;
    for (const proc of network.processes) {
      if (proc.modifiers?.some((m) => m.species === sp.id)) {
        anchorProc = nodeMap.get(proc.id);
        break;
      }
    }

    const slot = anchorProc ? (modSlots.get(anchorProc.id) ?? 0) : 0;
    if (anchorProc) modSlots.set(anchorProc.id, slot + 1);

    const x = sp.x ?? (anchorProc ? anchorProc.x + anchorProc.width / 2 - width / 2 + slot * 140 : startX);
    const y = sp.y ?? (anchorProc ? Math.max(78, anchorProc.y - height - 64) : 82);
    const node: SbgnProcessNode = {
      id: sp.id,
      kind: sp.kind,
      label,
      compartment: sp.compartment,
      stateVariable: sp.stateVariable,
      x,
      y,
      width,
      height,
    };
    nodes.push(node);
    nodeMap.set(node.id, node);
  }

  // Build edges
  for (const proc of network.processes) {
    for (const rRaw of proc.reactants) {
      const r = normalizeParticipantRef(rRaw);
      if (nodeMap.has(r.species)) {
        edges.push({
          id: `sbgn_cons_${r.species}_${proc.id}`,
          from: r.species,
          to: proc.id,
          kind: "consumption",
          label: r.stoichiometry && r.stoichiometry !== 1 ? `${r.stoichiometry}` : undefined,
        });
      }
    }
    for (const pRaw of proc.products) {
      const p = normalizeParticipantRef(pRaw);
      if (nodeMap.has(p.species)) {
        edges.push({
          id: `sbgn_prod_${proc.id}_${p.species}`,
          from: proc.id,
          to: p.species,
          kind: "production",
          label: p.stoichiometry && p.stoichiometry !== 1 ? `${p.stoichiometry}` : undefined,
        });
      }
    }
    for (const mod of proc.modifiers ?? []) {
      if (nodeMap.has(mod.species)) {
        edges.push({
          id: `sbgn_mod_${mod.species}_${proc.id}`,
          from: mod.species,
          to: proc.id,
          kind: mod.kind,
        });
      }
    }
  }

  let maxX = 640;
  let maxY = 340;
  for (const n of nodes) {
    maxX = Math.max(maxX, n.x + n.width + 64);
    maxY = Math.max(maxY, n.y + n.height + 72);
  }
  const width = Math.ceil(maxX);
  const height = Math.ceil(maxY);

  const bg = isDark ? "#0b0f19" : "#f8fafc";
  const textColor = isDark ? "#f8fafc" : "#0f172a";
  const subTextColor = isDark ? "#94a3b8" : "#64748b";
  const nodeFill = isDark ? "#0f172a" : "#ffffff";

  const lines: string[] = [];
  lines.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" style="background:${bg};font-family:Inter,system-ui,sans-serif;">`,
  );
  lines.push(`  <defs>`);
  lines.push(
    `    <marker id="sbgn-pd-arrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">`,
  );
  lines.push(`      <path d="M 0 1 L 10 5 L 0 9 z" fill="#10b981" />`);
  lines.push(`    </marker>`);
  lines.push(
    `    <marker id="sbgn-pd-catalysis" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">`,
  );
  lines.push(`      <circle cx="5" cy="5" r="3.5" fill="${bg}" stroke="#f59e0b" stroke-width="1.8" />`);
  lines.push(`    </marker>`);
  lines.push(
    `    <marker id="sbgn-pd-inhibition" viewBox="0 0 10 10" refX="5" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">`,
  );
  lines.push(`      <line x1="5" y1="1" x2="5" y2="9" stroke="#ef4444" stroke-width="2.4" />`);
  lines.push(`    </marker>`);
  lines.push(
    `    <marker id="sbgn-pd-stimulation" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">`,
  );
  lines.push(`      <path d="M 1 1 L 9 5 L 1 9 z" fill="${bg}" stroke="#38bdf8" stroke-width="1.6" />`);
  lines.push(`    </marker>`);
  lines.push(`  </defs>`);

  lines.push(`  <text x="32" y="34" fill="${textColor}" font-size="16" font-weight="700">${escapeXml(title)}</text>`);
  lines.push(
    `  <text x="32" y="50" fill="${subTextColor}" font-size="10">SBGN Process Description: Macromolecules, Simple Chemicals, Process Squares &amp; Modulation</text>`,
  );

  // Edges layer
  lines.push(`  <g id="sbgn-edges">`);
  for (const edge of edges) {
    const fromNode = nodeMap.get(edge.from);
    const toNode = nodeMap.get(edge.to);
    if (!fromNode || !toNode) continue;
    const { x1, y1, x2, y2 } = rectAnchor(fromNode, toNode);

    let stroke = "#38bdf8";
    let markerAttr = "";
    let dashAttr = "";

    if (edge.kind === "production") {
      stroke = "#10b981";
      markerAttr = ` marker-end="url(#sbgn-pd-arrow)"`;
    } else if (edge.kind === "catalysis") {
      stroke = "#f59e0b";
      markerAttr = ` marker-end="url(#sbgn-pd-catalysis)"`;
      dashAttr = ` stroke-dasharray="4,3"`;
    } else if (edge.kind === "inhibition") {
      stroke = "#ef4444";
      markerAttr = ` marker-end="url(#sbgn-pd-inhibition)"`;
      dashAttr = ` stroke-dasharray="4,3"`;
    } else if (edge.kind === "stimulation") {
      stroke = "#38bdf8";
      markerAttr = ` marker-end="url(#sbgn-pd-stimulation)"`;
      dashAttr = ` stroke-dasharray="4,3"`;
    }

    lines.push(
      `    <line x1="${x1.toFixed(1)}" y1="${y1.toFixed(1)}" x2="${x2.toFixed(1)}" y2="${y2.toFixed(1)}" stroke="${stroke}" stroke-width="1.8"${dashAttr}${markerAttr} data-arc-kind="${edge.kind}" />`,
    );

    if (edge.label) {
      const mx = (x1 + x2) / 2;
      const my = (y1 + y2) / 2 - 5;
      lines.push(
        `    <text x="${mx.toFixed(1)}" y="${my.toFixed(1)}" fill="${stroke}" font-size="9" font-weight="700" text-anchor="middle">${escapeXml(edge.label)}</text>`,
      );
    }
  }
  lines.push(`  </g>`);

  // Nodes layer
  lines.push(`  <g id="sbgn-nodes">`);
  for (const node of nodes) {
    const cx = node.x + node.width / 2;
    const cy = node.y + node.height / 2;
    lines.push(`    <g class="sbgn-node" data-id="${escapeXml(node.id)}" data-kind="${escapeXml(node.kind)}">`);

    if (node.kind === "process") {
      lines.push(
        `      <rect x="${node.x.toFixed(1)}" y="${node.y.toFixed(1)}" width="${node.width}" height="${node.height}" fill="${isDark ? "#1e1b4b" : "#e0e7ff"}" stroke="#818cf8" stroke-width="2" />`,
      );
      lines.push(
        `      <text x="${cx.toFixed(1)}" y="${(node.y + node.height + 13).toFixed(1)}" fill="${subTextColor}" font-size="8.5" text-anchor="middle">${escapeXml(node.label)}</text>`,
      );
    } else if (node.kind === "simple_chemical") {
      const r = Math.min(node.width, node.height) / 2;
      lines.push(
        `      <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}" fill="${nodeFill}" stroke="#38bdf8" stroke-width="2" />`,
      );
      lines.push(
        `      <text x="${cx.toFixed(1)}" y="${(cy + 3.5).toFixed(1)}" fill="${textColor}" font-size="9.5" font-weight="600" text-anchor="middle">${escapeXml(node.label)}</text>`,
      );
    } else if (node.kind === "source_sink") {
      const r = Math.min(node.width, node.height) / 2;
      lines.push(
        `      <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r.toFixed(1)}" fill="${nodeFill}" stroke="${subTextColor}" stroke-width="1.8" />`,
      );
      lines.push(
        `      <line x1="${(cx - r).toFixed(1)}" y1="${(cy + r).toFixed(1)}" x2="${(cx + r).toFixed(1)}" y2="${(cy - r).toFixed(1)}" stroke="${subTextColor}" stroke-width="1.8" />`,
      );
    } else {
      // macromolecule, complex, nucleic_acid_feature
      const rx = node.kind === "nucleic_acid_feature" ? 4 : 12;
      const stroke = node.kind === "complex" ? "#a855f7" : "#10b981";
      lines.push(
        `      <rect x="${node.x.toFixed(1)}" y="${node.y.toFixed(1)}" width="${node.width}" height="${node.height}" rx="${rx}" ry="${rx}" fill="${nodeFill}" stroke="${stroke}" stroke-width="2" />`,
      );
      lines.push(
        `      <text x="${cx.toFixed(1)}" y="${(cy + 4).toFixed(1)}" fill="${textColor}" font-size="10.5" font-weight="600" text-anchor="middle">${escapeXml(node.label)}</text>`,
      );
      if (node.stateVariable) {
        const pillW = Math.max(26, node.stateVariable.length * 6 + 10);
        lines.push(
          `      <rect x="${(node.x + node.width - pillW - 6).toFixed(1)}" y="${(node.y - 7).toFixed(1)}" width="${pillW}" height="14" rx="7" ry="7" fill="${bg}" stroke="${stroke}" stroke-width="1.2" />`,
        );
        lines.push(
          `      <text x="${(node.x + node.width - pillW / 2 - 6).toFixed(1)}" y="${(node.y + 3).toFixed(1)}" fill="${textColor}" font-size="8" font-weight="600" text-anchor="middle">${escapeXml(node.stateVariable)}</text>`,
        );
      }
    }

    lines.push(`    </g>`);
  }
  lines.push(`  </g>`);

  lines.push(`</svg>`);
  return {
    title,
    nodes,
    edges,
    svg: `${lines.join("\n")}\n`,
    width,
    height,
  };
}
