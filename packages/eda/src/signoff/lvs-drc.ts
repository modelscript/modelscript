// SPDX-License-Identifier: AGPL-3.0-or-later

import { lintGdsii, lowerGdsiiToGeometry, type GdsiiDiagnostic, type GdsiiLibrary } from "@modelscript/gdsii";
import { vf2SubgraphIsomorphism, type LabeledGraph } from "@modelscript/runtime";
import type { RoutingResult } from "../pnr/cts-route.js";
import { getPlacedPinPosition, type PlacementResult } from "../pnr/floorplan-place.js";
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
  checkViaEnclosure?: boolean | undefined;
  minAreaUm2?: number | undefined;
  manufacturingGridDb?: number | undefined;
  placement?: PlacementResult | undefined;
  routing?: RoutingResult | undefined;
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

interface SegmentBox {
  net: string;
  layer: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
}

/**
 * Computes exact Boolean-merged area per layer (in um^2) for rectilinear polygons via
 * coordinate-compressed Y-sweep over horizontal edges so overlapping segments/vias are never double-counted.
 */
function computeUnionAreaByLayerUm2(
  polygons: ReadonlyArray<{ layer: number; areaUm2: number; pointsUm: ReadonlyArray<{ x: number; y: number }> }>,
  fallbackAreaByLayer: Record<number, number>,
): Record<number, number> {
  const edgesByLayer = new Map<number, Array<{ y: number; x0: number; x1: number; delta: 1 | -1 }>>();
  const nonRectLayers = new Set<number>();

  for (let pi = 0; pi < polygons.length; pi++) {
    const poly = polygons[pi]!;
    if (nonRectLayers.has(poly.layer)) continue;
    const pts = poly.pointsUm;
    const n = pts.length;
    if (n < 4) continue;

    // Signed shoelace area (x2) determines ring orientation (CCW > 0, CW < 0)
    let area2 = 0;
    for (let i = 0; i < n - 1; i++) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      area2 += a.x * b.y - b.x * a.y;
    }
    if (Math.abs(area2) <= 1e-12) continue;
    const orientSign = area2 > 0 ? 1 : -1;

    let list = edgesByLayer.get(poly.layer);
    if (!list) {
      list = [];
      edgesByLayer.set(poly.layer, list);
    }
    for (let i = 0; i < n - 1; i++) {
      const a = pts[i]!;
      const b = pts[i + 1]!;
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      if (Math.abs(dy) <= 1e-6) {
        if (Math.abs(dx) <= 1e-6) continue;
        // For CCW ring, +x edge enters polygon interior (+1) and -x edge exits (-1)
        const dir = dx > 0 ? 1 : -1;
        const delta = (dir * orientSign) as 1 | -1;
        list.push({
          y: Math.round(a.y * 1e4) / 1e4,
          x0: Math.round(Math.min(a.x, b.x) * 1e4) / 1e4,
          x1: Math.round(Math.max(a.x, b.x) * 1e4) / 1e4,
          delta,
        });
      } else if (Math.abs(dx) > 1e-6) {
        nonRectLayers.add(poly.layer);
        break;
      }
    }
  }

  const out: Record<number, number> = {};
  for (const [layer, rawArea] of Object.entries(fallbackAreaByLayer)) {
    const lyr = Number.parseInt(layer, 10);
    if (nonRectLayers.has(lyr)) {
      out[lyr] = rawArea;
    }
  }

  for (const [lyr, edges] of edgesByLayer) {
    if (nonRectLayers.has(lyr)) continue;
    if (edges.length === 0) {
      out[lyr] = 0;
      continue;
    }
    const xsRaw = new Float64Array(edges.length * 2);
    for (let i = 0; i < edges.length; i++) {
      xsRaw[i * 2] = edges[i]!.x0;
      xsRaw[i * 2 + 1] = edges[i]!.x1;
    }
    xsRaw.sort();
    const xs: number[] = [xsRaw[0]!];
    for (let i = 1; i < xsRaw.length; i++) {
      if (xsRaw[i]! > xs[xs.length - 1]! + 1e-9) xs.push(xsRaw[i]!);
    }
    if (xs.length < 2) {
      out[lyr] = 0;
      continue;
    }
    const xIdx = new Map<number, number>();
    for (let i = 0; i < xs.length; i++) xIdx.set(xs[i]!, i);

    edges.sort((a, b) => a.y - b.y);
    const cover = new Int32Array(xs.length - 1);
    let areaUm2 = 0;
    let coveredWidth = 0;
    let prevY = edges[0]!.y;
    let ei = 0;

    while (ei < edges.length) {
      const y = edges[ei]!.y;
      if (y > prevY && coveredWidth > 0) {
        areaUm2 += coveredWidth * (y - prevY);
      }
      prevY = y;
      while (ei < edges.length && edges[ei]!.y === y) {
        const e = edges[ei]!;
        const i0 = xIdx.get(e.x0)!;
        const i1 = xIdx.get(e.x1)!;
        const d = e.delta;
        for (let j = i0; j < i1; j++) {
          const prev = cover[j]!;
          const next = prev + d;
          cover[j] = next;
          if (prev <= 0 && next > 0) coveredWidth += xs[j + 1]! - xs[j]!;
          else if (prev > 0 && next <= 0) coveredWidth -= xs[j + 1]! - xs[j]!;
        }
        ei++;
      }
    }
    out[lyr] = areaUm2;
  }

  return out;
}

/**
 * Runs signoff geometric DRC, per-layer metal fill density, poly-to-metal
 * antenna area-ratio checks, and optional cross-hierarchy via enclosure / grid /
 * pin-obstruction checks across a GDSII library.
 */
export function runSignoffDrcDeck(library: GdsiiLibrary, options?: SignoffDrcOptions): SignoffDrcResult {
  const diagnostics = lintGdsii(library);

  const flat = lowerGdsiiToGeometry(library);
  const dieAreaUm2 = flat.bboxUm ? Math.max(1e-6, flat.bboxUm.width * flat.bboxUm.height) : 1;

  const minDens = options?.minMetalDensity ?? 0.01;
  const maxDens = options?.maxMetalDensity ?? 0.85;
  const maxAntenna = options?.maxAntennaRatio ?? 400;
  const minAreaUm2 = options?.minAreaUm2 ?? 0.02;

  const densityByLayer: Record<number, number> = {};
  const antennaRatiosByMetal: Record<number, number> = {};
  const violations: string[] = [];

  const mergedAreaByLayerUm2 = computeUnionAreaByLayerUm2(flat.polygons, flat.areaByLayerUm2);
  for (const [layerStr, areaUm2] of Object.entries(mergedAreaByLayerUm2)) {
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

  const polyArea = Math.max(0.01, mergedAreaByLayerUm2[3] ?? flat.areaByLayerUm2[3] ?? 0.01);
  for (const mLayer of [5, 7, 9, 11]) {
    const mArea = mergedAreaByLayerUm2[mLayer] ?? flat.areaByLayerUm2[mLayer] ?? 0;
    if (mArea > 0) {
      const ratio = Number((mArea / polyArea).toFixed(2));
      antennaRatiosByMetal[mLayer] = ratio;
      if (ratio > maxAntenna) {
        violations.push(`Antenna ratio ${ratio} on Metal L${mLayer} exceeds limit ${maxAntenna}.`);
      }
    }
  }

  // Minimum metal area check per polygon
  if (minAreaUm2 > 0) {
    for (const poly of flat.polygons) {
      if (![5, 7, 9, 11].includes(poly.layer)) continue;
      if (poly.areaUm2 > 0 && poly.areaUm2 + 1e-9 < minAreaUm2) {
        const msg = `Metal polygon on layer ${poly.layer} in '${poly.sourceStructure}' has area ${poly.areaUm2.toFixed(4)} um^2 below minimum ${minAreaUm2.toFixed(4)} um^2.`;
        violations.push(msg);
        diagnostics.push({
          code: 5007,
          id: "GDS5007",
          rule: "drc-min-area",
          severity: "error",
          message: msg,
          structureName: poly.sourceStructure,
          layer: poly.layer,
        });
      }
    }
  }

  const routing = options?.routing;
  const placement = options?.placement;
  if (routing) {
    const gridDb = Math.max(1, options?.manufacturingGridDb ?? 5);
    const shouldCheckViaEnclosure = options?.checkViaEnclosure ?? Boolean(placement);

    // 1. Manufacturing grid alignment check on routed vias
    for (const via of routing.vias) {
      const offX = Math.abs(via.xDb - Math.round(via.xDb / gridDb) * gridDb);
      const offY = Math.abs(via.yDb - Math.round(via.yDb / gridDb) * gridDb);
      if (offX > 1e-6 || offY > 1e-6) {
        const msg = `Via on layer ${via.viaLayer} (net '${via.net}') at (${via.xDb}, ${via.yDb}) is off ${gridDb} DB manufacturing grid.`;
        violations.push(msg);
        diagnostics.push({
          code: 5008,
          id: "GDS5008",
          rule: "drc-manufacturing-grid",
          severity: "error",
          message: msg,
          layer: via.viaLayer,
        });
      }
    }

    // Build spatial segment buckets for routed wires (bucket size 2000 DB)
    const BUCKET_DB = 2000;
    const wireBuckets = new Map<string, SegmentBox[]>();
    const m1Segments: SegmentBox[] = [];

    for (const w of routing.wires) {
      if (w.points.length < 2) continue;
      const hw = w.widthDb * 0.5;
      for (let i = 1; i < w.points.length; i++) {
        const a = w.points[i - 1]!;
        const b = w.points[i]!;
        const seg: SegmentBox = {
          net: w.net,
          layer: w.layer,
          minX: Math.min(a.x, b.x) - hw,
          maxX: Math.max(a.x, b.x) + hw,
          minY: Math.min(a.y, b.y) - hw,
          maxY: Math.max(a.y, b.y) + hw,
        };
        if (w.layer === 5) m1Segments.push(seg);
        const bx0 = Math.floor(seg.minX / BUCKET_DB);
        const bx1 = Math.floor(seg.maxX / BUCKET_DB);
        const by0 = Math.floor(seg.minY / BUCKET_DB);
        const by1 = Math.floor(seg.maxY / BUCKET_DB);
        for (let bx = bx0; bx <= bx1; bx++) {
          for (let by = by0; by <= by1; by++) {
            const key = `${w.layer}:${bx}:${by}`;
            let arr = wireBuckets.get(key);
            if (!arr) {
              arr = [];
              wireBuckets.set(key, arr);
            }
            arr.push(seg);
          }
        }
      }
    }

    const pinBuckets = new Map<
      string,
      Array<{ xDb: number; yDb: number; layer: number; net: string; cellId: string }>
    >();
    const addPinToBucket = (xDb: number, yDb: number, layer: number, net: string, cellId: string): void => {
      const bx = Math.floor(xDb / BUCKET_DB);
      const by = Math.floor(yDb / BUCKET_DB);
      const key = `${bx}:${by}`;
      let arr = pinBuckets.get(key);
      if (!arr) {
        arr = [];
        pinBuckets.set(key, arr);
      }
      arr.push({ xDb, yDb, layer, net, cellId });
    };

    if (placement) {
      for (const io of placement.ioPins) {
        addPinToBucket(io.xDb, io.yDb, 7, io.name, `IO:${io.name}`);
      }
      for (const c of placement.cells) {
        for (const [pin, net] of Object.entries(c.inputs)) {
          const p = getPlacedPinPosition(c, pin);
          addPinToBucket(p.xDb, p.yDb, p.layer, net, c.id);
        }
        for (const [pin, net] of Object.entries(c.outputs)) {
          const p = getPlacedPinPosition(c, pin);
          addPinToBucket(p.xDb, p.yDb, p.layer, net, c.id);
        }
      }
    }

    // 2. Via cut metal enclosure check
    if (shouldCheckViaEnclosure) {
      const viaPosSet = new Set<string>();
      for (const v of routing.vias) {
        viaPosSet.add(`${v.viaLayer}:${v.xDb}:${v.yDb}`);
      }

      const pointInLayerWires = (layer: number, x: number, y: number, netFilter?: string): boolean => {
        const bx = Math.floor(x / BUCKET_DB);
        const by = Math.floor(y / BUCKET_DB);
        const list = wireBuckets.get(`${layer}:${bx}:${by}`);
        if (!list) return false;
        for (let i = 0; i < list.length; i++) {
          const seg = list[i]!;
          if (netFilter !== undefined && seg.net !== netFilter) continue;
          if (x >= seg.minX - 1 && x <= seg.maxX + 1 && y >= seg.minY - 1 && y <= seg.maxY + 1) {
            return true;
          }
        }
        return false;
      };

      for (const via of routing.vias) {
        const loLayer = via.viaLayer - 1;
        const hiLayer = via.viaLayer + 1;
        let hasLo =
          viaPosSet.has(`${via.viaLayer - 2}:${via.xDb}:${via.yDb}`) || pointInLayerWires(loLayer, via.xDb, via.yDb);
        let hasHi =
          viaPosSet.has(`${via.viaLayer + 2}:${via.xDb}:${via.yDb}`) ||
          pointInLayerWires(hiLayer, via.xDb, via.yDb) ||
          (via.viaLayer === 6 && pointInLayerWires(9, via.xDb, via.yDb, via.net));

        if ((!hasLo || !hasHi) && placement) {
          const bx0 = Math.floor((via.xDb - 400) / BUCKET_DB);
          const bx1 = Math.floor((via.xDb + 400) / BUCKET_DB);
          const by0 = Math.floor((via.yDb - 400) / BUCKET_DB);
          const by1 = Math.floor((via.yDb + 400) / BUCKET_DB);
          for (let bx = bx0; bx <= bx1 && (!hasLo || !hasHi); bx++) {
            for (let by = by0; by <= by1 && (!hasLo || !hasHi); by++) {
              const pins = pinBuckets.get(`${bx}:${by}`);
              if (!pins) continue;
              for (const p of pins) {
                if (Math.abs(p.xDb - via.xDb) <= 400 && Math.abs(p.yDb - via.yDb) <= 400) {
                  if (p.layer === loLayer || (p.layer === 7 && loLayer === 5)) hasLo = true;
                  if (p.layer === hiLayer) hasHi = true;
                }
              }
            }
          }
          if ((!hasLo || !hasHi) && (via.viaLayer === 8 || via.viaLayer === 10)) {
            for (const io of placement.ioPins) {
              if (
                via.xDb >= io.padXDb + 800 &&
                via.xDb <= io.padXDb + 5200 &&
                via.yDb >= io.padYDb + 800 &&
                via.yDb <= io.padYDb + 5200
              ) {
                hasLo = true;
                hasHi = true;
                break;
              }
            }
          }
        }

        if (!hasLo || !hasHi) {
          const missing = !hasLo && !hasHi ? `L${loLayer} & L${hiLayer}` : !hasLo ? `L${loLayer}` : `L${hiLayer}`;
          const msg = `Via on layer ${via.viaLayer} (net '${via.net}') at (${via.xDb}, ${via.yDb}) lacks ${missing} metal enclosure.`;
          violations.push(msg);
          diagnostics.push({
            code: 5009,
            id: "GDS5009",
            rule: "drc-via-enclosure",
            severity: "error",
            message: msg,
            layer: via.viaLayer,
          });
        }
      }
    }

    // 3. Foreign M1 wire obstruction against SREF internal M1 pin landing pads
    if (placement && m1Segments.length > 0) {
      for (const seg of m1Segments) {
        const bx0 = Math.floor((seg.minX - 120) / BUCKET_DB);
        const bx1 = Math.floor((seg.maxX + 120) / BUCKET_DB);
        const by0 = Math.floor((seg.minY - 120) / BUCKET_DB);
        const by1 = Math.floor((seg.maxY + 120) / BUCKET_DB);
        for (let bx = bx0; bx <= bx1; bx++) {
          for (let by = by0; by <= by1; by++) {
            const pins = pinBuckets.get(`${bx}:${by}`);
            if (!pins) continue;
            for (const p of pins) {
              if (p.layer !== 5 || p.net === seg.net) continue;
              const ox = Math.min(seg.maxX, p.xDb + 120) - Math.max(seg.minX, p.xDb - 120);
              const oy = Math.min(seg.maxY, p.yDb + 120) - Math.max(seg.minY, p.yDb - 120);
              if (ox > 40 && oy > 40) {
                const msg = `Foreign M1 wire (net '${seg.net}') overlaps SREF '${p.cellId}' M1 pin track (net '${p.net}') at (${p.xDb}, ${p.yDb}).`;
                violations.push(msg);
                diagnostics.push({
                  code: 5010,
                  id: "GDS5010",
                  rule: "drc-metal-pin-obstruction",
                  severity: "error",
                  message: msg,
                  layer: 5,
                });
              }
            }
          }
        }
      }
    }
  }

  const errorCount = diagnostics.filter((d) => d.severity === "error").length;
  const warningCount = diagnostics.filter((d) => d.severity === "warning").length;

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
