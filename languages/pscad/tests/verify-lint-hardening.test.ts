// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  verifyControlAlgebraicLoopsFast,
  verifyControlHc4SaturationReachable,
} from "../src/analysis/fast-static-checks.js";
import { analyzeUdmNumericalSafety } from "../src/analysis/udm-cfg-analyzer.js";
import { generateCigreB4HvdcNetlist } from "../src/benchmarking/cigre-b4-hvdc.js";
import { lintPscx } from "../src/lints/index.js";
import { runFrequencyScan } from "../src/solver/frequency-scanner.js";
import { runHarmonicsStudy } from "../src/studies/harmonics-study.js";
import { synchronizeIeee2800ToPscad } from "../src/tgg/pscad-ieee-sync.js";
import type { EmtControlBlock, EmtNetlist, PscxProject } from "../src/types.js";
import { extractSequencePhasors, verifyIeee2800Compliance } from "../src/verification/ieee2800.js";

describe("PSCAD Verification & Lint Hardening", () => {
  it("IEEE 2800 uses phase-to-ground peak vBase and 1-cycle window for phase-angle jump", () => {
    const f0 = 60.0;
    const omega = 2 * Math.PI * f0;
    const dt = 50e-6;
    const n = Math.round(0.15 / dt);
    const time = new Float64Array(n);
    const va = new Float64Array(n);
    const vb = new Float64Array(n);
    const vc = new Float64Array(n);
    const ia = new Float64Array(n);
    const ib = new Float64Array(n);
    const ic = new Float64Array(n);

    const vBasePeak = (230e3 * Math.SQRT2) / Math.sqrt(3);
    const jumpRad = (25.0 * Math.PI) / 180.0;

    for (let k = 0; k < n; k++) {
      const t = k * dt;
      time[k] = t;
      const phi = t >= 0.05 ? jumpRad : 0.0;
      va[k] = vBasePeak * Math.sin(omega * t + phi);
      vb[k] = vBasePeak * Math.sin(omega * t - (2 * Math.PI) / 3 + phi);
      vc[k] = vBasePeak * Math.sin(omega * t + (2 * Math.PI) / 3 + phi);
      ia[k] = 1000 * Math.sin(omega * t + phi);
      ib[k] = 1000 * Math.sin(omega * t - (2 * Math.PI) / 3 + phi);
      ic[k] = 1000 * Math.sin(omega * t + (2 * Math.PI) / 3 + phi);
    }

    const seq = extractSequencePhasors(time, { a: va, b: vb, c: vc }, { a: ia, b: ib, c: ic }, f0);
    assert.ok(
      Math.abs(seq.maxPhaseJumpDeg - 25.0) < 0.5,
      `Expected 1-cycle phase jump ~25.0 deg, got ${seq.maxPhaseJumpDeg}`,
    );

    const netlist: EmtNetlist = {
      buses: new Map([["POI", { id: "POI", name: "POI", baseKv: 230, phaseCount: 3, connectedBranchIds: [] }]]),
      branches: [],
      transformers: [],
      transmissionLines: [],
      fmuInstances: [],
      sources: [],
      nominalFrequencyHz: f0,
    };

    const report = verifyIeee2800Compliance(
      "PhaseJump25",
      netlist,
      { time, vPoi: va, iIbr: ia, vPoiAbc: { a: va, b: vb, c: vc }, iIbrAbc: { a: ia, b: ib, c: ic } },
      { faultStartSec: 0.05, faultDurationSec: 0.02, vPreFaultKv: 230.0, vFaultKv: 230.0, ratedCurrentAmp: 1000 },
    );
    const c542 = report.checks.find((c) => c.clause === "5.4.2");
    assert.ok(c542);
    assert.equal(c542.status, "PASS");
    assert.ok(c542.measuredValue.includes("1.00 pu"), `Expected 1.00 pu, got ${c542.measuredValue}`);
  });

  it("IEEE 519 harmonics study normalizes individual harmonic orders as % of fundamental", () => {
    const netlist: EmtNetlist = {
      buses: new Map([
        ["SRC", { id: "SRC", name: "SRC", baseKv: 230, phaseCount: 3, connectedBranchIds: ["R1"] }],
        ["LOAD", { id: "LOAD", name: "LOAD", baseKv: 230, phaseCount: 3, connectedBranchIds: ["R1", "RLOAD"] }],
      ]),
      branches: [
        {
          id: "R1",
          kind: "rlc",
          fromBus: "SRC",
          toBus: "LOAD",
          resistanceOhm: 1.0,
          inductanceH: 0.005,
          capacitanceF: 0,
        },
        {
          id: "RLOAD",
          kind: "rlc",
          fromBus: "LOAD",
          toBus: "GND",
          resistanceOhm: 100.0,
          inductanceH: 0,
          capacitanceF: 0,
        },
      ],
      transformers: [],
      transmissionLines: [],
      fmuInstances: [],
      sources: [
        {
          id: "S1",
          name: "S1",
          bus: "SRC",
          vPeakKv: (230 * Math.SQRT2) / Math.sqrt(3),
          frequencyHz: 60,
          phaseRad: 0,
          mvaRating: 100,
          rSourceOhm: 0.5,
          lSourceH: 0.005,
        },
      ],
      nominalFrequencyHz: 60,
    };

    const harm = runHarmonicsStudy(netlist, {
      busId: "LOAD",
      durationSec: 0.05,
      timeStepSec: 50e-6,
      maxHarmonicOrder: 15,
    });
    assert.ok(harm.orders.length > 0);
    for (const o of harm.orders) {
      assert.ok(
        o.magnitudePercent < 5.0,
        `Expected normalized % magnitude < 5%, got ${o.magnitudePercent}% at h=${o.order}`,
      );
    }
  });

  it("Frequency scanner avoids 0.02H branch default and uses transformer kV/MVA zBase", () => {
    const rOnlyScan = runFrequencyScan(
      {
        buses: new Map([["B1", { id: "B1", name: "B1", baseKv: 230, phaseCount: 3, connectedBranchIds: ["R_SHUNT"] }]]),
        branches: [{ id: "R_SHUNT", kind: "rlc", fromBus: "B1", toBus: "0", resistanceOhm: 50.0 } as never],
        transformers: [],
        transmissionLines: [],
        fmuInstances: [],
        sources: [],
        nominalFrequencyHz: 60,
      },
      { busId: "B1", fMinHz: 60, fMaxHz: 60, fStepHz: 1, mode: "single_phase" },
    );
    assert.ok(Math.abs(rOnlyScan.rOhm[0]! - 50.0) < 0.01);
    assert.ok(
      Math.abs(rOnlyScan.xOhm[0]!) < 0.01,
      `Pure resistive branch must have ~0 reactance, got ${rOnlyScan.xOhm[0]}`,
    );

    // 230 kV, 100 MVA -> zBase = 529 Ohm; xPu = 0.1 -> X(60Hz) = 52.9 Ohm
    const xfmrScan = runFrequencyScan(
      {
        buses: new Map([
          ["P", { id: "P", name: "P", baseKv: 230, phaseCount: 3, connectedBranchIds: [] }],
          ["S", { id: "S", name: "S", baseKv: 23, phaseCount: 3, connectedBranchIds: [] }],
        ]),
        branches: [
          { id: "GND_S", kind: "rlc", fromBus: "S", toBus: "0", resistanceOhm: 1e-6, inductanceH: 0, capacitanceF: 0 },
        ],
        transformers: [
          {
            id: "T1",
            fromBus: "P",
            toBus: "S",
            mvaRating: 100,
            primaryKv: 230,
            secondaryKv: 23,
            leakageReactancePu: 0.1,
            windingConnection: "Yg-Yg",
          },
        ],
        transmissionLines: [],
        fmuInstances: [],
        sources: [],
        nominalFrequencyHz: 60,
      },
      { busId: "P", fMinHz: 60, fMaxHz: 60, fStepHz: 1, mode: "single_phase" },
    );
    assert.ok(Math.abs(xfmrScan.xOhm[0]! - 52.9) < 0.2, `Expected transformer X ~ 52.9 Ohm, got ${xfmrScan.xOhm[0]}`);
  });

  it("CIGRE B4 surge arresters connect DC buses to GND", () => {
    const netlist = generateCigreB4HvdcNetlist();
    const mov1 = netlist.surgeArresters?.find((a) => a.id === "MOV_DC1");
    const mov2 = netlist.surgeArresters?.find((a) => a.id === "MOV_DC2");
    assert.equal(mov1?.toBus, "GND");
    assert.equal(mov2?.toBus, "GND");
    assert.notEqual(mov1?.fromBus, mov1?.toBus);
    assert.notEqual(mov2?.fromBus, mov2?.toBus);
  });

  it("pscad-ieee-sync matches <User> elements as well as <Component>", () => {
    const pscxWithUser = `<?xml version="1.0" encoding="UTF-8"?>
<project name="UserSyncProj" version="5.0.0">
  <definitions>
    <Definition classid="UserCmpDefn" name="Main">
      <schematic>
        <User classid="UserCmp" defn="master:ibr" id="IBR1" x="100" y="100">
          <param name="LVRT_mode" value="IEEE2800_Standard"/>
          <param name="Kp_v" value="2.5"/>
          <param name="Ki_v" value="40"/>
        </User>
      </schematic>
    </Definition>
  </definitions>
</project>`;
    const reportText = `IEEE 2800-2022 Interconnection Verification Report for 'UserSyncProj':
  • [FAIL] Clause 5.3.2 (LVRT): Trip or momentary cessation detected
  • [PASS] Clause 5.4.1 (Reactive Current): T_step = 15.0 ms`;
    const res = synchronizeIeee2800ToPscad(pscxWithUser, reportText);
    assert.ok(res.changes.some((c) => c.property === "LVRT_mode" && c.reconciledVal === "Legacy_Trip"));
    assert.ok(res.updatedText.includes('value="Legacy_Trip"'));
  });

  it("fast-static-checks handles PSCAD delay-breaking kinds and UL/LL/Max/Min limits", () => {
    const loopBlocks: EmtControlBlock[] = [
      { id: "G1", kind: "gain", inputs: ["INT1"], params: { gain: 1 } },
      { id: "INT1", kind: "integral", inputs: ["G1"], params: { UL: 10, LL: -10 } },
      { id: "G2", kind: "gain", inputs: ["FP1"], params: { gain: 1 } },
      { id: "FP1", kind: "fp_int", inputs: ["G2"], params: { Max: 5, Min: -5 } },
      { id: "G3", kind: "gain", inputs: ["UR1"], params: { gain: 1 } },
      { id: "UR1", kind: "upramp", inputs: ["G3"], params: {} },
      { id: "G4", kind: "gain", inputs: ["BD1"], params: { gain: 1 } },
      { id: "BD1", kind: "bin_delay", inputs: ["G4"], params: {} },
    ];
    assert.equal(verifyControlAlgebraicLoopsFast(loopBlocks).length, 0);
    assert.equal(verifyControlHc4SaturationReachable(loopBlocks).length, 0);

    const unbounded = verifyControlHc4SaturationReachable([
      { id: "INT_BAD", kind: "integral", inputs: [], params: {} },
    ]);
    assert.equal(unbounded.length, 1);
    assert.equal(unbounded[0]!.code, "M6087");
  });

  it("analyzeUdmNumericalSafety skips DATA/comments and invalidates non-literal reassignments", () => {
    const safeFortran = `
      DATA A, B / 0.0, 1.0 /
      /* comment with 1.0 / 0.0 */
      DEN = 0.0
      DEN = MAX(ABS(VIN), 1.0)
      OUT = 10.0 / DEN
    `;
    assert.equal(analyzeUdmNumericalSafety(safeFortran).length, 0);

    const unsafeFortran = `
      DEN = 0.0
      OUT = 10.0 / DEN
    `;
    const hazards = analyzeUdmNumericalSafety(unsafeFortran);
    assert.equal(hazards.length, 1);
    assert.equal(hazards[0]!.kind, "division_by_zero");
  });

  it("lints M6001 galvanic isolation and M6044 voltage source shorted to ground", () => {
    const dummyProj: PscxProject = {
      name: "TopologyLintTest",
      version: "5.0",
      settings: { timeStepUs: 50, durationSec: 0.1, startType: "flat", frequencyHz: 60 },
      rootModule: { id: "Main", name: "Main", buses: [], components: [], wires: [] },
      subModules: new Map(),
      linkedLibraries: [],
    };

    const groundedNetlist: EmtNetlist = {
      buses: new Map([
        ["B1", { id: "B1", name: "B1", baseKv: 230, phaseCount: 3, connectedBranchIds: ["BR1"] }],
        ["B2", { id: "B2", name: "B2", baseKv: 230, phaseCount: 3, connectedBranchIds: ["BR1"] }],
        ["B3", { id: "B3", name: "B3", baseKv: 230, phaseCount: 3, connectedBranchIds: ["BR2"] }],
        ["B4", { id: "B4", name: "B4", baseKv: 230, phaseCount: 3, connectedBranchIds: ["BR2"] }],
      ]),
      branches: [
        { id: "BR1", kind: "rlc", fromBus: "B1", toBus: "B2", resistanceOhm: 1, inductanceH: 0.01, capacitanceF: 0 },
        { id: "BR2", kind: "rlc", fromBus: "B3", toBus: "B4", resistanceOhm: 1, inductanceH: 0.01, capacitanceF: 0 },
      ],
      transformers: [
        {
          id: "TX1",
          fromBus: "B1",
          toBus: "B3",
          mvaRating: 100,
          primaryKv: 230,
          secondaryKv: 230,
          leakageReactancePu: 0.1,
          windingConnection: "Yg-D",
        },
      ],
      transmissionLines: [],
      fmuInstances: [],
      sources: [],
      inductionMachines: [{ id: "IM1", bus: "B2", ratedMva: 10, ratedKvLL: 230, frequencyHz: 60 }],
      converterBridges: [{ id: "CB1", acBus: "B3", kind: "vsc_pwm", ratedKvLL: 230, ratedMva: 50 }],
      nominalFrequencyHz: 60,
    };
    const groundedDiags = lintPscx(dummyProj, { tier: "formal", netlist: groundedNetlist });
    assert.equal(groundedDiags.filter((d) => d.code === "M6001").length, 0);

    const shortNetlist: EmtNetlist = {
      buses: new Map([
        ["B_SHORT", { id: "B_SHORT", name: "B_SHORT", baseKv: 230, phaseCount: 3, connectedBranchIds: ["BR_GND"] }],
      ]),
      branches: [
        {
          id: "BR_GND",
          kind: "rlc",
          fromBus: "B_SHORT",
          toBus: "GND",
          resistanceOhm: 0,
          inductanceH: 0,
          capacitanceF: 0,
        },
      ],
      transformers: [],
      transmissionLines: [],
      fmuInstances: [],
      sources: [
        {
          id: "V_IDEAL",
          name: "V_IDEAL",
          bus: "B_SHORT",
          vPeakKv: 187.8,
          frequencyHz: 60,
          phaseRad: 0,
          mvaRating: 100,
          rSourceOhm: 0,
          lSourceH: 0,
          rSourceSpecified: true,
        },
      ],
      nominalFrequencyHz: 60,
    };
    const shortDiags = lintPscx(dummyProj, { tier: "fast", netlist: shortNetlist });
    assert.ok(
      shortDiags.some((d) => d.code === "M6044"),
      "Expected M6044 for ideal voltage source shorted to GND",
    );
  });
});
