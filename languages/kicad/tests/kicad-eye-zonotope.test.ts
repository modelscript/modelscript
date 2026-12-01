// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert";
import { describe, it } from "node:test";
import { evaluateBoardEyeDiagram, verifyBoardZonotopeReachability } from "../src/dae/eye-zonotope.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";

const CLEAN_50_OHM_PCB = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
  )
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "core") (thickness 0.2) (material "FR4") (epsilon_r 4.3) (loss_tangent 0.02))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )
  (net 0 "")
  (net 1 "GND")
  (net 2 "SIG_CLK")
  (segment (start 0 0) (end 55 0) (width 0.35) (layer "F.Cu") (net 2))
  (segment (start 0 15) (end 55 15) (width 1.0) (layer "B.Cu") (net 1))
)`;

const UNCOUPLED_REF_PCB = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
  )
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "core") (thickness 0.2) (material "FR4") (epsilon_r 4.3) (loss_tangent 0.02))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )
  (net 0 "")
  (net 1 "GND")
  (net 2 "VICTIM")
  (segment (start 0 0) (end 60 0) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 0 15) (end 60 15) (width 1.0) (layer "B.Cu") (net 1))
)`;

const STRONGLY_COUPLED_PCB = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
  )
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "core") (thickness 0.2) (material "FR4") (epsilon_r 4.3) (loss_tangent 0.02))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )
  (net 0 "")
  (net 1 "GND")
  (net 2 "VICTIM")
  (net 3 "AGGRESSOR")
  (segment (start 0 0) (end 60 0) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 0 0.35) (end 60 0.35) (width 0.25) (layer "F.Cu") (net 3))
  (segment (start 0 15) (end 60 15) (width 1.0) (layer "B.Cu") (net 1))
)`;

describe("@modelscript/kicad — Coupled PRBS Eye Diagram & Zonotope Reachability", () => {
  it("evaluates clean 50-Ohm trace with open eye and passing StlMonitor checks", () => {
    const board = parseKiCadBoard(CLEAN_50_OHM_PCB);
    const eye = evaluateBoardEyeDiagram(board, {
      dataRateGbps: 1.0,
      bits: 31,
      driveVoltageV: 3.3,
      samplesPerUi: 24,
    });

    assert.strictEqual(eye.net, "SIG_CLK");
    assert.strictEqual(eye.aggressorNet, undefined);
    assert.strictEqual(eye.dataRateGbps, 1.0);
    assert.strictEqual(eye.uiNs, 1.0);
    assert.strictEqual(eye.eyeOpen, true);
    assert(eye.eyeHeightV > 0, `Expected positive eyeHeightV, got ${eye.eyeHeightV}`);
    assert(Number.isFinite(eye.eyeWidthUi) && eye.eyeWidthUi > 0.5, `Expected eyeWidthUi > 0.5, got ${eye.eyeWidthUi}`);
    assert(eye.eyeWidthNs > 0.5);
    assert.strictEqual(eye.crosstalkPeakV, 0);
    assert(eye.peakJitterNs >= 0 && Number.isFinite(eye.peakJitterNs));
    assert(eye.overshootV >= 0 && Number.isFinite(eye.overshootV));
    assert(eye.trace.time.length > 0);
    assert(eye.trace.signals["V_victim"] !== undefined);
    assert(eye.stlResults.length >= 3);
    for (const r of eye.stlResults) {
      assert.strictEqual(r.satisfied, true, `Expected STL spec ${r.id} to pass, robustness=${r.robustness}`);
      assert(r.robustness >= 0);
    }
  });

  it("captures non-zero crosstalkPeakV and reduced eyeHeightV on strongly coupled traces", () => {
    const baselineBoard = parseKiCadBoard(UNCOUPLED_REF_PCB);
    const coupledBoard = parseKiCadBoard(STRONGLY_COUPLED_PCB);

    const baseline = evaluateBoardEyeDiagram(baselineBoard, {
      net: "VICTIM",
      dataRateGbps: 1.0,
      bits: 31,
      driveVoltageV: 3.3,
    });
    const coupled = evaluateBoardEyeDiagram(coupledBoard, {
      net: "VICTIM",
      dataRateGbps: 1.0,
      bits: 31,
      driveVoltageV: 3.3,
    });

    assert.strictEqual(coupled.net, "VICTIM");
    assert.strictEqual(coupled.aggressorNet, "AGGRESSOR");
    assert(coupled.crosstalkPeakV > 0.05, `Expected non-zero crosstalkPeakV, got ${coupled.crosstalkPeakV}`);
    assert(
      coupled.eyeHeightV < baseline.eyeHeightV,
      `Expected coupled eyeHeightV (${coupled.eyeHeightV}) < uncoupled (${baseline.eyeHeightV})`,
    );

    const strictFail = evaluateBoardEyeDiagram(coupledBoard, {
      net: "VICTIM",
      minEyeHeightV: baseline.eyeHeightV + 0.5,
    });
    assert.strictEqual(strictFail.eyeOpen, false);
    const heightCheck = strictFail.stlResults.find((r) => r.id === "eye_height");
    assert(heightCheck !== undefined);
    assert.strictEqual(heightCheck.satisfied, false);
    assert(heightCheck.robustness < 0);
  });

  it("encloses nominal trajectory inside 3-generator zonotope bounds and widens with doubled tolerances", () => {
    const board = parseKiCadBoard(CLEAN_50_OHM_PCB);

    const nom = verifyBoardZonotopeReachability(board, {
      erTolFrac: 0.05,
      widthTolMm: 0.025,
      heightTolFrac: 0.08,
      driveVoltageV: 3.3,
      steps: 101,
    });

    assert.strictEqual(nom.net, "SIG_CLK");
    assert.strictEqual(nom.generatorCount, 3);
    assert.strictEqual(nom.timeNs.length, 101);
    assert.strictEqual(nom.nominalV.length, 101);
    assert.strictEqual(nom.lowerBoundV.length, 101);
    assert.strictEqual(nom.upperBoundV.length, 101);
    assert.strictEqual(nom.certified, true);

    let peakWidthNom = 0;
    for (let k = 0; k < nom.timeNs.length; k++) {
      const lo = nom.lowerBoundV[k]!;
      const mid = nom.nominalV[k]!;
      const hi = nom.upperBoundV[k]!;
      assert(lo <= mid, `Expected lowerBoundV[${k}] (${lo}) <= nominalV[${k}] (${mid})`);
      assert(mid <= hi, `Expected nominalV[${k}] (${mid}) <= upperBoundV[${k}] (${hi})`);
      const w = hi - lo;
      if (w > peakWidthNom) peakWidthNom = w;
    }
    assert(peakWidthNom > 0);

    const doubled = verifyBoardZonotopeReachability(board, {
      erTolFrac: 0.1,
      widthTolMm: 0.05,
      heightTolFrac: 0.16,
      driveVoltageV: 3.3,
      steps: 101,
    });

    assert.strictEqual(doubled.generatorCount, 3);
    let peakWidthDoubled = 0;
    for (let k = 0; k < doubled.timeNs.length; k++) {
      const lo = doubled.lowerBoundV[k]!;
      const mid = doubled.nominalV[k]!;
      const hi = doubled.upperBoundV[k]!;
      assert(lo <= mid && mid <= hi);
      const w = hi - lo;
      if (w > peakWidthDoubled) peakWidthDoubled = w;
    }

    assert(
      peakWidthDoubled > peakWidthNom,
      `Expected doubled-tolerance peak interval (${peakWidthDoubled}) > nominal (${peakWidthNom})`,
    );

    const tightFail = verifyBoardZonotopeReachability(board, {
      erTolFrac: 0.05,
      widthTolMm: 0.025,
      heightTolFrac: 0.08,
      driveVoltageV: 3.3,
      maxOvershootV: 3.35,
      steps: 101,
    });
    assert.strictEqual(tightFail.certified, false);
  });
});
