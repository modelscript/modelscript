// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cantera — NASA-7 Thermochemistry, Modified Arrhenius / Troe Falloff Kinetics,
 * and Gas-Phase Batch Reactor ODE Solver.
 */

import {
  kineticsEvalArrheniusBatchWasm,
  kineticsEvalFalloffTroeBatchWasm,
  kineticsEvalNasa7BatchWasm,
  solveDenseLinear,
} from "@modelscript/runtime";
import { CanteraErrorCode, type DiagnosticItem } from "../errors.js";
import type {
  ArrheniusRate,
  CanteraDocument,
  CanteraMechanism,
  CanteraSpecies,
  Nasa7Polynomial,
  TroeFalloff,
} from "../types.js";

/** Universal gas constant R [J/(mol*K)] */
export const GAS_CONSTANT_R = 8.31446261815324;

/** Standard reference pressure P^0 [Pa] */
export const STANDARD_PRESSURE_PA = 101325.0;

export interface Nasa7ThermoResult {
  cpOverR: number;
  hOverRT: number;
  sOverR: number;
  cp_J_molK: number;
  h_J_mol: number;
  s_J_molK: number;
  g_J_mol: number;
}

/**
 * Evaluates a 7-coefficient NASA polynomial at temperature T [K] using either
 * a specific 7-coefficient array or selecting low/high range at Tmid.
 */
export function evaluateNasa7Coeffs(coeffs: number[], T: number): Nasa7ThermoResult {
  const safeT = Math.max(1.0, T);
  const a0 = coeffs[0] ?? 0;
  const a1 = coeffs[1] ?? 0;
  const a2 = coeffs[2] ?? 0;
  const a3 = coeffs[3] ?? 0;
  const a4 = coeffs[4] ?? 0;
  const a5 = coeffs[5] ?? 0;
  const a6 = coeffs[6] ?? 0;

  const T2 = safeT * safeT;
  const T3 = T2 * safeT;
  const T4 = T3 * safeT;

  const cpOverR = a0 + a1 * safeT + a2 * T2 + a3 * T3 + a4 * T4;
  const hOverRT = a0 + (a1 / 2.0) * safeT + (a2 / 3.0) * T2 + (a3 / 4.0) * T3 + (a4 / 5.0) * T4 + a5 / safeT;
  const sOverR = a0 * Math.log(safeT) + a1 * safeT + (a2 / 2.0) * T2 + (a3 / 3.0) * T3 + (a4 / 4.0) * T4 + a6;

  const cp_J_molK = cpOverR * GAS_CONSTANT_R;
  const h_J_mol = hOverRT * GAS_CONSTANT_R * safeT;
  const s_J_molK = sOverR * GAS_CONSTANT_R;
  const g_J_mol = h_J_mol - safeT * s_J_molK;

  return {
    cpOverR,
    hOverRT,
    sOverR,
    cp_J_molK,
    h_J_mol,
    s_J_molK,
    g_J_mol,
  };
}

/**
 * Evaluates NASA-7 thermodynamic properties at temperature T [K].
 */
export function evaluateNasa7Thermo(poly: Nasa7Polynomial, T: number): Nasa7ThermoResult {
  const coeffs = T <= poly.Tmid ? poly.lowCoeffs : poly.highCoeffs;
  return evaluateNasa7Coeffs(coeffs, T);
}

/**
 * Evaluates modified Arrhenius rate constant k(T) = A * T^b * exp(-Ea / (R * T)).
 * Expects Ea in J/mol and T in K.
 */
export function evaluateArrheniusRate(rate: ArrheniusRate, T: number): number {
  const safeT = Math.max(1.0, T);
  const expArg = -rate.Ea / (GAS_CONSTANT_R * safeT);
  const clampedExp = Math.max(-700.0, Math.min(700.0, expArg));
  return rate.A * Math.pow(safeT, rate.b) * Math.exp(clampedExp);
}

/**
 * Evaluates Troe falloff broadening factor F(T, Pr).
 */
export function evaluateTroeBroadeningFactor(troe: TroeFalloff, T: number, Pr: number): number {
  if (Pr <= 0) return 1.0;
  const safeT = Math.max(1.0, T);
  const term1 = troe.T3 !== 0 ? (1.0 - troe.A) * Math.exp(-safeT / troe.T3) : 1.0 - troe.A;
  const term2 = troe.T1 !== 0 ? troe.A * Math.exp(-safeT / troe.T1) : troe.A;
  const term3 = troe.T2 !== undefined && troe.T2 !== 0 ? Math.exp(-troe.T2 / safeT) : 0.0;

  const Fcent = Math.max(1e-30, term1 + term2 + term3);
  const logFcent = Math.log10(Fcent);
  const logPr = Math.log10(Math.max(1e-30, Pr));

  const c = -0.4 - 0.67 * logFcent;
  const n = 0.75 - 1.27 * logFcent;
  const d = 0.14;

  const num = logPr + c;
  const den = n - d * num;
  if (Math.abs(den) < 1e-12) return Fcent;

  const ratio = num / den;
  const logF = logFcent / (1.0 + ratio * ratio);
  return Math.pow(10.0, logF);
}

export interface CanteraReactorOptions {
  temperature?: number | undefined; // K (default from phase state or 1000 K)
  pressure?: number | undefined; // Pa (default from phase state or 101325 Pa)
  duration?: number | undefined; // s (default 1.0e-3)
  timeStep?: number | undefined; // s (default duration / 100)
  initialMoleFractions?: Record<string, number> | undefined;
  initialConcentrations?: Record<string, number> | undefined; // mol/m^3
  energy?: "off" | "isothermal" | "adiabatic" | undefined;
  reactorType?: "constant-volume" | "constant-pressure" | undefined;
  useEquilibriumReverse?: boolean | undefined; // default true
}

export interface CanteraReactorResult {
  mechanismName: string;
  timePoints: number[];
  temperatureTrajectory: number[];
  pressureTrajectory: number[];
  speciesNames: string[];
  trajectories: Record<string, number[]>; // concentrations [mol/m^3]
  moleFractionTrajectories: Record<string, number[]>;
  initialConcentrations: Record<string, number>;
  finalConcentrations: Record<string, number>;
  finalMoleFractions: Record<string, number>;
  finalTemperature: number;
  finalPressure: number;
  elementTotalsInitial: Record<string, number>;
  elementTotalsFinal: Record<string, number>;
  stepsCount: number;
}

interface CompiledReactionMeta {
  type: "elementary" | "three-body" | "falloff" | "plog";
  reversible: boolean;
  rateConstant: ArrheniusRate;
  lowRateConstant?: ArrheniusRate | undefined;
  troe?: TroeFalloff | undefined;
  reactIdx: Int32Array;
  reactStoich: Float64Array;
  reactOrder: Float64Array;
  prodIdx: Int32Array;
  prodStoich: Float64Array;
  effArr: Float64Array;
}

/**
 * In-place partial-pivoted LU factorization for an n x n row-major dense matrix.
 */
function luFactor(lu: Float64Array, piv: Int32Array, n: number): boolean {
  for (let i = 0; i < n; i++) piv[i] = i;
  for (let k = 0; k < n; k++) {
    let maxRow = k;
    let maxVal = Math.abs(lu[k * n + k] ?? 0);
    for (let i = k + 1; i < n; i++) {
      const v = Math.abs(lu[i * n + k] ?? 0);
      if (v > maxVal) {
        maxVal = v;
        maxRow = i;
      }
    }
    if (maxVal < 1e-30 || !Number.isFinite(maxVal)) return false;
    if (maxRow !== k) {
      for (let j = 0; j < n; j++) {
        const tmp = lu[k * n + j] ?? 0;
        lu[k * n + j] = lu[maxRow * n + j] ?? 0;
        lu[maxRow * n + j] = tmp;
      }
      const tp = piv[k] ?? k;
      piv[k] = piv[maxRow] ?? maxRow;
      piv[maxRow] = tp;
    }
    const diag = lu[k * n + k] ?? 0;
    for (let i = k + 1; i < n; i++) {
      const f = (lu[i * n + k] ?? 0) / diag;
      lu[i * n + k] = f;
      for (let j = k + 1; j < n; j++) {
        lu[i * n + j] = (lu[i * n + j] ?? 0) - f * (lu[k * n + j] ?? 0);
      }
    }
  }
  return true;
}

/**
 * Forward/backward substitution using factors produced by `luFactor`.
 */
function luSolve(lu: Float64Array, piv: Int32Array, rhs: Float64Array, out: Float64Array, n: number): void {
  for (let i = 0; i < n; i++) out[i] = rhs[piv[i] ?? i] ?? 0;
  for (let i = 0; i < n; i++) {
    let sum = out[i] ?? 0;
    for (let j = 0; j < i; j++) sum -= (lu[i * n + j] ?? 0) * (out[j] ?? 0);
    out[i] = sum;
  }
  for (let i = n - 1; i >= 0; i--) {
    let sum = out[i] ?? 0;
    for (let j = i + 1; j < n; j++) sum -= (lu[i * n + j] ?? 0) * (out[j] ?? 0);
    out[i] = sum / (lu[i * n + i] ?? 1);
  }
}

export function solveCanteraReactor(doc: CanteraDocument, options?: CanteraReactorOptions): CanteraReactorResult {
  const mech = doc.mechanism;
  const firstPhase = mech.phases.values().next().value;

  const T0 = options?.temperature ?? firstPhase?.state?.T ?? 1000.0;
  const P0 = options?.pressure ?? firstPhase?.state?.P ?? STANDARD_PRESSURE_PA;
  const duration = options?.duration ?? 1.0e-3;
  const dt = options?.timeStep ?? duration / 100.0;
  const stepsCount = Math.max(1, Math.round(duration / dt));
  const energyMode = options?.energy ?? "isothermal";
  const reactorType = options?.reactorType ?? "constant-volume";
  const useEqRev = options?.useEquilibriumReverse ?? true;

  // Collect ordered species list
  const speciesNames: string[] =
    firstPhase && firstPhase.species.length > 0 ? [...firstPhase.species] : Array.from(mech.species.keys());
  for (const spName of mech.species.keys()) {
    if (!speciesNames.includes(spName)) {
      speciesNames.push(spName);
    }
  }

  const nSpecies = speciesNames.length;
  const spIndex = new Map<string, number>();
  speciesNames.forEach((name, idx) => spIndex.set(name, idx));

  // Initialize concentrations [mol/m^3]
  const conc = new Float64Array(nSpecies);
  const totalConcentration0 = P0 / (GAS_CONSTANT_R * T0); // mol/m^3

  if (options?.initialConcentrations) {
    for (let i = 0; i < nSpecies; i++) {
      const name = speciesNames[i]!;
      conc[i] = Math.max(0, options.initialConcentrations[name] ?? 0);
    }
  } else {
    const rawX = options?.initialMoleFractions ?? firstPhase?.state?.X;
    if (rawX && Object.keys(rawX).length > 0) {
      let sumX = 0;
      for (const v of Object.values(rawX)) {
        sumX += Math.max(0, v);
      }
      const norm = sumX > 0 ? sumX : 1.0;
      for (let i = 0; i < nSpecies; i++) {
        const name = speciesNames[i]!;
        const xVal = Math.max(0, rawX[name] ?? 0) / norm;
        conc[i] = xVal * totalConcentration0;
      }
    } else if (nSpecies > 0) {
      for (let i = 0; i < nSpecies; i++) {
        conc[i] = totalConcentration0 / nSpecies;
      }
    }
  }

  const computeElementTotals = (cVec: Float64Array): Record<string, number> => {
    const totals: Record<string, number> = {};
    for (let i = 0; i < nSpecies; i++) {
      const spName = speciesNames[i]!;
      const spDef = mech.species.get(spName);
      if (!spDef) continue;
      const c = cVec[i] ?? 0;
      for (const [el, count] of Object.entries(spDef.composition)) {
        totals[el] = (totals[el] ?? 0) + count * c;
      }
    }
    return totals;
  };

  const initialConcentrations: Record<string, number> = {};
  const trajectories: Record<string, number[]> = {};
  const moleFractionTrajectories: Record<string, number[]> = {};

  let initTotalC = 0;
  for (let i = 0; i < nSpecies; i++) initTotalC += conc[i] ?? 0;
  const safeInitTotalC = initTotalC > 0 ? initTotalC : 1.0;

  for (let i = 0; i < nSpecies; i++) {
    const name = speciesNames[i]!;
    const cVal = conc[i] ?? 0;
    initialConcentrations[name] = cVal;
    trajectories[name] = [cVal];
    moleFractionTrajectories[name] = [cVal / safeInitTotalC];
  }

  const elementTotalsInitial = computeElementTotals(conc);
  const timePoints: number[] = [0];
  const temperatureTrajectory: number[] = [T0];
  const pressureTrajectory: number[] = [P0];

  let currentT = T0;
  let currentP = P0;
  const isAdiabatic = energyMode === "adiabatic";
  const isConstantVolume = reactorType === "constant-volume";
  const odeDim = isAdiabatic ? nSpecies + 1 : nSpecies;

  // Precompile species thermo and reaction index tables for allocation-free RHS evaluation
  const speciesThermos: Array<Nasa7Polynomial | undefined> = speciesNames.map((s) => mech.species.get(s)?.thermo);
  const compiledRxns: CompiledReactionMeta[] = mech.reactions.map((rxn) => {
    const reactIdx = new Int32Array(rxn.reactants.length);
    const reactStoich = new Float64Array(rxn.reactants.length);
    const reactOrder = new Float64Array(rxn.reactants.length);
    for (let k = 0; k < rxn.reactants.length; k++) {
      const r = rxn.reactants[k]!;
      reactIdx[k] = spIndex.get(r.species) ?? -1;
      reactStoich[k] = r.stoichiometry;
      reactOrder[k] = rxn.orders?.[r.species] ?? r.stoichiometry;
    }

    const prodIdx = new Int32Array(rxn.products.length);
    const prodStoich = new Float64Array(rxn.products.length);
    for (let k = 0; k < rxn.products.length; k++) {
      const p = rxn.products[k]!;
      prodIdx[k] = spIndex.get(p.species) ?? -1;
      prodStoich[k] = p.stoichiometry;
    }

    const effArr = new Float64Array(nSpecies);
    effArr.fill(1.0);
    if (rxn.efficiencies) {
      for (let i = 0; i < nSpecies; i++) {
        effArr[i] = rxn.efficiencies[speciesNames[i]!] ?? 1.0;
      }
    }

    return {
      type: rxn.type,
      reversible: rxn.reversible,
      rateConstant: rxn.rateConstant,
      lowRateConstant: rxn.lowRateConstant,
      troe: rxn.troe,
      reactIdx,
      reactStoich,
      reactOrder,
      prodIdx,
      prodStoich,
      effArr,
    };
  });

  const speciesG0 = new Float64Array(nSpecies);
  const speciesH = new Float64Array(nSpecies);
  const speciesCp = new Float64Array(nSpecies);
  const hasThermo = new Uint8Array(nSpecies);

  // Prepack NASA-7 thermo batch buffers for species with thermo polynomials
  const thermoSpeciesIndices: number[] = [];
  for (let i = 0; i < nSpecies; i++) {
    if (speciesThermos[i]) {
      hasThermo[i] = 1;
      thermoSpeciesIndices.push(i);
    }
  }
  const nThermoSpecies = thermoSpeciesIndices.length;
  const useThermoBatch = nThermoSpecies >= 4;
  const thermoCoeffs = useThermoBatch ? new Float64Array(nThermoSpecies * 14) : null;
  const thermoTMid = useThermoBatch ? new Float64Array(nThermoSpecies) : null;
  if (useThermoBatch) {
    for (let k = 0; k < nThermoSpecies; k++) {
      const thDef = speciesThermos[thermoSpeciesIndices[k]!]!;
      thermoTMid![k] = thDef.Tmid;
      const base = k * 14;
      for (let c = 0; c < 7; c++) {
        thermoCoeffs![base + c] = thDef.lowCoeffs[c] ?? 0;
        thermoCoeffs![base + 7 + c] = thDef.highCoeffs[c] ?? 0;
      }
    }
  }

  // Prepack Arrhenius & Falloff/Troe batch buffers
  const nRxns = compiledRxns.length;
  const useRxnBatch = nRxns >= 4;
  const rxnA = useRxnBatch ? new Float64Array(nRxns) : null;
  const rxnB = useRxnBatch ? new Float64Array(nRxns) : null;
  const rxnEa = useRxnBatch ? new Float64Array(nRxns) : null;
  const rxnKInf = useRxnBatch ? new Float64Array(nRxns) : null;
  const rxnMEff = useRxnBatch ? new Float64Array(nRxns) : null;
  const falloffRxnIndices: number[] = [];
  if (useRxnBatch) {
    for (let r = 0; r < nRxns; r++) {
      const rxn = compiledRxns[r]!;
      rxnA![r] = rxn.rateConstant.A;
      rxnB![r] = rxn.rateConstant.b;
      rxnEa![r] = rxn.rateConstant.Ea;
      if (rxn.type === "falloff") {
        falloffRxnIndices.push(r);
      }
    }
  }
  const nFalloff = falloffRxnIndices.length;
  const useFalloffBatch = useRxnBatch && nFalloff >= 1;
  const falloffKInf = useFalloffBatch ? new Float64Array(nFalloff) : null;
  const falloffALow = useFalloffBatch ? new Float64Array(nFalloff) : null;
  const falloffBLow = useFalloffBatch ? new Float64Array(nFalloff) : null;
  const falloffEaLow = useFalloffBatch ? new Float64Array(nFalloff) : null;
  const falloffTroeParams = useFalloffBatch ? new Float64Array(nFalloff * 4) : null;
  const falloffMEff = useFalloffBatch ? new Float64Array(nFalloff) : null;
  const falloffHasTroe = useFalloffBatch ? new Uint8Array(nFalloff) : null;
  const falloffKfOut = useFalloffBatch ? new Float64Array(nFalloff) : null;
  const falloffSlotOfRxn = useFalloffBatch ? new Int32Array(nRxns).fill(-1) : null;
  if (useFalloffBatch) {
    for (let f = 0; f < nFalloff; f++) {
      const rIdx = falloffRxnIndices[f]!;
      falloffSlotOfRxn![rIdx] = f;
      const rxn = compiledRxns[rIdx]!;
      const lrc = rxn.lowRateConstant ?? rxn.rateConstant;
      falloffALow![f] = lrc.A;
      falloffBLow![f] = lrc.b;
      falloffEaLow![f] = lrc.Ea;
      if (rxn.troe) {
        falloffHasTroe![f] = 1;
        falloffTroeParams![4 * f] = rxn.troe.A;
        falloffTroeParams![4 * f + 1] = rxn.troe.T3;
        falloffTroeParams![4 * f + 2] = rxn.troe.T1;
        falloffTroeParams![4 * f + 3] = rxn.troe.T2 ?? 0.0;
      }
    }
  }

  const evalRhs = (stateVec: Float64Array, dydt: Float64Array): void => {
    const T = Math.max(100.0, Math.min(10000.0, isAdiabatic ? (stateVec[nSpecies] ?? T0) : T0));
    dydt.fill(0);

    if (useThermoBatch) {
      const thBatch = kineticsEvalNasa7BatchWasm(thermoCoeffs!, nThermoSpecies, T, thermoTMid!);
      for (let k = 0; k < nThermoSpecies; k++) {
        const i = thermoSpeciesIndices[k]!;
        speciesG0[i] = thBatch.g[k]!;
        speciesH[i] = thBatch.h[k]!;
        speciesCp[i] = thBatch.cp[k]!;
      }
    } else {
      for (let i = 0; i < nSpecies; i++) {
        const thDef = speciesThermos[i];
        if (thDef) {
          const th = evaluateNasa7Thermo(thDef, T);
          speciesG0[i] = th.g_J_mol;
          speciesH[i] = th.h_J_mol;
          speciesCp[i] = th.cp_J_molK;
          hasThermo[i] = 1;
        } else {
          hasThermo[i] = 0;
        }
      }
    }

    const invRT = 1.0 / (GAS_CONSTANT_R * T);
    const stdConc = STANDARD_PRESSURE_PA * invRT; // mol/m^3

    if (useRxnBatch) {
      kineticsEvalArrheniusBatchWasm(rxnA!, rxnB!, rxnEa!, T, rxnKInf!);
      for (let rIdx = 0; rIdx < nRxns; rIdx++) {
        const rxn = compiledRxns[rIdx]!;
        let mEff = 1.0;
        if (rxn.type === "three-body" || rxn.type === "falloff") {
          mEff = 0.0;
          const effArr = rxn.effArr;
          for (let i = 0; i < nSpecies; i++) {
            const ci = stateVec[i] ?? 0;
            if (ci > 0) mEff += (effArr[i] ?? 1.0) * ci;
          }
        }
        rxnMEff![rIdx] = mEff;
        const fSlot = useFalloffBatch ? falloffSlotOfRxn![rIdx]! : -1;
        if (fSlot >= 0) {
          falloffKInf![fSlot] = rxnKInf![rIdx]!;
          falloffMEff![fSlot] = mEff;
        }
      }
      if (useFalloffBatch) {
        kineticsEvalFalloffTroeBatchWasm(
          falloffKInf!,
          falloffALow!,
          falloffBLow!,
          falloffEaLow!,
          falloffTroeParams!,
          falloffMEff!,
          falloffHasTroe!,
          T,
          falloffKfOut!,
        );
      }
    }

    for (let rIdx = 0; rIdx < compiledRxns.length; rIdx++) {
      const rxn = compiledRxns[rIdx]!;

      let kf: number;
      if (useRxnBatch) {
        if (rxn.type === "falloff") {
          kf = falloffKfOut![falloffSlotOfRxn![rIdx]!]!;
        } else if (rxn.type === "three-body") {
          kf = rxnKInf![rIdx]! * rxnMEff![rIdx]!;
        } else {
          kf = rxnKInf![rIdx]!;
        }
      } else {
        let mEff = 1.0;
        if (rxn.type === "three-body" || rxn.type === "falloff") {
          mEff = 0.0;
          const effArr = rxn.effArr;
          for (let i = 0; i < nSpecies; i++) {
            const ci = stateVec[i] ?? 0;
            if (ci > 0) mEff += (effArr[i] ?? 1.0) * ci;
          }
        }

        const rc = rxn.rateConstant;
        kf = rc.A * Math.pow(T, rc.b) * Math.exp(Math.max(-700.0, Math.min(700.0, -rc.Ea * invRT)));
        if (rxn.type === "three-body") {
          kf *= mEff;
        } else if (rxn.type === "falloff") {
          const kInf = kf;
          const lrc = rxn.lowRateConstant;
          const k0 = lrc
            ? lrc.A * Math.pow(T, lrc.b) * Math.exp(Math.max(-700.0, Math.min(700.0, -lrc.Ea * invRT)))
            : kInf;
          const Pr = kInf > 0 ? (k0 * mEff) / kInf : 0.0;
          const fBroad = rxn.troe ? evaluateTroeBroadeningFactor(rxn.troe, T, Pr) : 1.0;
          kf = kInf * (Pr / (1.0 + Pr)) * fBroad;
        }
      }

      let ropFwd = kf;
      for (let k = 0; k < rxn.reactIdx.length; k++) {
        const idx = rxn.reactIdx[k]!;
        const cVal = idx >= 0 ? Math.max(0, stateVec[idx] ?? 0) : 0;
        const ord = rxn.reactOrder[k]!;
        ropFwd *= ord === 1 ? cVal : ord === 2 ? cVal * cVal : Math.pow(cVal, ord);
      }

      let ropRev = 0.0;
      if (rxn.reversible && useEqRev && rxn.prodIdx.length > 0) {
        let allHaveThermo = true;
        let deltaG0 = 0.0;
        let deltaNu = 0.0;

        for (let k = 0; k < rxn.prodIdx.length; k++) {
          const idx = rxn.prodIdx[k]!;
          if (idx < 0 || !hasThermo[idx]) {
            allHaveThermo = false;
            break;
          }
          const st = rxn.prodStoich[k]!;
          deltaG0 += st * (speciesG0[idx] ?? 0);
          deltaNu += st;
        }
        if (allHaveThermo) {
          for (let k = 0; k < rxn.reactIdx.length; k++) {
            const idx = rxn.reactIdx[k]!;
            if (idx < 0 || !hasThermo[idx]) {
              allHaveThermo = false;
              break;
            }
            const st = rxn.reactStoich[k]!;
            deltaG0 -= st * (speciesG0[idx] ?? 0);
            deltaNu -= st;
          }
        }

        if (allHaveThermo) {
          const Kp = Math.exp(Math.max(-700.0, Math.min(700.0, -deltaG0 * invRT)));
          const stdPow =
            deltaNu === 0 ? 1.0 : deltaNu === 1 ? stdConc : deltaNu === -1 ? 1.0 / stdConc : Math.pow(stdConc, deltaNu);
          const Kc = Math.max(1e-300, Kp * stdPow);
          ropRev = kf / Kc;
          for (let k = 0; k < rxn.prodIdx.length; k++) {
            const idx = rxn.prodIdx[k]!;
            const cVal = idx >= 0 ? Math.max(0, stateVec[idx] ?? 0) : 0;
            const st = rxn.prodStoich[k]!;
            ropRev *= st === 1 ? cVal : st === 2 ? cVal * cVal : Math.pow(cVal, st);
          }
        }
      }

      const q = ropFwd - ropRev;
      for (let k = 0; k < rxn.reactIdx.length; k++) {
        const idx = rxn.reactIdx[k]!;
        if (idx >= 0) dydt[idx] = (dydt[idx] ?? 0) - rxn.reactStoich[k]! * q;
      }
      for (let k = 0; k < rxn.prodIdx.length; k++) {
        const idx = rxn.prodIdx[k]!;
        if (idx >= 0) dydt[idx] = (dydt[idx] ?? 0) + rxn.prodStoich[k]! * q;
      }
    }

    if (isAdiabatic) {
      let num = 0.0;
      let den = 0.0;
      for (let i = 0; i < nSpecies; i++) {
        if (!hasThermo[i]) continue;
        const cp = speciesCp[i] ?? 0;
        const heatCap = isConstantVolume ? Math.max(1.0, cp - GAS_CONSTANT_R) : Math.max(1.0, cp);
        const molarEnergy = isConstantVolume ? (speciesH[i] ?? 0) - GAS_CONSTANT_R * T : (speciesH[i] ?? 0);
        num -= molarEnergy * (dydt[i] ?? 0);
        den += Math.max(0, stateVec[i] ?? 0) * heatCap;
      }
      dydt[nSpecies] = den > 1e-12 ? num / den : 0.0;
    }
  };

  // Adaptive stiff-capable 2-stage L-stable Rosenbrock (ROS2) ODE integration
  const ROS2_GAMMA = 1.0 - Math.SQRT1_2;
  const rtol = 1e-4;
  const atolC = 1e-10;
  const atolT = 1e-4;

  const y = new Float64Array(odeDim);
  for (let i = 0; i < nSpecies; i++) y[i] = conc[i] ?? 0;
  if (isAdiabatic) y[nSpecies] = currentT;

  const f0 = new Float64Array(odeDim);
  const f1 = new Float64Array(odeDim);
  const fp = new Float64Array(odeDim);
  const yp = new Float64Array(odeDim);
  const jac = new Float64Array(odeDim * odeDim);
  const lu = new Float64Array(odeDim * odeDim);
  const piv = new Int32Array(odeDim);
  const rhs = new Float64Array(odeDim);
  const k1 = new Float64Array(odeDim);
  const k2 = new Float64Array(odeDim);
  const y1 = new Float64Array(odeDim);
  const yNew = new Float64Array(odeDim);

  let hNext = Math.min(dt, Math.max(1e-10, dt * 0.01));
  const hMin = Math.max(1e-16, dt * 1e-12);
  let totalSubsteps = 0;
  const maxTotalSubsteps = 250000;

  for (let step = 1; step <= stepsCount; step++) {
    const tTarget = step * dt;
    let t = (step - 1) * dt;

    while (t < tTarget - 1e-15 * dt && odeDim > 0 && compiledRxns.length > 0 && totalSubsteps < maxTotalSubsteps) {
      evalRhs(y, f0);

      // Skip integration over this interval if system is already stationary
      let maxDeriv = 0.0;
      for (let i = 0; i < odeDim; i++) {
        const av = Math.abs(f0[i] ?? 0);
        if (av > maxDeriv) maxDeriv = av;
      }
      if (maxDeriv === 0.0) {
        t = tTarget;
        break;
      }

      // Numerical Jacobian J = df/dy at current state y
      for (let j = 0; j < odeDim; j++) {
        yp.set(y);
        const yj = y[j] ?? 0;
        const scale = isAdiabatic && j === nSpecies ? Math.max(1.0, Math.abs(yj)) : Math.max(1e-8, Math.abs(yj));
        const eps = 1e-7 * scale;
        yp[j] = yj + eps;
        evalRhs(yp, fp);
        for (let i = 0; i < odeDim; i++) {
          jac[i * odeDim + j] = ((fp[i] ?? 0) - (f0[i] ?? 0)) / eps;
        }
      }

      let h = Math.min(hNext, tTarget - t);
      const clippedToTarget = h < hNext * (1.0 - 1e-12);

      while (totalSubsteps < maxTotalSubsteps) {
        totalSubsteps++;
        if (h <= hMin) {
          // Positivity-limited explicit fallback at minimum step size with time-consistent advancement
          let alpha = 1.0;
          for (let i = 0; i < nSpecies; i++) {
            const delta = (f0[i] ?? 0) * h;
            const curr = y[i] ?? 0;
            if (delta < 0 && curr + delta < 0) {
              const frac = (0.99 * curr) / -delta;
              if (frac < alpha) alpha = frac;
            }
          }
          const effH = Math.max(hMin * 1e-3, alpha * h);
          for (let i = 0; i < nSpecies; i++) {
            y[i] = Math.max(0, (y[i] ?? 0) + effH * (f0[i] ?? 0));
          }
          if (isAdiabatic) {
            y[nSpecies] = Math.max(150.0, Math.min(8000.0, (y[nSpecies] ?? T0) + effH * (f0[nSpecies] ?? 0)));
          }
          t += effH;
          hNext = Math.min(dt, Math.max(hMin, effH * 2.0));
          break;
        }

        for (let i = 0; i < odeDim; i++) {
          const rowOff = i * odeDim;
          for (let j = 0; j < odeDim; j++) {
            lu[rowOff + j] = (i === j ? 1.0 : 0.0) - ROS2_GAMMA * h * (jac[rowOff + j] ?? 0);
          }
          rhs[i] = h * (f0[i] ?? 0);
        }

        if (odeDim >= 8) {
          k1.set(solveDenseLinear(lu, rhs, odeDim));
        } else {
          if (!luFactor(lu, piv, odeDim)) {
            h *= 0.25;
            continue;
          }
          luSolve(lu, piv, rhs, k1, odeDim);
        }

        let stage1Bad = false;
        for (let i = 0; i < nSpecies; i++) {
          const val = (y[i] ?? 0) + (k1[i] ?? 0);
          if (!Number.isFinite(val) || val < -1e-15) {
            stage1Bad = true;
            break;
          }
          y1[i] = val < 0 ? 0 : val;
        }
        if (!stage1Bad && isAdiabatic) {
          const t1 = (y[nSpecies] ?? T0) + (k1[nSpecies] ?? 0);
          if (!Number.isFinite(t1) || t1 < 150.0 || t1 > 8000.0) {
            stage1Bad = true;
          } else {
            y1[nSpecies] = t1;
          }
        }
        if (stage1Bad) {
          h *= 0.25;
          continue;
        }

        evalRhs(y1, f1);
        for (let i = 0; i < odeDim; i++) {
          rhs[i] = h * (f1[i] ?? 0) - 2.0 * (k1[i] ?? 0);
        }
        if (odeDim >= 8) {
          k2.set(solveDenseLinear(lu, rhs, odeDim));
        } else {
          luSolve(lu, piv, rhs, k2, odeDim);
        }

        let stage2Bad = false;
        let errSq = 0.0;
        for (let i = 0; i < odeDim; i++) {
          const val = (y[i] ?? 0) + 1.5 * (k1[i] ?? 0) + 0.5 * (k2[i] ?? 0);
          if (!Number.isFinite(val)) {
            stage2Bad = true;
            break;
          }
          if (i < nSpecies && val < -1e-15) {
            stage2Bad = true;
            break;
          }
          if (isAdiabatic && i === nSpecies && (val < 150.0 || val > 8000.0)) {
            stage2Bad = true;
            break;
          }
          yNew[i] = val;
          const atol = isAdiabatic && i === nSpecies ? atolT : atolC;
          const sc = atol + rtol * Math.max(Math.abs(y[i] ?? 0), Math.abs(val));
          const err = 0.5 * ((k1[i] ?? 0) + (k2[i] ?? 0));
          errSq += (err / sc) * (err / sc);
        }

        if (stage2Bad) {
          h *= 0.25;
          continue;
        }

        const errNorm = Math.sqrt(errSq / odeDim);
        if (errNorm <= 1.0) {
          for (let i = 0; i < nSpecies; i++) {
            const v = yNew[i] ?? 0;
            y[i] = v < 0 ? 0 : v;
          }
          if (isAdiabatic) {
            y[nSpecies] = yNew[nSpecies] ?? currentT;
          }
          t += h;
          const fac = errNorm > 0 ? Math.min(4.0, Math.max(0.2, 0.9 / Math.sqrt(errNorm))) : 4.0;
          if (!clippedToTarget || fac < 1.0) {
            hNext = Math.min(duration, Math.max(hMin, h * fac));
          }
          break;
        } else {
          const fac = Math.max(0.1, Math.min(0.5, 0.9 / Math.sqrt(errNorm)));
          h *= fac;
        }
      }
    }

    for (let i = 0; i < nSpecies; i++) conc[i] = y[i] ?? 0;
    if (isAdiabatic) currentT = y[nSpecies] ?? currentT;

    let sumC = 0;
    for (let i = 0; i < nSpecies; i++) sumC += conc[i] ?? 0;
    currentP = isConstantVolume ? sumC * GAS_CONSTANT_R * currentT : P0;

    const tNow = Number((step * dt).toPrecision(12));
    timePoints.push(tNow);
    temperatureTrajectory.push(currentT);
    pressureTrajectory.push(currentP);

    const safeTotalC = sumC > 0 ? sumC : 1.0;
    for (let i = 0; i < nSpecies; i++) {
      const name = speciesNames[i]!;
      const cVal = conc[i] ?? 0;
      trajectories[name]?.push(cVal);
      moleFractionTrajectories[name]?.push(cVal / safeTotalC);
    }
  }

  const finalConcentrations: Record<string, number> = {};
  const finalMoleFractions: Record<string, number> = {};
  let finalTotalC = 0;
  for (let i = 0; i < nSpecies; i++) finalTotalC += conc[i] ?? 0;
  const safeFinalTotalC = finalTotalC > 0 ? finalTotalC : 1.0;

  for (let i = 0; i < nSpecies; i++) {
    const name = speciesNames[i]!;
    const cVal = conc[i] ?? 0;
    finalConcentrations[name] = cVal;
    finalMoleFractions[name] = cVal / safeFinalTotalC;
  }

  const elementTotalsFinal = computeElementTotals(conc);

  return {
    mechanismName: mech.name,
    timePoints,
    temperatureTrajectory,
    pressureTrajectory,
    speciesNames,
    trajectories,
    moleFractionTrajectories,
    initialConcentrations,
    finalConcentrations,
    finalMoleFractions,
    finalTemperature: currentT,
    finalPressure: currentP,
    elementTotalsInitial,
    elementTotalsFinal,
    stepsCount,
  };
}

export interface CanteraBalanceDiagnostic extends DiagnosticItem {
  kind: "element" | "charge" | "undeclared-species";
  reactionId: string;
  equation: string;
  element?: string | undefined;
  species?: string | undefined;
  reactantTotal: number;
  productTotal: number;
  imbalance: number;
}

export interface CanteraBalanceLintOptions {
  /** Numerical tolerance for element and charge imbalances (default: 1e-6). */
  tolerance?: number | undefined;
  /** Emit M9203 diagnostics for reactions referencing undeclared species (default: true). */
  checkUndeclaredSpecies?: boolean | undefined;
}

function resolveSpeciesCharge(sp: CanteraSpecies): number {
  if (sp.charge !== undefined) return sp.charge;
  if (sp.composition["E"] !== undefined && sp.composition["E"] !== 0) {
    return -sp.composition["E"];
  }

  const name = sp.name;
  if (name === "E" || name === "e-" || name === "e") return -1;
  let plusCount = 0;
  let minusCount = 0;
  for (let i = name.length - 1; i >= 0; i--) {
    const ch = name[i];
    if (ch === "+") plusCount++;
    else if (ch === "-") minusCount++;
    else break;
  }
  if (plusCount > 0 && minusCount === 0) return plusCount;
  if (minusCount > 0 && plusCount === 0) return -minusCount;
  return 0;
}

/**
 * Verifies elemental atom and net electrical charge conservation across all reactions
 * in a Cantera mechanism, returning structured M9201/M9202 (and optional M9203) diagnostics.
 */
export function lintCanteraMechanismBalance(
  docOrMech: CanteraDocument | CanteraMechanism,
  options?: CanteraBalanceLintOptions,
): CanteraBalanceDiagnostic[] {
  const mech = "mechanism" in docOrMech ? docOrMech.mechanism : docOrMech;
  const tol = options?.tolerance ?? 1e-6;
  const checkUndeclared = options?.checkUndeclaredSpecies ?? true;
  const diagnostics: CanteraBalanceDiagnostic[] = [];

  for (const rxn of mech.reactions) {
    let allSpeciesDeclared = true;
    for (const ref of [...rxn.reactants, ...rxn.products]) {
      if (!mech.species.has(ref.species)) {
        allSpeciesDeclared = false;
        if (checkUndeclared) {
          diagnostics.push({
            code: CanteraErrorCode.UNDECLARED_PHASE_SPECIES.code,
            rule: CanteraErrorCode.UNDECLARED_PHASE_SPECIES.rule,
            severity: CanteraErrorCode.UNDECLARED_PHASE_SPECIES.severity,
            message: CanteraErrorCode.UNDECLARED_PHASE_SPECIES.message(rxn.equation, ref.species),
            range: rxn.range,
            kind: "undeclared-species",
            reactionId: rxn.id,
            equation: rxn.equation,
            species: ref.species,
            reactantTotal: 0,
            productTotal: 0,
            imbalance: ref.stoichiometry,
          });
        }
      }
    }

    if (!allSpeciesDeclared || (rxn.reactants.length === 0 && rxn.products.length === 0)) {
      continue;
    }

    const reactantElements: Record<string, number> = {};
    const productElements: Record<string, number> = {};
    const allElements = new Set<string>();
    let reactantCharge = 0.0;
    let productCharge = 0.0;

    for (const ref of rxn.reactants) {
      const sp = mech.species.get(ref.species)!;
      reactantCharge += ref.stoichiometry * resolveSpeciesCharge(sp);
      for (const [el, count] of Object.entries(sp.composition)) {
        if (el === "E") continue;
        allElements.add(el);
        reactantElements[el] = (reactantElements[el] ?? 0) + ref.stoichiometry * count;
      }
    }

    for (const ref of rxn.products) {
      const sp = mech.species.get(ref.species)!;
      productCharge += ref.stoichiometry * resolveSpeciesCharge(sp);
      for (const [el, count] of Object.entries(sp.composition)) {
        if (el === "E") continue;
        allElements.add(el);
        productElements[el] = (productElements[el] ?? 0) + ref.stoichiometry * count;
      }
    }

    for (const el of Array.from(allElements).sort()) {
      const rCount = reactantElements[el] ?? 0;
      const pCount = productElements[el] ?? 0;
      const imbalance = Math.abs(rCount - pCount);
      if (imbalance > tol) {
        diagnostics.push({
          code: CanteraErrorCode.ELEMENT_BALANCE_VIOLATION.code,
          rule: CanteraErrorCode.ELEMENT_BALANCE_VIOLATION.rule,
          severity: CanteraErrorCode.ELEMENT_BALANCE_VIOLATION.severity,
          message: CanteraErrorCode.ELEMENT_BALANCE_VIOLATION.message(rxn.equation, el, rCount, pCount),
          range: rxn.range,
          kind: "element",
          reactionId: rxn.id,
          equation: rxn.equation,
          element: el,
          reactantTotal: rCount,
          productTotal: pCount,
          imbalance,
        });
      }
    }

    const chargeImbalance = Math.abs(reactantCharge - productCharge);
    if (chargeImbalance > tol) {
      diagnostics.push({
        code: CanteraErrorCode.CHARGE_BALANCE_VIOLATION.code,
        rule: CanteraErrorCode.CHARGE_BALANCE_VIOLATION.rule,
        severity: CanteraErrorCode.CHARGE_BALANCE_VIOLATION.severity,
        message: CanteraErrorCode.CHARGE_BALANCE_VIOLATION.message(rxn.equation, reactantCharge, productCharge),
        range: rxn.range,
        kind: "charge",
        reactionId: rxn.id,
        equation: rxn.equation,
        reactantTotal: reactantCharge,
        productTotal: productCharge,
        imbalance: chargeImbalance,
      });
    }
  }

  return diagnostics;
}
