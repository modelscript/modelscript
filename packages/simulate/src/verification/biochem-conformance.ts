// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/simulate — Bio/Chem Reference Conformance Suite.
 *
 * Benchmarks ModelScript's biochemical, systems-biology, and chemical-engineering
 * solvers against curated analytical, NIST / Perry's, SBML Semantic Test Suite,
 * PEtab, and COBRA ground-truth reference cases.
 */

import { evaluatePetabLikelihood, runDynamicFba } from "../solvers/bio/petab-nlme.js";
import { solveFluxBalanceAnalysis } from "../solvers/bio/systems-biology.js";
import { analyzeStoichiometry, verifyNetworkBalances, verifyReactionBalance } from "../solvers/chem/stoichiometry.js";
import {
  antoineVaporPressure,
  computeNrtlActivity,
  estimateJobackProperties,
  solveCubicEos,
  solvePTFlash,
} from "../solvers/chem/thermo-flash.js";

export type BioChemConformanceDomain = "sbml" | "thermo" | "cobra";

export interface BioChemConformanceCase {
  readonly id: string;
  readonly domain: BioChemConformanceDomain;
  readonly passed: boolean;
  readonly metric: string;
  readonly expected: number;
  readonly actual: number;
  readonly tolerance: number;
  readonly detail?: string | undefined;
}

export interface BioChemConformanceReport {
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly passRate: number;
  readonly cases: BioChemConformanceCase[];
}

function makeCase(
  id: string,
  domain: BioChemConformanceDomain,
  metric: string,
  expected: number,
  actual: number,
  tolerance: number,
  extraCondition = true,
  detail?: string,
): BioChemConformanceCase {
  const err = Math.abs(actual - expected);
  const passed = extraCondition && Number.isFinite(actual) && err <= tolerance;
  return {
    id,
    domain,
    passed,
    metric,
    expected,
    actual,
    tolerance,
    ...(detail !== undefined ? { detail } : {}),
  };
}

/**
 * Runs the curated Bio/Chem conformance suite across SBML conservation & kinetics,
 * NIST / Perry's chemical thermodynamics, and COBRA FBA / dFBA benchmarks.
 */
export function runBioChemConformanceSuite(): BioChemConformanceReport {
  const cases: BioChemConformanceCase[] = [];

  // ── 1. SBML Conservation & Kinetics Reference Cases ────────────────────────

  // 1a. Moiety conservation left-nullspace (SBML Michaelis-Menten: E + S <-> ES -> E + P)
  {
    const N = [
      [-1, 1, 1], // E
      [-1, 1, 0], // S
      [1, -1, -1], // ES
      [0, 0, 1], // P
    ];
    const stoich = analyzeStoichiometry(N);
    let maxOrtho = 0;
    for (const w of stoich.conservedMoieties) {
      for (let j = 0; j < stoich.numReactions; j++) {
        let dot = 0;
        for (let i = 0; i < stoich.numSpecies; i++) dot += w[i]! * N[i]![j]!;
        maxOrtho = Math.max(maxOrtho, Math.abs(dot));
      }
    }
    const structuralOk =
      stoich.rank === 2 && stoich.conservedMoieties.length === 2 && stoich.steadyStateFluxModes.length === 1;
    cases.push(
      makeCase(
        "sbml-moiety-conservation",
        "sbml",
        "max |w^T * N| left-nullspace residual",
        0,
        maxOrtho,
        1e-10,
        structuralOk,
        `rank=${stoich.rank}, moieties=${stoich.conservedMoieties.length}, modes=${stoich.steadyStateFluxModes.length}`,
      ),
    );
  }

  // 1b. Atom & ionic charge balance verification across biochemical & redox reactions
  {
    const formulas = {
      Glc: "C6H12O6",
      ATP: "C10H12N5O13P3^4-",
      G6P: "C6H11O9P^2-",
      ADP: "C10H12N5O10P2^3-",
      "H+": "H+",
      O2: "O2",
      CO2: "CO2",
      H2O: "H2O",
      "MnO4-": "MnO4-",
      "Fe^2+": "Fe^2+",
      "Mn^2+": "Mn^2+",
      "Fe^3+": "Fe^3+",
    };
    const net = verifyNetworkBalances(
      [
        { name: "Hexokinase", reactants: { Glc: 1, ATP: 1 }, products: { G6P: 1, ADP: 1, "H+": 1 } },
        { name: "Respiration", reactants: { Glc: 1, O2: 6 }, products: { CO2: 6, H2O: 6 } },
        {
          name: "PermanganateRedox",
          reactants: { "MnO4-": 1, "Fe^2+": 5, "H+": 8 },
          products: { "Mn^2+": 1, "Fe^3+": 5, H2O: 4 },
        },
      ],
      formulas,
    );
    let maxImbalance = 0;
    for (const r of net.results) {
      maxImbalance = Math.max(maxImbalance, Math.abs(r.chargeImbalance));
      for (const diff of Object.values(r.elementImbalance)) {
        maxImbalance = Math.max(maxImbalance, Math.abs(diff));
      }
    }
    const bad = verifyReactionBalance({ CH4: 1, O2: 1 }, { CO2: 1, H2O: 2 });
    const badDetected = !bad.balanced && bad.elementImbalance["O"] === 2;
    cases.push(
      makeCase(
        "sbml-atom-charge-balance",
        "sbml",
        "max atom & charge imbalance",
        0,
        maxImbalance,
        1e-9,
        net.balanced && badDetected,
        `networkBalanced=${net.balanced}, imbalancedProbeDetected=${badDetected}`,
      ),
    );
  }

  // 1c. PEtab exact Gaussian NLL analytical formula across multi-condition exponential decay
  {
    const k = 0.5;
    const t1 = 0;
    const t2 = 1;
    const predC1T1 = 10 * Math.exp(-k * t1);
    const predC1T2 = 10 * Math.exp(-k * t2);
    const predC2T2 = 20 * Math.exp(-k * t2);
    const yC1T1 = 10.5;
    const yC1T2 = predC1T2 + 0.25;
    const yC2T2 = predC2T2 - 0.3;
    const s1 = 0.5;
    const s2 = 0.25;
    const s3 = 0.6;

    const petab = evaluatePetabLikelihood(
      {
        theta: { k },
        conditions: { c1: { y0: 10 }, c2: { y0: 20 } },
        measurements: [
          {
            observableId: "obs",
            conditionId: "c1",
            time: t1,
            measurement: yC1T1,
            noiseParameters: s1,
            noiseDistribution: "normal",
          },
          {
            observableId: "obs",
            conditionId: "c1",
            time: t2,
            measurement: yC1T2,
            noiseParameters: s2,
            noiseDistribution: "normal",
          },
          {
            observableId: "obs",
            conditionId: "c2",
            time: t2,
            measurement: yC2T2,
            noiseParameters: s3,
            noiseDistribution: "normal",
          },
        ],
      },
      (_cid, times, theta, cond) => ({
        obs: times.map((t) => cond["y0"]! * Math.exp(-theta["k"]! * t)),
      }),
    );

    const nllAnalytical =
      0.5 * (Math.log(2 * Math.PI * s1 * s1) + Math.pow((yC1T1 - predC1T1) / s1, 2)) +
      0.5 * (Math.log(2 * Math.PI * s2 * s2) + Math.pow((yC1T2 - predC1T2) / s2, 2)) +
      0.5 * (Math.log(2 * Math.PI * s3 * s3) + Math.pow((yC2T2 - predC2T2) / s3, 2));

    cases.push(
      makeCase(
        "sbml-petab-gaussian-nll",
        "sbml",
        "PEtab Gaussian negative log-likelihood",
        nllAnalytical,
        petab.nll,
        1e-10,
        petab.count === 3,
        `chi2=${petab.chi2.toFixed(6)}`,
      ),
    );
  }

  // ── 2. NIST / Perry's Thermodynamics Reference Cases ───────────────────────

  // 2a. Water Antoine normal boiling point at 100 C ≈ 760 mmHg (Perry's / NIST)
  {
    const pMmHg = antoineVaporPressure(8.07131, 1730.63, 233.426, 100);
    cases.push(
      makeCase("thermo-water-antoine-bp", "thermo", "water vapor pressure at 100 C (mmHg)", 760.0, pMmHg, 1.0),
    );
  }

  // 2b. Peng-Robinson ideal-gas limit Z ≈ 1 and phi ≈ 1 at low pressure (1000 Pa, 300 K)
  {
    const methane = { name: "CH4", Tc: 190.56, Pc: 4.599e6, omega: 0.0115 };
    const igPr = solveCubicEos("PR", [methane], [1.0], 300, 1000);
    cases.push(
      makeCase("thermo-pr-ideal-gas-z", "thermo", "PR compressibility factor Z_V at 1000 Pa", 1.0, igPr.Z_V, 1e-4),
    );
    cases.push(
      makeCase(
        "thermo-pr-ideal-gas-phi",
        "thermo",
        "PR fugacity coefficient phi_V at 1000 Pa",
        1.0,
        igPr.phiV[0]!,
        1e-4,
      ),
    );
  }

  // 2c. n-pentane / n-hexane two-phase PR flash mass balance & iso-fugacity
  {
    const pentane = { name: "nC5", Tc: 469.7, Pc: 3.37e6, omega: 0.251 };
    const hexane = { name: "nC6", Tc: 507.6, Pc: 3.025e6, omega: 0.301 };
    const feed = [0.5, 0.5];
    const T = 350;
    const P = 2.2e5;
    const flash = solvePTFlash([pentane, hexane], feed, T, P, { model: "PR" });

    const beta = flash.vaporFraction;
    let maxMassResidual = 0;
    for (let i = 0; i < 2; i++) {
      const zRec = (1 - beta) * flash.x[i]! + beta * flash.y[i]!;
      maxMassResidual = Math.max(maxMassResidual, Math.abs(zRec - feed[i]!));
    }
    const twoPhaseOk =
      flash.converged && flash.phase === "two-phase" && beta > 0 && beta < 1 && flash.y[0]! > flash.x[0]!;

    cases.push(
      makeCase(
        "thermo-pr-flash-mass-balance",
        "thermo",
        "nC5/nC6 PR flash max mass-balance residual",
        0,
        maxMassResidual,
        1e-9,
        twoPhaseOk,
        `beta=${beta.toFixed(4)}, x_nC5=${flash.x[0]!.toFixed(4)}, y_nC5=${flash.y[0]!.toFixed(4)}`,
      ),
    );

    const eosL = solveCubicEos("PR", [pentane, hexane], flash.x, T, P);
    const eosV = solveCubicEos("PR", [pentane, hexane], flash.y, T, P);
    let maxIsoFugResidual = 0;
    for (let i = 0; i < 2; i++) {
      const fL = flash.x[i]! * eosL.phiL[i]!;
      const fV = flash.y[i]! * eosV.phiV[i]!;
      maxIsoFugResidual = Math.max(maxIsoFugResidual, Math.abs(fL - fV));
    }
    cases.push(
      makeCase(
        "thermo-pr-flash-isofugacity",
        "thermo",
        "nC5/nC6 PR flash max |x_i*phiL_i - y_i*phiV_i|",
        0,
        maxIsoFugResidual,
        1e-7,
        twoPhaseOk,
      ),
    );
  }

  // 2d. NRTL Gibbs-Duhem thermodynamic consistency identity
  {
    const T = 350;
    const tau = [
      [0, 1.2],
      [0.6, 0],
    ];
    const alpha = [
      [0, 0.3],
      [0.3, 0],
    ];
    const x1 = 0.4;
    const h = 1e-6;
    const gPlus = computeNrtlActivity([x1 + h, 1 - x1 - h], T, tau, alpha);
    const gMinus = computeNrtlActivity([x1 - h, 1 - x1 + h], T, tau, alpha);
    const dLnG1 = (Math.log(gPlus[0]!) - Math.log(gMinus[0]!)) / (2 * h);
    const dLnG2 = (Math.log(gPlus[1]!) - Math.log(gMinus[1]!)) / (2 * h);
    const gdResidual = Math.abs(x1 * dLnG1 + (1 - x1) * dLnG2);

    cases.push(
      makeCase(
        "thermo-nrtl-gibbs-duhem",
        "thermo",
        "NRTL Gibbs-Duhem residual |x1*dln(g1)/dx1 + x2*dln(g2)/dx1|",
        0,
        gdResidual,
        1e-7,
      ),
    );
  }

  // 2e. Ethanol Joback Tb & Tc within group-contribution range vs NIST (Tb=351.44 K, Tc=513.9 K)
  {
    const ethanol = estimateJobackProperties("CCO");
    const groupsOk =
      ethanol.groups["-CH3"] === 1 && ethanol.groups["-CH2-"] === 1 && ethanol.groups["-OH(alcohol)"] === 1;

    cases.push(
      makeCase(
        "thermo-ethanol-joback-tb",
        "thermo",
        "ethanol Joback Tb (K) vs NIST",
        351.44,
        ethanol.Tb,
        20.0,
        groupsOk,
        `Tb=${ethanol.Tb.toFixed(2)} K`,
      ),
    );
    cases.push(
      makeCase(
        "thermo-ethanol-joback-tc",
        "thermo",
        "ethanol Joback Tc (K) vs NIST",
        513.9,
        ethanol.Tc,
        20.0,
        groupsOk,
        `Tc=${ethanol.Tc.toFixed(2)} K`,
      ),
    );
  }

  // ── 3. COBRA Core Metabolism FBA / dFBA Reference Cases ────────────────────

  // 3a. COBRA core metabolism FBA LP benchmark (oxidative + fermentative ATP balance)
  // v0: glucose uptake (0..10), v1: oxidative (0..4, 2 ATP/glc), v2: fermentative (0..20, 1 ATP/glc), v3: biomass (ATP demand)
  // S = [[1, -1, -1, 0], [0, 1, 0.5, -0.5]] => max v3 = 2*4 + (10-4) = 14.0
  {
    const S = [
      [1, -1, -1, 0],
      [0, 1, 0.5, -0.5],
    ];
    const fba = solveFluxBalanceAnalysis(S, [0, 0, 0, 0], [10, 4, 20, 20], [0, 0, 0, 1], 4000);
    cases.push(
      makeCase(
        "cobra-core-fba-growth",
        "cobra",
        "COBRA core metabolism max biomass flux",
        14.0,
        fba.objectiveValue,
        0.05,
        fba.feasible,
        `v=[${Array.from(fba.fluxes, (v) => v.toFixed(3)).join(", ")}]`,
      ),
    );
  }

  // 3b. COBRA fed-batch dFBA bioreactor biomass growth & stoichiometric product yield
  {
    const S = [
      [-1, -2, -1],
      [0, 1, -1],
    ];
    const V0 = 1.0;
    const F = 0.05;
    const tEnd = 4.0;
    const dt = 0.2;
    const cFeedGlc = 20.0;

    const dfba = runDynamicFba({
      stoichiometry: S,
      lowerBounds: [-10, 0, 0],
      upperBounds: [0, 5, 10],
      objective: [0, 1, 0],
      biomassFluxIndex: 1,
      initialBiomass: 0.5,
      initialVolume: V0,
      feedRate: F,
      metabolites: [
        {
          name: "glucose",
          exchangeFluxIndex: 0,
          initialConcentration: 10.0,
          feedConcentration: cFeedGlc,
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
      tEnd,
      dt,
    });

    const glc = dfba.metabolites["glucose"]!;
    const etoh = dfba.metabolites["ethanol"]!;
    const finalV = dfba.volume[dfba.volume.length - 1]!;
    const finalX = dfba.biomass[dfba.biomass.length - 1]!;
    const finalEtoh = etoh[etoh.length - 1]!;

    // Compute reaction-only cumulative substrate uptake & ethanol secretion removing dilution/feed terms
    let totalEthanolProduced = 0;
    let totalGlucoseConsumed = 0;
    for (let k = 0; k < dfba.times.length - 1; k++) {
      const V = dfba.volume[k]!;
      const D = F / V;
      const dEtohRxn = etoh[k + 1]! - etoh[k]! - dt * D * (0 - etoh[k]!);
      const dGlcRxn = glc[k + 1]! - glc[k]! - dt * D * (cFeedGlc - glc[k]!);
      totalEthanolProduced += dEtohRxn;
      totalGlucoseConsumed += -dGlcRxn;
    }
    const productYield = totalGlucoseConsumed > 0 ? totalEthanolProduced / totalGlucoseConsumed : 0;

    const fedBatchOk =
      dfba.feasibleSteps === 20 && Math.abs(finalV - (V0 + F * tEnd)) < 1e-10 && finalX > 0.5 && finalEtoh > 0;

    cases.push(
      makeCase(
        "cobra-dfba-fedbatch-yield",
        "cobra",
        "fed-batch dFBA stoichiometric product-to-substrate yield Y_{P/S}",
        1 / 3,
        productYield,
        0.01,
        fedBatchOk,
        `X_final=${finalX.toFixed(3)}, etoh_final=${finalEtoh.toFixed(3)}, V_final=${finalV.toFixed(3)}`,
      ),
    );
  }

  const passed = cases.filter((c) => c.passed).length;
  const total = cases.length;
  const failed = total - passed;
  return {
    total,
    passed,
    failed,
    passRate: total > 0 ? passed / total : 0,
    cases,
  };
}
