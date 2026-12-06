// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  computeIapwsIf97Water,
  computeProfileLikelihood,
  computeSparseKineticsJacobian,
  computeUnifacActivity,
  computeUniquacActivity,
  reduceMechanismDrgep,
  runBatchedVirtualPopulation,
  solveCubicEos,
  solveFluxBalanceAnalysis,
  solveMoma,
  solveOptKnock,
  solveParsimoniousFba,
  solvePHFlash,
  solvePSFlash,
  solvePTFlash,
  solveVLLEFlash,
  type DrgepReactionSpec,
  type KineticsReactionSpec,
  type ThermalFlashComponent,
} from "../src/index.js";
import * as solversIndex from "../src/solvers/index.js";

describe("Workstream 1: Advanced Chemical Thermodynamics & Multiphase Flash", () => {
  it("computes multicomponent UNIQUAC activity coefficients satisfying boundary and Gibbs-Duhem laws", () => {
    const T = 330;
    const r = [2.1055, 0.92];
    const q = [1.972, 1.4];
    const tau = [
      [1.0, 0.65],
      [0.82, 1.0],
    ];

    // Pure component limits: gamma_i(x_i = 1) = 1
    const gPure1 = computeUniquacActivity([1, 0], T, r, q, tau);
    assert.ok(Math.abs(gPure1[0]! - 1.0) < 1e-12);
    assert.ok(gPure1[1]! > 1.0);

    const gPure2 = computeUniquacActivity([0, 1], T, r, q, tau);
    assert.ok(Math.abs(gPure2[1]! - 1.0) < 1e-12);

    // Numerical Gibbs-Duhem check: x1 * d(ln g1)/dx1 + x2 * d(ln g2)/dx1 = 0
    const x1 = 0.35;
    const h = 1e-6;
    const gp = computeUniquacActivity([x1 + h, 1 - x1 - h], T, r, q, tau);
    const gm = computeUniquacActivity([x1 - h, 1 - x1 + h], T, r, q, tau);
    const d1 = (Math.log(gp[0]!) - Math.log(gm[0]!)) / (2 * h);
    const d2 = (Math.log(gp[1]!) - Math.log(gm[1]!)) / (2 * h);
    assert.ok(Math.abs(x1 * d1 + (1 - x1) * d2) < 1e-7);

    // Ternary Gibbs-Duhem along composition ray and energy-matrix mode
    const r3 = [2.1, 1.4, 0.92];
    const q3 = [1.97, 1.44, 1.4];
    const dU = [
      [0, 1200, 2500],
      [400, 0, 1800],
      [-500, 900, 0],
    ];
    const xBase = [0.3, 0.4, 0.3];
    const g3p = computeUniquacActivity([xBase[0]! + h, xBase[1]! - h, xBase[2]!], T, r3, q3, dU, {
      isEnergyMatrix: true,
    });
    const g3m = computeUniquacActivity([xBase[0]! - h, xBase[1]! + h, xBase[2]!], T, r3, q3, dU, {
      isEnergyMatrix: true,
    });
    const gd3 =
      xBase[0]! * ((Math.log(g3p[0]!) - Math.log(g3m[0]!)) / (2 * h)) +
      xBase[1]! * ((Math.log(g3p[1]!) - Math.log(g3m[1]!)) / (2 * h)) +
      xBase[2]! * ((Math.log(g3p[2]!) - Math.log(g3m[2]!)) / (2 * h));
    assert.ok(Math.abs(gd3) < 1e-7);
  });

  it("computes UNIFAC activity coefficients across CH3, CH2, OH, H2O, ACH, CO, and COOH groups", () => {
    const T = 340;
    const ethanol = { CH3: 1, CH2: 1, OH: 1 };
    const water = { H2O: 1 };
    const benzene = { ACH: 6 };
    const acetone = { CH3: 2, CO: 1 };
    const aceticAcid = { CH3: 1, COOH: 1 };
    const hexane = { CH3: 2, CH2: 4 };

    // Pure component limit = 1
    const gEthPure = computeUnifacActivity([1, 0], T, [ethanol, water]);
    assert.ok(Math.abs(gEthPure[0]! - 1.0) < 1e-12);
    // Ethanol in water exhibits positive deviation (gamma > 1)
    assert.ok(gEthPure[1]! > 1.5);

    // Gibbs-Duhem verification for ethanol + water
    const x1 = 0.4;
    const h = 1e-6;
    const gp = computeUnifacActivity([x1 + h, 1 - x1 - h], T, [ethanol, water]);
    const gm = computeUnifacActivity([x1 - h, 1 - x1 + h], T, [ethanol, water]);
    const gd =
      x1 * ((Math.log(gp[0]!) - Math.log(gm[0]!)) / (2 * h)) +
      (1 - x1) * ((Math.log(gp[1]!) - Math.log(gm[1]!)) / (2 * h));
    assert.ok(Math.abs(gd) < 1e-7);

    // Acetone-water & acetic-acid-benzene mixtures
    const gAceWat = computeUnifacActivity([0.3, 0.7], T, [acetone, water]);
    assert.ok(gAceWat[0]! > 1.0 && gAceWat[1]! > 1.0);

    const gAcidBenz = computeUnifacActivity([0.5, 0.5], T, [aceticAcid, benzene]);
    assert.ok(Number.isFinite(gAcidBenz[0]!) && gAcidBenz[0]! > 1.0);

    // Hexane + water exhibits extreme positive deviation (immiscibility)
    const gHexWat = computeUnifacActivity([0.999, 0.001], 298.15, [hexane, water]);
    assert.ok(gHexWat[1]! > 50);
  });

  it("matches official IAPWS-IF97 Region 1, Region 2, and Region 4 verification benchmarks", () => {
    // Region 4 saturation pressure benchmarks
    const r4_300 = computeIapwsIf97Water(300, 1e6);
    assert.ok(Math.abs(r4_300.saturationPressure - 0.353658941e4) / 0.353658941e4 < 1e-8);

    const r4_500 = computeIapwsIf97Water(500, 3e6);
    assert.ok(Math.abs(r4_500.saturationPressure - 0.263889776e7) / 0.263889776e7 < 1e-8);

    const r4_600 = computeIapwsIf97Water(600, 15e6);
    assert.ok(Math.abs(r4_600.saturationPressure - 0.123443146e8) / 0.123443146e8 < 1e-8);

    // Region 1 compressed liquid benchmarks
    const r1a = computeIapwsIf97Water(300, 3e6);
    assert.equal(r1a.region, 1);
    assert.ok(Math.abs(1 / r1a.density - 0.100215168e-2) / 0.100215168e-2 < 1e-7);
    assert.ok(Math.abs(r1a.specificEnthalpy - 0.115331273e6) / 0.115331273e6 < 1e-7);
    assert.ok(Math.abs(r1a.specificEntropy - 0.392294792e3) / 0.392294792e3 < 1e-7);

    const r1b = computeIapwsIf97Water(300, 80e6);
    assert.equal(r1b.region, 1);
    assert.ok(Math.abs(1 / r1b.density - 0.971180894e-3) / 0.971180894e-3 < 1e-7);
    assert.ok(Math.abs(r1b.specificEnthalpy - 0.184142828e6) / 0.184142828e6 < 1e-7);
    assert.ok(Math.abs(r1b.specificEntropy - 0.368563852e3) / 0.368563852e3 < 1e-7);

    const r1c = computeIapwsIf97Water(500, 3e6);
    assert.equal(r1c.region, 1);
    assert.ok(Math.abs(1 / r1c.density - 0.1202418e-2) / 0.1202418e-2 < 1e-7);
    assert.ok(Math.abs(r1c.specificEnthalpy - 0.975542239e6) / 0.975542239e6 < 1e-7);
    assert.ok(Math.abs(r1c.specificEntropy - 0.258041912e4) / 0.258041912e4 < 1e-7);

    // Region 2 superheated vapor benchmarks
    const r2a = computeIapwsIf97Water(300, 0.0035e6);
    assert.equal(r2a.region, 2);
    assert.ok(Math.abs(1 / r2a.density - 0.394913866e2) / 0.394913866e2 < 1e-7);
    assert.ok(Math.abs(r2a.specificEnthalpy - 0.254991145e7) / 0.254991145e7 < 1e-7);
    assert.ok(Math.abs(r2a.specificEntropy - 0.852238967e4) / 0.852238967e4 < 1e-7);

    const r2b = computeIapwsIf97Water(700, 0.0035e6);
    assert.equal(r2b.region, 2);
    assert.ok(Math.abs(1 / r2b.density - 0.923015898e2) / 0.923015898e2 < 1e-7);
    assert.ok(Math.abs(r2b.specificEnthalpy - 0.333568375e7) / 0.333568375e7 < 1e-7);
    assert.ok(Math.abs(r2b.specificEntropy - 0.101749996e5) / 0.101749996e5 < 1e-7);

    const r2c = computeIapwsIf97Water(700, 30e6);
    assert.equal(r2c.region, 2);
    assert.ok(Math.abs(1 / r2c.density - 0.542946619e-2) / 0.542946619e-2 < 1e-7);
    assert.ok(Math.abs(r2c.specificEnthalpy - 0.263149474e7) / 0.263149474e7 < 1e-7);
    assert.ok(Math.abs(r2c.specificEntropy - 0.517540298e4) / 0.517540298e4 < 1e-7);

    // Region 4 saturation line detection
    const pSat500 = r4_500.saturationPressure;
    const r4Sat = computeIapwsIf97Water(500, pSat500, { quality: 0.5 });
    assert.equal(r4Sat.region, 4);
    assert.ok(r4Sat.specificEnthalpy > 1.5e6 && r4Sat.specificEnthalpy < 2.2e6);
  });

  it("solves PH and PS flashes consistently with PR EOS and PT flash round-trips", () => {
    const pentane: ThermalFlashComponent = {
      name: "nC5",
      Tc: 469.7,
      Pc: 3.37e6,
      omega: 0.251,
      cpCoeffs: [26.6, 0.34, -1.2e-4, 0],
    };
    const hexane: ThermalFlashComponent = {
      name: "nC6",
      Tc: 507.6,
      Pc: 3.025e6,
      omega: 0.301,
      cpCoeffs: [31.2, 0.41, -1.5e-4, 0],
    };
    const comps = [pentane, hexane];
    const feed = [0.5, 0.5];
    const P = 2.2e5;
    const T_ref = 350;

    // Evaluate reference enthalpy & entropy at T=350 K via PT flash + PR departure
    const pt = solvePTFlash(comps, feed, T_ref, P, { model: "PR" });
    assert.equal(pt.phase, "two-phase");

    // First run PH flash at arbitrary target to discover exact H(350) via round-trip check
    // Specifically: compute PH at H(350) by probing PH at 0 to get H_ref, or directly via EOS:
    const R = 8.314462618;
    const hIg = (c: ThermalFlashComponent, T: number) => {
      const [a0, a1, a2] = c.cpCoeffs!;
      const tr = 298.15;
      return a0 * (T - tr) + 0.5 * a1 * (T * T - tr * tr) + (1 / 3) * a2 * (T ** 3 - tr ** 3);
    };
    const sIg = (c: ThermalFlashComponent, T: number) => {
      const [a0, a1, a2] = c.cpCoeffs!;
      const tr = 298.15;
      return a0 * Math.log(T / tr) + a1 * (T - tr) + 0.5 * a2 * (T * T - tr * tr) - R * Math.log(P / 101325);
    };
    const eosL = solveCubicEos(
      "PR",
      [pentane as Required<ThermalFlashComponent>, hexane as Required<ThermalFlashComponent>],
      pt.x,
      T_ref,
      P,
    );
    const eosV = solveCubicEos(
      "PR",
      [pentane as Required<ThermalFlashComponent>, hexane as Required<ThermalFlashComponent>],
      pt.y,
      T_ref,
      P,
    );
    const H_L = pt.x[0]! * hIg(pentane, T_ref) + pt.x[1]! * hIg(hexane, T_ref) + eosL.H_depL;
    const H_V = pt.y[0]! * hIg(pentane, T_ref) + pt.y[1]! * hIg(hexane, T_ref) + eosV.H_depV;
    const H_target = (1 - pt.vaporFraction) * H_L + pt.vaporFraction * H_V;

    const gDepL = R * T_ref * (pt.x[0]! * Math.log(eosL.phiL[0]!) + pt.x[1]! * Math.log(eosL.phiL[1]!));
    const gDepV = R * T_ref * (pt.y[0]! * Math.log(eosV.phiV[0]!) + pt.y[1]! * Math.log(eosV.phiV[1]!));
    const S_L =
      pt.x[0]! * (sIg(pentane, T_ref) - R * Math.log(pt.x[0]!)) +
      pt.x[1]! * (sIg(hexane, T_ref) - R * Math.log(pt.x[1]!)) +
      (eosL.H_depL - gDepL) / T_ref;
    const S_V =
      pt.y[0]! * (sIg(pentane, T_ref) - R * Math.log(pt.y[0]!)) +
      pt.y[1]! * (sIg(hexane, T_ref) - R * Math.log(pt.y[1]!)) +
      (eosV.H_depV - gDepV) / T_ref;
    const S_target = (1 - pt.vaporFraction) * S_L + pt.vaporFraction * S_V;

    const ph = solvePHFlash(comps, feed, H_target, P, { model: "PR", TMin: 250, TMax: 500 });
    assert.equal(ph.converged, true);
    assert.equal(ph.phase, "two-phase");
    assert.ok(Math.abs(ph.T - T_ref) < 1e-3);
    assert.ok(Math.abs(ph.vaporFraction - pt.vaporFraction) < 1e-4);

    const ps = solvePSFlash(comps, feed, S_target, P, { model: "PR", TMin: 250, TMax: 500 });
    assert.equal(ps.converged, true);
    assert.equal(ps.phase, "two-phase");
    assert.ok(Math.abs(ps.T - T_ref) < 1e-3);
    assert.ok(Math.abs(ps.vaporFraction - pt.vaporFraction) < 1e-4);

    // Subcooled liquid and superheated vapor via PH flash
    const phLiq = solvePHFlash(comps, feed, H_L - 10000, P, { model: "PR", TMin: 200, TMax: 500 });
    assert.equal(phLiq.converged, true);
    assert.equal(phLiq.phase, "liquid");
    assert.ok(phLiq.T < T_ref);

    const phVap = solvePHFlash(comps, feed, H_V + 15000, P, { model: "PR", TMin: 200, TMax: 600 });
    assert.equal(phVap.converged, true);
    assert.equal(phVap.phase, "vapor");
    assert.ok(phVap.T > T_ref);
  });

  it("solves three-phase VLLE, two-phase LLE, and VLE flashes with exact iso-activity & mass balance", () => {
    // 1. NRTL partially-miscible binary: high pressure -> LLE, low pressure -> vapor
    const tau = [
      [0, 2.6],
      [2.6, 0],
    ];
    const alpha = [
      [0, 0.2],
      [0.2, 0],
    ];
    const comps = [
      { name: "Organic", Psat: 1.4e5 },
      { name: "Water", Psat: 0.8e5 },
    ];

    const lle = solveVLLEFlash(comps, [0.5, 0.5], 340, 5.0e5, { model: "NRTL", tau, alpha });
    assert.equal(lle.converged, true);
    assert.equal(lle.phase, "LLE");
    assert.equal(lle.vaporFraction, 0);
    assert.ok(lle.liquid1Fraction > 0.2 && lle.liquid2Fraction > 0.2);
    assert.ok(Math.abs(lle.liquid1Fraction + lle.liquid2Fraction - 1) < 1e-9);
    assert.ok(Math.abs(lle.x1[0]! - lle.x2[0]!) > 0.3);

    // 2. Ternary UNIFAC Hexane + Water + Ethanol across vapor -> VLE -> VLLE -> LLE
    const unifacComps = [
      { name: "Hexane", Psat: 0.8e5 },
      { name: "Water", Psat: 0.25e5 },
      { name: "Ethanol", Psat: 0.5e5 },
    ];
    const subgroups = [{ CH3: 2, CH2: 4 }, { H2O: 1 }, { CH3: 1, CH2: 1, OH: 1 }];
    const feed = [0.45, 0.45, 0.1];

    // Simultaneous 3-phase VLLE at P = 1.19e5 Pa, T = 335 K
    const vlle = solveVLLEFlash(unifacComps, feed, 335, 1.19e5, {
      model: "UNIFAC",
      subgroups,
    });
    assert.equal(vlle.converged, true);
    assert.equal(vlle.phase, "VLLE");
    assert.ok(vlle.vaporFraction > 0.02 && vlle.liquid1Fraction > 0.2 && vlle.liquid2Fraction > 0.2);
    assert.ok(Math.abs(vlle.vaporFraction + vlle.liquid1Fraction + vlle.liquid2Fraction - 1) < 1e-9);
    // Component mass balance across all 3 phases
    for (let i = 0; i < 3; i++) {
      const zRec =
        vlle.liquid1Fraction * vlle.x1[i]! + vlle.liquid2Fraction * vlle.x2[i]! + vlle.vaporFraction * vlle.y[i]!;
      assert.ok(Math.abs(zRec - feed[i]!) < 1e-7);
    }
    // Liquid-liquid iso-activity: gamma1_i * x1_i == gamma2_i * x2_i
    const g1 = computeUnifacActivity(vlle.x1, 335, subgroups);
    const g2 = computeUnifacActivity(vlle.x2, 335, subgroups);
    for (let i = 0; i < 3; i++) {
      assert.ok(Math.abs(g1[i]! * vlle.x1[i]! - g2[i]! * vlle.x2[i]!) < 1e-6);
    }

    // Two-phase LLE at elevated pressure P = 2.0e5 Pa
    const lleTer = solveVLLEFlash(unifacComps, feed, 335, 2.0e5, {
      model: "UNIFAC",
      subgroups,
    });
    assert.equal(lleTer.converged, true);
    assert.equal(lleTer.phase, "LLE");
    assert.ok(lleTer.x1[0]! > 0.7 || lleTer.x2[0]! > 0.7);

    // Two-phase VLE when hexane boils out at P = 1.15e5 Pa
    const vleTer = solveVLLEFlash(unifacComps, feed, 335, 1.15e5, {
      model: "UNIFAC",
      subgroups,
    });
    assert.equal(vleTer.converged, true);
    assert.equal(vleTer.phase, "VLE");
  });
});

describe("Workstream 1: Chemical Mechanism Reduction & Sparse Kinetics Jacobian", () => {
  it("reduces a chemical mechanism via DRGEP preserving important species and pruning trace branches", () => {
    const species = ["Fuel", "R1", "P1", "Side", "Trace1", "Trace2"];
    const reactions: DrgepReactionSpec[] = [
      // Main pathway: Fuel -> R1 -> P1 (rate = 10)
      { name: "main1", reactants: { Fuel: 1 }, products: { R1: 1 }, rate: 10.0 },
      { name: "main2", reactants: { R1: 1 }, products: { P1: 1 }, rate: 10.0 },
      // Weak side reaction consuming Fuel (rate = 0.2 -> r_Fuel,Side = 0.2 / 10.2 = 0.0196)
      { name: "side", reactants: { Fuel: 1 }, products: { Side: 1 }, rate: 0.2 },
      // Decoupled trace subnetwork: Trace1 -> Trace2 (rate = 5.0, no link to Fuel/P1)
      { name: "trace", reactants: { Trace1: 1 }, products: { Trace2: 1 }, rate: 5.0 },
    ];

    const res = reduceMechanismDrgep(reactions, species, ["Fuel"], 0.1);
    assert.deepEqual(res.keptSpecies, ["Fuel", "R1", "P1"]);
    assert.deepEqual(res.keptReactions, [0, 1]);
    assert.equal(res.interactionCoefficients["Fuel"], 1.0);
    assert.ok(res.interactionCoefficients["R1"]! > 0.9);
    assert.ok(res.interactionCoefficients["P1"]! > 0.9);
    assert.ok(res.interactionCoefficients["Side"]! < 0.05);
    assert.equal(res.interactionCoefficients["Trace1"], 0);
    assert.equal(res.interactionCoefficients["Trace2"], 0);
    assert.ok(Math.abs(res.reductionRatio - 0.5) < 1e-12);
  });

  it("computes analytical sparse CSR/COO kinetics Jacobian matching central finite differences", () => {
    // Robertson-like + reversible reaction network:
    // R0: A -> B          (kf = 0.04)
    // R1: B + B -> B + C  (kf = 3e4)
    // R2: B + C -> A + C  (kf = 1e2)
    // R3: A + B <-> D     (kf = 2.5, kr = 0.5)
    const reactions: KineticsReactionSpec[] = [
      { reactants: { A: 1 }, products: { B: 1 } },
      { reactants: { B: 2 }, products: { B: 1, C: 1 } },
      { reactants: { B: 1, C: 1 }, products: { A: 1, C: 1 } },
      { reactants: { A: 1, B: 1 }, products: { D: 1 }, reverseRateConstant: 0.5 },
    ];
    const rateConstants = [0.04, 3e4, 1e2, 2.5];
    const conc = { A: 0.8, B: 0.05, C: 0.15, D: 0.3 };

    const jac = computeSparseKineticsJacobian(reactions, conc, rateConstants);
    assert.equal(jac.numSpecies, 4);
    assert.equal(jac.rowPtr.length, 5);
    assert.equal(jac.rowPtr[4], jac.nnz);
    assert.equal(jac.coo.length, jac.nnz);

    // Reconstruct dense analytical Jacobian from CSR
    const J_csr = Array.from({ length: 4 }, () => new Float64Array(4));
    for (let r = 0; r < 4; r++) {
      for (let idx = jac.rowPtr[r]!; idx < jac.rowPtr[r + 1]!; idx++) {
        J_csr[r]![jac.colIdx[idx]!] = jac.values[idx]!;
      }
    }
    // Check COO matches CSR identically
    for (const entry of jac.coo) {
      assert.equal(J_csr[entry.row]![entry.col], entry.value);
    }

    // Verify every entry against central finite differences of dcdt
    const names = ["A", "B", "C", "D"] as const;
    const eps = 1e-7;
    for (let col = 0; col < 4; col++) {
      const cPlus: Record<string, number> = { ...conc };
      const cMinus: Record<string, number> = { ...conc };
      cPlus[names[col]!] = conc[names[col]!] + eps;
      cMinus[names[col]!] = conc[names[col]!] - eps;
      const fp = computeSparseKineticsJacobian(reactions, cPlus, rateConstants).dcdt;
      const fm = computeSparseKineticsJacobian(reactions, cMinus, rateConstants).dcdt;
      for (let row = 0; row < 4; row++) {
        const fd = (fp[row]! - fm[row]!) / (2 * eps);
        const relScale = Math.max(1.0, Math.abs(fd));
        assert.ok(Math.abs(J_csr[row]![col]! - fd) <= 1e-6 * relScale);
      }
    }
  });
});

describe("Workstream 1: Advanced Metabolic Network & QSP Solvers", () => {
  it("solves pFBA minimizing total flux norm while preserving optimal FBA biomass", () => {
    // Network with:
    //   v0: uptake -> A (0 <= v0 <= 10)
    //   v1: short path A -> B (0 <= v1 <= 20)
    //   v2, v3: redundant longer 2-step path A -> M -> B (0 <= v2, v3 <= 20)
    //   v4: futile cycle M -> A (0 <= v4 <= 20)
    //   v5: biomass B -> out (0 <= v5 <= 20)
    // Species: [A, M, B]
    const S = [
      [1, -1, -1, 0, 1, 0], // A
      [0, 0, 1, -1, -1, 0], // M
      [0, 1, 0, 1, 0, -1], // B
    ];
    const lb = [0, 0, 0, 0, 0, 0];
    const ub = [10, 20, 20, 20, 20, 20];
    const obj = [0, 0, 0, 0, 0, 1];

    const fba = solveFluxBalanceAnalysis(S, lb, ub, obj);
    const pfba = solveParsimoniousFba(S, lb, ub, obj);

    assert.equal(pfba.feasible, true);
    assert.ok(Math.abs(pfba.objectiveValue - 10.0) < 1e-5);
    assert.ok(pfba.objectiveValue >= fba.objectiveValue - 1e-3);
    // pFBA chooses short path (v1=10, v5=10, v0=10 -> L1=30) and zeroes longer/futile paths
    assert.ok(Math.abs(pfba.fluxes[0]! - 10) < 1e-4);
    assert.ok(Math.abs(pfba.fluxes[1]! - 10) < 1e-4);
    assert.ok(Math.abs(pfba.fluxes[2]!) < 1e-3);
    assert.ok(Math.abs(pfba.fluxes[3]!) < 1e-3);
    assert.ok(Math.abs(pfba.fluxes[4]!) < 1e-3);
    assert.ok(Math.abs(pfba.totalFluxL1 - 30) < 1e-3);

    // Check S * v = 0
    for (let i = 0; i < S.length; i++) {
      let s = 0;
      for (let j = 0; j < 6; j++) s += S[i]![j]! * pfba.fluxes[j]!;
      assert.ok(Math.abs(s) < 1e-6);
    }
  });

  it("solves MOMA knockout minimizing Euclidean distance to wild-type fluxes", () => {
    // Parallel pathways from A to B:
    // v0: uptake -> A, v1: A -> B, v2: A -> B, v3: B -> sink
    // Wait: make v1 (knocked out) and two alternatives v2 (direct A->B), v3 (A->C), v4 (C->B)
    // Wild-type has v0=10, v1=6, v2=2, v3=2, v4=2, v5(sink)=10.
    // Knocking out v1 (=0) forces +6 split across v2 vs (v3=v4).
    // Minimizing (v2 - 2)^2 + (v3 - 2)^2 + (v4 - 2)^2 s.t. v2 + v3 = 8, v3 = v4:
    //   d2 = v2 - 2, d3 = v3 - 2, d2 + d3 = 6 -> min d2^2 + 2 * d3^2 => d2 = 4, d3 = 2 => v2 = 6, v3 = v4 = 4!
    const S = [
      [1, -1, -1, -1, 0, 0], // A
      [0, 0, 0, 1, -1, 0], // C
      [0, 1, 1, 0, 1, -1], // B
    ];
    const lb = [0, 0, 0, 0, 0, 0];
    const ub = [10, 20, 20, 20, 20, 20];
    const vWt = [10, 6, 2, 2, 2, 10];

    const momaFree = solveMoma(S, lb, ub, vWt, [1]);
    assert.equal(momaFree.feasible, true);
    assert.equal(momaFree.fluxes[1], 0);
    // Analytical optimum with free v0 in [0,10]: v0=8.5, v1=0, v2=5.0, v3=3.5, v4=3.5, v5=8.5 => distSq = 54
    assert.ok(Math.abs(momaFree.fluxes[0]! - 8.5) < 1e-5);
    assert.ok(Math.abs(momaFree.fluxes[2]! - 5.0) < 1e-5);
    assert.ok(Math.abs(momaFree.fluxes[3]! - 3.5) < 1e-5);
    assert.ok(Math.abs(momaFree.fluxes[4]! - 3.5) < 1e-5);
    assert.ok(Math.abs(momaFree.fluxes[5]! - 8.5) < 1e-5);
    assert.ok(Math.abs(momaFree.distanceSquared - 54) < 1e-4);

    // Fixed uptake (lb[0] = 10): v0=10, v1=0, v2=6, v3=4, v4=4, v5=10 => distSq = 60
    const momaFixed = solveMoma(S, [10, 0, 0, 0, 0, 0], ub, vWt, [1]);
    assert.equal(momaFixed.feasible, true);
    assert.ok(Math.abs(momaFixed.fluxes[0]! - 10) < 1e-5);
    assert.ok(Math.abs(momaFixed.fluxes[2]! - 6) < 1e-5);
    assert.ok(Math.abs(momaFixed.fluxes[3]! - 4) < 1e-5);
    assert.ok(Math.abs(momaFixed.distanceSquared - 60) < 1e-4);
  });

  it("solves combinatorial bilevel OptKnock to couple growth with target chemical production", () => {
    // Network:
    //   v0: uptake (0..10): -> A
    //   v1: pure growth pathway (0..20): A -> B
    //   v2: growth-coupled target pathway (0..20): A -> 0.5 B + P
    //   v3: biomass (0..20): B ->
    //   v4: target secretion (0..20): P ->
    // Wild-type max biomass: v1 = 10, v3 = 10, v4 = 0.
    // Knocking out v1 forces flux through v2: v2 = 10, v3 = 5 (viable), v4 = 10 (target maximized!).
    const S = [
      [1, -1, -1, 0, 0], // A
      [0, 1, 0.5, -1, 0], // B
      [0, 0, 1, 0, -1], // P
    ];
    const lb = [0, 0, 0, 0, 0];
    const ub = [10, 20, 20, 20, 20];

    const opt = solveOptKnock(S, lb, ub, 3, 4, 2, [0, 1, 2]);
    assert.equal(opt.feasible, true);
    assert.equal(opt.wildTypeTargetFlux, 0);
    assert.ok(Math.abs(opt.wildTypeBiomassFlux - 10) < 1e-5);
    assert.deepEqual(opt.knockouts, [1]);
    assert.ok(Math.abs(opt.targetFlux - 10) < 1e-5);
    assert.ok(Math.abs(opt.biomassFlux - 5) < 1e-5);
    assert.equal(typeof solversIndex.solveOptKnock, "function");
    assert.equal(typeof solversIndex.computeUnifacActivity, "function");
  });

  it("classifies identifiable, structurally unidentifiable, and practically unidentifiable parameters via profile likelihood", () => {
    // Model: y(t) = (a * b) * exp(-k * t) + c * S_low / (Km + S_low)
    //Wait: combine two clean experiments in one NLL:
    // 1) Exponential decay times t = [0.5, 1, 2, 4]: (a * b) * exp(-k * t) -> a, b structurally collinear, k identifiable!
    // 2) Michaelis-Menten at high Km (S = [0.1, 0.2], Km_true = 100): (S/(Km+S)) -> tiny sensitivity to Km when Km >> S -> practically unidentifiable!
    const tGrid = [0.5, 1.0, 2.0, 4.0];
    const aTrue = 2.0;
    const bTrue = 5.0;
    const kTrue = 0.6;
    const yExp = tGrid.map((t) => aTrue * bTrue * Math.exp(-kTrue * t));

    const sGrid = [0.05, 0.1];
    const kmTrue = 50.0;
    const vObs = sGrid.map((s) => 1.0 * (s / (kmTrue + s)));

    const evalNll = (th: readonly number[]): number => {
      const [a, b, k, km] = th as [number, number, number, number];
      let sse = 0;
      for (let i = 0; i < tGrid.length; i++) {
        const pred = a * b * Math.exp(-k * tGrid[i]!);
        const r = (pred - yExp[i]!) / 0.1;
        sse += r * r;
      }
      for (let i = 0; i < sGrid.length; i++) {
        const pred = sGrid[i]! / (km + sGrid[i]!);
        const r = (pred - vObs[i]!) / 0.05;
        sse += r * r;
      }
      return 0.5 * sse;
    };

    const pl = computeProfileLikelihood(["a", "b", "k", "km"], [aTrue, bTrue, kTrue, kmTrue], evalNll, {
      numGridPoints: 10,
      stepFraction: 0.5,
      bounds: [
        [0.8, 4.0],
        [2.5, 12.5],
        [0.1, 2.0],
        [10.0, 200.0],
      ],
    });

    assert.equal(pl.profiles["a"]!.classification, "structurally_unidentifiable");
    assert.equal(pl.profiles["b"]!.classification, "structurally_unidentifiable");
    assert.equal(pl.profiles["k"]!.classification, "identifiable");
    assert.equal(pl.profiles["km"]!.classification, "practically_unidentifiable");
    assert.ok(Number.isFinite(pl.profiles["k"]!.ciLower) && pl.profiles["k"]!.ciLower < kTrue);
    assert.ok(Number.isFinite(pl.profiles["k"]!.ciUpper) && pl.profiles["k"]!.ciUpper > kTrue);
  });

  it("runs batched virtual population simulation producing monotonic P5/P50/P95 curves and responder rate", () => {
    const times = [0, 1, 2, 4, 8];
    const vpop = runBatchedVirtualPopulation({
      numPatients: 200,
      times,
      seed: 12345,
      parameters: [
        { name: "CL", distribution: "logNormal", mean: 1.5, std: 0.35 },
        { name: "V", distribution: "normal", mean: 10.0, std: 1.5, min: 4.0 },
      ],
      simulatePatient: (params, ts) => {
        const ke = params["CL"]! / params["V"]!;
        const c0 = 100 / params["V"]!;
        return {
          conc: ts.map((t) => c0 * Math.exp(-ke * t)),
        };
      },
      responderCriteria: {
        observable: "conc",
        timeIndex: 4,
        operator: "<=",
        threshold: 3.0,
      },
    });

    assert.equal(vpop.numPatients, 200);
    assert.equal(vpop.p5.length, times.length);
    assert.equal(vpop.p50.length, times.length);
    assert.equal(vpop.p95.length, times.length);
    for (let t = 0; t < times.length; t++) {
      assert.ok(vpop.p5[t]! <= vpop.p50[t]!);
      assert.ok(vpop.p50[t]! <= vpop.p95[t]!);
    }
    assert.ok(vpop.responderRate > 0 && vpop.responderRate < 1);
    assert.equal(vpop.responderRate, vpop.responderCount / 200);

    // Deterministic reproducibility
    const vpop2 = runBatchedVirtualPopulation({
      numPatients: 200,
      times,
      seed: 12345,
      parameters: [
        { name: "CL", distribution: "logNormal", mean: 1.5, std: 0.35 },
        { name: "V", distribution: "normal", mean: 10.0, std: 1.5, min: 4.0 },
      ],
      simulatePatient: (params, ts) => {
        const ke = params["CL"]! / params["V"]!;
        const c0 = 100 / params["V"]!;
        return ts.map((t) => c0 * Math.exp(-ke * t));
      },
      responderCriteria: { timeIndex: 4, operator: "<=", threshold: 3.0 },
    });
    assert.deepEqual(vpop2.p50, vpop.p50);
    assert.equal(vpop2.responderRate, vpop.responderRate);
  });
});
