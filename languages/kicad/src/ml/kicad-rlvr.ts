// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — KiCad RLVR Environment, Multi-Domain Hypergraph Compiler,
 * and Deterministic Synthetic Fault-Repair Dataset Generator.
 */

import {
  DEFAULT_DESIGN_RULES,
  runDRC,
  type DRCPad,
  type DRCResult,
  type DesignRules,
  type Point2D,
  type RenderTrace,
  type RenderVia,
} from "@modelscript/cad/ecad";
import { Xoshiro256ss, type RlvrDiagnostic, type RlvrGateResult } from "@modelscript/runtime";
import { kicadBoardToPcbLayout } from "../cad-bridge.js";
import { exportToKiCadPcb } from "../export.js";
import { checkKiCadDiffPairSkew, lintKiCadBoard } from "../lints/index.js";
import { extractAdjacentTraceCoupling, extractBoardParasitics, type TraceCouplingEntry } from "../parasitics.js";
import { parseKiCadBoard } from "../parser/kicad-parser.js";
import type { KiCadBoard, KiCadDiagnostic, KiCadSchematic, KiCadSegment, KiCadZone } from "../types.js";
import { pourBoardCopperZones } from "../zone-fill.js";

// ─────────────────────────────────────────────────────────────────────────────
// Shared Helpers
// ─────────────────────────────────────────────────────────────────────────────

const DEFAULT_MAX_SKEW_MM = 0.5;
const DEFAULT_MAX_CROSSTALK_NEXT = 0.2;

function finiteOrZero(n: number): number {
  return Number.isFinite(n) ? n : 0;
}

function pointInPolygon(x: number, y: number, vertices: readonly [number, number][]): boolean {
  const n = vertices.length;
  if (n < 3) return false;
  let inside = false;
  for (let i = 0, j = n - 1; i < n; j = i++) {
    const vi = vertices[i]!;
    const vj = vertices[j]!;
    const xi = vi[0];
    const yi = vi[1];
    const xj = vj[0];
    const yj = vj[1];
    if (yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi) {
      inside = !inside;
    }
  }
  return inside;
}

function computePolygonAreaAndCentroid(vertices: readonly [number, number][]): {
  areaMm2: number;
  cx: number;
  cy: number;
} {
  const n = vertices.length;
  if (n === 0) return { areaMm2: 0, cx: 0, cy: 0 };
  if (n < 3) {
    let sx = 0;
    let sy = 0;
    for (const v of vertices) {
      sx += v[0];
      sy += v[1];
    }
    return { areaMm2: 0, cx: sx / n, cy: sy / n };
  }
  let signedTwiceArea = 0;
  let cxSum = 0;
  let cySum = 0;
  for (let i = 0; i < n; i++) {
    const a = vertices[i]!;
    const b = vertices[(i + 1) % n]!;
    const cross = a[0] * b[1] - b[0] * a[1];
    signedTwiceArea += cross;
    cxSum += (a[0] + b[0]) * cross;
    cySum += (a[1] + b[1]) * cross;
  }
  const area = Math.abs(signedTwiceArea) * 0.5;
  if (Math.abs(signedTwiceArea) < 1e-9) {
    let sx = 0;
    let sy = 0;
    for (const v of vertices) {
      sx += v[0];
      sy += v[1];
    }
    return { areaMm2: 0, cx: sx / n, cy: sy / n };
  }
  return {
    areaMm2: area,
    cx: cxSum / (3 * signedTwiceArea),
    cy: cySum / (3 * signedTwiceArea),
  };
}

function runDrcOnBoard(board: KiCadBoard, rules: DesignRules): DRCResult {
  const layout = kicadBoardToPcbLayout(board);
  const traces: RenderTrace[] = layout.traces.map((t) => ({
    points: [
      { x: t.start[0], y: t.start[1] },
      { x: t.end[0], y: t.end[1] },
    ],
    width: t.width,
    layer: t.layer,
    netId: t.net,
    selected: false,
  }));

  for (const arc of layout.arcs ?? []) {
    traces.push({
      points: [
        { x: arc.start[0], y: arc.start[1] },
        { x: arc.mid[0], y: arc.mid[1] },
        { x: arc.end[0], y: arc.end[1] },
      ],
      width: arc.width,
      layer: arc.layer,
      netId: arc.net,
      selected: false,
    });
  }

  const compPinsMap = new Map<string, string[]>();
  for (const comp of layout.netlist.components) {
    compPinsMap.set(comp.name, comp.pins);
  }
  const compPinCounter = new Map<string, number>();

  const pads: DRCPad[] = layout.pads.map((p) => {
    const idx = compPinCounter.get(p.component) ?? 0;
    compPinCounter.set(p.component, idx + 1);
    const pins = compPinsMap.get(p.component);
    const pinName = pins?.[idx] ?? String(idx + 1);
    return {
      center: { x: p.center[0], y: p.center[1] },
      width: p.width,
      height: p.height,
      shape: p.shape,
      layer: p.layer,
      netId: p.net,
      component: p.component,
      pinName,
      selected: false,
      ...(p.layers !== undefined ? { layers: p.layers } : {}),
      ...(p.plated !== undefined ? { plated: p.plated } : {}),
    };
  });

  const vias: RenderVia[] = layout.vias.map((v) => ({
    center: { x: v.center[0], y: v.center[1] },
    outerRadius: v.drill / 2 + v.annularRing,
    drillRadius: v.drill / 2,
    netId: v.net,
    selected: false,
  }));

  const boardOutline: Point2D[] = (layout.outline?.vertices ?? []).map(([x, y]) => ({ x, y }));
  const outlineHoles: Point2D[][] | undefined = layout.outline?.holes?.map((hole) => hole.map(([x, y]) => ({ x, y })));
  const expectedNets = new Map(layout.netlist.nets.map((n) => [n.id, n.pins.map((p) => p.name)]));

  return runDRC({
    traces,
    pads,
    vias,
    boardOutline,
    rules,
    expectedNets,
    ...(outlineHoles !== undefined ? { outlineHoles } : {}),
  });
}

function countUnpouredCopperZones(board: KiCadBoard): number {
  let count = 0;
  for (const zone of board.zones) {
    if (
      zone.layer.endsWith(".Cu") &&
      zone.vertices.length >= 3 &&
      (!zone.filledPolygons || zone.filledPolygons.length === 0)
    ) {
      count++;
    }
  }
  return count;
}

function computeMinTraceWidthMm(board: KiCadBoard): number {
  let minWidth = Infinity;
  for (const seg of board.segments) {
    if (seg.width < minWidth) minWidth = seg.width;
  }
  for (const arc of board.arcs) {
    if (arc.width < minWidth) minWidth = arc.width;
  }
  return Number.isFinite(minWidth) ? minWidth : 0;
}

function computeTotalSkewExcessMm(board: KiCadBoard, maxSkewMm: number): number {
  const report = extractBoardParasitics(board);
  const netByUpper = new Map<string, number>();
  for (const [netName, sum] of Object.entries(report.nets)) {
    if (netName && netName !== "__UNASSIGNED__") {
      netByUpper.set(netName.toUpperCase(), sum.totalLengthMm);
    }
  }
  const seenPairs = new Set<string>();
  const suffixes: ReadonlyArray<[string, string]> = [
    ["_P", "_N"],
    ["_DP", "_DN"],
    ["+", "-"],
  ];
  let excess = 0;
  for (const [upperP, lenP] of netByUpper) {
    for (const [posSuf, negSuf] of suffixes) {
      if (!upperP.endsWith(posSuf)) continue;
      const base = upperP.slice(0, upperP.length - posSuf.length);
      if (!base || seenPairs.has(base)) continue;
      const lenN = netByUpper.get(`${base}${negSuf}`);
      if (lenN === undefined) continue;
      seenPairs.add(base);
      const skewMm = Math.abs(lenP - lenN);
      if (skewMm > maxSkewMm) {
        excess += skewMm - maxSkewMm;
      }
    }
  }
  return excess;
}

function toRlvrDiagnostics(diags: readonly KiCadDiagnostic[]): RlvrDiagnostic[] {
  return diags.map((d) => ({
    code: d.code,
    severity: d.severity,
    message: d.message,
  }));
}

function cloneBoard(board: KiCadBoard): KiCadBoard {
  return structuredClone(board);
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. KiCad RLVR Environment
// ─────────────────────────────────────────────────────────────────────────────

export type KiCadRlvrAction =
  | { type: "set_trace_width"; net: string; widthMm: number }
  | { type: "scale_net_length"; net: string; factor: number }
  | { type: "pour_zones"; clearanceMm?: number }
  | { type: "replace_source"; source: string }
  | { type: "submit" };

export interface KiCadRlvrObservation {
  drcErrorCount: number;
  drcWarningCount: number;
  lintCount: number;
  skewCount: number;
  maxCrosstalkNext: number;
  unpouredZoneCount: number;
  minTraceWidthMm: number;
  diagnostics: RlvrDiagnostic[];
}

export interface KiCadRlvrStepResult {
  observation: KiCadRlvrObservation;
  reward: number;
  done: boolean;
  certified: boolean;
  gates: RlvrGateResult[];
}

export interface KiCadRlvrOptions {
  minTraceWidthMm?: number;
  maxSkewMm?: number;
  maxCrosstalkNext?: number;
  minClearanceMm?: number;
}

/**
 * Interactive multi-turn Reinforcement Learning with Verifiable Rewards (RLVR)
 * environment for KiCad PCB design repair & physical signoff.
 */
export class KiCadRlvrEnvironment {
  private readonly initialSource: string;
  private readonly minTraceWidthMmBudget: number;
  private readonly maxSkewMmBudget: number;
  private readonly maxCrosstalkNextBudget: number;
  private readonly minClearanceMmBudget: number;
  private source: string;
  private board: KiCadBoard;

  constructor(initialSource: string, options?: KiCadRlvrOptions) {
    this.initialSource = initialSource;
    this.minTraceWidthMmBudget = options?.minTraceWidthMm ?? DEFAULT_DESIGN_RULES.minTraceWidth;
    this.maxSkewMmBudget = options?.maxSkewMm ?? DEFAULT_MAX_SKEW_MM;
    this.maxCrosstalkNextBudget = options?.maxCrosstalkNext ?? DEFAULT_MAX_CROSSTALK_NEXT;
    this.minClearanceMmBudget = options?.minClearanceMm ?? DEFAULT_DESIGN_RULES.minClearance;
    this.source = initialSource;
    this.board = parseKiCadBoard(initialSource);
  }

  /** Resets the environment back to `initialSource` and returns the initial observation. */
  public reset(): KiCadRlvrObservation {
    this.source = this.initialSource;
    this.board = parseKiCadBoard(this.initialSource);
    return this.evaluate().observation;
  }

  /** Returns the current parsed `KiCadBoard`. */
  public getBoard(): KiCadBoard {
    return this.board;
  }

  /** Returns the current serialized `.kicad_pcb` source. */
  public getSource(): string {
    return this.source;
  }

  /** Applies an edit or submission action and evaluates all 5 physical gates. */
  public step(action: KiCadRlvrAction): KiCadRlvrStepResult {
    switch (action.type) {
      case "set_trace_width": {
        if (Number.isFinite(action.widthMm) && action.widthMm > 0) {
          const mutated = cloneBoard(this.board);
          for (const seg of mutated.segments) {
            if (action.net === "*" || seg.netName === action.net) {
              seg.width = action.widthMm;
            }
          }
          for (const arc of mutated.arcs) {
            if (action.net === "*" || arc.netName === action.net) {
              arc.width = action.widthMm;
            }
          }
          this.syncBoard(mutated);
        }
        break;
      }
      case "scale_net_length": {
        if (Number.isFinite(action.factor) && action.factor > 0) {
          const mutated = cloneBoard(this.board);
          const matchingSegs = mutated.segments.filter((s) => s.netName === action.net);
          const matchingArcs = mutated.arcs.filter((a) => a.netName === action.net);
          const anchor = matchingSegs[0]?.start ?? matchingArcs[0]?.start;
          if (anchor) {
            const [ax, ay] = anchor;
            const scalePt = (pt: [number, number]): [number, number] => [
              ax + action.factor * (pt[0] - ax),
              ay + action.factor * (pt[1] - ay),
            ];
            for (const seg of matchingSegs) {
              seg.start = scalePt(seg.start);
              seg.end = scalePt(seg.end);
            }
            for (const arc of matchingArcs) {
              arc.start = scalePt(arc.start);
              arc.mid = scalePt(arc.mid);
              arc.end = scalePt(arc.end);
            }
            this.syncBoard(mutated);
          }
        }
        break;
      }
      case "pour_zones": {
        const poured = pourBoardCopperZones(
          this.board,
          action.clearanceMm !== undefined ? { clearanceMm: action.clearanceMm } : undefined,
        );
        this.syncBoard(poured);
        break;
      }
      case "replace_source": {
        this.source = action.source;
        this.board = parseKiCadBoard(action.source);
        break;
      }
      case "submit": {
        break;
      }
    }

    const evaluation = this.evaluate();
    return {
      observation: evaluation.observation,
      reward: evaluation.reward,
      done: action.type === "submit",
      certified: evaluation.certified,
      gates: evaluation.gates,
    };
  }

  private syncBoard(mutatedBoard: KiCadBoard): void {
    const layout = kicadBoardToPcbLayout(mutatedBoard);
    const nextSource = exportToKiCadPcb(layout);
    this.source = nextSource;
    this.board = parseKiCadBoard(nextSource);
  }

  private evaluate(): {
    observation: KiCadRlvrObservation;
    reward: number;
    certified: boolean;
    gates: RlvrGateResult[];
  } {
    const t0 = performance.now();
    const rules: DesignRules = {
      ...DEFAULT_DESIGN_RULES,
      minTraceWidth: this.minTraceWidthMmBudget,
      minClearance: this.minClearanceMmBudget,
    };
    const drc = runDrcOnBoard(this.board, rules);
    const drcElapsed = Math.max(0, performance.now() - t0);

    const drcErrors = drc.violations.filter((v) => v.severity === "error");
    const drcWarnings = drc.violations.filter((v) => v.severity === "warning");

    const t1 = performance.now();
    const boardLints = lintKiCadBoard(this.board);
    const lintElapsed = Math.max(0, performance.now() - t1);

    const t2 = performance.now();
    const skewDiags = checkKiCadDiffPairSkew(this.board, this.maxSkewMmBudget);
    const skewElapsed = Math.max(0, performance.now() - t2);

    const t3 = performance.now();
    const couplings = extractAdjacentTraceCoupling(this.board);
    const crosstalkElapsed = Math.max(0, performance.now() - t3);

    const t4 = performance.now();
    const unpouredZoneCount = countUnpouredCopperZones(this.board);
    const zoneElapsed = Math.max(0, performance.now() - t4);

    const maxCrosstalkNext = couplings.reduce((mx, c) => Math.max(mx, c.nextCoeff), 0);
    const minTraceWidthMm = computeMinTraceWidthMm(this.board);

    const drcRlvrDiags: RlvrDiagnostic[] = drc.violations.map((v) => ({
      code: v.rule,
      severity: v.severity,
      message: v.message,
    }));
    const drcErrorRlvrDiags: RlvrDiagnostic[] = drcErrors.map((v) => ({
      code: v.rule,
      severity: v.severity,
      message: v.message,
    }));
    const lintRlvrDiags = toRlvrDiagnostics(boardLints);
    const skewRlvrDiags = toRlvrDiagnostics(skewDiags);
    const crosstalkExceeding = couplings.filter((c) => c.nextCoeff > this.maxCrosstalkNextBudget);
    const crosstalkRlvrDiags: RlvrDiagnostic[] = crosstalkExceeding.map((c) => ({
      code: "crosstalk-budget",
      severity: "warning",
      message: `Adjacent trace pair '${c.netA}' / '${c.netB}' on '${c.layer}' has NEXT=${c.nextCoeff.toFixed(4)} exceeding budget ${this.maxCrosstalkNextBudget.toFixed(4)}.`,
    }));
    const zoneRlvrDiags = lintRlvrDiags.filter((d) => d.code === "K5003");

    const diagnostics: RlvrDiagnostic[] = [...drcRlvrDiags, ...lintRlvrDiags, ...skewRlvrDiags, ...crosstalkRlvrDiags];

    const observation: KiCadRlvrObservation = {
      drcErrorCount: drcErrors.length,
      drcWarningCount: drcWarnings.length,
      lintCount: boardLints.length,
      skewCount: skewDiags.length,
      maxCrosstalkNext,
      unpouredZoneCount,
      minTraceWidthMm,
      diagnostics,
    };

    const gates: RlvrGateResult[] = [
      {
        gateId: "drc_clean",
        gate: 1,
        kind: "drc",
        passed: drcErrors.length === 0,
        score: drcErrors.length === 0 ? 1 : Math.max(0, 1 - drcErrors.length * 0.25),
        weight: 0.3,
        elapsedMs: drcElapsed,
        diagnostics: drcErrorRlvrDiags,
        details: {
          errorCount: drcErrors.length,
          warningCount: drcWarnings.length,
        },
      },
      {
        gateId: "lint_clean",
        gate: 2,
        kind: "lint",
        passed: boardLints.length === 0,
        score: boardLints.length === 0 ? 1 : Math.max(0, 1 - boardLints.length * 0.25),
        weight: 0.2,
        elapsedMs: lintElapsed,
        diagnostics: lintRlvrDiags,
        details: { lintCount: boardLints.length },
      },
      {
        gateId: "diff_pair_skew",
        gate: 3,
        kind: "signal_integrity",
        passed: skewDiags.length === 0,
        score: skewDiags.length === 0 ? 1 : Math.max(0, 1 - skewDiags.length * 0.35),
        weight: 0.2,
        elapsedMs: skewElapsed,
        diagnostics: skewRlvrDiags,
        details: { skewCount: skewDiags.length, maxSkewMm: this.maxSkewMmBudget },
      },
      {
        gateId: "crosstalk_budget",
        gate: 4,
        kind: "crosstalk",
        passed: maxCrosstalkNext <= this.maxCrosstalkNextBudget,
        score:
          maxCrosstalkNext <= this.maxCrosstalkNextBudget
            ? 1
            : Math.max(
                0,
                1 - (maxCrosstalkNext - this.maxCrosstalkNextBudget) / Math.max(0.01, this.maxCrosstalkNextBudget),
              ),
        weight: 0.15,
        elapsedMs: crosstalkElapsed,
        diagnostics: crosstalkRlvrDiags,
        details: { maxCrosstalkNext, budget: this.maxCrosstalkNextBudget },
      },
      {
        gateId: "zones_poured",
        gate: 5,
        kind: "zone_pour",
        passed: unpouredZoneCount === 0,
        score: unpouredZoneCount === 0 ? 1 : Math.max(0, 1 - unpouredZoneCount * 0.5),
        weight: 0.15,
        elapsedMs: zoneElapsed,
        diagnostics: zoneRlvrDiags,
        details: { unpouredZoneCount },
      },
    ];

    const certified = gates.every((g) => g.passed);
    const skewExcessMm = computeTotalSkewExcessMm(this.board, this.maxSkewMmBudget);
    const crosstalkExcess = Math.max(0, maxCrosstalkNext - this.maxCrosstalkNextBudget);
    const widthDeficitMm =
      minTraceWidthMm > 0 && minTraceWidthMm < this.minTraceWidthMmBudget
        ? this.minTraceWidthMmBudget - minTraceWidthMm
        : 0;

    const reward =
      (certified ? 1.0 : 0.0) -
      drcErrors.length * 0.3 -
      Math.min(0.1, drcWarnings.length * 0.01) -
      boardLints.length * 0.15 -
      skewDiags.length * 0.25 -
      skewExcessMm * 0.02 -
      unpouredZoneCount * 0.25 -
      (crosstalkExcess > 0 ? crosstalkExcess * 2.0 + 0.1 : 0) -
      widthDeficitMm * 0.5;

    return { observation, reward, certified, gates };
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. ECAD Multi-Domain Hypergraph Dataset Compiler
// ─────────────────────────────────────────────────────────────────────────────

export interface KiCadHypergraphNode {
  id: string;
  kind: "footprint" | "pad" | "segment" | "via" | "zone" | "symbol";
  label: string;
  features: number[];
  net?: string;
  layer?: string;
}

export interface KiCadHypergraphEdge {
  id: string;
  kind: "electrical_net" | "crosstalk_pair" | "sch_pcb_link" | "zone_containment";
  nodeIds: string[];
  weight: number;
  metadata?: Record<string, string | number>;
}

export interface KiCadTrainingHypergraph {
  nodes: KiCadHypergraphNode[];
  edges: KiCadHypergraphEdge[];
  labels: {
    totalLengthMm: number;
    skewDiagnosticsCount: number;
    lintCodes: string[];
    netCount: number;
  };
}

function padMatchesZoneLayer(
  padLayers: readonly string[],
  fpLayer: string,
  padType: string,
  zoneLayer: string,
): boolean {
  if (padLayers.length === 0) return fpLayer === zoneLayer;
  if (padLayers.includes(zoneLayer)) return true;
  if (zoneLayer.endsWith(".Cu") && padLayers.includes("*.Cu")) return true;
  if (
    padType === "thru_hole" &&
    zoneLayer.endsWith(".Cu") &&
    padLayers.includes("F.Cu") &&
    padLayers.includes("B.Cu")
  ) {
    return true;
  }
  return false;
}

function viaMatchesZoneLayer(viaLayers: readonly string[], zoneLayer: string): boolean {
  if (viaLayers.length === 0 || viaLayers.includes("*.Cu") || viaLayers.includes(zoneLayer)) return true;
  if (viaLayers.includes("F.Cu") && viaLayers.includes("B.Cu") && zoneLayer.endsWith(".Cu")) return true;
  return false;
}

/**
 * Compiles a `KiCadBoard` (and optional paired `KiCadSchematic`) into a
 * multi-domain ECAD training hypergraph with physics-grounded node features,
 * electrical/crosstalk/schematic/zone hyperedges, and board-level labels.
 */
export function compileKiCadHypergraph(board: KiCadBoard, schematic?: KiCadSchematic): KiCadTrainingHypergraph {
  const nodes: KiCadHypergraphNode[] = [];
  const edges: KiCadHypergraphEdge[] = [];

  const parasitics = extractBoardParasitics(board);
  const couplings = extractAdjacentTraceCoupling(board);
  const skewDiags = checkKiCadDiffPairSkew(board);
  const lintDiags = lintKiCadBoard(board);

  const netNodeMap = new Map<string, string[]>();
  const addNodeToNet = (netName: string, nodeId: string): void => {
    if (!netName) return;
    let list = netNodeMap.get(netName);
    if (!list) {
      list = [];
      netNodeMap.set(netName, list);
    }
    list.push(nodeId);
  };

  const fpNodeByRef = new Map<string, { id: string; value: string; padCount: number }>();
  const padEntries: Array<{
    id: string;
    pos: [number, number];
    layers: readonly string[];
    fpLayer: string;
    padType: string;
  }> = [];

  // 1. Footprints & Pads
  for (let fi = 0; fi < board.footprints.length; fi++) {
    const fp = board.footprints[fi]!;
    const fpLabel = fp.refDes || fp.libId || `FP_${fi}`;
    const fpId = `fp:${fi}:${fpLabel}`;
    nodes.push({
      id: fpId,
      kind: "footprint",
      label: fpLabel,
      features: [
        finiteOrZero(fp.at[0]),
        finiteOrZero(fp.at[1]),
        finiteOrZero(fp.rotation),
        finiteOrZero(fp.pads.length),
        fp.dnp ? 1 : 0,
        finiteOrZero(fp.bodySizeMm?.[0] ?? 0),
        finiteOrZero(fp.bodySizeMm?.[1] ?? 0),
      ],
      ...(fp.layer ? { layer: fp.layer } : {}),
    });

    if (fp.refDes && !fpNodeByRef.has(fp.refDes)) {
      fpNodeByRef.set(fp.refDes, { id: fpId, value: fp.value, padCount: fp.pads.length });
    }

    for (let pi = 0; pi < fp.pads.length; pi++) {
      const pad = fp.pads[pi]!;
      const padId = `pad:${fi}:${pi}:${fpLabel}.${pad.number}`;
      const padLayer = pad.layers[0] ?? fp.layer;
      nodes.push({
        id: padId,
        kind: "pad",
        label: `${fpLabel}.${pad.number}`,
        features: [
          finiteOrZero(pad.boardPos[0]),
          finiteOrZero(pad.boardPos[1]),
          finiteOrZero(pad.size[0]),
          finiteOrZero(pad.size[1]),
          finiteOrZero(pad.drill),
          finiteOrZero(pad.rotation),
          pad.padType === "thru_hole" ? 1 : 0,
        ],
        ...(pad.netName ? { net: pad.netName } : {}),
        ...(padLayer ? { layer: padLayer } : {}),
      });
      addNodeToNet(pad.netName, padId);
      padEntries.push({
        id: padId,
        pos: pad.boardPos,
        layers: pad.layers,
        fpLayer: fp.layer,
        padType: pad.padType,
      });
    }
  }

  // 2. Segments
  const segIdsByNetLayer = new Map<string, string[]>();
  const segEntries: Array<{ id: string; start: [number, number]; end: [number, number]; layer: string }> = [];
  for (let si = 0; si < board.segments.length; si++) {
    const seg = board.segments[si]!;
    const traceP = parasitics.traces[si];
    const lenMm = traceP?.lengthMm ?? Math.hypot(seg.end[0] - seg.start[0], seg.end[1] - seg.start[1]);
    const segId = `seg:${si}`;
    nodes.push({
      id: segId,
      kind: "segment",
      label: `${seg.netName || "__UNASSIGNED__"}@${seg.layer}#${si}`,
      features: [
        finiteOrZero(seg.start[0]),
        finiteOrZero(seg.start[1]),
        finiteOrZero(seg.end[0]),
        finiteOrZero(seg.end[1]),
        finiteOrZero(lenMm),
        finiteOrZero(seg.width),
        finiteOrZero(traceP?.impedanceOhm ?? 0),
        finiteOrZero(traceP?.resistanceOhm ?? 0),
      ],
      ...(seg.netName ? { net: seg.netName } : {}),
      ...(seg.layer ? { layer: seg.layer } : {}),
    });
    addNodeToNet(seg.netName, segId);
    segEntries.push({ id: segId, start: seg.start, end: seg.end, layer: seg.layer });

    if (seg.netName) {
      const nlKey = `${seg.netName}\0${seg.layer}`;
      let list = segIdsByNetLayer.get(nlKey);
      if (!list) {
        list = [];
        segIdsByNetLayer.set(nlKey, list);
      }
      list.push(segId);
    }
  }

  // 3. Vias
  const viaEntries: Array<{ id: string; pos: [number, number]; layers: readonly string[] }> = [];
  for (let vi = 0; vi < board.vias.length; vi++) {
    const via = board.vias[vi]!;
    const viaId = `via:${vi}`;
    const viaLayer = via.layers[0];
    nodes.push({
      id: viaId,
      kind: "via",
      label: `${via.netName || "__UNASSIGNED__"}@via#${vi}`,
      features: [
        finiteOrZero(via.at[0]),
        finiteOrZero(via.at[1]),
        finiteOrZero(via.size),
        finiteOrZero(via.drill),
        finiteOrZero(via.layers.length),
      ],
      ...(via.netName ? { net: via.netName } : {}),
      ...(viaLayer ? { layer: viaLayer } : {}),
    });
    addNodeToNet(via.netName, viaId);
    viaEntries.push({ id: viaId, pos: via.at, layers: via.layers });
  }

  // 4. Zones + Zone Containment Hyperedges
  for (let zi = 0; zi < board.zones.length; zi++) {
    const zone = board.zones[zi]!;
    const zoneId = `zone:${zi}`;
    const geom = computePolygonAreaAndCentroid(zone.vertices);
    const isPoured = zone.filledPolygons && zone.filledPolygons.length > 0 ? 1 : 0;
    nodes.push({
      id: zoneId,
      kind: "zone",
      label: `${zone.netName || String(zone.netId)}@${zone.layer}`,
      features: [
        finiteOrZero(geom.cx),
        finiteOrZero(geom.cy),
        finiteOrZero(geom.areaMm2),
        finiteOrZero(zone.clearance ?? 0.25),
        finiteOrZero(zone.vertices.length),
        isPoured,
      ],
      ...(zone.netName ? { net: zone.netName } : {}),
      ...(zone.layer ? { layer: zone.layer } : {}),
    });
    addNodeToNet(zone.netName, zoneId);

    if (zone.vertices.length >= 3) {
      const contained: string[] = [];
      for (const pad of padEntries) {
        if (
          padMatchesZoneLayer(pad.layers, pad.fpLayer, pad.padType, zone.layer) &&
          pointInPolygon(pad.pos[0], pad.pos[1], zone.vertices)
        ) {
          contained.push(pad.id);
        }
      }
      for (const via of viaEntries) {
        if (viaMatchesZoneLayer(via.layers, zone.layer) && pointInPolygon(via.pos[0], via.pos[1], zone.vertices)) {
          contained.push(via.id);
        }
      }
      for (const seg of segEntries) {
        if (seg.layer !== zone.layer) continue;
        const midX = (seg.start[0] + seg.end[0]) * 0.5;
        const midY = (seg.start[1] + seg.end[1]) * 0.5;
        if (
          pointInPolygon(seg.start[0], seg.start[1], zone.vertices) ||
          pointInPolygon(seg.end[0], seg.end[1], zone.vertices) ||
          pointInPolygon(midX, midY, zone.vertices)
        ) {
          contained.push(seg.id);
        }
      }
      if (contained.length > 0) {
        edges.push({
          id: `zone_contain:${zi}`,
          kind: "zone_containment",
          nodeIds: [zoneId, ...contained],
          weight: finiteOrZero(contained.length),
          metadata: {
            net: zone.netName || String(zone.netId),
            layer: zone.layer,
            containedCount: contained.length,
          },
        });
      }
    }
  }

  // 5. Schematic Symbols & sch_pcb_link Hyperedges
  if (schematic) {
    const symNodesByRef = new Map<string, Array<{ id: string; value: string }>>();
    for (let syi = 0; syi < schematic.symbols.length; syi++) {
      const sym = schematic.symbols[syi]!;
      const symLabel = sym.refDes || sym.libId || `SYM_${syi}`;
      const symId = `sym:${syi}:${symLabel}`;
      nodes.push({
        id: symId,
        kind: "symbol",
        label: symLabel,
        features: [
          finiteOrZero(sym.at[0]),
          finiteOrZero(sym.at[1]),
          finiteOrZero(sym.rotation),
          finiteOrZero(sym.pins.length),
          finiteOrZero(sym.unit ?? 1),
          sym.dnp ? 1 : 0,
        ],
      });
      if (sym.refDes) {
        let group = symNodesByRef.get(sym.refDes);
        if (!group) {
          group = [];
          symNodesByRef.set(sym.refDes, group);
        }
        group.push({ id: symId, value: sym.value });
      }
    }

    for (const [refDes, symGroup] of symNodesByRef) {
      const fpEntry = fpNodeByRef.get(refDes);
      if (!fpEntry) continue;
      const valueMatch = symGroup[0]?.value === fpEntry.value ? 1 : 0;
      edges.push({
        id: `sch_pcb:${refDes}`,
        kind: "sch_pcb_link",
        nodeIds: [...symGroup.map((s) => s.id), fpEntry.id],
        weight: 1,
        metadata: {
          refDes,
          valueMatch,
          padCount: fpEntry.padCount,
        },
      });
    }
  }

  // 6. Electrical Net Hyperedges
  for (const [netName, nodeIds] of netNodeMap) {
    if (nodeIds.length === 0) continue;
    const netSummary = parasitics.nets[netName];
    const totalLen = finiteOrZero(netSummary?.totalLengthMm ?? 0);
    edges.push({
      id: `net:${netName}`,
      kind: "electrical_net",
      nodeIds: [...nodeIds],
      weight: totalLen > 0 ? totalLen : nodeIds.length,
      metadata: {
        net: netName,
        nodeCount: nodeIds.length,
        totalLengthMm: totalLen,
      },
    });
  }

  // 7. Crosstalk Pair Hyperedges
  for (let ci = 0; ci < couplings.length; ci++) {
    const c = couplings[ci]!;
    const segsA = segIdsByNetLayer.get(`${c.netA}\0${c.layer}`) ?? [];
    const segsB = segIdsByNetLayer.get(`${c.netB}\0${c.layer}`) ?? [];
    if (segsA.length === 0 || segsB.length === 0) continue;
    edges.push({
      id: `xtalk:${ci}:${c.netA}:${c.netB}:${c.layer}`,
      kind: "crosstalk_pair",
      nodeIds: [...segsA, ...segsB],
      weight: finiteOrZero(c.nextCoeff),
      metadata: {
        netA: c.netA,
        netB: c.netB,
        layer: c.layer,
        nextCoeff: finiteOrZero(c.nextCoeff),
        parallelLengthMm: finiteOrZero(c.parallelLengthMm),
        spacingMm: finiteOrZero(c.spacingMm),
      },
    });
  }

  // Board-level training labels
  let totalLengthMm = 0;
  for (const tr of parasitics.traces) {
    totalLengthMm += finiteOrZero(tr.lengthMm);
  }
  const lintCodes = Array.from(new Set(lintDiags.map((d) => d.code))).sort();
  const distinctNets = new Set<string>();
  for (const n of board.nets) {
    if (n.name) distinctNets.add(n.name);
  }
  for (const netName of netNodeMap.keys()) {
    distinctNets.add(netName);
  }

  return {
    nodes,
    edges,
    labels: {
      totalLengthMm: finiteOrZero(totalLengthMm),
      skewDiagnosticsCount: skewDiags.length,
      lintCodes,
      netCount: distinctNets.size,
    },
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Deterministic Synthetic Fault-Repair Dataset Generator
// ─────────────────────────────────────────────────────────────────────────────

export type KiCadFaultKind = "diff_pair_skew" | "unpoured_zone" | "trace_width_violation" | "crosstalk_aggressor";

export interface KiCadFaultRepairSample {
  id: string;
  faultKind: KiCadFaultKind;
  brokenSource: string;
  fixedSource: string;
  expectedCodes: string[];
  observedCodes: string[];
  verifiedFault: boolean;
  verifiedRepair: boolean;
}

const ALL_FAULT_KINDS: readonly KiCadFaultKind[] = [
  "diff_pair_skew",
  "unpoured_zone",
  "trace_width_violation",
  "crosstalk_aggressor",
];

function computeBoardBounds(board: KiCadBoard): { minX: number; minY: number; maxX: number; maxY: number } {
  let minX = Infinity;
  let minY = Infinity;
  let maxX = -Infinity;
  let maxY = -Infinity;
  const include = (x: number, y: number): void => {
    if (!Number.isFinite(x) || !Number.isFinite(y)) return;
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };
  for (const pt of board.outline) include(pt[0], pt[1]);
  for (const fp of board.footprints) {
    include(fp.at[0], fp.at[1]);
    for (const p of fp.pads) include(p.boardPos[0], p.boardPos[1]);
  }
  for (const seg of board.segments) {
    include(seg.start[0], seg.start[1]);
    include(seg.end[0], seg.end[1]);
  }
  if (!Number.isFinite(minX)) {
    return { minX: 0, minY: 0, maxX: 50, maxY: 40 };
  }
  return { minX, minY, maxX, maxY };
}

function ensureNetRegistered(board: KiCadBoard, netName: string): number {
  const existing = board.nets.find((n) => n.name === netName);
  if (existing) return existing.id;
  const maxId = board.nets.reduce((m, n) => Math.max(m, n.id), 0);
  const nextId = maxId + 1;
  board.nets.push({ id: nextId, name: netName });
  return nextId;
}

function makeUniqueNetName(board: KiCadBoard, baseName: string): string {
  const used = new Set(board.nets.map((n) => n.name));
  if (!used.has(baseName)) return baseName;
  let suffix = 1;
  while (used.has(`${baseName}_${suffix}`)) suffix++;
  return `${baseName}_${suffix}`;
}

function serializeBoardRoundTrip(board: KiCadBoard): string {
  return exportToKiCadPcb(kicadBoardToPcbLayout(board));
}

function matchCouplingPair(
  couplings: readonly TraceCouplingEntry[],
  netA: string,
  netB: string,
): TraceCouplingEntry | undefined {
  return couplings.find((c) => (c.netA === netA && c.netB === netB) || (c.netA === netB && c.netB === netA));
}

/**
 * Deterministically synthesizes paired `(brokenSource, fixedSource)` KiCad PCB
 * fault-repair samples using `Xoshiro256ss` and verifies every sample through
 * the actual `@modelscript/kicad` parser, linter, and `@modelscript/cad` DRC engine.
 */
export function generateKiCadFaultRepairDataset(
  baseBoard: KiCadBoard,
  options?: { seed?: number; count?: number; faultKinds?: KiCadFaultKind[] },
): KiCadFaultRepairSample[] {
  const seed = options?.seed ?? 1337;
  const faultKinds = options?.faultKinds && options.faultKinds.length > 0 ? options.faultKinds : ALL_FAULT_KINDS;
  const count = Math.max(0, Math.trunc(options?.count ?? faultKinds.length));
  const rng = new Xoshiro256ss(seed);
  const samples: KiCadFaultRepairSample[] = [];

  for (let i = 0; i < count; i++) {
    const faultKind = faultKinds[i % faultKinds.length]!;
    const sampleId = `${faultKind}-${seed}-${i}`;

    if (faultKind === "unpoured_zone") {
      let fixedBoard = cloneBoard(baseBoard);
      if (fixedBoard.outline.length < 3) {
        const b = computeBoardBounds(fixedBoard);
        fixedBoard.outline = [
          [b.minX, b.minY],
          [b.maxX, b.minY],
          [b.maxX, b.maxY],
          [b.minX, b.maxY],
        ];
      }
      const zoneLayer = rng.nextInt(0, 1) === 0 ? "F.Cu" : "B.Cu";
      const clearance = 0.2 + rng.nextUniform(0.05, 0.15);
      if (!fixedBoard.zones.some((z) => z.layer.endsWith(".Cu") && z.vertices.length >= 3)) {
        const b = computeBoardBounds(fixedBoard);
        const pad = 1.5;
        const gndNetId = ensureNetRegistered(fixedBoard, "GND");
        const newZone: KiCadZone = {
          netId: gndNetId,
          netName: "GND",
          layer: zoneLayer,
          clearance,
          vertices: [
            [b.minX + pad, b.minY + pad],
            [b.maxX - pad, b.minY + pad],
            [b.maxX - pad, b.maxY - pad],
            [b.minX + pad, b.maxY - pad],
          ],
        };
        fixedBoard.zones.push(newZone);
      }
      fixedBoard = pourBoardCopperZones(fixedBoard, { clearanceMm: clearance });

      const brokenBoard = cloneBoard(fixedBoard);
      const copperIndices: number[] = [];
      for (let zi = 0; zi < brokenBoard.zones.length; zi++) {
        const z = brokenBoard.zones[zi]!;
        if (z.layer.endsWith(".Cu") && z.vertices.length >= 3) {
          copperIndices.push(zi);
        }
      }
      const targetZoneIdx = copperIndices[rng.nextInt(0, copperIndices.length - 1)]!;
      const targetZone = brokenBoard.zones[targetZoneIdx]!;
      delete targetZone.filledPolygons;

      const brokenSource = serializeBoardRoundTrip(brokenBoard);
      const fixedSource = serializeBoardRoundTrip(fixedBoard);
      const brokenLints = lintKiCadBoard(parseKiCadBoard(brokenSource));
      const fixedLints = lintKiCadBoard(parseKiCadBoard(fixedSource));
      const observedCodes = Array.from(new Set(brokenLints.map((d) => d.code)));

      samples.push({
        id: sampleId,
        faultKind,
        brokenSource,
        fixedSource,
        expectedCodes: ["K5003"],
        observedCodes,
        verifiedFault: observedCodes.includes("K5003"),
        verifiedRepair: !fixedLints.some((d) => d.code === "K5003"),
      });
      continue;
    }

    if (faultKind === "diff_pair_skew") {
      const fixedBoard = pourBoardCopperZones(cloneBoard(baseBoard));
      const bounds = computeBoardBounds(fixedBoard);
      const x0 = bounds.minX + 2;
      const y0 = bounds.maxY + 4 + rng.nextUniform(0, 3);
      const baseLen = 10 + rng.nextUniform(2, 10);
      const pairSpacing = 0.8 + rng.nextUniform(0.1, 0.5);
      const skewDelta = 2.0 + rng.nextUniform(0.5, 4.0);
      const layer = rng.nextInt(0, 1) === 0 ? "F.Cu" : "B.Cu";
      const skewPositiveLeg = rng.nextInt(0, 1) === 0;

      const netP = makeUniqueNetName(fixedBoard, `DIFF_${i}_P`);
      const netN = netP.replace(/_P$/, "_N");
      const netPId = ensureNetRegistered(fixedBoard, netP);
      const netNId = ensureNetRegistered(fixedBoard, netN);

      const segP: KiCadSegment = {
        start: [x0, y0],
        end: [x0 + baseLen, y0],
        width: 0.2,
        layer,
        netId: netPId,
        netName: netP,
      };
      const segN: KiCadSegment = {
        start: [x0, y0 + pairSpacing],
        end: [x0 + baseLen, y0 + pairSpacing],
        width: 0.2,
        layer,
        netId: netNId,
        netName: netN,
      };
      fixedBoard.segments.push(segP, segN);

      const brokenBoard = cloneBoard(fixedBoard);
      const targetNet = skewPositiveLeg ? netP : netN;
      const targetSeg = brokenBoard.segments.find((s) => s.netName === targetNet);
      if (targetSeg) {
        targetSeg.end = [targetSeg.end[0] + skewDelta, targetSeg.end[1]];
      }

      const brokenSource = serializeBoardRoundTrip(brokenBoard);
      const fixedSource = serializeBoardRoundTrip(fixedBoard);
      const brokenSkew = checkKiCadDiffPairSkew(parseKiCadBoard(brokenSource), DEFAULT_MAX_SKEW_MM);
      const fixedSkew = checkKiCadDiffPairSkew(parseKiCadBoard(fixedSource), DEFAULT_MAX_SKEW_MM);
      const observedCodes = Array.from(new Set(brokenSkew.map((d) => d.code)));

      samples.push({
        id: sampleId,
        faultKind,
        brokenSource,
        fixedSource,
        expectedCodes: ["K5002"],
        observedCodes,
        verifiedFault: observedCodes.includes("K5002"),
        verifiedRepair: !fixedSkew.some((d) => d.code === "K5002"),
      });
      continue;
    }

    if (faultKind === "trace_width_violation") {
      const fixedBoard = pourBoardCopperZones(cloneBoard(baseBoard));
      const minAllowed = DEFAULT_DESIGN_RULES.minTraceWidth;
      for (const seg of fixedBoard.segments) {
        if (seg.width < minAllowed + 0.05) seg.width = minAllowed + 0.1;
      }
      for (const arc of fixedBoard.arcs) {
        if (arc.width < minAllowed + 0.05) arc.width = minAllowed + 0.1;
      }
      if (fixedBoard.segments.length === 0) {
        const bounds = computeBoardBounds(fixedBoard);
        const netName = makeUniqueNetName(fixedBoard, `SIG_W_${i}`);
        const netId = ensureNetRegistered(fixedBoard, netName);
        fixedBoard.segments.push({
          start: [bounds.minX + 2, bounds.minY + 2],
          end: [bounds.minX + 12, bounds.minY + 2],
          width: 0.25,
          layer: "F.Cu",
          netId,
          netName,
        });
      }

      const segIdx = rng.nextInt(0, fixedBoard.segments.length - 1);
      fixedBoard.segments[segIdx]!.width = 0.22 + rng.nextUniform(0.03, 0.15);

      const brokenBoard = cloneBoard(fixedBoard);
      brokenBoard.segments[segIdx]!.width = 0.05 + rng.nextUniform(0.01, 0.04);

      const brokenSource = serializeBoardRoundTrip(brokenBoard);
      const fixedSource = serializeBoardRoundTrip(fixedBoard);
      const brokenDrc = runDrcOnBoard(parseKiCadBoard(brokenSource), DEFAULT_DESIGN_RULES);
      const fixedDrc = runDrcOnBoard(parseKiCadBoard(fixedSource), DEFAULT_DESIGN_RULES);
      const observedCodes = Array.from(
        new Set(brokenDrc.violations.filter((v) => v.severity === "error").map((v) => v.rule)),
      );

      samples.push({
        id: sampleId,
        faultKind,
        brokenSource,
        fixedSource,
        expectedCodes: ["min-trace-width"],
        observedCodes,
        verifiedFault: observedCodes.includes("min-trace-width"),
        verifiedRepair: !fixedDrc.violations.some((v) => v.rule === "min-trace-width"),
      });
      continue;
    }

    // faultKind === "crosstalk_aggressor"
    const fixedBoard = pourBoardCopperZones(cloneBoard(baseBoard));
    const bounds = computeBoardBounds(fixedBoard);
    const x0 = bounds.minX + 2;
    const y0 = bounds.maxY + 6 + rng.nextUniform(0, 3);
    const segLen = 10 + rng.nextUniform(2, 8);
    const traceWidth = 0.25;
    const safeSpacing = 2.8 + rng.nextUniform(0.2, 0.8);
    const tightSpacing = 0.14 + rng.nextUniform(0, 0.02);
    const layer = rng.nextInt(0, 1) === 0 ? "F.Cu" : "B.Cu";

    const aggNet = makeUniqueNetName(fixedBoard, `XT_AGG_${i}`);
    const vicNet = makeUniqueNetName(fixedBoard, `XT_VIC_${i}`);
    const aggId = ensureNetRegistered(fixedBoard, aggNet);
    const vicId = ensureNetRegistered(fixedBoard, vicNet);

    fixedBoard.segments.push(
      {
        start: [x0, y0],
        end: [x0 + segLen, y0],
        width: traceWidth,
        layer,
        netId: aggId,
        netName: aggNet,
      },
      {
        start: [x0, y0 + traceWidth + safeSpacing],
        end: [x0 + segLen, y0 + traceWidth + safeSpacing],
        width: traceWidth,
        layer,
        netId: vicId,
        netName: vicNet,
      },
    );

    const brokenBoard = cloneBoard(fixedBoard);
    const brokenVic = brokenBoard.segments.find((s) => s.netName === vicNet);
    if (brokenVic) {
      brokenVic.start = [x0, y0 + traceWidth + tightSpacing];
      brokenVic.end = [x0 + segLen, y0 + traceWidth + tightSpacing];
    }

    const brokenSource = serializeBoardRoundTrip(brokenBoard);
    const fixedSource = serializeBoardRoundTrip(fixedBoard);
    const brokenCouplings = extractAdjacentTraceCoupling(parseKiCadBoard(brokenSource));
    const fixedCouplings = extractAdjacentTraceCoupling(parseKiCadBoard(fixedSource));

    const brokenPair = matchCouplingPair(brokenCouplings, aggNet, vicNet);
    const fixedPair = matchCouplingPair(fixedCouplings, aggNet, vicNet);
    const brokenExceeded = brokenPair !== undefined && brokenPair.nextCoeff > DEFAULT_MAX_CROSSTALK_NEXT;
    const fixedClean = fixedPair === undefined || fixedPair.nextCoeff <= DEFAULT_MAX_CROSSTALK_NEXT;
    const observedCodes = brokenExceeded ? ["crosstalk-budget"] : [];

    samples.push({
      id: sampleId,
      faultKind,
      brokenSource,
      fixedSource,
      expectedCodes: ["crosstalk-budget"],
      observedCodes,
      verifiedFault: brokenExceeded,
      verifiedRepair: fixedClean,
    });
  }

  return samples;
}
