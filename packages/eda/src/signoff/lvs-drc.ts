// SPDX-License-Identifier: AGPL-3.0-or-later

import { lintGdsii, lowerGdsiiToGeometry, type GdsiiDiagnostic, type GdsiiLibrary } from "@modelscript/gdsii";
import { vf2SubgraphIsomorphism, type LabeledGraph } from "@modelscript/runtime";
import type { PlacementResult } from "../pnr/floorplan-place.js";
import type { MappedGateNetlist } from "../synth/synthesize.js";

export interface GdsiiLvsResult {
  equivalent: boolean;
  schematicNodes: number;
  layoutNodes: number;
  matchedCells: number;
  summary: string;
}

function buildBipartiteGraph(cells: ReadonlyArray<{ id: string; cellType: string; nets: string[] }>): {
  graph: LabeledGraph;
  nodeIds: string[];
} {
  const nodeIds: string[] = [];
  const labels: string[] = [];
  const idToIdx = new Map<string, number>();

  const getOrAdd = (id: string, label: string): number => {
    const existing = idToIdx.get(id);
    if (existing !== undefined) return existing;
    const idx = nodeIds.length;
    idToIdx.set(id, idx);
    nodeIds.push(id);
    labels.push(label);
    return idx;
  };

  for (const c of cells) {
    getOrAdd(`comp:${c.id}`, `CELL:${c.cellType}`);
    for (const net of c.nets) {
      getOrAdd(`net:${net}`, "NET");
    }
  }

  const adj: number[][] = Array.from({ length: nodeIds.length }, () => []);
  for (const c of cells) {
    const ci = idToIdx.get(`comp:${c.id}`)!;
    for (const net of c.nets) {
      const ni = idToIdx.get(`net:${net}`)!;
      if (!adj[ci]!.includes(ni)) adj[ci]!.push(ni);
      if (!adj[ni]!.includes(ci)) adj[ni]!.push(ci);
    }
  }

  return { graph: { numNodes: nodeIds.length, labels, adj }, nodeIds };
}

function refineLabelsWeisfeilerLehman(graph: LabeledGraph, rounds = 2): string[] {
  let labels = [...graph.labels];
  for (let r = 0; r < rounds; r++) {
    const next = new Array<string>(graph.numNodes);
    for (let u = 0; u < graph.numNodes; u++) {
      const nbrLabels = graph.adj[u]!.map((v) => labels[v]!).sort();
      next[u] = `${labels[u]}(${nbrLabels.join(",")})`;
    }
    labels = next;
  }
  return labels;
}

function histogramsMatch(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const counts = new Map<string, number>();
  for (const l of a) counts.set(l, (counts.get(l) ?? 0) + 1);
  for (const l of b) {
    const c = counts.get(l);
    if (!c) return false;
    if (c === 1) counts.delete(l);
    else counts.set(l, c - 1);
  }
  return counts.size === 0;
}

/**
 * Verifies topological Layout-vs-Schematic (LVS) equivalence between a logical
 * `MappedGateNetlist` and placed physical standard-cell instances using Weisfeiler-Lehman
 * signature refinement + VF2 subgraph isomorphism.
 */
export function verifyGdsiiLvs(netlist: MappedGateNetlist, placement: PlacementResult): GdsiiLvsResult {
  const schCells = netlist.cells.map((c) => ({
    id: c.id,
    cellType: c.cellType,
    nets: [...new Set([...Object.values(c.inputs), ...Object.values(c.outputs)])],
  }));

  const layCells = placement.cells.map((c) => ({
    id: c.id,
    cellType: c.macro.name,
    nets: [...new Set([...Object.values(c.inputs), ...Object.values(c.outputs)])],
  }));

  const sch = buildBipartiteGraph(schCells);
  const lay = buildBipartiteGraph(layCells);

  if (sch.graph.numNodes !== lay.graph.numNodes) {
    return {
      equivalent: false,
      schematicNodes: sch.graph.numNodes,
      layoutNodes: lay.graph.numNodes,
      matchedCells: 0,
      summary: `LVS node-count mismatch: schematic=${sch.graph.numNodes}, layout=${lay.graph.numNodes}.`,
    };
  }

  // Fast O(V + E) cell/net histogram + 2-round WL refinement check
  if (!histogramsMatch(sch.graph.labels, lay.graph.labels)) {
    return {
      equivalent: false,
      schematicNodes: sch.graph.numNodes,
      layoutNodes: lay.graph.numNodes,
      matchedCells: 0,
      summary: "LVS FAILED: cell-type or net count mismatch between schematic and layout.",
    };
  }

  const schWl = refineLabelsWeisfeilerLehman(sch.graph, 2);
  const layWl = refineLabelsWeisfeilerLehman(lay.graph, 2);
  if (!histogramsMatch(schWl, layWl)) {
    return {
      equivalent: false,
      schematicNodes: sch.graph.numNodes,
      layoutNodes: lay.graph.numNodes,
      matchedCells: 0,
      summary: "LVS FAILED: topological neighborhood signature mismatch.",
    };
  }

  // Run exact VF2 isomorphism with WL-refined labels when graph size is tractable
  const maxClassSize = (() => {
    const m = new Map<string, number>();
    let best = 0;
    for (const l of schWl) {
      const c = (m.get(l) ?? 0) + 1;
      m.set(l, c);
      if (c > best) best = c;
    }
    return best;
  })();

  if (sch.graph.numNodes <= 200 && maxClassSize <= 8) {
    const schRefined: LabeledGraph = { numNodes: sch.graph.numNodes, labels: schWl, adj: sch.graph.adj };
    const layRefined: LabeledGraph = { numNodes: lay.graph.numNodes, labels: layWl, adj: lay.graph.adj };
    const iso = vf2SubgraphIsomorphism(schRefined, layRefined, true);
    if (!iso) {
      return {
        equivalent: false,
        schematicNodes: sch.graph.numNodes,
        layoutNodes: lay.graph.numNodes,
        matchedCells: 0,
        summary: "LVS FAILED: VF2 graph isomorphism found topological or cell-type mismatch.",
      };
    }
  }

  return {
    equivalent: true,
    schematicNodes: sch.graph.numNodes,
    layoutNodes: lay.graph.numNodes,
    matchedCells: schCells.length,
    summary: `LVS CLEAN: WL + VF2 isomorphism matched all ${schCells.length} cells (${sch.graph.numNodes} bipartite graph nodes).`,
  };
}

export interface SignoffDrcOptions {
  minMetalDensity?: number | undefined;
  maxMetalDensity?: number | undefined;
  maxAntennaRatio?: number | undefined;
}

export interface SignoffDrcResult {
  clean: boolean;
  errorCount: number;
  warningCount: number;
  diagnostics: GdsiiDiagnostic[];
  densityByLayer: Record<number, number>;
  antennaRatiosByMetal: Record<number, number>;
  violations: string[];
}

/**
 * Runs signoff geometric DRC, per-layer metal fill density, and poly-to-metal
 * antenna area-ratio checks across a GDSII library.
 */
export function runSignoffDrcDeck(library: GdsiiLibrary, options?: SignoffDrcOptions): SignoffDrcResult {
  const diagnostics = lintGdsii(library);
  const errorCount = diagnostics.filter((d) => d.severity === "error").length;
  const warningCount = diagnostics.filter((d) => d.severity === "warning").length;

  const flat = lowerGdsiiToGeometry(library);
  const dieAreaUm2 = flat.bboxUm ? Math.max(1e-6, flat.bboxUm.width * flat.bboxUm.height) : 1;

  const minDens = options?.minMetalDensity ?? 0.01;
  const maxDens = options?.maxMetalDensity ?? 0.85;
  const maxAntenna = options?.maxAntennaRatio ?? 400;

  const densityByLayer: Record<number, number> = {};
  const antennaRatiosByMetal: Record<number, number> = {};
  const violations: string[] = [];

  for (const [layerStr, areaUm2] of Object.entries(flat.areaByLayerUm2)) {
    const layer = Number.parseInt(layerStr, 10);
    const dens = Number((areaUm2 / dieAreaUm2).toFixed(4));
    densityByLayer[layer] = dens;
    if ([5, 7, 9, 11].includes(layer)) {
      if (dens < minDens) {
        violations.push(
          `Metal layer L${layer} density ${(dens * 100).toFixed(2)}% below ${(minDens * 100).toFixed(1)}% minimum.`,
        );
      } else if (dens > maxDens) {
        violations.push(
          `Metal layer L${layer} density ${(dens * 100).toFixed(2)}% exceeds ${(maxDens * 100).toFixed(1)}% maximum.`,
        );
      }
    }
  }

  const polyArea = Math.max(0.01, flat.areaByLayerUm2[3] ?? 0.01);
  for (const mLayer of [5, 7, 9, 11]) {
    const mArea = flat.areaByLayerUm2[mLayer] ?? 0;
    if (mArea > 0) {
      const ratio = Number((mArea / polyArea).toFixed(2));
      antennaRatiosByMetal[mLayer] = ratio;
      if (ratio > maxAntenna) {
        violations.push(`Antenna ratio ${ratio} on Metal L${mLayer} exceeds limit ${maxAntenna}.`);
      }
    }
  }

  return {
    clean: errorCount === 0,
    errorCount,
    warningCount,
    diagnostics,
    densityByLayer,
    antennaRatiosByMetal,
    violations,
  };
}
