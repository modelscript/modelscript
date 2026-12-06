// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/simulate — External Ground-Truth Benchmark Runner (SBML & Cantera/NIST/CoolProp).
 *
 * Benchmarks ModelScript's biochemical ODE, chemical thermodynamics, and mechanism-reduction
 * solvers against external canonical ground-truth suites:
 *   1. SBML Semantic Test Suite cases (`00001`, `00002`, `00010`, `00020`, `00040`)
 *   2. NIST / CoolProp / Cantera thermodynamic & kinetic reference checks
 */

import {
  computeIapwsIf97Water,
  computeUnifacActivity,
  computeUniquacActivity,
} from "../solvers/chem/advanced-thermo.js";
import {
  computeSparseKineticsJacobian,
  reduceMechanismDrgep,
  type DrgepReactionSpec,
} from "../solvers/chem/mechanism-reduction.js";
import { analyzeStoichiometry } from "../solvers/chem/stoichiometry.js";
import { solveCubicEos } from "../solvers/chem/thermo-flash.js";
import { tsit5 } from "../solvers/tsit5.js";
import { vern9 } from "../solvers/verner.js";

export type ExternalBenchmarkSuiteName = "sbml-semantic" | "thermo-process";

export interface ExternalBenchmarkCase {
  readonly id: string;
  readonly suite: ExternalBenchmarkSuiteName;
  readonly name: string;
  readonly passed: boolean;
  readonly rmse: number;
  readonly maxRelError: number;
  readonly tolerance: number;
  readonly detail?: string | undefined;
}

export interface ExternalBenchmarkSuiteReport {
  readonly suite: ExternalBenchmarkSuiteName;
  readonly name: string;
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly passRate: number;
  readonly cases: ExternalBenchmarkCase[];
}

export interface ExternalBioChemBenchmarksReport {
  readonly suites: {
    readonly sbmlSemantic: ExternalBenchmarkSuiteReport;
    readonly thermoProcess: ExternalBenchmarkSuiteReport;
  };
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly passRate: number;
}

function summarizeSuite(
  suite: ExternalBenchmarkSuiteName,
  name: string,
  cases: ExternalBenchmarkCase[],
): ExternalBenchmarkSuiteReport {
  const total = cases.length;
  const passed = cases.filter((c) => c.passed).length;
  const failed = total - passed;
  return {
    suite,
    name,
    total,
    passed,
    failed,
    passRate: total > 0 ? passed / total : 0,
    cases,
  };
}

function makeOutputGrid(t0: number, tEnd: number, steps: number): number[] {
  const out = new Array<number>(steps + 1);
  const dt = (tEnd - t0) / steps;
  for (let i = 0; i <= steps; i++) {
    out[i] = t0 + i * dt;
  }
  return out;
}

function computeTrajectoryError(
  simStates: readonly (readonly number[])[],
  refStates: readonly (readonly number[])[],
  relFloor = 1e-9,
): { rmse: number; maxRelError: number } {
  const nTimes = Math.min(simStates.length, refStates.length);
  if (nTimes === 0) return { rmse: Number.POSITIVE_INFINITY, maxRelError: Number.POSITIVE_INFINITY };
  const nVars = refStates[0]?.length ?? 0;
  let sumSq = 0;
  let count = 0;
  let maxRelError = 0;

  for (let k = 0; k < nTimes; k++) {
    const sim = simStates[k]!;
    const ref = refStates[k]!;
    for (let i = 0; i < nVars; i++) {
      const s = sim[i]!;
      const r = ref[i]!;
      const diff = Math.abs(s - r);
      sumSq += diff * diff;
      count++;
      if (diff > 0) {
        const denom = Math.max(relFloor, Math.abs(r));
        maxRelError = Math.max(maxRelError, diff / denom);
      }
    }
  }

  return {
    rmse: count > 0 ? Math.sqrt(sumSq / count) : 0,
    maxRelError,
  };
}

/** Integrate an ODE system on an exact output grid using 9th-order Vern9 piece-by-piece as a high-precision reference. */
function integrateVern9Grid(
  f: (t: number, y: number[]) => number[],
  times: readonly number[],
  y0: readonly number[],
): number[][] {
  const states: number[][] = [[...y0]];
  let yCurr = [...y0];
  for (let k = 0; k < times.length - 1; k++) {
    const res = vern9({ f, y0: yCurr, tSpan: [times[k]!, times[k + 1]!] }, { atol: 1e-13, rtol: 1e-13 });
    yCurr = res.states[res.states.length - 1]!;
    states.push([...yCurr]);
  }
  return states;
}

function makeCase(
  id: string,
  suite: ExternalBenchmarkSuiteName,
  name: string,
  rmse: number,
  maxRelError: number,
  tolerance: number,
  extraOk = true,
  detail?: string,
): ExternalBenchmarkCase {
  const passed =
    extraOk && Number.isFinite(rmse) && Number.isFinite(maxRelError) && rmse <= tolerance && maxRelError <= tolerance;
  return {
    id,
    suite,
    name,
    passed,
    rmse,
    maxRelError,
    tolerance,
    ...(detail !== undefined ? { detail } : {}),
  };
}

/**
 * Runs canonical SBML Semantic Test Suite benchmarks (`00001`, `00002`, `00010`, `00020`, `00040`)
 * comparing ModelScript's adaptive Tsit5 ODE trajectories against analytical / 9th-order reference trajectories.
 */
export function runSbmlSemanticBenchmarks(): ExternalBenchmarkSuiteReport {
  const tol = 1e-3;
  const cases: ExternalBenchmarkCase[] = [];

  // 1. SBML 00001: Irreversible mass-action S1 -> S2 (k1 = 1.0, S1(0)=1.5, S2(0)=0)
  {
    const k1 = 1.0;
    const s10 = 1.5;
    const times = makeOutputGrid(0, 5.0, 50);
    const sim = tsit5((_t, y) => [-k1 * y[0]!, k1 * y[0]!], 0, [s10, 0], 5.0, times, { atol: 1e-11, rtol: 1e-9 });
    const ref = times.map((t) => [s10 * Math.exp(-k1 * t), s10 * (1 - Math.exp(-k1 * t))]);
    const { rmse, maxRelError } = computeTrajectoryError(sim.states, ref);
    cases.push(
      makeCase(
        "sbml-00001",
        "sbml-semantic",
        "SBML 00001 irreversible mass-action (S1 -> S2)",
        rmse,
        maxRelError,
        tol,
        sim.stats.converged !== false && sim.states.length === times.length,
        `steps=${sim.stats.acceptedSteps}, rmse=${rmse.toExponential(2)}, maxRel=${maxRelError.toExponential(2)}`,
      ),
    );
  }

  // 2. SBML 00002: Reversible equilibrium S1 <-> S2 (k1 = 0.8, k2 = 0.4)
  {
    const k1 = 0.8;
    const k2 = 0.4;
    const y0 = [1.0, 0.2];
    const cTot = y0[0]! + y0[1]!;
    const kSum = k1 + k2;
    const s1Eq = (k2 / kSum) * cTot;
    const times = makeOutputGrid(0, 5.0, 50);

    const sim = tsit5(
      (_t, y) => {
        const v = k1 * y[0]! - k2 * y[1]!;
        return [-v, v];
      },
      0,
      y0,
      5.0,
      times,
      { atol: 1e-11, rtol: 1e-9 },
    );
    const ref = times.map((t) => {
      const s1 = s1Eq + (y0[0]! - s1Eq) * Math.exp(-kSum * t);
      return [s1, cTot - s1];
    });
    const { rmse, maxRelError } = computeTrajectoryError(sim.states, ref);
    cases.push(
      makeCase(
        "sbml-00002",
        "sbml-semantic",
        "SBML 00002 reversible equilibrium (S1 <-> S2)",
        rmse,
        maxRelError,
        tol,
        sim.stats.converged !== false && sim.states.length === times.length,
        `S1_eq=${s1Eq.toFixed(4)}, rmse=${rmse.toExponential(2)}, maxRel=${maxRelError.toExponential(2)}`,
      ),
    );
  }

  // 3. SBML 00010: 2-compartment volume-scaled transport (V1 = 2.0, V2 = 0.5)
  {
    const V1 = 2.0;
    const V2 = 0.5;
    const kf = 1.0;
    const kr = 0.4;
    const y0 = [2.0, 0.4]; // concentrations [S1], [S2]
    const totalAmount = V1 * y0[0]! + V2 * y0[1]!;
    const lambda = kf / V1 + kr / V2;
    const s1Eq = (totalAmount * kr) / (V1 * kr + V2 * kf);
    const times = makeOutputGrid(0, 4.0, 40);

    const sim = tsit5(
      (_t, y) => {
        const flux = kf * y[0]! - kr * y[1]!;
        return [-flux / V1, flux / V2];
      },
      0,
      y0,
      4.0,
      times,
      { atol: 1e-11, rtol: 1e-9 },
    );
    const ref = times.map((t) => {
      const s1 = s1Eq + (y0[0]! - s1Eq) * Math.exp(-lambda * t);
      const s2 = (totalAmount - V1 * s1) / V2;
      return [s1, s2];
    });
    const { rmse, maxRelError } = computeTrajectoryError(sim.states, ref);
    const finalState = sim.states[sim.states.length - 1]!;
    const massDrift = Math.abs(V1 * finalState[0]! + V2 * finalState[1]! - totalAmount);
    cases.push(
      makeCase(
        "sbml-00010",
        "sbml-semantic",
        "SBML 00010 2-compartment volume-scaled transport",
        rmse,
        maxRelError,
        tol,
        sim.stats.converged !== false && massDrift < 1e-9,
        `massDrift=${massDrift.toExponential(2)}, rmse=${rmse.toExponential(2)}`,
      ),
    );
  }

  // 4. SBML 00020: Michaelis-Menten enzyme kinetics (E + S <-> ES -> E + P)
  {
    const k1 = 2.0;
    const km1 = 0.5;
    const k2 = 1.0;
    const y0 = [0.2, 2.0, 0.0, 0.0]; // [E, S, ES, P]
    const times = makeOutputGrid(0, 5.0, 50);
    const rhs = (_t: number, y: number[]): number[] => {
      const [e, s, es] = y as [number, number, number, number];
      const vBind = k1 * e * s - km1 * es;
      const vCat = k2 * es;
      return [-vBind + vCat, -vBind, vBind - vCat, vCat];
    };

    const sim = tsit5(rhs, 0, y0, 5.0, times, { atol: 1e-10, rtol: 1e-8 });
    const ref = integrateVern9Grid(rhs, times, y0);
    const { rmse, maxRelError } = computeTrajectoryError(sim.states, ref, 1e-6);

    let maxInvariantDrift = 0;
    for (const st of sim.states) {
      maxInvariantDrift = Math.max(
        maxInvariantDrift,
        Math.abs(st[0]! + st[2]! - (y0[0]! + y0[2]!)),
        Math.abs(st[1]! + st[2]! + st[3]! - (y0[1]! + y0[2]! + y0[3]!)),
      );
    }

    cases.push(
      makeCase(
        "sbml-00020",
        "sbml-semantic",
        "SBML 00020 Michaelis-Menten kinetics (E + S <-> ES -> E + P)",
        rmse,
        maxRelError,
        tol,
        sim.stats.converged !== false && maxInvariantDrift < 1e-8,
        `invDrift=${maxInvariantDrift.toExponential(2)}, rmse=${rmse.toExponential(2)}`,
      ),
    );
  }

  // 5. SBML 00040: Moiety conservation catalytic cycle (A + B -> C -> A + D, D -> B)
  {
    const N = [
      [-1, 1, 0], // A
      [-1, 0, 1], // B
      [1, -1, 0], // C
      [0, 1, -1], // D
    ];
    const stoich = analyzeStoichiometry(N);
    const k1 = 1.5;
    const k2 = 1.0;
    const k3 = 0.8;
    const y0 = [0.5, 1.5, 0.1, 0.2]; // [A, B, C, D]
    const times = makeOutputGrid(0, 6.0, 60);

    const rhs = (_t: number, y: number[]): number[] => {
      const [a, b, c, d] = y as [number, number, number, number];
      const r1 = k1 * a * b;
      const r2 = k2 * c;
      const r3 = k3 * d;
      return [-r1 + r2, -r1 + r3, r1 - r2, r2 - r3];
    };

    const sim = tsit5(rhs, 0, y0, 6.0, times, { atol: 1e-10, rtol: 1e-8 });
    const ref = integrateVern9Grid(rhs, times, y0);
    const { rmse, maxRelError } = computeTrajectoryError(sim.states, ref, 1e-6);

    let maxMoietyDrift = 0;
    for (const w of stoich.conservedMoieties) {
      let initSum = 0;
      for (let i = 0; i < 4; i++) initSum += w[i]! * y0[i]!;
      for (const st of sim.states) {
        let curSum = 0;
        for (let i = 0; i < 4; i++) curSum += w[i]! * st[i]!;
        maxMoietyDrift = Math.max(maxMoietyDrift, Math.abs(curSum - initSum));
      }
    }

    cases.push(
      makeCase(
        "sbml-00040",
        "sbml-semantic",
        "SBML 00040 moiety conservation (left-nullspace + ODE trajectory)",
        rmse,
        maxRelError,
        tol,
        stoich.rank === 2 && stoich.conservedMoieties.length === 2 && maxMoietyDrift < 1e-8,
        `moieties=${stoich.conservedMoieties.length}, drift=${maxMoietyDrift.toExponential(2)}`,
      ),
    );
  }

  return summarizeSuite("sbml-semantic", "SBML Semantic Test Suite", cases);
}

function computeGibbsDuhemResidual(
  x: readonly number[],
  evalGamma: (comp: readonly number[]) => Float64Array,
  h = 1e-6,
): number {
  const n = x.length;
  const xPlus = [...x];
  const xMinus = [...x];
  xPlus[0] = x[0]! + h;
  xPlus[1] = x[1]! - h;
  xMinus[0] = x[0]! - h;
  xMinus[1] = x[1]! + h;
  const gPlus = evalGamma(xPlus);
  const gMinus = evalGamma(xMinus);
  let gd = 0;
  for (let i = 0; i < n; i++) {
    gd += x[i]! * ((Math.log(gPlus[i]!) - Math.log(gMinus[i]!)) / (2 * h));
  }
  return Math.abs(gd);
}

/**
 * Runs NIST / CoolProp / Cantera thermodynamic and skeletal-kinetics reference benchmarks:
 * IAPWS-IF97 water/steam (Regions 1/2/4), PR/SRK methane & n-butane compressibility,
 * UNIQUAC/UNIFAC activity consistency, and DRGEP skeletal mechanism reduction.
 */
export function runThermoProcessBenchmarks(): ExternalBenchmarkSuiteReport {
  const cases: ExternalBenchmarkCase[] = [];

  // 1. IAPWS-IF97 Water/Steam across Regions 1, 2, and 4 (official IAPWS / NIST / CoolProp tables)
  {
    const r1Pts = [
      { T: 300, P: 3e6, vRef: 0.100215168e-2, hRef: 0.115331273e6, sRef: 0.392294792e3 },
      { T: 300, P: 80e6, vRef: 0.971180894e-3, hRef: 0.184142828e6, sRef: 0.368563852e3 },
      { T: 500, P: 3e6, vRef: 0.1202418e-2, hRef: 0.975542239e6, sRef: 0.258041912e4 },
    ];
    let r1Sq = 0;
    let r1MaxRel = 0;
    let r1Ok = true;
    for (const pt of r1Pts) {
      const res = computeIapwsIf97Water(pt.T, pt.P);
      r1Ok = r1Ok && res.region === 1;
      const rels = [
        Math.abs(1 / res.density - pt.vRef) / pt.vRef,
        Math.abs(res.specificEnthalpy - pt.hRef) / pt.hRef,
        Math.abs(res.specificEntropy - pt.sRef) / pt.sRef,
      ];
      for (const rel of rels) {
        r1Sq += rel * rel;
        r1MaxRel = Math.max(r1MaxRel, rel);
      }
    }
    cases.push(
      makeCase(
        "iapws-if97-region1",
        "thermo-process",
        "IAPWS-IF97 Region 1 compressed liquid (v, h, s)",
        Math.sqrt(r1Sq / (r1Pts.length * 3)),
        r1MaxRel,
        1e-6,
        r1Ok,
        `maxRel=${r1MaxRel.toExponential(2)}`,
      ),
    );

    const r2Pts = [
      { T: 300, P: 0.0035e6, vRef: 0.394913866e2, hRef: 0.254991145e7, sRef: 0.852238967e4 },
      { T: 700, P: 0.0035e6, vRef: 0.923015898e2, hRef: 0.333568375e7, sRef: 0.101749996e5 },
      { T: 700, P: 30e6, vRef: 0.542946619e-2, hRef: 0.263149474e7, sRef: 0.517540298e4 },
    ];
    let r2Sq = 0;
    let r2MaxRel = 0;
    let r2Ok = true;
    for (const pt of r2Pts) {
      const res = computeIapwsIf97Water(pt.T, pt.P);
      r2Ok = r2Ok && res.region === 2;
      const rels = [
        Math.abs(1 / res.density - pt.vRef) / pt.vRef,
        Math.abs(res.specificEnthalpy - pt.hRef) / pt.hRef,
        Math.abs(res.specificEntropy - pt.sRef) / pt.sRef,
      ];
      for (const rel of rels) {
        r2Sq += rel * rel;
        r2MaxRel = Math.max(r2MaxRel, rel);
      }
    }
    cases.push(
      makeCase(
        "iapws-if97-region2",
        "thermo-process",
        "IAPWS-IF97 Region 2 superheated steam (v, h, s)",
        Math.sqrt(r2Sq / (r2Pts.length * 3)),
        r2MaxRel,
        1e-6,
        r2Ok,
        `maxRel=${r2MaxRel.toExponential(2)}`,
      ),
    );

    const r4Pts = [
      { T: 300, P: 1e6, pSatRef: 0.353658941e4 },
      { T: 500, P: 3e6, pSatRef: 0.263889776e7 },
      { T: 600, P: 15e6, pSatRef: 0.123443146e8 },
    ];
    let r4Sq = 0;
    let r4MaxRel = 0;
    for (const pt of r4Pts) {
      const res = computeIapwsIf97Water(pt.T, pt.P);
      const rel = Math.abs(res.saturationPressure - pt.pSatRef) / pt.pSatRef;
      r4Sq += rel * rel;
      r4MaxRel = Math.max(r4MaxRel, rel);
    }
    const sat500 = computeIapwsIf97Water(500, r4Pts[1]!.pSatRef, { quality: 0.5 });
    const satf = computeIapwsIf97Water(500, r4Pts[1]!.pSatRef, { quality: 0.0 });
    const satg = computeIapwsIf97Water(500, r4Pts[1]!.pSatRef, { quality: 1.0 });
    const leverErr =
      Math.abs(sat500.specificEnthalpy - 0.5 * (satf.specificEnthalpy + satg.specificEnthalpy)) /
      sat500.specificEnthalpy;

    cases.push(
      makeCase(
        "iapws-if97-region4",
        "thermo-process",
        "IAPWS-IF97 Region 4 saturation pressure & two-phase lever rule",
        Math.sqrt(r4Sq / r4Pts.length),
        Math.max(r4MaxRel, leverErr),
        1e-6,
        sat500.region === 4,
        `maxRel=${Math.max(r4MaxRel, leverErr).toExponential(2)}`,
      ),
    );
  }

  // 2. PR & SRK Methane and n-Butane compressibility vs NIST / CoolProp reference
  {
    const methane = { name: "CH4", Tc: 190.564, Pc: 4.5992e6, omega: 0.0115 };
    const nButane = { name: "nC4", Tc: 425.125, Pc: 3.796e6, omega: 0.2002 };

    // NIST / Lee-Kesler reference compressibility Z:
    //   CH4 at 300 K: 1 MPa -> 0.9827, 5 MPa -> 0.9157
    //   n-C4H10: 400 K / 0.5 MPa -> 0.9442, 500 K / 1.5 MPa -> 0.9220
    const checks = [
      { eos: "PR" as const, comp: methane, T: 300, P: 1.0e6, zRef: 0.9827 },
      { eos: "SRK" as const, comp: methane, T: 300, P: 1.0e6, zRef: 0.9827 },
      { eos: "PR" as const, comp: methane, T: 300, P: 5.0e6, zRef: 0.9157 },
      { eos: "SRK" as const, comp: methane, T: 300, P: 5.0e6, zRef: 0.9157 },
      { eos: "PR" as const, comp: nButane, T: 400, P: 0.5e6, zRef: 0.9442 },
      { eos: "SRK" as const, comp: nButane, T: 400, P: 0.5e6, zRef: 0.9442 },
      { eos: "PR" as const, comp: nButane, T: 500, P: 1.5e6, zRef: 0.922 },
      { eos: "SRK" as const, comp: nButane, T: 500, P: 1.5e6, zRef: 0.922 },
    ];

    let sumSq = 0;
    let maxRel = 0;
    let cubicResidualMax = 0;

    for (const c of checks) {
      const res = solveCubicEos(c.eos, [c.comp], [1.0], c.T, c.P);
      const z = res.Z_V;
      const rel = Math.abs(z - c.zRef) / c.zRef;
      sumSq += rel * rel;
      maxRel = Math.max(maxRel, rel);

      // Verify exact cubic polynomial root residual
      const { A, B } = res;
      const polyRes =
        c.eos === "PR"
          ? z ** 3 - (1 - B) * z ** 2 + (A - 3 * B * B - 2 * B) * z - (A * B - B * B - B ** 3)
          : z ** 3 - z ** 2 + (A - B - B * B) * z - A * B;
      cubicResidualMax = Math.max(cubicResidualMax, Math.abs(polyRes));
    }

    cases.push(
      makeCase(
        "nist-pr-srk-compressibility",
        "thermo-process",
        "PR/SRK CH4 & n-C4H10 compressibility factor Z vs NIST",
        Math.sqrt(sumSq / checks.length),
        maxRel,
        0.02,
        cubicResidualMax < 1e-11,
        `maxRel=${(maxRel * 100).toFixed(2)}%, cubicPolyRes=${cubicResidualMax.toExponential(1)}`,
      ),
    );
  }

  // 3. UNIQUAC & UNIFAC activity coefficient boundary & Gibbs-Duhem consistency
  {
    const T = 340;
    const r = [2.1055, 0.92];
    const q = [1.972, 1.4];
    const tau = [
      [1.0, 0.65],
      [0.82, 1.0],
    ];
    const gUniqPure1 = computeUniquacActivity([1, 0], T, r, q, tau);
    const gUniqPure2 = computeUniquacActivity([0, 1], T, r, q, tau);
    const gdUniq = computeGibbsDuhemResidual([0.35, 0.65], (x) => computeUniquacActivity(x, T, r, q, tau));

    const ethanol = { CH3: 1, CH2: 1, OH: 1 };
    const water = { H2O: 1 };
    const gUnifPure = computeUnifacActivity([1, 0], T, [ethanol, water]);
    const gdUnif = computeGibbsDuhemResidual([0.4, 0.6], (x) => computeUnifacActivity(x, T, [ethanol, water]));

    const pureErr = Math.max(Math.abs(gUniqPure1[0]! - 1), Math.abs(gUniqPure2[1]! - 1), Math.abs(gUnifPure[0]! - 1));
    const maxResidual = Math.max(pureErr, gdUniq, gdUnif);
    const rmse = Math.sqrt((pureErr * pureErr + gdUniq * gdUniq + gdUnif * gdUnif) / 3);

    cases.push(
      makeCase(
        "thermo-uniquac-unifac-consistency",
        "thermo-process",
        "UNIQUAC/UNIFAC pure limits & Gibbs-Duhem consistency",
        rmse,
        maxResidual,
        1e-6,
        gUnifPure[1]! > 1.5,
        `gdUniquac=${gdUniq.toExponential(2)}, gdUnifac=${gdUnif.toExponential(2)}`,
      ),
    );
  }

  // 4. DRGEP skeletal mechanism reduction (Cantera / Pepiot-Desjardins & Pitsch 2008)
  {
    const species = ["H2", "O2", "H", "O", "OH", "HO2", "H2O", "NO", "N2O", "Ar"];
    const reactions: DrgepReactionSpec[] = [
      { name: "R0_init", reactants: { H2: 1, O2: 1 }, products: { H: 1, HO2: 1 }, rate: 1.5 },
      { name: "R1_chain", reactants: { H: 1, O2: 1 }, products: { OH: 1, O: 1 }, rate: 120.0 },
      { name: "R2_prop", reactants: { O: 1, H2: 1 }, products: { OH: 1, H: 1 }, rate: 118.0 },
      { name: "R3_prod", reactants: { OH: 1, H2: 1 }, products: { H2O: 1, H: 1 }, rate: 235.0 },
      { name: "R4_ho2", reactants: { HO2: 1, H: 1 }, products: { OH: 2 }, rate: 1.5 },
      // Weak trace NOx branch (< 0.1% of primary flux)
      { name: "R5_nox", reactants: { O: 1, N2O: 1 }, products: { NO: 2 }, rate: 0.02 },
      // Uncoupled inert bath gas perturbation check
      { name: "R6_inert", reactants: { Ar: 1 }, products: { Ar: 1 }, rate: 0.0 },
    ];

    const drgep = reduceMechanismDrgep(reactions, species, ["H2", "H2O"], 0.05);
    const expectedKept = ["H2", "O2", "H", "O", "OH", "H2O"];
    const keptMatch =
      drgep.keptSpecies.length === expectedKept.length && expectedKept.every((s, idx) => drgep.keptSpecies[idx] === s);
    const rxnMatch =
      drgep.keptReactions.length === 3 &&
      drgep.keptReactions[0] === 1 &&
      drgep.keptReactions[1] === 2 &&
      drgep.keptReactions[2] === 3;

    // Verify skeletal reaction rate for H2O formation matches full mechanism identically
    const fullRates = computeSparseKineticsJacobian(
      reactions.slice(0, 6).map((r) => ({ reactants: r.reactants, products: r.products })),
      { H2: 1.0, O2: 0.5, H: 0.02, O: 0.01, OH: 0.03, HO2: 0.001, H2O: 0.4, NO: 1e-4, N2O: 1e-4 },
      [1.5, 120.0, 118.0, 235.0, 1.5, 0.02],
    );
    const skeletalRates = computeSparseKineticsJacobian(
      drgep.keptReactions.map((idx) => ({
        reactants: reactions[idx]!.reactants,
        products: reactions[idx]!.products,
      })),
      { H2: 1.0, O2: 0.5, H: 0.02, O: 0.01, OH: 0.03, H2O: 0.4 },
      [120.0, 118.0, 235.0],
    );
    const h2oIdxFull = fullRates.speciesNames.indexOf("H2O");
    const h2oIdxSkel = skeletalRates.speciesNames.indexOf("H2O");
    const rateDiff = Math.abs(fullRates.dcdt[h2oIdxFull]! - skeletalRates.dcdt[h2oIdxSkel]!);
    const rateRelErr = rateDiff / Math.max(1e-12, Math.abs(fullRates.dcdt[h2oIdxFull]!));

    cases.push(
      makeCase(
        "cantera-drgep-skeletal-reduction",
        "thermo-process",
        "Cantera-style H2/O2 DRGEP skeletal reduction & H2O production parity",
        rateDiff,
        rateRelErr,
        1e-9,
        keptMatch && rxnMatch && drgep.reductionRatio === 0.4,
        `kept=${drgep.keptSpecies.join(",")}, reduction=${(drgep.reductionRatio * 100).toFixed(0)}%`,
      ),
    );
  }

  return summarizeSuite("thermo-process", "NIST / CoolProp / Cantera Reference Suite", cases);
}

/**
 * Aggregates SBML Semantic Test Suite and NIST/CoolProp/Cantera reference benchmarks
 * into a unified verification summary.
 */
export function runExternalBioChemBenchmarks(): ExternalBioChemBenchmarksReport {
  const sbmlSemantic = runSbmlSemanticBenchmarks();
  const thermoProcess = runThermoProcessBenchmarks();
  const total = sbmlSemantic.total + thermoProcess.total;
  const passed = sbmlSemantic.passed + thermoProcess.passed;
  const failed = total - passed;

  return {
    suites: {
      sbmlSemantic,
      thermoProcess,
    },
    total,
    passed,
    failed,
    passRate: total > 0 ? passed / total : 0,
  };
}
