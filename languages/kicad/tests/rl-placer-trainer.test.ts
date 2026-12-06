// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import type { RlPlacerCandidateEval } from "../src/ml/rl-placer-policy.js";
import {
  DEFAULT_TRAINED_PLACER_WEIGHTS,
  extractPlacerFeatures,
  scoreWithLinearWeights,
  trainRlPlacerWeights,
} from "../src/ml/rl-placer-trainer.js";

const SAMPLE_BOARD = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (net 0 "")
  (net 1 "VCC")
  (net 2 "GND")
  (net 3 "SIG_A")
  (net 4 "SIG_B")
  (gr_rect (start 0 0) (end 60 40) (layer "Edge.Cuts") (width 0.1))
  (footprint "Package_QFP:LQFP-32"
    (layer "F.Cu")
    (at 48 30)
    (property "Reference" "U1")
    (property "Value" "MCU")
    (pad "1" smd rect (at -2 -1) (size 0.8 0.5) (layers "F.Cu" "F.Mask") (net 1 "VCC"))
    (pad "2" smd rect (at -2 1) (size 0.8 0.5) (layers "F.Cu" "F.Mask") (net 2 "GND"))
    (pad "3" smd rect (at 2 -1) (size 0.8 0.5) (layers "F.Cu" "F.Mask") (net 3 "SIG_A"))
    (pad "4" smd rect (at 2 1) (size 0.8 0.5) (layers "F.Cu" "F.Mask") (net 4 "SIG_B"))
  )
  (footprint "Connector:PinHeader_1x02"
    (layer "F.Cu")
    (at 8 8)
    (property "Reference" "J1")
    (property "Value" "PWR_IN")
    (pad "1" thru_hole rect (at 0 -1.27) (size 1.5 1.5) (drill 0.8) (layers "*.Cu" "*.Mask") (net 1 "VCC"))
    (pad "2" thru_hole oval (at 0 1.27) (size 1.5 1.5) (drill 0.8) (layers "*.Cu" "*.Mask") (net 2 "GND"))
  )
  (footprint "Resistor_SMD:R_0603"
    (layer "F.Cu")
    (at 52 8)
    (property "Reference" "R1")
    (property "Value" "10k")
    (pad "1" smd rect (at -0.8 0) (size 0.8 0.8) (layers "F.Cu" "F.Mask") (net 3 "SIG_A"))
    (pad "2" smd rect (at 0.8 0) (size 0.8 0.8) (layers "F.Cu" "F.Mask") (net 4 "SIG_B"))
  )
  (footprint "Capacitor_SMD:C_0603"
    (layer "F.Cu")
    (at 10 32)
    (property "Reference" "C1")
    (property "Value" "100nF")
    (pad "1" smd rect (at -0.8 0) (size 0.8 0.8) (layers "F.Cu" "F.Mask") (net 1 "VCC"))
    (pad "2" smd rect (at 0.8 0) (size 0.8 0.8) (layers "F.Cu" "F.Mask") (net 2 "GND"))
  )
)`;

describe("@modelscript/kicad — REINFORCE RL Placement Weight Trainer", () => {
  it("extracts normalized features and scores cleanly with DEFAULT_TRAINED_PLACER_WEIGHTS", () => {
    const goodCandidate: RlPlacerCandidateEval = {
      seed: 42,
      finalHpwlMm: 25,
      hpwlReductionPct: 40,
      overlapCount: 0,
      outOfBoundsCount: 0,
      keepoutViolations: 0,
      drcErrorCount: 0,
      hypergraphNodeCount: 14,
      hypergraphEdgeCount: 4,
      reward: -5,
    };
    const badCandidate: RlPlacerCandidateEval = {
      ...goodCandidate,
      seed: 11,
      finalHpwlMm: 60,
      hpwlReductionPct: -10,
      overlapCount: 2,
      drcErrorCount: 3,
      reward: -1200,
    };

    const diagMm = Math.hypot(60, 40);
    const goodFeatures = extractPlacerFeatures(goodCandidate, diagMm);
    const badFeatures = extractPlacerFeatures(badCandidate, diagMm);

    assert.ok(Math.abs(goodFeatures.normalizedHpwl - 25 / diagMm) < 1e-9);
    assert.ok(Math.abs(goodFeatures.hpwlReductionRatio - 0.4) < 1e-9);
    assert.equal(goodFeatures.overlapCount, 0);
    assert.equal(goodFeatures.outOfBoundsCount, 0);
    assert.equal(goodFeatures.keepoutViolations, 0);
    assert.equal(goodFeatures.drcErrorCount, 0);
    assert.ok(Math.abs(goodFeatures.hypergraphDensity - 4 / 14) < 1e-9);

    const goodScore = scoreWithLinearWeights(goodFeatures, DEFAULT_TRAINED_PLACER_WEIGHTS);
    const badScore = scoreWithLinearWeights(badFeatures, DEFAULT_TRAINED_PLACER_WEIGHTS);
    assert.ok(Number.isFinite(goodScore));
    assert.ok(Number.isFinite(badScore));
    assert.ok(goodScore > badScore, `Expected good candidate (${goodScore}) to outscore bad (${badScore})`);
  });

  it("trains deterministic REINFORCE linear weights across epochs with finite metrics", () => {
    const neutralInit = {
      hpwl: 0,
      hpwlReduction: 0,
      overlap: 0,
      outOfBounds: 0,
      keepout: 0,
      drcError: 0,
      density: 0,
    };

    const resultA = trainRlPlacerWeights([SAMPLE_BOARD], {
      epochs: 8,
      learningRate: 0.5,
      seeds: [11, 42, 77, 103],
      initialWeights: neutralInit,
    });
    const resultB = trainRlPlacerWeights([SAMPLE_BOARD], {
      epochs: 8,
      learningRate: 0.5,
      seeds: [11, 42, 77, 103],
      initialWeights: neutralInit,
    });

    assert.equal(resultA.history.length, 8);
    assert.deepEqual(resultA.weights, resultB.weights);
    assert.deepEqual(resultA.history, resultB.history);

    for (const val of Object.values(resultA.weights)) {
      assert.ok(Number.isFinite(val), `Weight must be finite, got ${val}`);
    }

    for (let i = 0; i < resultA.history.length; i++) {
      const m = resultA.history[i]!;
      assert.equal(m.epoch, i);
      assert.ok(Number.isFinite(m.meanReward));
      assert.ok(Number.isFinite(m.bestReward));
      assert.ok(m.bestReward >= m.meanReward - 1e-9);
    }

    const first = resultA.history[0]!;
    const last = resultA.history[resultA.history.length - 1]!;
    assert.ok(last.meanReward >= first.meanReward - 1e-9, "REINFORCE updates must not degrade expected reward");
    assert.equal(resultA.improved, last.meanReward > first.meanReward + 1e-9);
  });

  it("handles empty board array gracefully", () => {
    const res = trainRlPlacerWeights([], { epochs: 4 });
    assert.deepEqual(res.history, []);
    assert.equal(res.improved, false);
    assert.deepEqual(res.weights, DEFAULT_TRAINED_PLACER_WEIGHTS);
  });
});
