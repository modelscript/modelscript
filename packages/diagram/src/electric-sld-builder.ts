// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/diagram — ISA-101 High-Performance Electric Single-Line Diagram (SLD) Builder.
 *
 * Produces grayscale-first ISA-101 substation and transmission Single-Line Diagrams
 * with topology-traced energization state, live MW/MVAr/kV callout tag bindings,
 * breaker/disconnector states, and Select-Before-Operate (SBO) faceplate metadata.
 */

export type SldEnergizationState = "energized" | "de-energized" | "grounded" | "faulted";

export interface SldBusInput {
  busId: string;
  name: string;
  baseKv: number;
  vmPu: number;
  isSlack?: boolean | undefined;
  isGrounded?: boolean | undefined;
}

export interface SldBranchInput {
  branchId: string;
  name: string;
  fromBusId: string;
  toBusId: string;
  kind: "LINE" | "TRANSFORMER";
  pFlowMw?: number | undefined;
  qFlowMvar?: number | undefined;
  rateMva: number;
  inService: boolean;
}

export interface SldBreakerInput {
  deviceId: string;
  name: string;
  kind: "CBR" | "DIS" | "ESW";
  fromBusId: string;
  toBusId: string;
  bay: string;
  closed: boolean;
  tagId?: string | undefined;
}

export interface SldGeneratorInput {
  genId: string;
  name: string;
  busId: string;
  kind: "SYNC_GEN" | "BESS" | "PV_IBR" | "WIND_IBR";
  pMw: number;
  qMvar: number;
  inService: boolean;
}

export interface ElectricSldTopologyInput {
  substationName: string;
  buses: SldBusInput[];
  branches: SldBranchInput[];
  breakers: SldBreakerInput[];
  generators: SldGeneratorInput[];
}

export interface ElectricSldNode {
  id: string;
  kind: "BUS" | "BREAKER" | "DISCONNECTOR" | "EARTH_SWITCH" | "GENERATOR";
  label: string;
  x: number;
  y: number;
  width: number;
  height: number;
  energization: SldEnergizationState;
  closed?: boolean | undefined;
  boundTagId?: string | undefined;
  sboSupported: boolean;
  metrics: {
    kv?: number | undefined;
    vmPu?: number | undefined;
    pMw?: number | undefined;
    qMvar?: number | undefined;
  };
}

export interface ElectricSldEdge {
  id: string;
  fromNodeId: string;
  toNodeId: string;
  kind: "LINE" | "TRANSFORMER" | "SWITCH_LINK";
  label: string;
  energization: SldEnergizationState;
  loadingPercent?: number | undefined;
  pFlowMw?: number | undefined;
  qFlowMvar?: number | undefined;
}

export interface ElectricSldDiagram {
  substationName: string;
  theme: "isa101-grayscale";
  nodes: ElectricSldNode[];
  edges: ElectricSldEdge[];
  svg: string;
}

function traceBusEnergization(input: ElectricSldTopologyInput): Map<string, SldEnergizationState> {
  const states = new Map<string, SldEnergizationState>();
  const adj = new Map<string, string[]>();

  const addAdj = (a: string, b: string): void => {
    let l1 = adj.get(a);
    if (!l1) {
      l1 = [];
      adj.set(a, l1);
    }
    l1.push(b);
    let l2 = adj.get(b);
    if (!l2) {
      l2 = [];
      adj.set(b, l2);
    }
    l2.push(a);
  };

  for (const b of input.buses) {
    states.set(b.busId, b.isGrounded ? "grounded" : "de-energized");
  }

  for (const br of input.branches) {
    if (br.inService) addAdj(br.fromBusId, br.toBusId);
  }
  for (const sw of input.breakers) {
    if (sw.closed && sw.kind !== "ESW") addAdj(sw.fromBusId, sw.toBusId);
  }

  // BFS from energized slack buses & in-service generators
  const queue: string[] = [];
  for (const b of input.buses) {
    if (b.isSlack) queue.push(b.busId);
  }
  for (const g of input.generators) {
    if (g.inService) queue.push(g.busId);
  }

  const visited = new Set<string>();
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (visited.has(cur)) continue;
    visited.add(cur);
    if (states.get(cur) === "grounded") {
      states.set(cur, "faulted");
    } else {
      states.set(cur, "energized");
    }
    const nbrs = adj.get(cur) ?? [];
    for (const n of nbrs) {
      if (!visited.has(n)) queue.push(n);
    }
  }

  return states;
}

function stateStrokeColor(state: SldEnergizationState): string {
  // ISA-101 grayscale-first: muted neutrals for normal energized/de-energized, high-contrast only for abnormal/grounded
  switch (state) {
    case "energized":
      return "#4a5568";
    case "de-energized":
      return "#a0aec0";
    case "grounded":
      return "#2b6cb0";
    case "faulted":
      return "#e53e3e";
  }
}

function escapeSvg(text: string): string {
  return text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

function renderSldSvg(
  substationName: string,
  nodes: readonly ElectricSldNode[],
  edges: readonly ElectricSldEdge[],
): string {
  const width = Math.max(820, nodes.length * 140);
  const height = 460;
  const parts: string[] = [
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width}" height="${height}" data-theme="isa101-grayscale">`,
    `  <rect width="100%" height="100%" fill="#e2e8f0" />`,
    `  <text x="20" y="28" font-family="monospace" font-size="14" font-weight="bold" fill="#1a202c">ISA-101 SLD: ${escapeSvg(substationName)}</text>`,
  ];

  const nodeMap = new Map(nodes.map((n) => [n.id, n]));

  for (const edge of edges) {
    const a = nodeMap.get(edge.fromNodeId);
    const b = nodeMap.get(edge.toNodeId);
    if (!a || !b) continue;
    const x1 = a.x + a.width / 2;
    const y1 = a.y + a.height / 2;
    const x2 = b.x + b.width / 2;
    const y2 = b.y + b.height / 2;
    const stroke =
      edge.loadingPercent !== undefined && edge.loadingPercent > 100 ? "#dd6b20" : stateStrokeColor(edge.energization);
    parts.push(
      `  <line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${stroke}" stroke-width="${edge.kind === "TRANSFORMER" ? 3 : 2}" />`,
    );
    if (edge.pFlowMw !== undefined) {
      const mx = (x1 + x2) / 2;
      const my = (y1 + y2) / 2 - 6;
      parts.push(
        `  <text x="${mx}" y="${my}" font-family="monospace" font-size="10" fill="#2d3748" text-anchor="middle">${edge.pFlowMw.toFixed(1)} MW</text>`,
      );
    }
  }

  for (const node of nodes) {
    const stroke = stateStrokeColor(node.energization);
    if (node.kind === "BUS") {
      parts.push(
        `  <rect x="${node.x}" y="${node.y}" width="${node.width}" height="${node.height}" fill="${stroke}" rx="2" data-node-id="${escapeSvg(node.id)}" />`,
        `  <text x="${node.x}" y="${node.y - 8}" font-family="monospace" font-size="11" fill="#1a202c">${escapeSvg(node.label)} (${(node.metrics.vmPu ?? 1).toFixed(3)} pu)</text>`,
      );
    } else if (node.kind === "BREAKER" || node.kind === "DISCONNECTOR" || node.kind === "EARTH_SWITCH") {
      const fill = node.closed ? "#4a5568" : "#edf2f7";
      parts.push(
        `  <rect x="${node.x}" y="${node.y}" width="${node.width}" height="${node.height}" fill="${fill}" stroke="${stroke}" stroke-width="2" data-device-id="${escapeSvg(node.id)}" data-sbo="${node.sboSupported}" />`,
        `  <text x="${node.x + node.width / 2}" y="${node.y + node.height + 14}" font-family="monospace" font-size="10" fill="#2d3748" text-anchor="middle">${escapeSvg(node.label)}</text>`,
      );
    } else {
      const cx = node.x + node.width / 2;
      const cy = node.y + node.height / 2;
      parts.push(
        `  <circle cx="${cx}" cy="${cy}" r="18" fill="#edf2f7" stroke="${stroke}" stroke-width="2" data-gen-id="${escapeSvg(node.id)}" />`,
        `  <text x="${cx}" y="${cy + 30}" font-family="monospace" font-size="10" fill="#2d3748" text-anchor="middle">${escapeSvg(node.label)} (${(node.metrics.pMw ?? 0).toFixed(1)} MW)</text>`,
      );
    }
  }

  parts.push(`</svg>`);
  return parts.join("\n");
}

/**
 * Builds an ISA-101 Single-Line Diagram with topology-traced energization and live tag bindings.
 */
export function buildElectricSldDiagram(input: ElectricSldTopologyInput): ElectricSldDiagram {
  const busStates = traceBusEnergization(input);
  const nodes: ElectricSldNode[] = [];
  const edges: ElectricSldEdge[] = [];

  input.buses.forEach((bus, idx) => {
    const state = busStates.get(bus.busId) ?? "de-energized";
    nodes.push({
      id: bus.busId,
      kind: "BUS",
      label: bus.name,
      x: 60 + idx * 170,
      y: 120,
      width: 110,
      height: 10,
      energization: state,
      sboSupported: false,
      metrics: { kv: bus.baseKv, vmPu: bus.vmPu },
    });
  });

  const busNodeMap = new Map(nodes.map((n) => [n.id, n]));

  input.breakers.forEach((sw, idx) => {
    const a = busNodeMap.get(sw.fromBusId);
    const b = busNodeMap.get(sw.toBusId);
    const x = a && b ? (a.x + b.x) / 2 + 40 : 100 + idx * 90;
    const y = 210 + (idx % 2) * 38;
    const state = busStates.get(sw.fromBusId) ?? "de-energized";
    nodes.push({
      id: sw.deviceId,
      kind: sw.kind === "CBR" ? "BREAKER" : sw.kind === "ESW" ? "EARTH_SWITCH" : "DISCONNECTOR",
      label: sw.name,
      x,
      y,
      width: 22,
      height: 22,
      energization: state,
      closed: sw.closed,
      boundTagId: sw.tagId,
      sboSupported: true,
      metrics: {},
    });
    edges.push({
      id: `sw_link_${sw.deviceId}_a`,
      fromNodeId: sw.fromBusId,
      toNodeId: sw.deviceId,
      kind: "SWITCH_LINK",
      label: sw.name,
      energization: state,
    });
    edges.push({
      id: `sw_link_${sw.deviceId}_b`,
      fromNodeId: sw.deviceId,
      toNodeId: sw.toBusId,
      kind: "SWITCH_LINK",
      label: sw.name,
      energization: sw.closed ? state : "de-energized",
    });
  });

  input.generators.forEach((gen, idx) => {
    const bus = busNodeMap.get(gen.busId);
    const x = bus ? bus.x + 35 : 80 + idx * 120;
    const y = 320;
    const state = gen.inService ? (busStates.get(gen.busId) ?? "energized") : "de-energized";
    nodes.push({
      id: gen.genId,
      kind: "GENERATOR",
      label: gen.name,
      x,
      y,
      width: 36,
      height: 36,
      energization: state,
      sboSupported: true,
      metrics: { pMw: gen.pMw, qMvar: gen.qMvar },
    });
    edges.push({
      id: `gen_link_${gen.genId}`,
      fromNodeId: gen.genId,
      toNodeId: gen.busId,
      kind: "LINE",
      label: gen.name,
      energization: state,
      pFlowMw: gen.pMw,
      qFlowMvar: gen.qMvar,
    });
  });

  for (const br of input.branches) {
    const st = br.inService ? (busStates.get(br.fromBusId) ?? "energized") : "de-energized";
    const mva = Math.hypot(br.pFlowMw ?? 0, br.qFlowMvar ?? 0);
    const loadingPercent = br.rateMva > 0 ? (mva / br.rateMva) * 100 : 0;
    edges.push({
      id: br.branchId,
      fromNodeId: br.fromBusId,
      toNodeId: br.toBusId,
      kind: br.kind,
      label: br.name,
      energization: st,
      loadingPercent,
      pFlowMw: br.pFlowMw,
      qFlowMvar: br.qFlowMvar,
    });
  }

  return {
    substationName: input.substationName,
    theme: "isa101-grayscale",
    nodes,
    edges,
    svg: renderSldSvg(input.substationName, nodes, edges),
  };
}
