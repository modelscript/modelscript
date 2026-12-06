// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — RLVR-Guided Multi-Seed Placement Policy.
 *
 * Extracts the board's multi-domain hypergraph via `compileKiCadHypergraph`,
 * evaluates candidate placements across deterministic seeds using
 * `autoplaceKiCadBoard` and `runDRC`, scores each candidate with a deterministic
 * RLVR reward (or custom `scoreFn`), and returns the highest-reward placement.
 */

import {
  DEFAULT_DESIGN_RULES,
  runDRC,
  type AutoplaceOptions,
  type AutoplaceResult,
  type DRCPad,
  type Point2D,
  type RenderTrace,
  type RenderVia,
} from "@modelscript/eda/ecad";
import { kicadBoardToPcbLayout } from "../cad-bridge.js";
import { autoplaceKiCadBoard, type AutoplaceBoardResult } from "../layout/autoplace-board.js";
import { parseKiCadBoard } from "../parser/kicad-parser.js";
import type { KiCadBoard } from "../types.js";
import { compileKiCadHypergraph } from "./kicad-rlvr.js";

export interface RlPlacerPolicyOptions {
  seeds?: number[];
  maxIterationsPerCandidate?: number;
  edgeAnchors?: Record<string, "north" | "south" | "east" | "west">;
  lockedComponents?: string[];
  scoreFn?: (candidate: RlPlacerCandidateEval) => number;
}

export interface RlPlacerCandidateEval {
  seed: number;
  finalHpwlMm: number;
  hpwlReductionPct: number;
  overlapCount: number;
  outOfBoundsCount: number;
  keepoutViolations: number;
  drcErrorCount: number;
  hypergraphNodeCount: number;
  hypergraphEdgeCount: number;
  reward: number;
}

export interface RlPlacerPolicyResult {
  bestCandidate: RlPlacerCandidateEval;
  candidates: RlPlacerCandidateEval[];
  kicadSexpr: string;
  pcb: KiCadBoard;
  report: AutoplaceResult;
}

const DEFAULT_POLICY_SEEDS = [11, 42, 77, 103];

function countBoardDrcErrors(board: KiCadBoard): number {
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

  const drc = runDRC({
    traces,
    pads,
    vias,
    boardOutline,
    rules: DEFAULT_DESIGN_RULES,
    expectedNets,
    ...(outlineHoles !== undefined ? { outlineHoles } : {}),
  });

  return drc.violations.filter((v) => v.severity === "error").length;
}

/**
 * Evaluates multi-seed component placements using `@modelscript/eda`'s
 * constraint-aware auto-placer, scores each candidate against HPWL, overlap,
 * boundary, and DRC metrics alongside hypergraph features, and selects the
 * highest-reward placement.
 */
export function autoplaceKiCadBoardWithPolicy(
  source: string | KiCadBoard,
  options?: RlPlacerPolicyOptions,
): RlPlacerPolicyResult {
  const board: KiCadBoard = typeof source === "string" ? parseKiCadBoard(source) : source;
  const hypergraph = compileKiCadHypergraph(board);
  const hypergraphNodeCount = hypergraph.nodes.length;
  const hypergraphEdgeCount = hypergraph.edges.length;

  const seeds = options?.seeds && options.seeds.length > 0 ? options.seeds : DEFAULT_POLICY_SEEDS;
  const candidates: RlPlacerCandidateEval[] = [];
  let bestEntry: { eval: RlPlacerCandidateEval; placed: AutoplaceBoardResult } | undefined;

  for (const seed of seeds) {
    const autoplaceOpts: AutoplaceOptions = {
      seed,
      ...(options?.maxIterationsPerCandidate !== undefined ? { maxIterations: options.maxIterationsPerCandidate } : {}),
      ...(options?.edgeAnchors !== undefined ? { edgeAnchors: options.edgeAnchors } : {}),
      ...(options?.lockedComponents !== undefined ? { lockedComponents: options.lockedComponents } : {}),
    };

    const placed = autoplaceKiCadBoard(board, autoplaceOpts);
    const drcErrorCount = countBoardDrcErrors(placed.pcb);
    const { finalHpwlMm, hpwlReductionPct, overlapCount, outOfBoundsCount, keepoutViolations } = placed.report;

    const defaultReward =
      -finalHpwlMm - 500 * overlapCount - 500 * outOfBoundsCount - 50 * drcErrorCount + 0.5 * hpwlReductionPct;

    const candidate: RlPlacerCandidateEval = {
      seed,
      finalHpwlMm,
      hpwlReductionPct,
      overlapCount,
      outOfBoundsCount,
      keepoutViolations,
      drcErrorCount,
      hypergraphNodeCount,
      hypergraphEdgeCount,
      reward: defaultReward,
    };

    if (options?.scoreFn) {
      candidate.reward = options.scoreFn(candidate);
    }

    candidates.push(candidate);

    if (!bestEntry || candidate.reward > bestEntry.eval.reward) {
      bestEntry = { eval: candidate, placed };
    }
  }

  const best = bestEntry!;
  return {
    bestCandidate: best.eval,
    candidates,
    kicadSexpr: best.placed.kicadSexpr,
    pcb: best.placed.pcb,
    report: best.placed.report,
  };
}
