// SPDX-License-Identifier: AGPL-3.0-or-later

import { buildAtopileSimSpice } from "@modelscript/atopile";
import {
  buildKiCadBoardAcSweep,
  buildKiCadBoardSiPiSpice,
  exportKiCadSchematicToSpice,
  parseKiCadBoard,
  parseKiCadSchematic,
} from "@modelscript/kicad";
import { parseSpice, solveTran } from "@modelscript/spice";
import assert from "node:assert";
import { describe, it } from "node:test";

const SAMPLE_PCB = `(kicad_pcb
  (version 20240108)
  (generator "pcbnew")
  (layers
    (0 "F.Cu" signal)
    (31 "B.Cu" signal)
    (44 "Edge.Cuts" user)
  )
  (setup
    (stackup
      (layer "F.Cu" (type "copper") (thickness 0.035))
      (layer "dielectric 1" (type "core") (thickness 1.53) (material "FR4") (epsilon_r 4.3) (loss_tangent 0.02))
      (layer "B.Cu" (type "copper") (thickness 0.035))
    )
  )
  (net 0 "")
  (net 1 "+5V")
  (net 2 "GND")
  (net 3 "DOT_CLOCK")
  (footprint "Capacitor_SMD:C_0603"
    (layer "F.Cu")
    (at 20 10)
    (property "Reference" "C1")
    (property "Value" "100nF")
    (pad "1" smd roundrect (at -0.8 0) (size 0.9 0.95) (layers "F.Cu") (net 1 "+5V"))
    (pad "2" smd roundrect (at 0.8 0) (size 0.9 0.95) (layers "F.Cu") (net 2 "GND"))
  )
  (segment (start 0 0) (end 80 0) (width 0.25) (layer "F.Cu") (net 3))
  (segment (start 0 10) (end 60 10) (width 0.5) (layer "F.Cu") (net 1))
  (segment (start 0 15) (end 60 15) (width 1.0) (layer "B.Cu") (net 2))
)`;

const SAMPLE_SCH = `(kicad_sch
  (version 20231120)
  (lib_symbols
    (symbol "Simulation_SPICE:VDC" (symbol "VDC_1_1"
      (pin passive line (at 0 5 270) (length 1) (name "+") (number "1"))
      (pin passive line (at 0 -5 90) (length 1) (name "-") (number "2"))
    ))
    (symbol "Device:R" (symbol "R_1_1"
      (pin passive line (at 0 5 270) (length 1) (name "~") (number "1"))
      (pin passive line (at 0 -5 90) (length 1) (name "~") (number "2"))
    ))
    (symbol "Device:C" (symbol "C_1_1"
      (pin passive line (at 0 5 270) (length 1) (name "~") (number "1"))
      (pin passive line (at 0 -5 90) (length 1) (name "~") (number "2"))
    ))
    (symbol "power:GND" (power) (symbol "GND_0_1" (pin power_in line (at 0 0 90) (length 0) (name "GND") (number "1"))))
  )
  (symbol (lib_id "Simulation_SPICE:VDC") (at 10 20 0) (property "Reference" "V1") (property "Value" "5V"))
  (symbol (lib_id "Device:R") (at 30 15 90) (property "Reference" "R1") (property "Value" "1k"))
  (symbol (lib_id "Device:C") (at 45 20 0) (property "Reference" "C1") (property "Value" "10nF"))
  (symbol (lib_id "power:GND") (at 10 25 0) (property "Reference" "#PWR1") (property "Value" "GND"))
  (symbol (lib_id "power:GND") (at 45 25 0) (property "Reference" "#PWR2") (property "Value" "GND"))
  (wire (pts (xy 10 15) (xy 25 15)))
  (wire (pts (xy 35 15) (xy 45 15)))
  (label "VIN" (at 10 15 0))
  (label "VOUT" (at 45 15 0))
)`;

const COUPLED_PCB = `(kicad_pcb
  (version 20240108)
  (net 0 "")
  (net 1 "VOUT")
  (segment (start 0 0) (end 50 0) (width 0.25) (layer "F.Cu") (net 1))
)`;

describe("KiCad PCB SI/PI & Coupled Post-Layout SPICE Transient Simulation", () => {
  it("solves standalone .kicad_pcb SI/PI transient waveforms with finite ringing and rail droop", () => {
    const board = parseKiCadBoard(SAMPLE_PCB);
    const siPi = buildKiCadBoardSiPiSpice(board);
    const circuit = parseSpice(siPi.spiceNetlist);
    const tran = solveTran(circuit, {
      tstart: 0,
      tstop: siPi.stopTime,
      tstep: siPi.tstep,
    });

    assert(tran.time.length >= 50, `Expected >= 50 time points, got ${tran.time.length}`);

    // Lookup nodes case-insensitively
    const getNode = (name: string): number[] | undefined => {
      for (const [k, v] of tran.nodeVoltages.entries()) {
        if (k.toLowerCase() === name.toLowerCase()) return v;
      }
      return undefined;
    };

    const farWave = getNode("DOT_CLOCK_far");
    const nearWave = getNode("DOT_CLOCK_near");
    const railWave = getNode("N_5V_rail");

    assert(farWave && farWave.length === tran.time.length, "Missing DOT_CLOCK_far waveform");
    assert(nearWave && nearWave.length === tran.time.length, "Missing DOT_CLOCK_near waveform");
    assert(railWave && railWave.length === tran.time.length, "Missing N_5V_rail waveform");

    for (const v of farWave) assert(Number.isFinite(v), "Non-finite value in DOT_CLOCK_far");
    for (const v of railWave) assert(Number.isFinite(v), "Non-finite value in N_5V_rail");

    const maxFar = Math.max(...farWave);
    assert(maxFar > 2.5, `Expected signal pulse to reach > 2.5V at far end, got ${maxFar}`);

    const minRail = Math.min(...railWave);
    const maxRail = Math.max(...railWave);
    assert(maxRail > 4.5 && maxRail < 5.5, `Expected +5V rail near 5V, got max=${maxRail}`);
    assert(minRail < maxRail, `Expected observable PDN droop/IR drop on +5V rail (min=${minRail}, max=${maxRail})`);
  });

  it("solves coupled .kicad_sch + .kicad_pcb transient RC charging with spliced layout parasitics", () => {
    const sch = parseKiCadSchematic(SAMPLE_SCH);
    const board = parseKiCadBoard(COUPLED_PCB);
    const spice = exportKiCadSchematicToSpice(sch, "CoupledRC", {
      board,
      transient: true,
      stepSources: true,
      stopTime: 50e-6,
      tstep: 0.5e-6,
    });
    const circuit = parseSpice(spice);
    const tran = solveTran(circuit, {
      tstart: 0,
      tstop: 50e-6,
      tstep: 0.5e-6,
    });

    assert(tran.time.length >= 50);
    let vout: number[] | undefined;
    for (const [k, v] of tran.nodeVoltages.entries()) {
      if (k.toLowerCase() === "vout") vout = v;
    }
    assert(vout && vout.length === tran.time.length, "Missing VOUT waveform");
    const vStart = vout[0]!;
    const vEnd = vout[vout.length - 1]!;
    assert(vStart < 0.5, `Expected VOUT to start near 0V, got ${vStart}`);
    assert(vEnd > 4.5 && vEnd <= 5.2, `Expected VOUT to charge toward 5V (tau=10us, t=50us), got ${vEnd}`);
  });

  it("computes finite AC insertion loss (S21 dB) and PDN impedance |Z_PDN(f)| for .kicad_pcb", () => {
    const board = parseKiCadBoard(SAMPLE_PCB);
    const ac = buildKiCadBoardAcSweep(board);

    assert(ac.frequenciesHz.length >= 40, `Expected >= 40 frequency points, got ${ac.frequenciesHz.length}`);
    const seriesKeys = Object.keys(ac.series);
    const s21Key = seriesKeys.find((k) => k.startsWith("S21("));
    const zpdnKey = seriesKeys.find((k) => k.startsWith("Z_PDN("));

    assert(s21Key, `Expected an S21(...) series in [${seriesKeys.join(", ")}]`);
    assert(zpdnKey, `Expected a Z_PDN(...) series in [${seriesKeys.join(", ")}]`);

    const s21 = ac.series[s21Key!]!;
    const zpdn = ac.series[zpdnKey!]!;
    assert.strictEqual(s21.length, ac.frequenciesHz.length);
    assert.strictEqual(zpdn.length, ac.frequenciesHz.length);

    for (const val of s21) assert(Number.isFinite(val) && val > -120 && val < 30, `Unexpected S21 dB value: ${val}`);
    for (const val of zpdn) assert(Number.isFinite(val) && val > 0, `Unexpected Z_PDN value: ${val}`);
    // High-frequency insertion loss should drop relative to 1 MHz baseline
    assert(s21[s21.length - 1]! < s21[0]!, "Expected high-frequency roll-off in S21");
  });

  it("solves atopile passive RC filter and multi-IC SI/PI interconnect boards via SPICE solveTran", () => {
    const rcAto = `
module RCFilter:
    signal vcc_3v3
    signal vout
    signal gnd

    r1 = new Resistor
    c1 = new Capacitor
    r1.resistance = 1kohm
    c1.capacitance = 10nF

    vcc_3v3 ~> r1 ~> vout
    vout ~> c1 ~> gnd
`;
    const rcSpec = buildAtopileSimSpice(rcAto, { stopTime: 50e-6, tstep: 0.5e-6 });
    assert.strictEqual(rcSpec.mode, "circuit");
    const rcCircuit = parseSpice(rcSpec.spiceNetlist);
    const rcTran = solveTran(rcCircuit, {
      tstart: 0,
      tstop: rcSpec.stopTime,
      tstep: rcSpec.tstep,
    });
    let rcVout: number[] | undefined;
    for (const [k, v] of rcTran.nodeVoltages.entries()) {
      if (k.toLowerCase() === "vout") rcVout = v;
    }
    assert(rcVout && rcVout.length >= 50, "Missing atopile RC VOUT waveform");
    for (const val of rcVout) assert(Number.isFinite(val));
    assert(
      rcVout[rcVout.length - 1]! > 2.8,
      `Expected RC VOUT to charge toward 3.3V, got ${rcVout[rcVout.length - 1]}`,
    );

    const icBoardAto = `
component MCU:
    pin vcc
    pin gnd
    pin clk

component MemoryChip:
    pin vcc
    pin gnd
    pin clk

module DigitalCarrier:
    signal vcc_5v
    signal clk
    signal gnd

    u1 = new MCU
    u2 = new MemoryChip
    c_bulk = new Capacitor
    c_bulk.capacitance = 100nF

    u1.vcc ~ vcc_5v
    u2.vcc ~ vcc_5v
    c_bulk.p1 ~ vcc_5v
    c_bulk.p2 ~ gnd
    u1.clk ~ clk
    u2.clk ~ clk
    u1.gnd ~ gnd
    u2.gnd ~ gnd
`;
    const icSpec = buildAtopileSimSpice(icBoardAto);
    assert.strictEqual(icSpec.mode, "si-pi");
    const icCircuit = parseSpice(icSpec.spiceNetlist);
    const icTran = solveTran(icCircuit, {
      tstart: 0,
      tstop: icSpec.stopTime,
      tstep: icSpec.tstep,
    });
    assert(icTran.time.length >= 50);
    for (const [, series] of icTran.nodeVoltages.entries()) {
      for (const val of series) assert(Number.isFinite(val), "Non-finite value in atopile SI/PI waveform");
    }
  });
});
