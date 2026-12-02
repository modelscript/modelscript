// SPDX-License-Identifier: AGPL-3.0-or-later
import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  exportPscadPlantReachabilityEnvelope,
  lowerEmtNetlistToDae,
  lowerProtectionLockoutToTransitionSystem,
  propagateUnifiedControlAndUdm,
  verifyControlBlocksLockoutIc3,
  verifyIbrDqRideThrough,
  verifyIbrImpedancePassivity,
  verifyProtectionLockoutIc3,
  verifySwitchingHybridConsistency,
  verifyTimestepAndChatterSoundness,
  type EmtControlBlock,
  type EmtCustomFortranBlock,
  type EmtNetlist,
} from "../src/index.js";

function makeBaseIbrNetlist(overrides: Partial<EmtNetlist> = {}): EmtNetlist {
  return {
    buses: new Map([
      ["B_GRID", { id: "B_GRID", name: "Grid", baseKv: 230, phaseCount: 3, connectedBranchIds: ["BR_LINE"] }],
      ["B_POI", { id: "B_POI", name: "POI", baseKv: 230, phaseCount: 3, connectedBranchIds: ["BR_LINE"] }],
    ]),
    branches: [
      {
        id: "BR_LINE",
        kind: "rlc",
        fromBus: "B_GRID",
        toBus: "B_POI",
        resistanceOhm: 1.2,
        inductanceH: 0.025,
        capacitanceF: 0,
      },
    ],
    transformers: [],
    transmissionLines: [],
    fmuInstances: [],
    sources: [
      {
        id: "SRC_GRID",
        name: "GridSource",
        bus: "B_GRID",
        vPeakKv: 187.8,
        frequencyHz: 60,
        phaseRad: 0,
        mvaRating: 1200,
        rSourceOhm: 2.5,
        lSourceH: 0.04,
      },
    ],
    converterBridges: [
      {
        id: "IBR_1",
        acBus: "B_POI",
        kind: "vsc_pwm",
        ratedKvLL: 230,
        ratedMva: 100,
        vDcNominalKv: 1.5,
        armInductanceH: 0.005,
        dcCapacitanceF: 0.02,
      },
    ],
    nominalFrequencyHz: 60,
    ...overrides,
  };
}

describe("PSCAD Track L6: Real DAE/IC3 Lowering, IBR Passivity/Ride-Through (M6095-M6096), Timestep Soundness (M6097), & Unified ReducedProduct", () => {
  it("lowers EmtNetlist + EmtControlBlock[] + switching logic into DAEBuilder and detects Zeno & impulsive jumps (M6090)", () => {
    const netlist = makeBaseIbrNetlist({
      branches: [
        {
          id: "BR_SHUNT_CAP",
          kind: "rlc",
          fromBus: "B_POI",
          toBus: "GND",
          resistanceOhm: 0,
          inductanceH: 0,
          capacitanceF: 10e-6,
        },
        {
          id: "SW_ZENO",
          kind: "switch",
          fromBus: "B_GRID",
          toBus: "B_POI",
          resistanceOhm: 0.01,
          inductanceH: 0,
          capacitanceF: 0,
          openTimeSec: 0.1,
          closeTimeSec: 0.10002, // 20 us dwell -> Zeno
        },
        {
          id: "SW_CAP_SHORT",
          kind: "switch",
          fromBus: "B_POI",
          toBus: "GND",
          resistanceOhm: 0,
          inductanceH: 0,
          capacitanceF: 0,
          rClosedOhm: 0,
          status: "open",
          closeTimeSec: 0.05,
        },
      ],
    });

    const blocks: EmtControlBlock[] = [
      { id: "REF", kind: "const", inputs: [], params: { value: 1.0 } },
      { id: "PI_V", kind: "pi", inputs: ["REF"], params: { Kp: 2.0, Ti: 0.05 } },
      { id: "CMP_BAD", kind: "compar", inputs: ["PI_V"], params: { lo: 1.1, hi: 0.9 } },
    ];

    const lowered = lowerEmtNetlistToDae(netlist, blocks);
    try {
      assert.ok(lowered.summary.varCount >= 8, `Expected >= 8 DAE variables, got ${lowered.summary.varCount}`);
      assert.ok(lowered.summary.eqCount >= 6, `Expected >= 6 DAE equations, got ${lowered.summary.eqCount}`);
      assert.ok(lowered.summary.whenCount >= 3, `Expected >= 3 when equations, got ${lowered.summary.whenCount}`);
      assert.ok(lowered.summary.stateVarCount >= 4);
    } finally {
      lowered.arena.free?.();
    }

    const diags = verifySwitchingHybridConsistency(netlist, blocks);
    assert.ok(diags.some((d) => d.code === "M6090" && d.componentId === "SW_ZENO"));
    assert.ok(diags.some((d) => d.code === "M6090" && d.componentId === "CMP_BAD"));
    assert.ok(diags.some((d) => d.code === "M6090" && d.componentId === "SW_CAP_SHORT"));

    // Valid switching circuit with clean dwell & hysteresis certifies cleanly
    const cleanNetlist = makeBaseIbrNetlist({
      branches: [
        {
          id: "SW_CLEAN",
          kind: "switch",
          fromBus: "B_GRID",
          toBus: "B_POI",
          resistanceOhm: 0.01,
          inductanceH: 0.005,
          capacitanceF: 0,
          openTimeSec: 0.05,
          closeTimeSec: 0.25,
        },
      ],
    });
    const cleanBlocks: EmtControlBlock[] = [
      { id: "REF", kind: "const", inputs: [], params: { value: 1.0 } },
      { id: "CMP_OK", kind: "compar", inputs: ["REF"], params: { lo: 0.9, hi: 1.1 } },
    ];
    const cleanDiags = verifySwitchingHybridConsistency(cleanNetlist, cleanBlocks);
    assert.equal(
      cleanDiags.length,
      0,
      `Expected no M6090 on clean circuit, got ${cleanDiags.map((d) => d.message).join("; ")}`,
    );
  });

  it("lowers multi-gate protection/relay logic into TransitionSystem and proves/falsifies lockout via IC3Engine (M6091)", () => {
    const safeBlocks: EmtControlBlock[] = [
      { id: "TRIP_SIG", kind: "logic", inputs: [], params: {} },
      { id: "NOT_TRIP", kind: "gain", inputs: ["TRIP_SIG"], params: { G: -1 } },
      {
        id: "TRIP_DRV",
        kind: "gain",
        inputs: ["TRIP_SIG"],
        params: { G: 1 },
        actuator: { type: "breaker_status", targetId: "BRK_A" },
      },
      {
        id: "CLOSE_DRV",
        kind: "gain",
        inputs: ["NOT_TRIP"],
        params: { G: 1 },
        actuator: { type: "breaker_status", targetId: "BRK_A" },
      },
    ];

    const loweredSafe = lowerProtectionLockoutToTransitionSystem({
      breakerId: "BRK_A",
      blocks: safeBlocks,
      relays: [{ id: "RLY_51", ansiCode: "51", monitoredBus: "B_POI", tripBreakerId: "BRK_A", pickupCurrentA: 800 }],
    });
    assert.equal(loweredSafe.transitionSystem.stateVars.length, 5);
    assert.equal(loweredSafe.transitionSystem.nextStateVars.length, 5);
    assert.equal(loweredSafe.hasInterlock, true);
    assert.deepEqual(loweredSafe.relayIds, ["RLY_51"]);

    const safeRes = verifyProtectionLockoutIc3({ breakerId: "BRK_A", blocks: safeBlocks });
    assert.equal(safeRes.isProvenSafe, true);
    assert.equal(safeRes.diagnostics.length, 0);
    assert.equal(verifyControlBlocksLockoutIc3(safeBlocks).length, 0);

    // Un-interlocked trip and reclose drivers -> IC3 falsifies with M6091
    const unsafeBlocks: EmtControlBlock[] = [
      { id: "SIG_FAULT", kind: "logic", inputs: [], params: {} },
      { id: "SIG_REC", kind: "logic", inputs: [], params: {} },
      {
        id: "TRIP_DRV",
        kind: "gain",
        inputs: ["SIG_FAULT"],
        params: { G: 1 },
        actuator: { type: "breaker_status", targetId: "BRK_B" },
      },
      {
        id: "CLOSE_DRV",
        kind: "gain",
        inputs: ["SIG_REC"],
        params: { G: 1 },
        actuator: { type: "breaker_status", targetId: "BRK_B" },
      },
    ];
    const unsafeDiags = verifyControlBlocksLockoutIc3(unsafeBlocks);
    assert.ok(unsafeDiags.some((d) => d.code === "M6091" && d.componentId === "BRK_B"));
  });

  it("M6095 verifies IBR frequency-domain passivity over bounded SCR and X/R uncertainty via PassivityTheoryOracle", () => {
    const netlist = makeBaseIbrNetlist({
      controlBlocks: [
        { id: "PLL1", kind: "pll", inputs: [], params: { Kp: 6.0, Ki: 25.0 } },
        { id: "TD1", kind: "tdelay", inputs: [], params: { T: 30e-6 } },
      ],
    });

    const passiveRes = verifyIbrImpedancePassivity(netlist, {
      scrInterval: [4.0, 10.0],
      xrInterval: [4.0, 10.0],
      kpCurrentPu: 0.4,
      kiCurrentPu: 8.0,
      controlDelaySec: 30e-6,
    });
    assert.equal(passiveRes.isPassive, true);
    assert.ok(passiveRes.passivityMargin > 0);
    assert.equal(passiveRes.diagnostics.length, 0);

    // Excessive transport delay + weak grid SCR interval [1.1, 2.0] triggers M6095
    const nonPassiveRes = verifyIbrImpedancePassivity(netlist, {
      scrInterval: [1.1, 2.0],
      xrInterval: [8.0, 20.0],
      kpCurrentPu: 0.8,
      controlDelaySec: 250e-6,
      kpPll: 35.0,
      kiPll: 300.0,
    });
    assert.equal(nonPassiveRes.isPassive, false);
    assert.ok(nonPassiveRes.passivityMargin < 0);
    assert.ok(nonPassiveRes.violations.length > 0);
    assert.ok(nonPassiveRes.diagnostics.some((d) => d.code === "M6095"));
  });

  it("M6096 certifies IEEE 2800-2022 dq-frame LVRT/HVRT ride-through via HybridFlowpipeSolver + HjiLevelSetSolver and exports PlantReachabilityEnvelope", () => {
    const netlist = makeBaseIbrNetlist({
      controlBlocks: [
        { id: "PLL_IBR", kind: "pll", inputs: [], params: { Kp: 12.0, Ki: 60.0 } },
        { id: "WECC_1", kind: "wecc_ibr", inputs: [], params: { Imax: 1.25, kQv: 2.0 } },
        { id: "TD1", kind: "tdelay", inputs: [], params: { T: 30e-6 } },
      ],
    });

    const rtPass = verifyIbrDqRideThrough(netlist, {
      phaseJumpDeg: 15,
      lvrtVoltagePu: 0.25,
      hvrtVoltagePu: 1.2,
      horizonSec: 0.04,
    });
    assert.equal(rtPass.isCertifiedSafe, true);
    assert.equal(rtPass.lvrtSafe, true);
    assert.equal(rtPass.hvrtSafe, true);
    assert.equal(rtPass.diagnostics.length, 0);

    // Export PlantReachabilityEnvelope for digital-thread co-verification
    const envelope = exportPscadPlantReachabilityEnvelope("IBR_PLANT_1", netlist, {
      passivity: { scrInterval: [4.0, 10.0], xrInterval: [4.0, 10.0], controlDelaySec: 30e-6 },
      rideThrough: { phaseJumpDeg: 15, lvrtVoltagePu: 0.25, hvrtVoltagePu: 1.2, horizonSec: 0.04 },
    });
    assert.equal(envelope.sourceLanguage, "pscad");
    assert.equal(envelope.systemName, "IBR_PLANT_1");
    assert.equal(envelope.isCertifiedSafe, true);
    assert.ok(envelope.stateBounds["delta_rad"] !== undefined);
    assert.ok((envelope.passivityMargin ?? 0) > 0);
    assert.ok((envelope.cctLowerBoundSec ?? 0) > 0);
    assert.equal(envelope.proofDigest?.length, 64);

    // Adversarial severe phase jump + under-rated converter current limit fails M6096
    const rtFail = verifyIbrDqRideThrough(netlist, {
      kpPll: 4.0,
      kiPll: 20.0,
      currentLimitPu: 0.85,
      phaseJumpDeg: 55,
      unsafeAngleRad: 0.5,
      horizonSec: 0.05,
    });
    assert.equal(rtFail.isCertifiedSafe, false);
    assert.ok(rtFail.diagnostics.some((d) => d.code === "M6096"));
  });

  it("M6097 verifies Bergeron/ULM travel-time causality (tau_line >= dt) and trapezoidal numerical chatter", () => {
    const shortLineAndStiffNetlist = makeBaseIbrNetlist({
      transmissionLines: [
        {
          id: "ULM_SHORT",
          fromBus: "B_GRID",
          toBus: "B_POI",
          lengthKm: 5.0, // ~16.7 us travel time < 50 us dt!
          rPerKm: 0.05,
          lPerKm: 1.0e-3,
          cPerKm: 11.1e-9,
          modelType: "ulm",
        },
      ],
      branches: [
        {
          id: "BR_STIFF_RL",
          kind: "rlc",
          fromBus: "B_GRID",
          toBus: "B_POI",
          resistanceOhm: 100.0,
          inductanceH: 0.5e-3, // tau = 5 us << dt = 50 us -> H_trap < -0.66
          capacitanceF: 0,
        },
        {
          id: "SW_IND",
          kind: "switch",
          fromBus: "B_GRID",
          toBus: "B_POI",
          resistanceOhm: 0.01,
          inductanceH: 0.02,
          capacitanceF: 0,
          rOpenOhm: 1e9,
        },
      ],
    });

    const badRes = verifyTimestepAndChatterSoundness(shortLineAndStiffNetlist, { dtSec: 50e-6, enableCda: false });
    assert.equal(badRes.isSound, false);
    assert.ok((badRes.minTravelTimeSec ?? 1) < 50e-6);
    assert.ok(badRes.worstTrapezoidalGain < -0.33);
    assert.ok(badRes.diagnostics.some((d) => d.code === "M6097" && d.componentId === "ULM_SHORT"));
    assert.ok(badRes.diagnostics.some((d) => d.code === "M6097" && d.componentId === "BR_STIFF_RL"));
    assert.ok(badRes.diagnostics.some((d) => d.code === "M6097" && d.componentId === "SW_IND"));

    // Smaller dtSec <= tau_line AND CDA enabled certifies sound
    const goodRes = verifyTimestepAndChatterSoundness(shortLineAndStiffNetlist, { dtSec: 10e-6, enableCda: true });
    assert.equal(goodRes.isSound, true);
    assert.equal(goodRes.diagnostics.length, 0);
  });

  it("unifies CSMF control blocks and Fortran/C UDMs + ExternalRoutineContracts over ReducedProductDomain", () => {
    const blocks: EmtControlBlock[] = [
      { id: "V_MEAS", kind: "const", inputs: [], params: { value: 0.5 } }, // tightened with initialBounds [0.25, 0.75] below
      { id: "G_DOUBLE", kind: "gain", inputs: ["SIG_IN"], params: { G: 2.0 } },
      { id: "LIM_OUT", kind: "limit", inputs: ["UDM_OUT_SIG"], params: { min: -1.5, max: 1.5 } },
    ];

    const udms: EmtCustomFortranBlock[] = [
      {
        id: "UDM_CTRL",
        name: "VendorIbrLimit",
        scriptLang: "fortran",
        referencedPorts: ["IN_SIG"],
        assignedPorts: ["OUT_SIG"],
        numRealStates: 0,
        numIntStates: 0,
        inputs: [{ portName: "IN_SIG", sourceId: "G_DOUBLE" }],
        outputs: [{ portName: "OUT_SIG", targetId: "UDM_OUT_SIG" }],
        scriptSource: `
          REAL IN_SIG, OUT_SIG
          OUT_SIG = 0.5 * IN_SIG + 0.1
        `,
      },
    ];

    const unified = propagateUnifiedControlAndUdm({
      blocks,
      udms,
      initialBounds: { SIG_IN: [0.1, 0.4] },
      contracts: [
        {
          routineName: "ExternalSafetyClip",
          sourceLanguage: "c",
          inputs: [{ name: "UDM_OUT_SIG", low: 0.0, high: 1.0 }],
          outputs: [{ name: "CLIP_OUT", low: 0.0, high: 0.8 }],
          relationalBounds: [{ expr: "CLIP_OUT - UDM_OUT_SIG", relation: "<=", rhs: 0.0 }],
          assumptions: [],
          guarantees: [],
          isCertifiedSafe: true,
        },
      ],
    });

    assert.equal(unified.isFeasible, true);
    assert.equal(unified.udmContracts.length, 2);
    const gBounds = unified.variableBounds.get("G_DOUBLE");
    assert.ok(gBounds);
    assert.ok(Math.abs(gBounds.low - 0.2) < 1e-6 && Math.abs(gBounds.high - 0.8) < 1e-6);

    const udmOut = unified.variableBounds.get("UDM_OUT_SIG");
    assert.ok(udmOut);
    // 0.5 * [0.2, 0.8] + 0.1 = [0.2, 0.5]
    assert.ok(Math.abs(udmOut.low - 0.2) < 1e-6 && Math.abs(udmOut.high - 0.5) < 1e-6);

    const clipOut = unified.variableBounds.get("CLIP_OUT");
    assert.ok(clipOut);
    assert.ok(Math.abs(clipOut.low - 0.0) < 1e-6 && Math.abs(clipOut.high - 0.5) < 1e-6);
    assert.ok(unified.tightenedByReducedProduct.includes("CLIP_OUT"));

    // Contradictory relational clamp + UDM div-by-zero under propagated CSMF input [ -0.5, 0.5 ]
    const badUnified = propagateUnifiedControlAndUdm({
      blocks: [{ id: "BAD_LIM", kind: "limit", inputs: ["X"], params: { min: 2.0, max: 1.0 } }],
      udms: [
        {
          id: "UDM_DIV",
          name: "UnsafeDivUdm",
          scriptLang: "c",
          referencedPorts: ["DENOM"],
          assignedPorts: ["RES"],
          numRealStates: 0,
          numIntStates: 0,
          inputs: [{ portName: "DENOM", sourceId: "X" }],
          outputs: [{ portName: "RES", targetId: "Y" }],
          scriptSource: `
            double RES = 1.0 / DENOM;
          `,
        },
      ],
      initialBounds: { X: [-0.5, 0.5] },
    });
    assert.equal(badUnified.isFeasible, false);
    assert.ok(badUnified.diagnostics.some((d) => d.code === "M6061"));

    // Feasible CSMF + UDM pass detecting division-by-zero propagated from CSMF interval [-0.5, 0.5]
    const divUnified = propagateUnifiedControlAndUdm({
      blocks: [{ id: "GAIN_DEN", kind: "gain", inputs: ["X"], params: { G: 1.0 } }],
      udms: [
        {
          id: "UDM_DIV_PROP",
          name: "DivPropUdm",
          scriptLang: "c",
          referencedPorts: ["DENOM"],
          assignedPorts: ["RES"],
          numRealStates: 0,
          numIntStates: 0,
          inputs: [{ portName: "DENOM", sourceId: "GAIN_DEN" }],
          outputs: [{ portName: "RES", targetId: "Y" }],
          scriptSource: `
            double RES = 1.0 / DENOM;
          `,
        },
      ],
      initialBounds: { X: [-0.5, 0.5] },
    });
    assert.equal(divUnified.isFeasible, true);
    assert.ok(divUnified.diagnostics.some((d) => d.code === "M6069"));
    assert.equal(divUnified.udmContracts[0]?.isCertifiedSafe, false);
  });
});
