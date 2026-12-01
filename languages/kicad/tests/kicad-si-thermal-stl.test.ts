// SPDX-License-Identifier: AGPL-3.0-or-later

import { StlMonitor } from "@modelscript/runtime";
import assert from "node:assert";
import { describe, it } from "node:test";
import {
  evaluateBoardSiPiStl,
  evaluateBoardStlSpecs,
  exportBoardTouchstone,
  solveBoardElectroThermal,
} from "../src/dae/si-thermal-stl.js";
import { parseKiCadBoard } from "../src/parser/kicad-parser.js";

const SINGLE_NET_PCB = `(kicad_pcb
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
  (segment (start 0 0) (end 60 0) (width 0.35) (layer "F.Cu") (net 2))
  (segment (start 0 10) (end 60 10) (width 1.0) (layer "B.Cu") (net 1))
)`;

const COUPLED_TWO_NET_PCB = `(kicad_pcb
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
  (net 2 "AGGRESSOR")
  (net 3 "VICTIM")
  (segment (start 0 0) (end 50 0) (width 0.25) (layer "F.Cu") (net 2))
  (segment (start 0 0.45) (end 50 0.45) (width 0.25) (layer "F.Cu") (net 3))
  (segment (start 0 10) (end 50 10) (width 1.0) (layer "B.Cu") (net 1))
)`;

const SI_PI_PCB = `(kicad_pcb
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
  (net 1 "+3V3")
  (net 2 "GND")
  (net 3 "DATA_BUS")
  (footprint "Capacitor_SMD:C_0603"
    (layer "F.Cu")
    (at 25 10)
    (property "Reference" "C1")
    (property "Value" "100nF")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (layers "F.Cu") (net 1 "+3V3"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (layers "F.Cu") (net 2 "GND"))
  )
  (segment (start 0 0) (end 50 0) (width 0.25) (layer "F.Cu") (net 3))
  (segment (start 0 10) (end 50 10) (width 0.6) (layer "F.Cu") (net 1))
  (segment (start 0 15) (end 50 15) (width 1.0) (layer "B.Cu") (net 2))
)`;

describe("@modelscript/kicad — Touchstone, Electro-Thermal & STL Robustness", () => {
  it("exports passive .s2p on single-net board and .s4p with NEXT/FEXT coupling on parallel coupled nets", () => {
    const singleBoard = parseKiCadBoard(SINGLE_NET_PCB);
    const s2p = exportBoardTouchstone(singleBoard, { points: 25 });

    assert.strictEqual(s2p.format, "s2p");
    assert.strictEqual(s2p.netA, "SIG_CLK");
    assert.strictEqual(s2p.netB, undefined);
    assert.strictEqual(s2p.zRefOhm, 50);
    assert.strictEqual(s2p.frequenciesHz.length, 25);
    assert(s2p.content.includes("# HZ S DB R 50"));
    assert(s2p.s21DbMin <= 0, `Expected passive |S21| <= 0 dB, got ${s2p.s21DbMin}`);
    assert(s2p.s11DbMax <= 0, `Expected passive |S11| <= 0 dB, got ${s2p.s11DbMax}`);

    // Every data line in .s2p must have 9 numeric columns (freq + 4 complex dB/deg pairs)
    const s2pDataLines = s2p.content
      .split("\n")
      .filter((line) => line.trim().length > 0 && !line.startsWith("!") && !line.startsWith("#"));
    assert.strictEqual(s2pDataLines.length, 25);
    for (const line of s2pDataLines) {
      const cols = line.trim().split(/\s+/);
      assert.strictEqual(cols.length, 9);
    }

    const coupledBoard = parseKiCadBoard(COUPLED_TWO_NET_PCB);
    const s4p = exportBoardTouchstone(coupledBoard, { points: 20 });

    assert.strictEqual(s4p.format, "s4p");
    assert.strictEqual(s4p.netA, "AGGRESSOR");
    assert.strictEqual(s4p.netB, "VICTIM");
    assert.strictEqual(s4p.frequenciesHz.length, 20);
    assert(s4p.content.includes("# HZ S DB R 50"));
    assert(s4p.s21DbMin <= 0);
    assert(s4p.s11DbMax <= 0);
    assert(s4p.nextDbMax !== undefined && Number.isFinite(s4p.nextDbMax) && s4p.nextDbMax < 0);
    assert(s4p.fextDbMax !== undefined && Number.isFinite(s4p.fextDbMax) && s4p.fextDbMax < 0);

    // 4-port Touchstone writes 4 rows per frequency point
    const s4pDataLines = s4p.content
      .split("\n")
      .filter((line) => line.trim().length > 0 && !line.startsWith("!") && !line.startsWith("#"));
    assert.strictEqual(s4pDataLines.length, 20 * 4);
  });

  it("solves coupled 2D electro-thermal co-simulation with R(T) feedback and current scaling", () => {
    const board = parseKiCadBoard(SINGLE_NET_PCB);
    const lowCurrent = solveBoardElectroThermal(board, {
      ambientTempC: 25,
      defaultCurrentA: 1.0,
      gridNx: 16,
      gridNy: 12,
    });
    const highCurrent = solveBoardElectroThermal(board, {
      ambientTempC: 25,
      defaultCurrentA: 4.0,
      gridNx: 16,
      gridNy: 12,
    });

    assert.strictEqual(lowCurrent.converged, true);
    assert.strictEqual(highCurrent.converged, true);
    assert.strictEqual(lowCurrent.tempGridC.length, 12);
    assert.strictEqual(lowCurrent.tempGridC[0]?.length, 16);
    assert(lowCurrent.maxTempC > lowCurrent.ambientTempC);
    assert(highCurrent.maxTempC > lowCurrent.maxTempC);

    const sigLow = lowCurrent.perNet.find((n) => n.net === "SIG_CLK");
    const sigHigh = highCurrent.perNet.find((n) => n.net === "SIG_CLK");
    assert(sigLow && sigHigh);
    assert(sigLow.resistanceHotOhm > sigLow.resistanceColdOhm);
    assert(sigHigh.resistanceHotOhm > sigLow.resistanceHotOhm);
    assert(sigHigh.tempC > sigLow.tempC);
    assert(sigHigh.powerW > sigLow.powerW);
  });

  it("verifies SI/PI waveform STL robustness via @modelscript/runtime StlMonitor", () => {
    const board = parseKiCadBoard(SI_PI_PCB);

    // Nominal bounds should pass with positive STL robustness margin
    const nominal = evaluateBoardSiPiStl(board, {
      driveVoltageV: 3.3,
      minHighV: 2.6,
      maxOvershootV: 4.9,
      powerVoltageV: 3.3,
      maxDroopV: 0.4,
      netCurrentA: 0.5,
    });

    assert.strictEqual(nominal.allSatisfied, true);
    assert(nominal.minRobustness > 0, `Expected positive STL margin, got ${nominal.minRobustness}`);
    assert.strictEqual(nominal.results.length, 3);
    assert(nominal.trace.time.length > 50);
    assert(nominal.trace.signals["V_sig"]);
    assert(nominal.trace.signals["V_pdn"]);

    // Tightened overshoot & droop bounds beyond board's natural ring/droop must fail with negative robustness
    const tightened = evaluateBoardSiPiStl(board, {
      driveVoltageV: 3.3,
      minHighV: 2.6,
      maxOvershootV: 3.35,
      powerVoltageV: 3.3,
      maxDroopV: 0.005,
      netCurrentA: 1.5,
    });

    assert.strictEqual(tightened.allSatisfied, false);
    assert(tightened.minRobustness < 0, `Expected negative STL margin, got ${tightened.minRobustness}`);

    // Direct evaluateBoardStlSpecs check using StlMonitor formula constructors
    const customResults = evaluateBoardStlSpecs(nominal.trace, [
      {
        id: "sig_nonnegative",
        description: "Signal never goes negative",
        formula: StlMonitor.always([0, 50], StlMonitor.predicate("V_sig", ">=", 0)),
      },
    ]);
    assert.strictEqual(customResults[0]?.satisfied, true);
    assert((customResults[0]?.robustness ?? -1) >= 0);
  });
});
