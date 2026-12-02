// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  exportAmplDispatchEnvelope,
  instantiateAmpl,
  parseAmplModel,
  solveAmpl,
  verifyAmplFormal,
} from "@modelscript/ampl";
import {
  exportPscadPlantReachabilityEnvelope,
  verifyIbrDqRideThrough,
  verifyIbrImpedancePassivity,
  type EmtNetlist,
} from "@modelscript/pscad";
import {
  certifyMultibusPowerFlowSolvability,
  exportPssePlantReachabilityEnvelope,
  parseDyr,
  parseRaw,
  pruneContingenciesCertified,
  verifyRelayCoordinationIc3Stl,
  verifyTransientCctSosBarrier,
} from "@modelscript/psse";
import {
  PBox,
  ProofManifestGenerator,
  verifyDispatchPhysicsSafety,
  type OptimizationDispatchEnvelope,
  type PlantReachabilityEnvelope,
} from "@modelscript/runtime";
import assert from "node:assert/strict";
import { describe, it } from "node:test";

const MESHED_4BUS_RAW = `0, 100.00, 33, 0, 1, 60.00 / PSS/E-33.0
4-BUS MESHED GRID WITH IBR
WAVE 2 TRACK X2
1, 'SLACK_G1', 230.0000, 3, 1, 1, 1, 1.02000, 0.0000
2, 'IBR_GEN2', 230.0000, 2, 1, 1, 1, 1.01000, -1.0000
3, 'LOAD_B3 ', 230.0000, 1, 1, 1, 1, 0.99500, -2.5000
4, 'LOAD_B4 ', 230.0000, 1, 1, 1, 1, 0.99000, -3.0000
0 / END OF BUS DATA, BEGIN LOAD DATA
3, '1 ', 1, 1, 1, 60.000, 15.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
4, '1 ', 1, 1, 1, 50.000, 12.000, 0.0, 0.0, 0.0, 0.0, 1, 1, 0
0 / END OF LOAD DATA, BEGIN FIXED SHUNT DATA
0 / END OF FIXED SHUNT DATA, BEGIN GENERATOR DATA
1, '1 ', 70.0, 0.0, 150.0, -80.0, 1.02, 0, 100.0, 0.0, 0.20, 0.0, 0.0, 1.0, 1, 100.0, 150.0, 0.0
2, '1 ', 42.0, 0.0, 100.0, -50.0, 1.01, 0, 100.0, 0.0, 0.25, 0.0, 0.0, 1.0, 1, 100.0, 100.0, 0.0
0 / END OF GENERATOR DATA, BEGIN BRANCH DATA
1, 2, '1 ', 0.00400, 0.04000, 0.02000, 200.0, 220.0, 240.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 10.0
1, 3, '1 ', 0.00600, 0.05000, 0.02000, 180.0, 200.0, 220.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 10.0
2, 4, '1 ', 0.00600, 0.05000, 0.02000, 180.0, 200.0, 220.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 10.0
3, 4, '1 ', 0.00500, 0.04500, 0.01500, 160.0, 180.0, 200.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 10.0
1, 4, '1 ', 0.00800, 0.06000, 0.01500, 160.0, 180.0, 200.0, 0.0, 0.0, 0.0, 0.0, 1, 1, 10.0
0 / END OF BRANCH DATA, BEGIN TRANSFORMER DATA
0 / END OF TRANSFORMER DATA
Q
`;

const COORDINATED_DYR = `
1 'GENROU' 1 0.03 5.5 0.5 0.05 4.5 1.5 1.7 1.6 0.22 0.35 0.16 0.10 0.08 0.25 /
1 'SEXS'   1 0.1 10.0 50.0 0.05 -5.0 5.0 /
1 'TGOV1'  1 0.05 0.3 1.05 0.0 1.0 3.0 0.0 /
2 'GENCLS' 1 4.0 2.0 /
1 3 '1' 'DISTRL' 1 0.035 0.0 0.075 0.35 0.120 1.00 0.05 /
3 'LDSHBL' 1 59.3 0.15 0.05 0.10 58.9 0.15 0.05 0.10 58.5 0.15 0.05 0.10 /
4 'LVSHBL' 1 0.88 1.50 0.05 0.10 0.85 0.80 0.05 0.10 0.80 0.30 0.05 0.10 /
`;

function makeMatchingIbrEmtNetlist(): EmtNetlist {
  return {
    buses: new Map([
      ["B_GRID", { id: "B_GRID", name: "Grid", baseKv: 230, phaseCount: 3, connectedBranchIds: ["BR_LINE"] }],
      ["B_POI", { id: "B_POI", name: "IBR_GEN2_POI", baseKv: 230, phaseCount: 3, connectedBranchIds: ["BR_LINE"] }],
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
        id: "IBR_GEN2",
        acBus: "B_POI",
        kind: "vsc_pwm",
        ratedKvLL: 230,
        ratedMva: 100,
        vDcNominalKv: 1.5,
        armInductanceH: 0.005,
        dcCapacitanceF: 0.02,
      },
    ],
    controlBlocks: [
      { id: "PLL_IBR", kind: "pll", inputs: [], params: { Kp: 12.0, Ki: 60.0 } },
      { id: "WECC_1", kind: "wecc_ibr", inputs: [], params: { Imax: 1.25, kQv: 2.0 } },
      { id: "TD1", kind: "tdelay", inputs: [], params: { T: 30e-6 } },
    ],
    nominalFrequencyHz: 60,
  };
}

const AMPL_OPF_MODEL = `
  param P_load := 110;              # unit: MW
  param iBase := 50;                # unit: MW
  param bandMargin := 4;            # unit: MW

  var P_gen1 >= 70, <= 140;           # unit: MW
  var P_ibr2 >= 42, <= 50;            # unit: MW
  var V_bus_3 >= 1.0098, <= 1.0101;   # unit: pu
  var V_bus_4 >= 1.0099, <= 1.0101;   # unit: pu
  var frequency_hz >= 59.98, <= 60.02; # unit: Hz
  var v_poi_pu >= 1.005, <= 1.020;    # unit: pu
  var i_d_pu >= 0.82, <= 0.85;        # unit: pu
  var i_q_pu >= 0.01, <= 0.04;        # unit: pu
  var delta_rad >= -0.01, <= 0.01;    # unit: 1

  minimize DispatchCost:
    22 * P_gen1 + 18 * P_ibr2;

  s.t. SpinningReserve: P_gen1 + P_ibr2 >= P_load;
  s.t. IbrPowerBandLo: P_ibr2 - iBase * i_d_pu >= -bandMargin;
  s.t. IbrPowerBandHi: P_ibr2 - iBase * i_d_pu <= bandMargin;
  s.t. Bus3VoltBand: 1.005 <= V_bus_3 <= 1.015;
  s.t. Bus4VoltBand: 1.005 <= V_bus_4 <= 1.015;
  s.t. FreqBand: 59.90 <= frequency_hz <= 60.10;
  s.t. PoiVoltBand: 0.98 <= v_poi_pu <= 1.04;
  s.t. IdBand: 0.80 <= i_d_pu <= 0.86;
  s.t. IqBand: -0.02 <= i_q_pu <= 0.06;
  s.t. DeltaBand: -0.02 <= delta_rad <= 0.02;
`;

function projectDispatchToPlantScope(
  envelope: OptimizationDispatchEnvelope,
  interfaceVars: readonly string[],
): OptimizationDispatchEnvelope {
  const setpoints: Record<string, number> = {};
  const uncertaintyBox: Record<string, { low: number; high: number }> = {};
  for (const name of interfaceVars) {
    if (name in envelope.setpoints) {
      setpoints[name] = envelope.setpoints[name]!;
    }
    if (name in envelope.uncertaintyBox) {
      uncertaintyBox[name] = { ...envelope.uncertaintyBox[name]! };
    }
  }
  return {
    ...envelope,
    setpoints,
    uncertaintyBox,
  };
}

describe("Wave 2 Track X2: AMPL OPF Dispatch -> PSS/E + PSCAD Physics Safety Co-Verification", () => {
  it("Test 1: certifies safe AMPL OPF dispatch against both PSS/E and PSCAD PlantReachabilityEnvelopes with valid SHA-256 ProofManifests", async () => {
    // 1. Formulate, solve, and formally verify AMPL economic dispatch / OPF setpoints
    const model = parseAmplModel(AMPL_OPF_MODEL);
    const problem = instantiateAmpl(model);
    const sol = await solveAmpl(problem);
    assert.equal(sol.status, "OPTIMAL", `Expected OPTIMAL AMPL solve, got ${sol.status}: ${sol.message}`);

    const dispatchUncertainty = {
      P_gen1: { low: -0.4, high: 0.4 },
      P_ibr2: { low: -0.3, high: 0.3 },
      V_bus_3: { low: -0.0002, high: 0.0002 },
      V_bus_4: { low: -0.0002, high: 0.0002 },
      frequency_hz: { low: -0.02, high: 0.02 },
      v_poi_pu: { low: -0.01, high: 0.01 },
      i_d_pu: { low: -0.005, high: 0.005 },
      i_q_pu: { low: -0.005, high: 0.005 },
      delta_rad: { low: -0.005, high: 0.005 },
    };

    const amplReport = verifyAmplFormal(AMPL_OPF_MODEL, undefined, {
      solution: sol,
      uncertainParams: dispatchUncertainty,
      solutionCertifier: { tolerance: 1e-5, epsilon: 1e-4 },
    });
    assert.equal(
      amplReport.verified,
      true,
      `Expected AMPL formal verification to pass, got: ${JSON.stringify(amplReport.diagnostics)}`,
    );
    assert.equal(amplReport.presolve.feasible, true);
    assert.equal(amplReport.convexity.isGloballyConvex, true);
    assert.equal(amplReport.dimensional.verified, true);
    assert.equal(amplReport.solutionCertificate?.certified, true);
    assert.equal(amplReport.robustCertificate?.robustlyFeasible, true);
    assert.ok(amplReport.dispatchEnvelope);

    const amplEnvelope = exportAmplDispatchEnvelope(problem, sol, {
      model,
      uncertaintyBox: dispatchUncertainty,
      tolerance: 1e-5,
      epsilon: 1e-4,
    });
    assert.equal(amplEnvelope.sourceLanguage, "ampl");
    assert.equal(amplEnvelope.isCertifiedOptimal, true);
    assert.equal(amplEnvelope.isRobustlyFeasible, true);
    assert.ok(amplEnvelope.kktGap <= 1e-4, `Expected KKT gap <= 1e-4, got ${amplEnvelope.kktGap}`);
    assert.match(amplEnvelope.proofDigest ?? "", /^[0-9a-f]{64}$/);

    // 2. Run PSS/E multi-bus solvability, N-1 contingency pruning, SOS CCT barrier, and relay IC3+STL
    const psseCase = parseRaw(MESHED_4BUS_RAW);
    psseCase.dyr = parseDyr(COORDINATED_DYR);

    const busPBoxes = new Map([
      [3, { pMw: PBox.fromInterval(-63.0, -57.0), qMvar: PBox.fromInterval(-16.0, -14.0) }],
      [4, { pMw: PBox.fromInterval(-52.5, -47.5), qMvar: PBox.fromInterval(-13.0, -11.0) }],
    ]);
    const solvability = certifyMultibusPowerFlowSolvability(psseCase, {
      busPBoxes,
      loadUncertaintyFraction: 0.05,
      renewableUncertaintyFraction: 0.08,
      maxAggregateDeltaMw: 15.0,
      voltageBoundsPu: [0.9, 1.1],
    });
    assert.equal(solvability.certifiedSolvable, true);
    assert.equal(solvability.krawczykContracted, true);

    const contingencies = pruneContingenciesCertified(psseCase, {
      injectionUncertaintyFraction: 0.05,
      thermalLimitScale: 1.0,
    });
    assert.equal(contingencies.zeroFalseNegativesCertified, true);
    assert.equal(contingencies.violatingCount, 0);

    const cctBarrier = verifyTransientCctSosBarrier(psseCase, { targetClearingTimeSec: 0.05 });
    assert.equal(cctBarrier.safe, true);
    assert.ok(cctBarrier.minCctLowerBoundSec >= 0.05);

    const relayCoordination = verifyRelayCoordinationIc3Stl(psseCase);
    assert.equal(relayCoordination.safe, true);

    const psseEnvelope: PlantReachabilityEnvelope = exportPssePlantReachabilityEnvelope(psseCase, {
      systemName: "4BUS_IBR_PSSE_PLANT",
      solvability,
      cctBarrier,
      relayCoordination,
      targetClearingTimeSec: 0.05,
    });
    assert.equal(psseEnvelope.sourceLanguage, "psse");
    assert.equal(psseEnvelope.isCertifiedSafe, true);
    assert.match(psseEnvelope.proofDigest ?? "", /^[0-9a-f]{64}$/);

    // 3. Run PSCAD IBR impedance passivity & IEEE 2800-2022 dq-frame LVRT/HVRT ride-through
    const emtNetlist = makeMatchingIbrEmtNetlist();
    const passivityOpts = {
      scrInterval: [4.0, 10.0] as [number, number],
      xrInterval: [4.0, 10.0] as [number, number],
      kpCurrentPu: 0.4,
      kiCurrentPu: 8.0,
      controlDelaySec: 30e-6,
    };
    const rideThroughOpts = {
      phaseJumpDeg: 15,
      lvrtVoltagePu: 0.25,
      hvrtVoltagePu: 1.2,
      horizonSec: 0.04,
    };

    const passivity = verifyIbrImpedancePassivity(emtNetlist, passivityOpts);
    assert.equal(passivity.isPassive, true);
    assert.ok(passivity.passivityMargin > 0);

    const rideThrough = verifyIbrDqRideThrough(emtNetlist, rideThroughOpts);
    assert.equal(rideThrough.isCertifiedSafe, true);
    assert.equal(rideThrough.lvrtSafe, true);
    assert.equal(rideThrough.hvrtSafe, true);

    const pscadEnvelope: PlantReachabilityEnvelope = exportPscadPlantReachabilityEnvelope(
      "IBR_GEN2_PSCAD_PLANT",
      emtNetlist,
      { passivity: passivityOpts, rideThrough: rideThroughOpts },
    );
    assert.equal(pscadEnvelope.sourceLanguage, "pscad");
    assert.equal(pscadEnvelope.isCertifiedSafe, true);
    assert.match(pscadEnvelope.proofDigest ?? "", /^[0-9a-f]{64}$/);

    // 4. Verify AMPL dispatch safety against BOTH PSS/E and PSCAD envelopes
    const psseDispatch = projectDispatchToPlantScope(amplEnvelope, ["V_bus_3", "V_bus_4", "frequency_hz"]);
    const pscadDispatch = projectDispatchToPlantScope(amplEnvelope, ["v_poi_pu", "i_d_pu", "i_q_pu", "delta_rad"]);

    const psseCoVerify = verifyDispatchPhysicsSafety(psseDispatch, psseEnvelope, {
      maxKktGap: 1e-4,
      minCctSec: 0.05,
    });
    assert.equal(
      psseCoVerify.verified,
      true,
      `PSS/E co-verification failed: ${psseCoVerify.summary}\nbounds=${JSON.stringify(psseEnvelope.stateBounds)}\nviolations=${JSON.stringify(psseCoVerify.violations)}`,
    );
    assert.equal(psseCoVerify.status, "CERTIFIED_SAFE");
    assert.deepEqual(psseCoVerify.violatingVariables, []);
    assert.deepEqual(psseCoVerify.violatingMargins, []);
    assert.equal(psseCoVerify.manifest.isCertifiedCompliant, true);
    assert.match(psseCoVerify.digest, /^[0-9a-f]{64}$/);
    const psseManifestVerify = ProofManifestGenerator.verifyManifest(psseCoVerify.manifest);
    assert.equal(psseManifestVerify.isValid, true);
    assert.equal(psseManifestVerify.computedRootHash, psseCoVerify.manifest.compositeRootHash);

    const pscadCoVerify = verifyDispatchPhysicsSafety(pscadDispatch, pscadEnvelope, {
      maxKktGap: 1e-4,
      minPassivityMargin: 0.01,
    });
    assert.equal(
      pscadCoVerify.verified,
      true,
      `PSCAD co-verification failed: ${pscadCoVerify.summary}\nbounds=${JSON.stringify(pscadEnvelope.stateBounds)}\nviolations=${JSON.stringify(pscadCoVerify.violations)}`,
    );
    assert.equal(pscadCoVerify.status, "CERTIFIED_SAFE");
    assert.deepEqual(pscadCoVerify.violatingVariables, []);
    assert.deepEqual(pscadCoVerify.violatingMargins, []);
    assert.equal(pscadCoVerify.manifest.isCertifiedCompliant, true);
    assert.match(pscadCoVerify.digest, /^[0-9a-f]{64}$/);
    const pscadManifestVerify = ProofManifestGenerator.verifyManifest(pscadCoVerify.manifest);
    assert.equal(pscadManifestVerify.isValid, true);
    assert.equal(pscadManifestVerify.computedRootHash, pscadCoVerify.manifest.compositeRootHash);
  });

  it("Test 2: detects out-of-envelope AMPL dispatches against PSS/E (voltage/CCT/thermal) and PSCAD (IBR passivity/ride-through) with FALSIFIED manifests", async () => {
    const model = parseAmplModel(AMPL_OPF_MODEL);
    const problem = instantiateAmpl(model);
    const sol = await solveAmpl(problem);
    assert.equal(sol.status, "OPTIMAL", `Expected OPTIMAL AMPL solve, got ${sol.status}: ${sol.message}`);

    const baseEnvelope = exportAmplDispatchEnvelope(problem, sol, {
      model,
      uncertaintyBox: {
        V_bus_3: { low: -0.0002, high: 0.0002 },
        V_bus_4: { low: -0.0002, high: 0.0002 },
        frequency_hz: { low: -0.02, high: 0.02 },
        v_poi_pu: { low: -0.01, high: 0.01 },
        i_d_pu: { low: -0.005, high: 0.005 },
        i_q_pu: { low: -0.005, high: 0.005 },
        delta_rad: { low: -0.005, high: 0.005 },
      },
      tolerance: 1e-5,
      epsilon: 1e-4,
    });

    // 2A. PSS/E violation: perturb V_bus_3 outside PSS/E solvability envelope + N-1 thermal limit + CCT violation (P8021/P8022)
    const tightThermalRaw = MESHED_4BUS_RAW.replace("60.000, 15.000", "125.000, 20.000")
      .replace("1, 3, '1 ', 0.00600, 0.05000, 0.02000, 180.0", "1, 3, '1 ', 0.00600, 0.05000, 0.02000, 75.0")
      .replace("1, 4, '1 ', 0.00800, 0.06000, 0.01500, 160.0", "1, 4, '1 ', 0.00800, 0.06000, 0.01500, 70.0");
    const tightPsseCase = parseRaw(tightThermalRaw);
    tightPsseCase.dyr = parseDyr(COORDINATED_DYR);

    const pruneViolations = pruneContingenciesCertified(tightPsseCase, {
      injectionUncertaintyFraction: 0.05,
    });
    assert.ok(pruneViolations.violatingCount >= 1, "Expected N-1 thermal contingency violation on stressed case");
    const worstContingency = pruneViolations.isolatedContingencies.find((c) => c.status === "CERTIFIED_VIOLATION");
    assert.ok(worstContingency);
    const thermalMarginPct = Number((100.0 - worstContingency.maxEnclosedLoadingPct).toFixed(4));
    assert.ok(thermalMarginPct < 0);

    const psseCase = parseRaw(MESHED_4BUS_RAW);
    psseCase.dyr = parseDyr(COORDINATED_DYR);

    const solvability = certifyMultibusPowerFlowSolvability(psseCase, { voltageBoundsPu: [0.9, 1.1] });
    const slowCctBarrier = verifyTransientCctSosBarrier(psseCase, {
      targetClearingTimeSec: 0.8,
      postFaultXRatio: 1.8,
    });
    assert.equal(slowCctBarrier.safe, false);

    const baseStressedEnvelope = exportPssePlantReachabilityEnvelope(psseCase, {
      systemName: "4BUS_IBR_STRESSED_PSSE",
      solvability,
      cctBarrier: slowCctBarrier,
      targetClearingTimeSec: 0.8,
    });
    const stressedPsseEnvelope: PlantReachabilityEnvelope = {
      ...baseStressedEnvelope,
      safetyMargins: {
        ...baseStressedEnvelope.safetyMargins,
        n1ThermalMarginPct: thermalMarginPct,
      },
    };
    assert.equal(stressedPsseEnvelope.isCertifiedSafe, false);

    const psseBase = projectDispatchToPlantScope(baseEnvelope, ["V_bus_3", "V_bus_4", "frequency_hz"]);
    const perturbedPsseDispatch: OptimizationDispatchEnvelope = {
      ...psseBase,
      setpoints: {
        ...psseBase.setpoints,
        V_bus_3: 1.14, // outside PSS/E V_bus_3 reachability envelope
      },
      uncertaintyBox: {
        ...psseBase.uncertaintyBox,
        V_bus_3: { low: -0.02, high: 0.03 },
      },
      activeLimits: [{ name: "branch_1_3_thermal", expr: "S_1_3 <= 75 MVA", slack: thermalMarginPct }],
    };

    const psseFail = verifyDispatchPhysicsSafety(perturbedPsseDispatch, stressedPsseEnvelope, {
      minCctSec: 0.8,
    });
    assert.equal(psseFail.verified, false);
    assert.equal(psseFail.status, "VIOLATED");
    assert.ok(
      psseFail.violatingVariables.includes("V_bus_3"),
      `Expected V_bus_3 violation, got ${psseFail.violatingVariables}`,
    );
    assert.ok(!psseFail.violatingVariables.includes("frequency_hz"));
    assert.ok(
      psseFail.violatingMargins.includes("cctLowerBoundSec"),
      `Expected cctLowerBoundSec in ${psseFail.violatingMargins}`,
    );
    assert.ok(
      psseFail.violatingMargins.includes("cctMarginSec"),
      `Expected cctMarginSec in ${psseFail.violatingMargins}`,
    );
    assert.ok(
      psseFail.violatingMargins.includes("n1ThermalMarginPct"),
      `Expected n1ThermalMarginPct in ${psseFail.violatingMargins}`,
    );
    assert.ok(psseFail.violatingMargins.includes("branch_1_3_thermal"));
    assert.equal(psseFail.manifest.isCertifiedCompliant, false);
    assert.ok(psseFail.manifest.items.some((item) => item.verificationStatus === "FALSIFIED"));
    assert.equal(ProofManifestGenerator.verifyManifest(psseFail.manifest).isValid, true);

    // 2B. PSCAD violation: weak-grid / high-delay non-passive IBR + dispatch i_d_pu & delta_rad outside ride-through tube
    const emtNetlist = makeMatchingIbrEmtNetlist();
    const weakPscadEnvelope = exportPscadPlantReachabilityEnvelope("IBR_GEN2_WEAK_GRID", emtNetlist, {
      passivity: {
        scrInterval: [1.1, 2.0],
        xrInterval: [8.0, 20.0],
        kpCurrentPu: 0.8,
        controlDelaySec: 250e-6,
        kpPll: 35.0,
        kiPll: 300.0,
      },
      rideThrough: {
        phaseJumpDeg: 15,
        lvrtVoltagePu: 0.25,
        hvrtVoltagePu: 1.2,
        horizonSec: 0.04,
      },
    });
    assert.equal(weakPscadEnvelope.isCertifiedSafe, false);
    assert.ok((weakPscadEnvelope.passivityMargin ?? 0) < 0);

    const pscadBase = projectDispatchToPlantScope(baseEnvelope, ["v_poi_pu", "i_d_pu", "i_q_pu", "delta_rad"]);
    const perturbedPscadDispatch: OptimizationDispatchEnvelope = {
      ...pscadBase,
      setpoints: {
        ...pscadBase.setpoints,
        i_d_pu: 1.35, // exceeds converter current ceiling & reachable i_d_pu tube
        delta_rad: 1.45, // exceeds PLL synchronism angle enclosure
      },
      uncertaintyBox: {
        ...pscadBase.uncertaintyBox,
        i_d_pu: { low: -0.05, high: 0.05 },
        delta_rad: { low: -0.05, high: 0.05 },
      },
    };

    const pscadFail = verifyDispatchPhysicsSafety(perturbedPscadDispatch, weakPscadEnvelope, {
      minPassivityMargin: 0.01,
    });
    assert.equal(pscadFail.verified, false);
    assert.equal(pscadFail.status, "VIOLATED");
    assert.ok(
      pscadFail.violatingVariables.includes("i_d_pu"),
      `Expected i_d_pu violation, got ${pscadFail.violatingVariables}`,
    );
    assert.ok(
      pscadFail.violatingVariables.includes("delta_rad"),
      `Expected delta_rad violation, got ${pscadFail.violatingVariables}`,
    );
    assert.ok(!pscadFail.violatingVariables.includes("v_poi_pu"));
    assert.ok(
      pscadFail.violatingMargins.includes("passivityMargin"),
      `Expected passivityMargin in ${pscadFail.violatingMargins}`,
    );
    assert.equal(pscadFail.manifest.isCertifiedCompliant, false);
    assert.ok(pscadFail.manifest.items.some((item) => item.verificationStatus === "FALSIFIED"));
    assert.equal(ProofManifestGenerator.verifyManifest(pscadFail.manifest).isValid, true);
  });
});
