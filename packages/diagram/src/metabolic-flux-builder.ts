// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/diagram — Escher-Style Metabolic Flux Pathway Map Builder.
 *
 * Renders FBA / dFBA metabolic networks where edge stroke width, arrow direction
 * (reversed for negative flux), and color scale dynamically encode flux magnitudes,
 * alongside metabolite circles, reaction hubs, and flux value labels.
 */

import { escapeXml } from "./utils/xml.js";

export interface MetabolicMetaboliteInput {
  id: string;
  name?: string | undefined;
  label?: string | undefined;
  compartment?: string | undefined;
  isPrimary?: boolean | undefined;
  x?: number | undefined;
  y?: number | undefined;
}

export interface MetabolicParticipantRef {
  metabolite: string;
  stoichiometry?: number | undefined;
}

export interface MetabolicReactionInput {
  id: string;
  name?: string | undefined;
  label?: string | undefined;
  geneReactionRule?: string | undefined;
  reversible?: boolean | undefined;
  reactants: (string | MetabolicParticipantRef)[];
  products: (string | MetabolicParticipantRef)[];
  x?: number | undefined;
  y?: number | undefined;
}

export interface MetabolicNetworkInput {
  id?: string | undefined;
  name?: string | undefined;
  title?: string | undefined;
  metabolites: MetabolicMetaboliteInput[];
  reactions: MetabolicReactionInput[];
}

export type MetabolicFluxMap = Record<string, number> | Map<string, number>;

export interface MetabolicFluxOptions {
  theme?: "dark" | "light" | undefined;
  fluxUnit?: string | undefined;
  minStrokeWidth?: number | undefined;
  maxStrokeWidth?: number | undefined;
  maxFlux?: number | undefined;
}

export interface MetabolicFluxNode {
  id: string;
  kind: "metabolite" | "reaction";
  label: string;
  compartment?: string | undefined;
  flux?: number | undefined;
  reversed?: boolean | undefined;
  geneReactionRule?: string | undefined;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface MetabolicFluxEdge {
  id: string;
  reactionId: string;
  source: string;
  target: string;
  from: string;
  to: string;
  role: "reactant" | "product";
  stoichiometry: number;
  flux: number;
  absFlux: number;
  reversed: boolean;
  direction: "forward" | "reverse" | "inactive";
  strokeWidth: number;
  color: string;
  hasArrow: boolean;
  points: { x: number; y: number }[];
}

export interface MetabolicFluxDiagramResult {
  title: string;
  maxAbsFlux: number;
  fluxUnit: string;
  nodes: MetabolicFluxNode[];
  edges: MetabolicFluxEdge[];
  svg: string;
  width: number;
  height: number;
}

function normalizeMetaboliteRef(ref: string | MetabolicParticipantRef): MetabolicParticipantRef {
  return typeof ref === "string" ? { metabolite: ref, stoichiometry: 1 } : ref;
}

function readFlux(fluxes: MetabolicFluxMap, reactionId: string): number {
  if (fluxes instanceof Map) {
    return fluxes.get(reactionId) ?? 0;
  }
  return fluxes[reactionId] ?? 0;
}

function lerpChannel(a: number, b: number, t: number): number {
  return Math.round(a + (b - a) * t);
}

function toHex(r: number, g: number, b: number): string {
  const hex = (n: number) => Math.max(0, Math.min(255, n)).toString(16).padStart(2, "0");
  return `#${hex(r)}${hex(g)}${hex(b)}`;
}

const FLUX_STOPS: { t: number; rgb: [number, number, number] }[] = [
  { t: 0.0, rgb: [56, 189, 248] }, // #38bdf8 cyan
  { t: 0.35, rgb: [16, 185, 129] }, // #10b981 emerald
  { t: 0.7, rgb: [245, 158, 11] }, // #f59e0b amber
  { t: 1.0, rgb: [239, 68, 68] }, // #ef4444 red
];

function computeFluxColor(absFlux: number, maxAbsFlux: number): string {
  if (absFlux <= 1e-9) return "#64748b";
  const norm = Math.max(0, Math.min(1, absFlux / maxAbsFlux));
  for (let i = 0; i < FLUX_STOPS.length - 1; i++) {
    const s0 = FLUX_STOPS[i]!;
    const s1 = FLUX_STOPS[i + 1]!;
    if (norm >= s0.t && norm <= s1.t) {
      const localT = (norm - s0.t) / Math.max(1e-9, s1.t - s0.t);
      return toHex(
        lerpChannel(s0.rgb[0], s1.rgb[0], localT),
        lerpChannel(s0.rgb[1], s1.rgb[1], localT),
        lerpChannel(s0.rgb[2], s1.rgb[2], localT),
      );
    }
  }
  return "#ef4444";
}

function computeFluxStrokeWidth(absFlux: number, maxAbsFlux: number, minW: number, maxW: number): number {
  if (absFlux <= 1e-9) return 1.5;
  const norm = Math.max(0, Math.min(1, absFlux / maxAbsFlux));
  return Number((minW + norm * (maxW - minW)).toFixed(2));
}

function centerOf(node: MetabolicFluxNode): { x: number; y: number } {
  return { x: node.x + node.width / 2, y: node.y + node.height / 2 };
}

function boundaryAnchor(
  from: MetabolicFluxNode,
  to: MetabolicFluxNode,
): { x1: number; y1: number; x2: number; y2: number } {
  const c1 = centerOf(from);
  const c2 = centerOf(to);
  const dx = c2.x - c1.x;
  const dy = c2.y - c1.y;
  const dist = Math.hypot(dx, dy) || 1;
  const ux = dx / dist;
  const uy = dy / dist;
  const r1 = from.kind === "metabolite" ? from.width / 2 : from.width / 2 + 2;
  const r2 = to.kind === "metabolite" ? to.width / 2 + 3 : to.width / 2 + 3;
  return {
    x1: c1.x + ux * r1,
    y1: c1.y + uy * r1,
    x2: c2.x - ux * r2,
    y2: c2.y - uy * r2,
  };
}

/**
 * Builds an Escher-style metabolic flux map with flux-weighted stroke widths,
 * dynamic magnitude colors, reversed arrow direction for negative fluxes, and flux labels.
 */
export function buildMetabolicFluxDiagram(
  network: MetabolicNetworkInput,
  fluxes: MetabolicFluxMap,
  options?: MetabolicFluxOptions,
): MetabolicFluxDiagramResult {
  const title = network.title ?? network.name ?? network.id ?? "Metabolic Flux Pathway Map";
  const isDark = (options?.theme ?? "dark") === "dark";
  const fluxUnit = options?.fluxUnit ?? "mmol/gDW/h";
  const minW = options?.minStrokeWidth ?? 2.2;
  const maxW = options?.maxStrokeWidth ?? 9.5;

  let observedMax = 0;
  for (const rxn of network.reactions) {
    observedMax = Math.max(observedMax, Math.abs(readFlux(fluxes, rxn.id)));
  }
  const maxAbsFlux = options?.maxFlux && options.maxFlux > 0 ? options.maxFlux : Math.max(observedMax, 1);

  // Topological layout over alternating metabolite -> reaction -> metabolite graph
  const adj = new Map<string, string[]>();
  const inDeg = new Map<string, number>();

  for (const met of network.metabolites) {
    adj.set(`m:${met.id}`, []);
    inDeg.set(`m:${met.id}`, 0);
  }
  for (const rxn of network.reactions) {
    adj.set(`r:${rxn.id}`, []);
    inDeg.set(`r:${rxn.id}`, 0);
  }

  for (const rxn of network.reactions) {
    const rKey = `r:${rxn.id}`;
    for (const rRaw of rxn.reactants) {
      const mKey = `m:${normalizeMetaboliteRef(rRaw).metabolite}`;
      if (adj.has(mKey)) {
        adj.get(mKey)!.push(rKey);
        inDeg.set(rKey, (inDeg.get(rKey) ?? 0) + 1);
      }
    }
    for (const pRaw of rxn.products) {
      const mKey = `m:${normalizeMetaboliteRef(pRaw).metabolite}`;
      if (inDeg.has(mKey)) {
        adj.get(rKey)!.push(mKey);
        inDeg.set(mKey, (inDeg.get(mKey) ?? 0) + 1);
      }
    }
  }

  const rank = new Map<string, number>();
  const q: string[] = [];
  for (const [key, deg] of inDeg.entries()) {
    if (deg === 0) {
      q.push(key);
      rank.set(key, 0);
    }
  }
  const visited = new Set<string>();
  while (q.length > 0) {
    const cur = q.shift()!;
    visited.add(cur);
    const curR = rank.get(cur) ?? 0;
    for (const nxt of adj.get(cur) ?? []) {
      rank.set(nxt, Math.max(rank.get(nxt) ?? 0, curR + 1));
      const d = (inDeg.get(nxt) ?? 1) - 1;
      inDeg.set(nxt, d);
      if (d <= 0 && !visited.has(nxt)) q.push(nxt);
    }
  }
  for (const key of inDeg.keys()) {
    if (!rank.has(key)) rank.set(key, 0);
  }

  const columns = new Map<number, string[]>();
  for (const [key, r] of rank.entries()) {
    const list = columns.get(r) ?? [];
    list.push(key);
    columns.set(r, list);
  }

  const metById = new Map<string, MetabolicMetaboliteInput>();
  for (const m of network.metabolites) metById.set(m.id, m);

  const rxnById = new Map<string, MetabolicReactionInput>();
  for (const r of network.reactions) rxnById.set(r.id, r);

  const nodes: MetabolicFluxNode[] = [];
  const nodeMap = new Map<string, MetabolicFluxNode>();

  const startX = 76;
  const colStepX = 128;
  const centerY = 200;
  const rowStepY = 104;

  const sortedCols = Array.from(columns.keys()).sort((a, b) => a - b);
  for (const colIdx of sortedCols) {
    const keys = columns.get(colIdx)!;
    const colX = startX + colIdx * colStepX + 36;
    keys.forEach((key, rowIdx) => {
      const yOffset = (rowIdx - (keys.length - 1) / 2) * rowStepY;
      if (key.startsWith("m:")) {
        const m = metById.get(key.slice(2))!;
        const diam = m.isPrimary === false ? 28 : 40;
        const node: MetabolicFluxNode = {
          id: m.id,
          kind: "metabolite",
          label: m.label ?? m.name ?? m.id,
          compartment: m.compartment,
          x: m.x ?? colX - diam / 2,
          y: m.y ?? centerY + yOffset - diam / 2,
          width: diam,
          height: diam,
        };
        nodes.push(node);
        nodeMap.set(node.id, node);
      } else {
        const rxn = rxnById.get(key.slice(2))!;
        const flux = readFlux(fluxes, rxn.id);
        const size = 20;
        const node: MetabolicFluxNode = {
          id: rxn.id,
          kind: "reaction",
          label: rxn.label ?? rxn.name ?? rxn.id,
          flux,
          reversed: flux < 0,
          geneReactionRule: rxn.geneReactionRule,
          x: rxn.x ?? colX - size / 2,
          y: rxn.y ?? centerY + yOffset - size / 2,
          width: size,
          height: size,
        };
        nodes.push(node);
        nodeMap.set(node.id, node);
      }
    });
  }

  const edges: MetabolicFluxEdge[] = [];
  const uniqueColors = new Set<string>();

  for (const rxn of network.reactions) {
    const rxnNode = nodeMap.get(rxn.id);
    if (!rxnNode) continue;

    const flux = readFlux(fluxes, rxn.id);
    const absFlux = Math.abs(flux);
    const reversed = flux < 0;
    const direction: "forward" | "reverse" | "inactive" =
      absFlux <= 1e-9 ? "inactive" : reversed ? "reverse" : "forward";
    const color = computeFluxColor(absFlux, maxAbsFlux);
    const strokeWidth = computeFluxStrokeWidth(absFlux, maxAbsFlux, minW, maxW);
    uniqueColors.add(color);

    for (const rRaw of rxn.reactants) {
      const ref = normalizeMetaboliteRef(rRaw);
      const metNode = nodeMap.get(ref.metabolite);
      if (!metNode) continue;

      // When flux < 0, flow reverses: reaction -> reactant (carries arrow)
      const sourceId = reversed ? rxn.id : ref.metabolite;
      const targetId = reversed ? ref.metabolite : rxn.id;
      const srcNode = reversed ? rxnNode : metNode;
      const tgtNode = reversed ? metNode : rxnNode;
      const anchor = boundaryAnchor(srcNode, tgtNode);

      edges.push({
        id: `flux_r_${ref.metabolite}_${rxn.id}`,
        reactionId: rxn.id,
        source: sourceId,
        target: targetId,
        from: ref.metabolite,
        to: rxn.id,
        role: "reactant",
        stoichiometry: ref.stoichiometry ?? 1,
        flux,
        absFlux,
        reversed,
        direction,
        strokeWidth,
        color,
        hasArrow: reversed && absFlux > 1e-9,
        points: [
          { x: anchor.x1, y: anchor.y1 },
          { x: anchor.x2, y: anchor.y2 },
        ],
      });
    }

    for (const pRaw of rxn.products) {
      const ref = normalizeMetaboliteRef(pRaw);
      const metNode = nodeMap.get(ref.metabolite);
      if (!metNode) continue;

      // When flux < 0, flow reverses: product -> reaction (no arrow; arrow goes into reactant)
      const sourceId = reversed ? ref.metabolite : rxn.id;
      const targetId = reversed ? rxn.id : ref.metabolite;
      const srcNode = reversed ? metNode : rxnNode;
      const tgtNode = reversed ? rxnNode : metNode;
      const anchor = boundaryAnchor(srcNode, tgtNode);

      edges.push({
        id: `flux_p_${rxn.id}_${ref.metabolite}`,
        reactionId: rxn.id,
        source: sourceId,
        target: targetId,
        from: rxn.id,
        to: ref.metabolite,
        role: "product",
        stoichiometry: ref.stoichiometry ?? 1,
        flux,
        absFlux,
        reversed,
        direction,
        strokeWidth,
        color,
        hasArrow: !reversed && absFlux > 1e-9,
        points: [
          { x: anchor.x1, y: anchor.y1 },
          { x: anchor.x2, y: anchor.y2 },
        ],
      });
    }
  }

  let maxX = 680;
  let maxY = 340;
  for (const n of nodes) {
    maxX = Math.max(maxX, n.x + n.width + 90);
    maxY = Math.max(maxY, n.y + n.height + 100);
  }
  const width = Math.ceil(maxX);
  const height = Math.ceil(maxY + 40);

  const bg = isDark ? "#0b0f19" : "#f8fafc";
  const textColor = isDark ? "#f8fafc" : "#0f172a";
  const subTextColor = isDark ? "#94a3b8" : "#64748b";
  const metFill = isDark ? "#0f172a" : "#ffffff";

  const lines: string[] = [];
  lines.push(
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" style="background:${bg};font-family:Inter,system-ui,sans-serif;">`,
  );
  lines.push(`  <defs>`);
  for (const color of uniqueColors) {
    const markerId = `flux-arrow-${color.slice(1)}`;
    lines.push(
      `    <marker id="${markerId}" viewBox="0 0 10 10" refX="7" refY="5" markerWidth="5" markerHeight="5" orient="auto-start-reverse">`,
    );
    lines.push(`      <path d="M 0 1.5 L 8.5 5 L 0 8.5 z" fill="${color}" />`);
    lines.push(`    </marker>`);
  }
  lines.push(`    <linearGradient id="escher-flux-scale" x1="0%" y1="0%" x2="100%" y2="0%">`);
  lines.push(`      <stop offset="0%" stop-color="#38bdf8" />`);
  lines.push(`      <stop offset="35%" stop-color="#10b981" />`);
  lines.push(`      <stop offset="70%" stop-color="#f59e0b" />`);
  lines.push(`      <stop offset="100%" stop-color="#ef4444" />`);
  lines.push(`    </linearGradient>`);
  lines.push(`  </defs>`);

  lines.push(`  <text x="32" y="34" fill="${textColor}" font-size="16" font-weight="700">${escapeXml(title)}</text>`);
  lines.push(
    `  <text x="32" y="50" fill="${subTextColor}" font-size="10">Escher Metabolic Flux Map — Width &amp; Color Encode |v|, Reversed Arrows Indicate Negative Flux</text>`,
  );

  // Flux edges layer
  lines.push(`  <g id="metabolic-flux-edges">`);
  for (const edge of edges) {
    const p0 = edge.points[0]!;
    const p1 = edge.points[edge.points.length - 1]!;
    const mx = (p0.x + p1.x) / 2;
    const my = (p0.y + p1.y) / 2;
    const ctrlOffset = edge.role === "reactant" ? -10 : 10;
    const pathD = `M ${p0.x.toFixed(1)} ${p0.y.toFixed(1)} Q ${mx.toFixed(1)} ${(my + ctrlOffset).toFixed(1)} ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
    const markerAttr = edge.hasArrow ? ` marker-end="url(#flux-arrow-${edge.color.slice(1)})"` : "";
    const dashAttr = edge.direction === "inactive" ? ` stroke-dasharray="4,4"` : "";

    lines.push(
      `    <path d="${pathD}" fill="none" stroke="${edge.color}" stroke-width="${edge.strokeWidth}" stroke-linecap="round"${dashAttr}${markerAttr} data-reaction="${escapeXml(edge.reactionId)}" data-flux="${edge.flux}" data-reversed="${edge.reversed}" />`,
    );
  }
  lines.push(`  </g>`);

  // Nodes layer (metabolite circles and reaction hubs + flux labels)
  lines.push(`  <g id="metabolic-nodes">`);
  for (const node of nodes) {
    const cx = node.x + node.width / 2;
    const cy = node.y + node.height / 2;

    if (node.kind === "metabolite") {
      const r = node.width / 2;
      lines.push(`    <g class="metabolic-metabolite" data-id="${escapeXml(node.id)}">`);
      lines.push(
        `      <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${r}" fill="${metFill}" stroke="#f59e0b" stroke-width="2.2" />`,
      );
      lines.push(
        `      <text x="${cx.toFixed(1)}" y="${(node.y + node.height + 15).toFixed(1)}" fill="${textColor}" font-size="10.5" font-weight="600" text-anchor="middle">${escapeXml(node.label)}</text>`,
      );
      lines.push(`    </g>`);
    } else {
      const flux = node.flux ?? 0;
      const color = computeFluxColor(Math.abs(flux), maxAbsFlux);
      const formattedFlux = `${flux >= 0 ? "+" : ""}${flux.toFixed(2)} ${fluxUnit}`;
      const revBadge = flux < 0 ? " ↺" : "";

      lines.push(
        `    <g class="metabolic-reaction" data-id="${escapeXml(node.id)}" data-flux="${flux}" data-reversed="${flux < 0}">`,
      );
      lines.push(
        `      <circle cx="${cx.toFixed(1)}" cy="${cy.toFixed(1)}" r="${node.width / 2}" fill="${color}" fill-opacity="0.22" stroke="${color}" stroke-width="2" />`,
      );
      lines.push(
        `      <text x="${cx.toFixed(1)}" y="${(node.y - 18).toFixed(1)}" fill="${textColor}" font-size="10" font-weight="700" text-anchor="middle">${escapeXml(node.label)}</text>`,
      );
      lines.push(
        `      <text x="${cx.toFixed(1)}" y="${(node.y - 6).toFixed(1)}" fill="${color}" font-size="9" font-weight="700" text-anchor="middle">${escapeXml(formattedFlux + revBadge)}</text>`,
      );
      if (node.geneReactionRule) {
        lines.push(
          `      <text x="${cx.toFixed(1)}" y="${(node.y + node.height + 14).toFixed(1)}" fill="${subTextColor}" font-size="8" text-anchor="middle">${escapeXml(node.geneReactionRule)}</text>`,
        );
      }
      lines.push(`    </g>`);
    }
  }
  lines.push(`  </g>`);

  // Color scale legend
  const legY = height - 28;
  lines.push(`  <g id="metabolic-flux-legend" transform="translate(32, ${legY})">`);
  lines.push(`    <text x="0" y="0" fill="${subTextColor}" font-size="9.5" font-weight="600">Flux Magnitude:</text>`);
  lines.push(`    <rect x="96" y="-9" width="140" height="10" rx="3" fill="url(#escher-flux-scale)" />`);
  lines.push(`    <text x="96" y="12" fill="${subTextColor}" font-size="8.5">0</text>`);
  lines.push(
    `    <text x="236" y="12" fill="${subTextColor}" font-size="8.5" text-anchor="end">${maxAbsFlux.toFixed(1)} ${escapeXml(fluxUnit)}</text>`,
  );
  lines.push(
    `    <line x1="264" y1="-4" x2="284" y2="-4" stroke="#64748b" stroke-width="1.8" stroke-dasharray="4,4" />`,
  );
  lines.push(`    <text x="290" y="0" fill="${subTextColor}" font-size="9">Zero Flux</text>`);
  lines.push(
    `    <text x="360" y="0" fill="#f59e0b" font-size="9" font-weight="600">↺ Negative = Reversed Arrow</text>`,
  );
  lines.push(`  </g>`);

  lines.push(`</svg>`);
  return {
    title,
    maxAbsFlux,
    fluxUnit,
    nodes,
    edges,
    svg: `${lines.join("\n")}\n`,
    width,
    height,
  };
}
