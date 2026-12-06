// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { autoplaceKiCadBoardWithPolicy } from "../src/ml/rl-placer-policy.js";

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

describe("@modelscript/kicad — RL-Guided Multi-Seed Placement Policy", () => {
  it("evaluates multiple seeds, extracts hypergraph features, and picks the highest-reward candidate", () => {
    const seeds = [11, 42, 77];
    const result = autoplaceKiCadBoardWithPolicy(SAMPLE_BOARD, {
      seeds,
      maxIterationsPerCandidate: 150,
      edgeAnchors: { J1: "west" },
      lockedComponents: ["J1"],
    });

    assert.equal(result.candidates.length, seeds.length);
    assert.deepEqual(
      result.candidates.map((c) => c.seed),
      seeds,
    );

    for (const c of result.candidates) {
      assert.ok(c.hypergraphNodeCount > 0, "Expected non-zero hypergraphNodeCount");
      assert.ok(c.hypergraphEdgeCount > 0, "Expected non-zero hypergraphEdgeCount");
      assert.ok(Number.isFinite(c.finalHpwlMm));
      assert.ok(Number.isFinite(c.hpwlReductionPct));
      assert.ok(Number.isFinite(c.reward));
      const expectedReward =
        -c.finalHpwlMm -
        500 * c.overlapCount -
        500 * c.outOfBoundsCount -
        50 * c.drcErrorCount +
        0.5 * c.hpwlReductionPct;
      assert.ok(Math.abs(c.reward - expectedReward) < 1e-9);
    }

    const maxReward = Math.max(...result.candidates.map((c) => c.reward));
    assert.equal(result.bestCandidate.reward, maxReward);
    assert.equal(result.report.finalHpwlMm, result.bestCandidate.finalHpwlMm);
    assert.ok(result.kicadSexpr.includes("(kicad_pcb"));
    assert.equal(result.pcb.footprints.length, 4);

    // Locked component J1 must preserve its original position
    const j1 = result.pcb.footprints.find((fp) => fp.refDes === "J1");
    assert.ok(j1);
    assert.deepEqual(j1.at, [8, 8]);
  });

  it("supports custom scoreFn for candidate ranking and selection", () => {
    const targetSeed = 77;
    const result = autoplaceKiCadBoardWithPolicy(SAMPLE_BOARD, {
      seeds: [11, 42, 77, 103],
      maxIterationsPerCandidate: 80,
      scoreFn: (candidate) => (candidate.seed === targetSeed ? 10000 : -candidate.finalHpwlMm),
    });

    assert.equal(result.candidates.length, 4);
    assert.equal(result.bestCandidate.seed, targetSeed);
    assert.equal(result.bestCandidate.reward, 10000);
  });
});
