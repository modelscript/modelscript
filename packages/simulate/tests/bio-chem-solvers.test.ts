// SPDX-License-Identifier: AGPL-3.0-or-later

import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  analyzeStoichiometry,
  antoineVaporPressure,
  computeIdentifiability,
  computeNrtlActivity,
  computeWilsonActivity,
  estimateJobackProperties,
  evaluatePetabLikelihood,
  fitNlmePopulation,
  parseChemicalFormula,
  runDynamicFba,
  solveCubicEos,
  solvePbeMoments,
  solvePTFlash,
  verifyNetworkBalances,
  verifyReactionBalance,
} from "../src/index.js";
import * as solversIndex from "../src/solvers/index.js";

describe("Workstream A: Chemical Engineering & Thermodynamics Solvers", () => {
  it("computes PR and SRK cubic EOS compressibility, fugacity coefficients, and departure enthalpy", () => {
    const methane = { name: "CH4", Tc: 190.56, Pc: 4.599e6, omega: 0.0115 };
    const nButane = { name: "nC4", Tc: 425.12, Pc: 3.796e6, omega: 0.2002 };

    // Ideal-gas limit at low pressure
    const igPr = solveCubicEos("PR", [methane], [1.0], 300, 1000);
    assert.ok(Math.abs(igPr.Z_V - 1.0) < 1e-4);
    assert.ok(Math.abs(igPr.phiV[0]! - 1.0) < 1e-4);
    assert.ok(Math.abs(igPr.H_dep) < 5.0);

    // Subcritical n-butane at 350 K, 0.9 MPa -> two distinct roots Z_L < Z_V
    const prBut = solveCubicEos("PR", [nButane], [1.0], 350, 0.9e6);
    const srkBut = solveCubicEos("SRK", [nButane], [1.0], 350, 0.9e6);
    assert.ok(prBut.Z_L < 0.2 && prBut.Z_V > 0.7);
    assert.ok(srkBut.Z_L < 0.25 && srkBut.Z_V > 0.7);
    assert.ok(prBut.H_depL < prBut.H_depV && prBut.H_depV < 0);

    // Binary mixture with non-zero kij modifies attraction parameter A and fugacity
    const mix0 = solveCubicEos("PR", [methane, nButane], [0.5, 0.5], 300, 2.0e6);
    const mixK = solveCubicEos("PR", [methane, nButane], [0.5, 0.5], 300, 2.0e6, [
      [0, 0.03],
      [0.03, 0],
    ]);
    assert.ok(mixK.A < mix0.A);
    assert.notEqual(mixK.phiV[0], mix0.phiV[0]);
  });

  it("computes NRTL and Wilson activity coefficients satisfying boundary and Gibbs-Duhem laws", () => {
    const T = 350;
    const tau = [
      [0, 1.2],
      [0.6, 0],
    ];
    const alpha = [
      [0, 0.3],
      [0.3, 0],
    ];

    // Pure component limit: gamma_i(x_i = 1) = 1
    const gPure1 = computeNrtlActivity([1, 0], T, tau, alpha);
    assert.ok(Math.abs(gPure1[0]! - 1.0) < 1e-12);
    // Infinite dilution limit for component 2
    const expectedInf2 = Math.exp(tau[0]![1]! + tau[1]![0]! * Math.exp(-alpha[1]![0]! * tau[1]![0]!));
    assert.ok(Math.abs(gPure1[1]! - expectedInf2) < 1e-10);

    // Numerical Gibbs-Duhem test: x1 * d(ln g1)/dx1 + x2 * d(ln g2)/dx1 = 0
    const x1 = 0.4;
    const h = 1e-6;
    const gPlus = computeNrtlActivity([x1 + h, 1 - x1 - h], T, tau, alpha);
    const gMinus = computeNrtlActivity([x1 - h, 1 - x1 + h], T, tau, alpha);
    const dLnG1 = (Math.log(gPlus[0]!) - Math.log(gMinus[0]!)) / (2 * h);
    const dLnG2 = (Math.log(gPlus[1]!) - Math.log(gMinus[1]!)) / (2 * h);
    assert.ok(Math.abs(x1 * dLnG1 + (1 - x1) * dLnG2) < 1e-7);

    // Wilson dimensionless matrix and energy-difference matrix
    const lambdaDim = [
      [1.0, 0.45],
      [0.75, 1.0],
    ];
    const wPure = computeWilsonActivity([1, 0], T, lambdaDim);
    assert.ok(Math.abs(wPure[0]! - 1.0) < 1e-12);
    const wInf2 = Math.exp(1 - Math.log(lambdaDim[1]![0]!) - lambdaDim[0]![1]!);
    assert.ok(Math.abs(wPure[1]! - wInf2) < 1e-10);

    const wMixPlus = computeWilsonActivity([x1 + h, 1 - x1 - h], T, [
      [0, 2500],
      [1200, 0],
    ]);
    const wMixMinus = computeWilsonActivity([x1 - h, 1 - x1 + h], T, [
      [0, 2500],
      [1200, 0],
    ]);
    const dw1 = (Math.log(wMixPlus[0]!) - Math.log(wMixMinus[0]!)) / (2 * h);
    const dw2 = (Math.log(wMixPlus[1]!) - Math.log(wMixMinus[1]!)) / (2 * h);
    assert.ok(Math.abs(x1 * dw1 + (1 - x1) * dw2) < 1e-7);

    // Antoine vapor pressure of water at 100 C (A=8.07131, B=1730.63, C=233.426 in mmHg, C)
    const pWaterMmHg = antoineVaporPressure(8.07131, 1730.63, 233.426, 100);
    assert.ok(Math.abs(pWaterMmHg - 760) < 2.0);
  });

  it("solves isothermal PT flash for PR EOS and NRTL+Antoine with exact mass balance", () => {
    const pentane = { name: "nC5", Tc: 469.7, Pc: 3.37e6, omega: 0.251 };
    const hexane = { name: "nC6", Tc: 507.6, Pc: 3.025e6, omega: 0.301 };
    const feed = [0.5, 0.5];

    // Two-phase PR and SRK flash at 350 K, 2.2e5 Pa
    const flash2p = solvePTFlash([pentane, hexane], feed, 350, 2.2e5, { model: "PR" });
    assert.equal(flash2p.converged, true);
    assert.equal(flash2p.phase, "two-phase");
    assert.ok(flash2p.vaporFraction > 0.05 && flash2p.vaporFraction < 0.95);
    assert.ok(flash2p.y[0]! > flash2p.x[0]!); // lighter pentane enriched in vapor

    const flashSrk = solvePTFlash([pentane, hexane], feed, 350, 2.2e5, { model: "SRK" });
    assert.equal(flashSrk.converged, true);
    assert.equal(flashSrk.phase, "two-phase");
    assert.ok(Math.abs(flashSrk.vaporFraction - flash2p.vaporFraction) < 0.15);

    // Verify component mass balance and iso-fugacity
    const beta = flash2p.vaporFraction;
    for (let i = 0; i < 2; i++) {
      const zRec = (1 - beta) * flash2p.x[i]! + beta * flash2p.y[i]!;
      assert.ok(Math.abs(zRec - feed[i]!) < 1e-9);
    }
    const eosL = solveCubicEos("PR", [pentane, hexane], flash2p.x, 350, 2.2e5);
    const eosV = solveCubicEos("PR", [pentane, hexane], flash2p.y, 350, 2.2e5);
    for (let i = 0; i < 2; i++) {
      const fL = flash2p.x[i]! * eosL.phiL[i]!;
      const fV = flash2p.y[i]! * eosV.phiV[i]!;
      assert.ok(Math.abs(fL - fV) < 1e-7);
    }

    // Subcooled liquid & superheated vapor phase detection
    const flashLiq = solvePTFlash([pentane, hexane], feed, 300, 1.0e6, { model: "PR" });
    assert.equal(flashLiq.phase, "liquid");
    assert.equal(flashLiq.vaporFraction, 0);

    const flashVap = solvePTFlash([pentane, hexane], feed, 420, 1.0e5, { model: "PR" });
    assert.equal(flashVap.phase, "vapor");
    assert.equal(flashVap.vaporFraction, 1);

    // NRTL + Antoine flash
    const compA = { name: "A", Psat: 1.5e5 };
    const compB = { name: "B", Psat: 0.5e5 };
    const flashNrtl = solvePTFlash([compA, compB], [0.4, 0.6], 340, 1.0e5, {
      model: "NRTL",
      tau: [
        [0, 0.5],
        [0.4, 0],
      ],
      alpha: [
        [0, 0.3],
        [0.3, 0],
      ],
    });
    assert.equal(flashNrtl.converged, true);
    assert.equal(flashNrtl.phase, "two-phase");
    const zCheck = (1 - flashNrtl.vaporFraction) * flashNrtl.x[0]! + flashNrtl.vaporFraction * flashNrtl.y[0]!;
    assert.ok(Math.abs(zCheck - 0.4) < 1e-9);
  });

  it("estimates Joback critical properties from functional groups and SMILES", () => {
    const benzFromGroups = estimateJobackProperties({ "=CH-(ring)": 6 });
    const benzFromSmiles = estimateJobackProperties("c1ccccc1");

    assert.ok(Math.abs(benzFromGroups.Tb - benzFromSmiles.Tb) < 1e-9);
    assert.ok(Math.abs(benzFromGroups.Tc - benzFromSmiles.Tc) < 1e-9);
    assert.ok(Math.abs(benzFromGroups.Pc - benzFromSmiles.Pc) < 1e-6);

    // Literature benzene: Tb=353.2K, Tc=562.0K, Pc=48.9bar, omega=0.210
    assert.ok(Math.abs(benzFromSmiles.Tb - 358.58) < 0.1);
    assert.ok(Math.abs(benzFromSmiles.Tc - 569.9) < 1.0);
    assert.ok(Math.abs(benzFromSmiles.Pc / 1e5 - 47.7) < 0.5);
    assert.ok(benzFromSmiles.omega > 0.15 && benzFromSmiles.omega < 0.3);

    const ethanol = estimateJobackProperties("CCO");
    assert.equal(ethanol.groups["-CH3"], 1);
    assert.equal(ethanol.groups["-CH2-"], 1);
    assert.equal(ethanol.groups["-OH(alcohol)"], 1);

    const acetic = estimateJobackProperties("CC(=O)O");
    assert.equal(acetic.groups["-CH3"], 1);
    assert.equal(acetic.groups["-COOH"], 1);
  });
});

describe("Workstream A: Stoichiometry, Conservation & PBE Moments", () => {
  it("parses complex chemical formulas with nested parentheses, hydrates, and ionic charges", () => {
    const glucose = parseChemicalFormula("C6H12O6");
    assert.deepEqual(glucose.elements, { C: 6, H: 12, O: 6 });
    assert.equal(glucose.charge, 0);

    const caoh2 = parseChemicalFormula("Ca(OH)2");
    assert.deepEqual(caoh2.elements, { Ca: 1, O: 2, H: 2 });

    const feSulfate = parseChemicalFormula("Fe2(SO4)3");
    assert.deepEqual(feSulfate.elements, { Fe: 2, S: 3, O: 12 });

    const sulfate = parseChemicalFormula("SO4^2-");
    assert.deepEqual(sulfate.elements, { S: 1, O: 4 });
    assert.equal(sulfate.charge, -2);

    const proton = parseChemicalFormula("H+");
    assert.deepEqual(proton.elements, { H: 1 });
    assert.equal(proton.charge, 1);

    const ferrocyanide = parseChemicalFormula("K4[Fe(CN)6]");
    assert.deepEqual(ferrocyanide.elements, { K: 4, Fe: 1, C: 6, N: 6 });

    const hydrate = parseChemicalFormula("CuSO4*5H2O");
    assert.deepEqual(hydrate.elements, { Cu: 1, S: 1, O: 9, H: 10 });
  });

  it("verifies atom and charge balances for individual reactions and networks", () => {
    const redoxOk = verifyReactionBalance({ "MnO4-": 1, "Fe^2+": 5, "H+": 8 }, { "Mn^2+": 1, "Fe^3+": 5, H2O: 4 });
    assert.equal(redoxOk.balanced, true);
    assert.equal(redoxOk.chargeImbalance, 0);

    const bad = verifyReactionBalance({ CH4: 1, O2: 1 }, { CO2: 1, H2O: 2 }, undefined, "combustion");
    assert.equal(bad.balanced, false);
    assert.equal(bad.elementImbalance["O"], 2);
    assert.ok(bad.diagnostics.some((d) => d.includes("'O'")));

    const net = verifyNetworkBalances(
      [
        { name: "R1", reactants: { A: 1 }, products: { B: 1 } },
        { name: "R2", reactants: { B: 1, H2O: 1 }, products: { C: 1 } },
      ],
      { A: "C2H4", B: "C2H4", C: "C2H6O", H2O: "H2O" },
    );
    assert.equal(net.balanced, true);

    const badNet = verifyNetworkBalances([
      { name: "ok", reactants: { H2: 2, O2: 1 }, products: { H2O: 2 } },
      { name: "badCharge", reactants: { "Fe^2+": 1 }, products: { "Fe^3+": 1 } },
    ]);
    assert.equal(badNet.balanced, false);
    assert.deepEqual(badNet.imbalancedIndices, [1]);
    assert.equal(typeof solversIndex.solvePTFlash, "function");
    assert.equal(typeof solversIndex.evaluatePetabLikelihood, "function");
  });

  it("extracts rank, conserved moieties, and steady-state flux modes from stoichiometric matrix", () => {
    // Michaelis-Menten:
    // Species: [E, S, ES, P]
    // R1: E + S -> ES, R2: ES -> E + S, R3: ES -> E + P
    const N = [
      [-1, 1, 1], // E
      [-1, 1, 0], // S
      [1, -1, -1], // ES
      [0, 0, 1], // P
    ];
    const analysis = analyzeStoichiometry(N);
    assert.equal(analysis.rank, 2);
    assert.equal(analysis.conservedMoieties.length, 2);
    assert.equal(analysis.steadyStateFluxModes.length, 1);

    // Check w^T * N = 0 for all conserved moieties
    for (const w of analysis.conservedMoieties) {
      for (let j = 0; j < analysis.numReactions; j++) {
        let dot = 0;
        for (let i = 0; i < analysis.numSpecies; i++) dot += w[i]! * N[i]![j]!;
        assert.ok(Math.abs(dot) < 1e-10);
      }
    }

    // Check N * v = 0 for all steady-state flux modes
    for (const v of analysis.steadyStateFluxModes) {
      for (let i = 0; i < analysis.numSpecies; i++) {
        let dot = 0;
        for (let j = 0; j < analysis.numReactions; j++) dot += N[i]![j]! * v[j]!;
        assert.ok(Math.abs(dot) < 1e-10);
      }
    }
  });

  it("integrates PBE moments (m0..m3) accurately with RK4 and conserves solute mass", () => {
    // Exact polynomial test for constant nucleation B and growth G:
    const B = 100;
    const G = 0.02;
    const mInit: [number, number, number, number] = [10, 1, 0.2, 0.05];
    const tEnd = 5.0;
    const res = solvePbeMoments({ initialMoments: mInit, nucleationRate: B, growthRate: G }, tEnd, 0.05);

    const m0Exact = mInit[0] + B * tEnd;
    const m1Exact = mInit[1] + G * mInit[0] * tEnd + 0.5 * B * G * tEnd * tEnd;
    const m2Exact =
      mInit[2] + 2 * G * mInit[1] * tEnd + G * G * mInit[0] * tEnd * tEnd + (1 / 3) * B * G * G * Math.pow(tEnd, 3);
    const m3Exact =
      mInit[3] +
      3 * G * mInit[2] * tEnd +
      3 * G * G * mInit[1] * tEnd * tEnd +
      G * G * G * mInit[0] * Math.pow(tEnd, 3) +
      0.25 * B * G * G * G * Math.pow(tEnd, 4);

    assert.ok(Math.abs(res.finalMoments[0] - m0Exact) < 1e-9);
    assert.ok(Math.abs(res.finalMoments[1] - m1Exact) < 1e-9);
    assert.ok(Math.abs(res.finalMoments[2] - m2Exact) < 1e-9);
    assert.ok(Math.abs(res.finalMoments[3] - m3Exact) < 1e-9);

    // Coupled batch crystallization solute conservation: c(0) - c(t) = rhoC * kv * (m3(t) - m3(0))
    const rhoC = 1500;
    const kv = Math.PI / 6;
    const c0 = 250;
    const cryst = solvePbeMoments(
      {
        initialMoments: [1e4, 1e2, 1.0, 0.01],
        c0,
        cSat: 150,
        kb: 5e3,
        b: 1.5,
        kg: 1e-3,
        g: 1.2,
        rhoC,
        kv,
      },
      20,
      0.2,
    );
    assert.ok(cryst.concentration !== undefined);
    const cFinal = cryst.concentration![cryst.concentration!.length - 1]!;
    assert.ok(cFinal < c0 && cFinal >= 150);
    const massSoluteLost = c0 - cFinal;
    const massCrystalGained = rhoC * kv * (cryst.finalMoments[3] - 0.01);
    assert.ok(Math.abs(massSoluteLost - massCrystalGained) < 1e-4);
  });
});

describe("Workstream A: PEtab, Identifiability, NLME & dFBA Solvers", () => {
  it("evaluates PEtab NLL across normal, logNormal, and log10Normal noise models", () => {
    const nllRes = evaluatePetabLikelihood(
      {
        theta: { k: 0.5 },
        conditions: { c1: { y0: 10 }, c2: { y0: 20 } },
        measurements: [
          {
            observableId: "obs",
            conditionId: "c1",
            time: 0,
            measurement: 10.5,
            noiseParameters: 0.5,
            noiseDistribution: "normal",
          },
          {
            observableId: "obs",
            conditionId: "c1",
            time: 1,
            measurement: 10 * Math.exp(-0.5),
            noiseParameters: 0.1,
            noiseDistribution: "logNormal",
          },
          {
            observableId: "obs",
            conditionId: "c2",
            time: 1,
            measurement: 20 * Math.exp(-0.5),
            noiseParameters: 0.2,
            noiseDistribution: "log10Normal",
          },
        ],
      },
      (_condId, times, theta, condParams) => ({
        obs: times.map((t) => condParams["y0"]! * Math.exp(-theta["k"]! * t)),
      }),
    );

    // Exact analytical check
    const nll0 = 0.5 * (Math.log(2 * Math.PI * 0.25) + 1.0); // residual = (10.5-10)/0.5 = 1
    const y1 = 10 * Math.exp(-0.5);
    const nll1 = 0.5 * Math.log(2 * Math.PI * 0.01) + Math.log(y1);
    const y2 = 20 * Math.exp(-0.5);
    const nll2 = 0.5 * Math.log(2 * Math.PI * 0.04) + Math.log(y2 * Math.LN10);

    assert.equal(nllRes.count, 3);
    assert.ok(Math.abs(nllRes.residuals[0]! - 1.0) < 1e-12);
    assert.ok(Math.abs(nllRes.residuals[1]!) < 1e-12);
    assert.ok(Math.abs(nllRes.residuals[2]!) < 1e-12);
    assert.ok(Math.abs(nllRes.nll - (nll0 + nll1 + nll2)) < 1e-10);
  });

  it("detects practically identifiable vs collinear/unidentifiable parameters via FIM", () => {
    const times = [0.2, 0.5, 1.0, 2.0, 4.0];

    // Identifiable: A * exp(-k * t)
    const idGood = computeIdentifiability(
      ["A", "k"],
      [10, 0.5],
      ([A, k]) => times.map((t) => A! * Math.exp(-k! * t)),
      0.1,
    );
    assert.equal(idGood.rank, 2);
    assert.equal(idGood.isIdentifiable, true);
    assert.ok(Number.isFinite(idGood.standardErrors[0]!) && idGood.standardErrors[0]! < 1.0);
    assert.ok(idGood.collinearityIndex < 10);

    // Unidentifiable: (a * b) * exp(-k * t) -> a and b are structurally collinear
    const idBad = computeIdentifiability(
      ["a", "b", "k"],
      [2.0, 5.0, 0.5],
      ([a, b, k]) => times.map((t) => a! * b! * Math.exp(-k! * t)),
      0.1,
    );
    assert.equal(idBad.rank, 2);
    assert.equal(idBad.isIdentifiable, false);
    assert.equal(idBad.identifiable[0], false);
    assert.equal(idBad.identifiable[1], false);
    assert.equal(idBad.identifiable[2], true);
    assert.ok(idBad.collinearityIndex > 1e4);
  });

  it("fits NLME population PK parameters, random effects, Omega, and sigma", () => {
    // 1-compartment IV bolus: C(t) = (100 / V) * exp(-(CL / V) * t)
    const modelFn = (times: readonly number[], params: readonly number[]): number[] => {
      const CL = params[0]!;
      const V = params[1]!;
      return times.map((t) => (100 / V) * Math.exp(-(CL / V) * t));
    };

    const trueTheta = [2.0, 10.0];
    const etasTrue: Array<[number, number]> = [
      [-0.3, -1.0],
      [-0.2, 0.8],
      [0.1, -0.5],
      [0.3, 0.9],
      [0.15, -0.2],
      [-0.05, 0.0],
      [0.25, 0.4],
      [-0.25, -0.4],
    ];
    const times = [0.5, 1.0, 2.0, 4.0, 8.0];
    const subjects = etasTrue.map((e, i) => {
      const phi = [trueTheta[0]! + e[0], trueTheta[1]! + e[1]];
      const yClean = modelFn(times, phi);
      // Small deterministic zero-mean noise
      const yObs = yClean.map((val, k) => val + 0.02 * Math.sin(i * 3 + k * 2));
      return { id: `S${i + 1}`, times, observations: yObs };
    });

    const fit = fitNlmePopulation(subjects, modelFn, [1.5, 8.0], {
      maxOuterIterations: 20,
      tolerance: 1e-4,
    });

    assert.ok(Math.abs(fit.theta[0]! - trueTheta[0]!) < 0.1);
    assert.ok(Math.abs(fit.theta[1]! - trueTheta[1]!) < 0.25);
    assert.ok(fit.omega[0]![0]! > 0 && fit.omega[1]![1]! > 0);
    assert.ok(fit.sigma < 0.1);
    assert.equal(fit.etas.length, subjects.length);
    assert.equal(fit.individualParams.length, subjects.length);
  });

  it("runs fed-batch dynamic FBA coupling FBA fluxes with extracellular bioreactor ODEs", () => {
    // Simple metabolic network:
    // Reactions: v0 = substrate uptake (S -> X, negative flux means uptake or positive uptake):
    // Let exchange flux v0 <= 0 (uptake: -v0 consumed), v1 >= 0 (growth: biomass), v2 >= 0 (product):
    // S*v = 0:
    //   intracellular S_in: -v0 - 2*v1 - v2 = 0  (wait: if v0 is negative for uptake, -v0 > 0)
    //   intracellular P_in:  v1 - v2 = 0         (coupled growth & byproduct: v2 = v1)
    // With -v0 = 3*v1, max v1 subject to v0 >= -vmax * S / (Km + S)
    const S = [
      [-1, -2, -1],
      [0, 1, -1],
    ];
    const res = runDynamicFba({
      stoichiometry: S,
      lowerBounds: [-10, 0, 0],
      upperBounds: [0, 5, 10],
      objective: [0, 1, 0],
      biomassFluxIndex: 1,
      initialBiomass: 0.5,
      initialVolume: 1.0,
      feedRate: 0.05,
      metabolites: [
        {
          name: "glucose",
          exchangeFluxIndex: 0,
          initialConcentration: 10.0,
          feedConcentration: 20.0,
          vmax: 3.0,
          km: 0.5,
          isSubstrate: true,
        },
        {
          name: "ethanol",
          exchangeFluxIndex: 2,
          initialConcentration: 0.0,
          isSubstrate: false,
        },
      ],
      tEnd: 4.0,
      dt: 0.2,
    });

    assert.equal(res.times.length, 21);
    assert.equal(res.feasibleSteps, 20);
    // Reactor volume increased by F * tEnd = 0.05 * 4 = 0.2 L
    assert.ok(Math.abs(res.volume[res.volume.length - 1]! - 1.2) < 1e-10);
    // Biomass grew substantially
    assert.ok(res.biomass[res.biomass.length - 1]! > 0.5);
    // Product accumulated
    const prod = res.metabolites["ethanol"]!;
    assert.ok(prod[prod.length - 1]! > 0);
    // All substrate values non-negative
    assert.ok(res.metabolites["glucose"]!.every((c) => c >= 0));
  });
});
