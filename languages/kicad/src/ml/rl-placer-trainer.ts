// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/kicad — REINFORCE Policy-Gradient Trainer for Placement Weights.
 *
 * Extracts normalized geometric, DRC, and hypergraph features from multi-seed
 * candidate placement rollouts (`autoplaceKiCadBoard` + `compileKiCadHypergraph`
 * + `runDRC`), scores candidates with a linear policy model, and runs
 * deterministic baseline-centered REINFORCE updates across epochs.
 */

import {
  DEFAULT_DESIGN_RULES,
  runDRC,
  type DRCPad,
  type Point2D,
  type RenderTrace,
  type RenderVia,
} from "@modelscript/eda/ecad";
import { kicadBoardToPcbLayout } from "../cad-bridge.js";
import { autoplaceKiCadBoard } from "../layout/autoplace-board.js";
import { parseKiCadBoard } from "../parser/kicad-parser.js";
import type { KiCadBoard } from "../types.js";
import { compileKiCadHypergraph } from "./kicad-rlvr.js";
import type { RlPlacerCandidateEval } from "./rl-placer-policy.js";

export interface RlPlacerFeatureVector {
  normalizedHpwl: number;
  hpwlReductionRatio: number;
  overlapCount: number;
  outOfBoundsCount: number;
  keepoutViolations: number;
  drcErrorCount: number;
  hypergraphDensity: number;
}

export interface RlPlacerLinearWeights {
  hpwl: number;
  hpwlReduction: number;
  overlap: number;
  outOfBounds: number;
  keepout: number;
  drcError: number;
  density: number;
}

export const DEFAULT_TRAINED_PLACER_WEIGHTS: RlPlacerLinearWeights = {
  hpwl: -1.5,
  hpwlReduction: 0.75,
  overlap: -500,
  outOfBounds: -500,
  keepout: -250,
  drcError: -50,
  density: 0.25,
};

export interface RlPlacerTrainerOptions {
  epochs?: number;
  learningRate?: number;
  seeds?: number[];
  initialWeights?: RlPlacerLinearWeights;
}

export interface RlPlacerTrainingEpochMetric {
  epoch: number;
  meanReward: number;
  bestReward: number;
}

export interface RlPlacerTrainingResult {
  weights: RlPlacerLinearWeights;
  history: RlPlacerTrainingEpochMetric[];
  improved: boolean;
}

const DEFAULT_TRAINING_SEEDS = [11, 42, 77, 103];

function finiteOrZero(n: number): number {
  return Number.isFinite(n) ? n : 0;
}

function computeBoardDiagonalMm(board: KiCadBoard): number {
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
  if (!Number.isFinite(minX)) {
    for (const fp of board.footprints) {
      include(fp.at[0], fp.at[1]);
      for (const pad of fp.pads) include(pad.boardPos[0], pad.boardPos[1]);
    }
  }
  if (!Number.isFinite(minX)) return 100;
  const diag = Math.hypot(maxX - minX, maxY - minY);
  return diag > 1e-3 ? diag : 100;
}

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
 * Extracts a normalized 7-dimensional feature vector from a candidate placement evaluation.
 */
export function extractPlacerFeatures(evalResult: RlPlacerCandidateEval, boardDiagonalMm = 100): RlPlacerFeatureVector {
  const safeDiag = Number.isFinite(boardDiagonalMm) && boardDiagonalMm > 1e-3 ? boardDiagonalMm : 100;
  const nodeCount = finiteOrZero(evalResult.hypergraphNodeCount);
  const edgeCount = finiteOrZero(evalResult.hypergraphEdgeCount);

  return {
    normalizedHpwl: finiteOrZero(evalResult.finalHpwlMm) / safeDiag,
    hpwlReductionRatio: finiteOrZero(evalResult.hpwlReductionPct) / 100,
    overlapCount: finiteOrZero(evalResult.overlapCount),
    outOfBoundsCount: finiteOrZero(evalResult.outOfBoundsCount),
    keepoutViolations: finiteOrZero(evalResult.keepoutViolations),
    drcErrorCount: finiteOrZero(evalResult.drcErrorCount),
    hypergraphDensity: nodeCount > 0 ? edgeCount / nodeCount : 0,
  };
}

/**
 * Evaluates a candidate placement feature vector under a linear policy weight vector.
 */
export function scoreWithLinearWeights(
  features: RlPlacerFeatureVector,
  weights: RlPlacerLinearWeights = DEFAULT_TRAINED_PLACER_WEIGHTS,
): number {
  return (
    weights.hpwl * features.normalizedHpwl +
    weights.hpwlReduction * features.hpwlReductionRatio +
    weights.overlap * features.overlapCount +
    weights.outOfBounds * features.outOfBoundsCount +
    weights.keepout * features.keepoutViolations +
    weights.drcError * features.drcErrorCount +
    weights.density * features.hypergraphDensity
  );
}

interface RolloutSample {
  eval: RlPlacerCandidateEval;
  features: RlPlacerFeatureVector;
}

function softmaxProbabilities(scores: readonly number[]): number[] {
  if (scores.length === 0) return [];
  let maxScore = -Infinity;
  for (const s of scores) {
    if (s > maxScore) maxScore = s;
  }
  const exps = new Array<number>(scores.length);
  let sum = 0;
  for (let i = 0; i < scores.length; i++) {
    const val = Math.exp(Math.max(-60, Math.min(0, scores[i]! - maxScore)));
    exps[i] = val;
    sum += val;
  }
  const inv = sum > 0 ? 1 / sum : 1 / scores.length;
  for (let i = 0; i < exps.length; i++) {
    exps[i] = exps[i]! * inv;
  }
  return exps;
}

/**
 * Runs deterministic baseline-centered REINFORCE policy-gradient updates over
 * multi-seed candidate placement rollouts (`autoplaceKiCadBoard` +
 * `compileKiCadHypergraph` + `runDRC`), returning trained linear weights and
 * per-epoch expected/best reward metrics.
 */
export function trainRlPlacerWeights(
  boards: ReadonlyArray<string | KiCadBoard>,
  options?: RlPlacerTrainerOptions,
): RlPlacerTrainingResult {
  const epochs = Math.max(1, Math.trunc(options?.epochs ?? 12));
  const learningRate =
    options?.learningRate !== undefined && Number.isFinite(options.learningRate) && options.learningRate > 0
      ? options.learningRate
      : 0.25;
  const seeds = options?.seeds && options.seeds.length > 0 ? options.seeds : DEFAULT_TRAINING_SEEDS;
  const weights: RlPlacerLinearWeights = { ...(options?.initialWeights ?? DEFAULT_TRAINED_PLACER_WEIGHTS) };

  if (boards.length === 0) {
    return { weights, history: [], improved: false };
  }

  // Collect deterministic rollouts per board once (same board + seed is deterministic)
  const boardRollouts: RolloutSample[][] = boards.map((source) => {
    const board = typeof source === "string" ? parseKiCadBoard(source) : source;
    const diagonalMm = computeBoardDiagonalMm(board);
    const hypergraph = compileKiCadHypergraph(board);
    const nodeCount = hypergraph.nodes.length;
    const edgeCount = hypergraph.edges.length;

    const samples: RolloutSample[] = [];
    for (const seed of seeds) {
      const placed = autoplaceKiCadBoard(board, { seed });
      const drcErrorCount = countBoardDrcErrors(placed.pcb);
      const { finalHpwlMm, hpwlReductionPct, overlapCount, outOfBoundsCount, keepoutViolations } = placed.report;

      const reward =
        -finalHpwlMm -
        500 * overlapCount -
        500 * outOfBoundsCount -
        250 * keepoutViolations -
        50 * drcErrorCount +
        0.5 * hpwlReductionPct;

      const evalResult: RlPlacerCandidateEval = {
        seed,
        finalHpwlMm,
        hpwlReductionPct,
        overlapCount,
        outOfBoundsCount,
        keepoutViolations,
        drcErrorCount,
        hypergraphNodeCount: nodeCount,
        hypergraphEdgeCount: edgeCount,
        reward,
      };
      samples.push({
        eval: evalResult,
        features: extractPlacerFeatures(evalResult, diagonalMm),
      });
    }
    return samples;
  });

  const history: RlPlacerTrainingEpochMetric[] = [];

  for (let epoch = 0; epoch < epochs; epoch++) {
    let totalPolicyReward = 0;
    let bestEpochReward = -Infinity;

    const grad: RlPlacerLinearWeights = {
      hpwl: 0,
      hpwlReduction: 0,
      overlap: 0,
      outOfBounds: 0,
      keepout: 0,
      drcError: 0,
      density: 0,
    };

    for (const rollouts of boardRollouts) {
      const scores = rollouts.map((r) => scoreWithLinearWeights(r.features, weights));
      const probs = softmaxProbabilities(scores);

      // Expected policy reward (baseline) and expected feature vector E_pi[phi]
      let expectedReward = 0;
      let boardBestReward = -Infinity;
      let expHpwl = 0;
      let expRed = 0;
      let expOverlap = 0;
      let expOob = 0;
      let expKeepout = 0;
      let expDrc = 0;
      let expDensity = 0;

      for (let i = 0; i < rollouts.length; i++) {
        const p = probs[i]!;
        const r = rollouts[i]!;
        expectedReward += p * r.eval.reward;
        if (r.eval.reward > boardBestReward) boardBestReward = r.eval.reward;
        expHpwl += p * r.features.normalizedHpwl;
        expRed += p * r.features.hpwlReductionRatio;
        expOverlap += p * r.features.overlapCount;
        expOob += p * r.features.outOfBoundsCount;
        expKeepout += p * r.features.keepoutViolations;
        expDrc += p * r.features.drcErrorCount;
        expDensity += p * r.features.hypergraphDensity;
      }

      totalPolicyReward += expectedReward;
      if (boardBestReward > bestEpochReward) bestEpochReward = boardBestReward;

      // Normalize advantage scale per board to keep policy-gradient steps numerically bounded
      let maxAbsAdv = 0;
      for (let i = 0; i < rollouts.length; i++) {
        const absAdv = Math.abs(rollouts[i]!.eval.reward - expectedReward);
        if (absAdv > maxAbsAdv) maxAbsAdv = absAdv;
      }
      const advScale = maxAbsAdv > 1e-6 ? 1 / maxAbsAdv : 0;

      if (advScale > 0) {
        for (let i = 0; i < rollouts.length; i++) {
          const p = probs[i]!;
          const r = rollouts[i]!;
          const adv = (r.eval.reward - expectedReward) * advScale;
          const weight = p * adv;
          grad.hpwl += weight * (r.features.normalizedHpwl - expHpwl);
          grad.hpwlReduction += weight * (r.features.hpwlReductionRatio - expRed);
          grad.overlap += weight * (r.features.overlapCount - expOverlap);
          grad.outOfBounds += weight * (r.features.outOfBoundsCount - expOob);
          grad.keepout += weight * (r.features.keepoutViolations - expKeepout);
          grad.drcError += weight * (r.features.drcErrorCount - expDrc);
          grad.density += weight * (r.features.hypergraphDensity - expDensity);
        }
      }
    }

    const invBoards = 1 / boardRollouts.length;
    const meanReward = totalPolicyReward * invBoards;
    history.push({
      epoch,
      meanReward,
      bestReward: Number.isFinite(bestEpochReward) ? bestEpochReward : meanReward,
    });

    // Apply REINFORCE ascent step (skip after recording final epoch? Or update after each epoch except keep final weights aligned with next eval; updating after each epoch updates weights for subsequent epochs and produces trained final weights)
    const step = learningRate * invBoards;
    weights.hpwl += step * grad.hpwl;
    weights.hpwlReduction += step * grad.hpwlReduction;
    weights.overlap += step * grad.overlap;
    weights.outOfBounds += step * grad.outOfBounds;
    weights.keepout += step * grad.keepout;
    weights.drcError += step * grad.drcError;
    weights.density += step * grad.density;
  }

  // Evaluate final updated weights as well if epochs > 1? No: history has length === epochs (0..epochs-1),
  // and epoch 0 -> epoch epochs-1 already reflects epochs-1 gradient steps on weights.
  const firstMean = history[0]!.meanReward;
  const lastMean = history[history.length - 1]!.meanReward;
  const improved = lastMean > firstMean + 1e-9;

  return {
    weights,
    history,
    improved,
  };
}
