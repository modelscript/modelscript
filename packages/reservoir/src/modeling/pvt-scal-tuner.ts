// SPDX-License-Identifier: AGPL-3.0-or-later

import type { EosTuneResult, PvtComponentInput, PvtLabSample, ScalCurveFit, ScalMeasurementPoint } from "../types.js";

/** Universal gas constant in bar * cm^3 / (mol * K). */
const R_BAR_CM3 = 83.14462618;
const OMEGA_A = 0.4572355289;
const OMEGA_B = 0.0777960739;
const STD_PRESSURE_BAR = 1.01325;
const STD_TEMP_K = 288.7056; // 60 F

function clamp(v: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, v));
}

function solvePrCubicRoots(A: number, B: number): number[] {
  // Z^3 - (1 - B) Z^2 + (A - 3 B^2 - 2 B) Z - (A B - B^2 - B^3) = 0
  const c2 = -(1.0 - B);
  const c1 = A - 3.0 * B * B - 2.0 * B;
  const c0 = -(A * B - B * B - B * B * B);

  const p = c1 - (c2 * c2) / 3.0;
  const q = (2.0 * c2 * c2 * c2) / 27.0 - (c1 * c2) / 3.0 + c0;
  const disc = (q * q) / 4.0 + (p * p * p) / 27.0;

  const shift = -c2 / 3.0;
  const roots: number[] = [];

  if (disc > 1e-12) {
    const sqrtDisc = Math.sqrt(disc);
    const u = Math.cbrt(-q / 2.0 + sqrtDisc);
    const v = Math.cbrt(-q / 2.0 - sqrtDisc);
    roots.push(u + v + shift);
  } else {
    const r = Math.sqrt(Math.max(1e-18, (-p * p * p) / 27.0));
    const cosArg = clamp(-q / (2.0 * Math.max(1e-18, r)), -1.0, 1.0);
    const phi = Math.acos(cosArg);
    const mag = 2.0 * Math.sqrt(Math.max(0.0, -p / 3.0));
    for (let k = 0; k < 3; k++) {
      roots.push(mag * Math.cos((phi - 2.0 * Math.PI * k) / 3.0) + shift);
    }
  }

  return roots.filter((z) => Number.isFinite(z) && z > B + 1e-6);
}

function selectGibbsOptimalRoot(roots: number[], A: number, B: number): number {
  if (roots.length === 0) return Math.max(B + 1e-3, 0.25);
  if (roots.length === 1) return roots[0]!;

  const sqrt2 = Math.SQRT2;
  let bestZ = roots[0]!;
  let bestG = Number.POSITIVE_INFINITY;

  for (const z of roots) {
    const num = z + (1.0 + sqrt2) * B;
    const den = z + (1.0 - sqrt2) * B;
    if (z <= B || den <= 0 || num <= 0) continue;
    const g = z - 1.0 - Math.log(z - B) - (A / (2.0 * sqrt2 * Math.max(1e-12, B))) * Math.log(num / den);
    if (g < bestG) {
      bestG = g;
      bestZ = z;
    }
  }

  return bestZ;
}

interface EosStateMetrics {
  zFactor: number;
  molarVolumeCm3: number;
  bo: number;
}

function evaluatePrMixtureAtState(
  components: PvtComponentInput[],
  kij: number[][],
  pressureBar: number,
  temperatureK: number,
  preferLiquid: boolean,
): EosStateMetrics {
  const n = components.length;
  const p = Math.max(0.1, pressureBar);
  const t = Math.max(100.0, temperatureK);

  const aPure = new Array<number>(n);
  const bPure = new Array<number>(n);

  for (let i = 0; i < n; i++) {
    const comp = components[i]!;
    const tc = Math.max(50.0, comp.tcK);
    const pc = Math.max(1.0, comp.pcBar);
    const w = comp.acentric;
    const kappa =
      w <= 0.491
        ? 0.37464 + 1.54226 * w - 0.26992 * w * w
        : 0.379642 + 1.48503 * w - 0.164423 * w * w + 0.016666 * w * w * w;
    const tr = t / tc;
    const alphaRoot = 1.0 + kappa * (1.0 - Math.sqrt(Math.max(1e-6, tr)));
    const alpha = alphaRoot * alphaRoot;

    aPure[i] = (OMEGA_A * R_BAR_CM3 * R_BAR_CM3 * tc * tc * alpha) / pc;
    bPure[i] = (OMEGA_B * R_BAR_CM3 * tc) / pc;
  }

  let aMix = 0.0;
  let bMix = 0.0;
  let cShiftMix = 0.0;

  for (let i = 0; i < n; i++) {
    const zi = components[i]!.moleFraction;
    const bi = bPure[i]!;
    const si = components[i]!.volumeShift ?? 0.0;
    bMix += zi * bi;
    cShiftMix += zi * si * bi;

    for (let j = 0; j < n; j++) {
      const zj = components[j]!.moleFraction;
      const kijVal = kij[i]?.[j] ?? 0.0;
      aMix += zi * zj * Math.sqrt(Math.max(0, aPure[i]! * aPure[j]!)) * (1.0 - kijVal);
    }
  }

  const rt = R_BAR_CM3 * t;
  const A = (aMix * p) / (rt * rt);
  const B = (bMix * p) / rt;

  const roots = solvePrCubicRoots(A, B);
  const zRaw = preferLiquid && roots.length > 1 ? Math.min(...roots) : selectGibbsOptimalRoot(roots, A, B);

  const rawVol = (zRaw * rt) / p;
  const minVol = Math.max(0.25 * bMix, 5.0);
  const molarVolumeCm3 = Math.max(minVol, rawVol - cShiftMix);
  const zFactor = Math.max(0.02, (p * molarVolumeCm3) / rt);

  // Estimate stock-tank oil molar volume from condensable (Tc > 250 K) liquid fraction
  const heavyIndices: number[] = [];
  let heavyFrac = 0.0;
  for (let i = 0; i < n; i++) {
    const c = components[i]!;
    if (c.tcK > 250.0 || c.mw >= 40.0) {
      heavyIndices.push(i);
      heavyFrac += c.moleFraction;
    }
  }

  let vStockTankPerResMole = 0.0;
  if (heavyIndices.length > 0 && heavyFrac > 0.05) {
    let bHeavy = 0.0;
    let cHeavy = 0.0;
    let aHeavy = 0.0;
    for (const i of heavyIndices) {
      const wi = components[i]!.moleFraction / heavyFrac;
      const comp = components[i]!;
      const tc = Math.max(50.0, comp.tcK);
      const pc = Math.max(1.0, comp.pcBar);
      const w = comp.acentric;
      const kappa =
        w <= 0.491
          ? 0.37464 + 1.54226 * w - 0.26992 * w * w
          : 0.379642 + 1.48503 * w - 0.164423 * w * w + 0.016666 * w * w * w;
      const alphaRoot = 1.0 + kappa * (1.0 - Math.sqrt(STD_TEMP_K / tc));
      const aiSc = (OMEGA_A * R_BAR_CM3 * R_BAR_CM3 * tc * tc * alphaRoot * alphaRoot) / pc;
      const biSc = (OMEGA_B * R_BAR_CM3 * tc) / pc;
      bHeavy += wi * biSc;
      cHeavy += wi * (comp.volumeShift ?? 0.0) * biSc;

      for (const j of heavyIndices) {
        const wj = components[j]!.moleFraction / heavyFrac;
        const compJ = components[j]!;
        const tcJ = Math.max(50.0, compJ.tcK);
        const pcJ = Math.max(1.0, compJ.pcBar);
        const wJac = compJ.acentric;
        const kJ =
          wJac <= 0.491
            ? 0.37464 + 1.54226 * wJac - 0.26992 * wJac * wJac
            : 0.379642 + 1.48503 * wJac - 0.164423 * wJac * wJac + 0.016666 * wJac * wJac * wJac;
        const aJR = 1.0 + kJ * (1.0 - Math.sqrt(STD_TEMP_K / tcJ));
        const ajSc = (OMEGA_A * R_BAR_CM3 * R_BAR_CM3 * tcJ * tcJ * aJR * aJR) / pcJ;
        const kijVal = kij[i]?.[j] ?? 0.0;
        aHeavy += wi * wj * Math.sqrt(Math.max(0, aiSc * ajSc)) * (1.0 - kijVal);
      }
    }
    const rtSc = R_BAR_CM3 * STD_TEMP_K;
    const ASc = (aHeavy * STD_PRESSURE_BAR) / (rtSc * rtSc);
    const BSc = (bHeavy * STD_PRESSURE_BAR) / rtSc;
    const scRoots = solvePrCubicRoots(ASc, BSc);
    const zSc = scRoots.length > 0 ? Math.min(...scRoots) : Math.max(BSc + 1e-4, 0.02);
    const vScHeavy = Math.max(0.25 * bHeavy, (zSc * rtSc) / STD_PRESSURE_BAR - cHeavy);
    vStockTankPerResMole = heavyFrac * vScHeavy;
  } else {
    vStockTankPerResMole = Math.max(10.0, bMix * 1.15);
  }

  const bo = Math.max(0.5, molarVolumeCm3 / Math.max(1e-6, vStockTankPerResMole));
  return { zFactor, molarVolumeCm3, bo };
}

function isLightGasComponent(c: PvtComponentInput): boolean {
  const upper = c.name.trim().toUpperCase();
  return (
    upper === "C1" ||
    upper === "CH4" ||
    upper === "CO2" ||
    upper === "N2" ||
    upper === "H2S" ||
    upper === "C2" ||
    c.mw <= 45.0
  );
}

function computeEosPredictionsAndRmse(
  components: PvtComponentInput[],
  kij: number[][],
  samples: PvtLabSample[],
): {
  rmse: number;
  predictedSamples: EosTuneResult["predictedSamples"];
} {
  const predictedSamples: EosTuneResult["predictedSamples"] = [];
  const rawPreds: Array<{ z: number; bo: number; v: number }> = [];

  for (const s of samples) {
    const preferLiquid = s.measuredBo !== undefined || s.experiment === "DLE";
    const metrics = evaluatePrMixtureAtState(components, kij, s.pressureBar, s.temperatureK, preferLiquid);
    rawPreds.push({ z: metrics.zFactor, bo: metrics.bo, v: metrics.molarVolumeCm3 });
    predictedSamples.push({
      pressureBar: s.pressureBar,
      predictedZ: metrics.zFactor,
      predictedBo: metrics.bo,
      measuredBo: s.measuredBo,
    });
  }

  const refVol = rawPreds[0]?.v ?? 1.0;
  let sumSq = 0.0;
  let errCount = 0;

  for (let i = 0; i < samples.length; i++) {
    const s = samples[i]!;
    const p = rawPreds[i]!;
    if (s.measuredBo !== undefined) {
      const diff = p.bo - s.measuredBo;
      sumSq += diff * diff;
      errCount++;
    }
    if (s.measuredZFactor !== undefined) {
      const diff = p.z - s.measuredZFactor;
      sumSq += diff * diff;
      errCount++;
    }
    if (s.measuredRelativeVolume !== undefined && s.measuredBo === undefined && s.measuredZFactor === undefined) {
      const relV = p.v / Math.max(1e-9, refVol);
      const diff = relV - s.measuredRelativeVolume;
      sumSq += diff * diff;
      errCount++;
    }
  }

  const rmse = errCount > 0 ? Math.sqrt(sumSq / errCount) : 0.0;
  return { rmse, predictedSamples };
}

/**
 * Tunes a Peng-Robinson (PR) Equation of State by regressing Peneloux volume-shift
 * parameters and binary interaction coefficients ($k_{ij}$) against laboratory PVT samples.
 */
export function tunePengRobinsonEos(components: PvtComponentInput[], labSamples: PvtLabSample[]): EosTuneResult {
  const sumZ = components.reduce((acc, c) => acc + Math.max(0, c.moleFraction), 0) || 1.0;
  const workingComps: PvtComponentInput[] = components.map((c) => ({
    ...c,
    moleFraction: Math.max(0, c.moleFraction) / sumZ,
    volumeShift: c.volumeShift ?? 0.0,
  }));

  const n = workingComps.length;
  const kij: number[][] = Array.from({ length: n }, () => new Array<number>(n).fill(0.0));

  // Identify tunable binary pairs (light gas vs heavy components, or all off-diagonals if small)
  const kijPairs: Array<[number, number]> = [];
  for (let i = 0; i < n; i++) {
    for (let j = i + 1; j < n; j++) {
      const ci = workingComps[i]!;
      const cj = workingComps[j]!;
      if (isLightGasComponent(ci) !== isLightGasComponent(cj) || n <= 6) {
        kijPairs.push([i, j]);
      }
    }
  }

  const initialEval = computeEosPredictionsAndRmse(workingComps, kij, labSamples);
  const initialRmse = initialEval.rmse;

  let currentRmse = initialRmse;
  const maxIterations = 35;
  let completedIterations = 0;

  if (labSamples.length > 0 && currentRmse > 1e-10) {
    let stepScale = 0.08;
    for (let iter = 0; iter < maxIterations; iter++) {
      completedIterations = iter + 1;
      const prevRmse = currentRmse;
      let improved = false;

      // 1. Regress Peneloux volume-shift parameters s_i in [-0.5, 0.5]
      for (let i = 0; i < n; i++) {
        const comp = workingComps[i]!;
        const s0 = comp.volumeShift ?? 0.0;
        const eps = 1e-4;

        comp.volumeShift = clamp(s0 + eps, -0.5, 0.5);
        const rPlus = computeEosPredictionsAndRmse(workingComps, kij, labSamples).rmse;
        comp.volumeShift = clamp(s0 - eps, -0.5, 0.5);
        const rMinus = computeEosPredictionsAndRmse(workingComps, kij, labSamples).rmse;
        comp.volumeShift = s0;

        const grad = (rPlus - rMinus) / (2.0 * eps);
        if (Math.abs(grad) > 1e-12) {
          for (const alpha of [stepScale, stepScale * 0.5, stepScale * 0.25, stepScale * 0.1]) {
            const delta = clamp(-alpha * Math.sign(grad) * Math.min(2.0, Math.abs(grad) + 0.1), -0.15, 0.15);
            const sCand = clamp(s0 + delta, -0.5, 0.5);
            comp.volumeShift = sCand;
            const candRmse = computeEosPredictionsAndRmse(workingComps, kij, labSamples).rmse;
            if (candRmse < currentRmse - 1e-10) {
              currentRmse = candRmse;
              improved = true;
              break;
            }
            comp.volumeShift = s0;
          }
        }
      }

      // 2. Regress symmetric binary interaction matrix k_ij in [-0.15, 0.35]
      for (const [i, j] of kijPairs) {
        const k0 = kij[i]![j]!;
        const eps = 1e-4;

        kij[i]![j] = clamp(k0 + eps, -0.15, 0.35);
        kij[j]![i] = kij[i]![j]!;
        const rPlus = computeEosPredictionsAndRmse(workingComps, kij, labSamples).rmse;

        kij[i]![j] = clamp(k0 - eps, -0.15, 0.35);
        kij[j]![i] = kij[i]![j]!;
        const rMinus = computeEosPredictionsAndRmse(workingComps, kij, labSamples).rmse;

        kij[i]![j] = k0;
        kij[j]![i] = k0;

        const grad = (rPlus - rMinus) / (2.0 * eps);
        if (Math.abs(grad) > 1e-12) {
          for (const alpha of [stepScale * 0.5, stepScale * 0.2, stepScale * 0.05]) {
            const delta = clamp(-alpha * Math.sign(grad) * Math.min(1.5, Math.abs(grad) + 0.05), -0.08, 0.08);
            const kCand = clamp(k0 + delta, -0.15, 0.35);
            kij[i]![j] = kCand;
            kij[j]![i] = kCand;
            const candRmse = computeEosPredictionsAndRmse(workingComps, kij, labSamples).rmse;
            if (candRmse < currentRmse - 1e-10) {
              currentRmse = candRmse;
              improved = true;
              break;
            }
            kij[i]![j] = k0;
            kij[j]![i] = k0;
          }
        }
      }

      if (!improved) {
        stepScale *= 0.5;
        if (stepScale < 1e-4) break;
      } else if (prevRmse - currentRmse < 1e-8) {
        break;
      }
    }
  }

  const finalEval = computeEosPredictionsAndRmse(workingComps, kij, labSamples);

  const cnames = workingComps.map((c) => `'${c.name}'`).join(" ");
  const ziLine = workingComps.map((c) => c.moleFraction.toFixed(5)).join(" ");
  const mwLine = workingComps.map((c) => c.mw.toFixed(2)).join(" ");
  const pcritKpaLine = workingComps.map((c) => (c.pcBar * 100.0).toFixed(2)).join(" ");
  const tcritLine = workingComps.map((c) => c.tcK.toFixed(2)).join(" ");
  const acLine = workingComps.map((c) => c.acentric.toFixed(4)).join(" ");

  const eclipseCompositionalSnippet = [
    "COMPS",
    `  ${n} /`,
    "EOS",
    "  PR /",
    "CNAMES",
    `  ${cnames} /`,
    "ZI",
    `  ${ziLine} /`,
  ].join("\n");

  const cmgGemSnippet = [
    "*MODEL *PR",
    `*COMPNAME ${cnames}`,
    `*ZGLOBAL ${ziLine}`,
    `*MW ${mwLine}`,
    `*PCRIT ${pcritKpaLine}`,
    `*TCRIT ${tcritLine}`,
    `*AC ${acLine}`,
  ].join("\n");

  return {
    eos: "PR",
    iterations: completedIterations,
    initialRmse,
    finalRmse: finalEval.rmse,
    tunedComponents: workingComps,
    binaryInteractionMatrix: kij,
    predictedSamples: finalEval.predictedSamples,
    eclipseCompositionalSnippet,
    cmgGemSnippet,
  };
}

/**
 * Fits Corey or LET relative permeability and matrix/fracture capillary pressure curves
 * against laboratory SCAL measurements, guaranteeing strict saturation monotonicity.
 */
export function fitScalCurves(
  points: ScalMeasurementPoint[],
  options: {
    domain: "matrix" | "fracture";
    system: "oil-water" | "gas-oil";
    model: "corey" | "let";
    tablePoints?: number | undefined;
  },
): ScalCurveFit {
  const sorted = [...points].sort((a, b) => a.saturation - b.saturation);
  const tablePoints = Math.max(5, Math.floor(options.tablePoints ?? 15));

  // Estimate endpoints from data
  let swir = options.domain === "fracture" ? 0.02 : 0.15;
  let sor = options.domain === "fracture" ? 0.02 : 0.15;

  if (sorted.length > 0) {
    const firstS = clamp(sorted[0]!.saturation, 0.0, 0.45);
    const lastS = clamp(sorted[sorted.length - 1]!.saturation, 0.55, 1.0);
    swir = firstS;
    sor = Math.max(0.0, 1.0 - lastS);
  }
  const denom = Math.max(0.05, 1.0 - swir - sor);

  const normS = (s: number): number => clamp((s - swir) / denom, 0.0, 1.0);

  const maxKrwObs = sorted.reduce((m, p) => Math.max(m, p.krWaterOrGas), 0.1);
  const maxKroObs = sorted.reduce((m, p) => Math.max(m, p.krOil), 0.1);

  let krwEnd = clamp(maxKrwObs, 0.05, 1.0);
  let kroEnd = clamp(maxKroObs, 0.05, 1.0);
  let nw = options.domain === "fracture" ? 1.15 : 2.5;
  let no = options.domain === "fracture" ? 1.15 : 2.5;
  let ew = 1.0;
  let tw = 1.5;
  let eo = 1.0;
  let to = 1.5;

  const evalPhaseKr = (
    se: number,
    pNw: number,
    pNo: number,
    pKrwEnd: number,
    pKroEnd: number,
    pEw: number,
    pTw: number,
    pEo: number,
    pTo: number,
  ): { krPhase: number; krOil: number } => {
    if (options.model === "corey") {
      return {
        krPhase: pKrwEnd * Math.pow(se, pNw),
        krOil: pKroEnd * Math.pow(1.0 - se, pNo),
      };
    }
    const seL = Math.pow(se, pNw);
    const omseT = Math.pow(1.0 - se, pTw);
    const krPhase = seL + pEw * omseT > 0 ? pKrwEnd * (seL / (seL + pEw * omseT)) : 0.0;

    const omseL = Math.pow(1.0 - se, pNo);
    const seT = Math.pow(se, pTo);
    const krOil = omseL + pEo * seT > 0 ? pKroEnd * (omseL / (omseL + pEo * seT)) : 0.0;
    return { krPhase, krOil };
  };

  const computeScalRmse = (
    pNw: number,
    pNo: number,
    pKrwEnd: number,
    pKroEnd: number,
    pEw: number,
    pTw: number,
    pEo: number,
    pTo: number,
  ): number => {
    if (sorted.length === 0) return 0.0;
    let sq = 0.0;
    for (const pt of sorted) {
      const se = normS(pt.saturation);
      const pred = evalPhaseKr(se, pNw, pNo, pKrwEnd, pKroEnd, pEw, pTw, pEo, pTo);
      const dw = pred.krPhase - pt.krWaterOrGas;
      const doil = pred.krOil - pt.krOil;
      sq += dw * dw + doil * doil;
    }
    return Math.sqrt(sq / (2 * sorted.length));
  };

  let bestRmse = computeScalRmse(nw, no, krwEnd, kroEnd, ew, tw, eo, to);

  // Coarse grid search for exponents
  const expCandidates = [0.8, 1.0, 1.25, 1.5, 2.0, 2.5, 3.0, 3.5, 4.5];
  for (const candW of expCandidates) {
    for (const candO of expCandidates) {
      const r = computeScalRmse(candW, candO, krwEnd, kroEnd, ew, tw, eo, to);
      if (r < bestRmse) {
        bestRmse = r;
        nw = candW;
        no = candO;
      }
    }
  }

  // Coordinate-descent refinement
  for (let pass = 0; pass < 4; pass++) {
    const stepExp = 0.4 * Math.pow(0.45, pass);
    const stepEnd = 0.08 * Math.pow(0.5, pass);

    for (const dir of [-1, 1]) {
      const cNw = clamp(nw + dir * stepExp, 0.5, 6.0);
      const rW = computeScalRmse(cNw, no, krwEnd, kroEnd, ew, tw, eo, to);
      if (rW < bestRmse) {
        bestRmse = rW;
        nw = cNw;
      }

      const cNo = clamp(no + dir * stepExp, 0.5, 6.0);
      const rO = computeScalRmse(nw, cNo, krwEnd, kroEnd, ew, tw, eo, to);
      if (rO < bestRmse) {
        bestRmse = rO;
        no = cNo;
      }

      const cKrw = clamp(krwEnd + dir * stepEnd, 0.05, 1.0);
      const rKw = computeScalRmse(nw, no, cKrw, kroEnd, ew, tw, eo, to);
      if (rKw < bestRmse) {
        bestRmse = rKw;
        krwEnd = cKrw;
      }

      const cKro = clamp(kroEnd + dir * stepEnd, 0.05, 1.0);
      const rKo = computeScalRmse(nw, no, krwEnd, cKro, ew, tw, eo, to);
      if (rKo < bestRmse) {
        bestRmse = rKo;
        kroEnd = cKro;
      }

      if (options.model === "let") {
        for (const delta of [-stepExp, stepExp]) {
          const cEw = clamp(ew + delta, 0.1, 8.0);
          const rEw = computeScalRmse(nw, no, krwEnd, kroEnd, cEw, tw, eo, to);
          if (rEw < bestRmse) {
            bestRmse = rEw;
            ew = cEw;
          }
          const cTw = clamp(tw + delta, 0.5, 6.0);
          const rTw = computeScalRmse(nw, no, krwEnd, kroEnd, ew, cTw, eo, to);
          if (rTw < bestRmse) {
            bestRmse = rTw;
            tw = cTw;
          }
          const cEo = clamp(eo + delta, 0.1, 8.0);
          const rEo = computeScalRmse(nw, no, krwEnd, kroEnd, ew, tw, cEo, to);
          if (rEo < bestRmse) {
            bestRmse = rEo;
            eo = cEo;
          }
          const cTo = clamp(to + delta, 0.5, 6.0);
          const rTo = computeScalRmse(nw, no, krwEnd, kroEnd, ew, tw, eo, cTo);
          if (rTo < bestRmse) {
            bestRmse = rTo;
            to = cTo;
          }
        }
      }
    }
  }

  // Capillary pressure model: near-zero for fractures, Leverett entry pressure for matrix
  const observedPc = sorted
    .map((p) => p.pcBar)
    .filter((v): v is number => v !== undefined && Number.isFinite(v) && v >= 0);

  let pcEntryBar: number;
  if (observedPc.length > 0) {
    const maxObsPc = Math.max(...observedPc);
    pcEntryBar = options.domain === "fracture" ? Math.min(0.08, maxObsPc) : Math.max(0.25, maxObsPc);
  } else {
    pcEntryBar = options.domain === "fracture" ? 0.02 : 1.5;
  }

  // Generate monotonic saturation table
  const table: ScalCurveFit["table"] = [];
  for (let i = 0; i < tablePoints; i++) {
    const se = tablePoints > 1 ? i / (tablePoints - 1) : 0.0;
    const sat = swir + se * denom;
    const { krPhase, krOil } = evalPhaseKr(se, nw, no, krwEnd, kroEnd, ew, tw, eo, to);
    const pc = options.system === "oil-water" ? pcEntryBar * Math.pow(1.0 - se, 1.5) : pcEntryBar * Math.pow(se, 1.5);
    table.push({
      saturation: sat,
      krPhase: clamp(krPhase, 0.0, 1.0),
      krOil: clamp(krOil, 0.0, 1.0),
      pc: Math.max(0.0, pc),
    });
  }

  let monotonic = table.length >= 2;
  for (let i = 1; i < table.length; i++) {
    const prev = table[i - 1]!;
    const curr = table[i]!;
    if (curr.saturation <= prev.saturation || curr.krPhase < prev.krPhase - 1e-12 || curr.krOil > prev.krOil + 1e-12) {
      monotonic = false;
      break;
    }
  }

  const keyword = options.system === "oil-water" ? "SWOF" : "SGOF";
  const rows = table.map(
    (r) => `  ${r.saturation.toFixed(4)}  ${r.krPhase.toFixed(5)}  ${r.krOil.toFixed(5)}  ${r.pc.toFixed(4)}`,
  );
  const eclipseSwofSnippet = [keyword, ...rows, "/"].join("\n");

  return {
    domain: options.domain,
    system: options.system,
    model: options.model,
    swir,
    sor,
    nw,
    no,
    krwEnd,
    kroEnd,
    pcEntryBar,
    rmse: bestRmse,
    monotonic,
    table,
    eclipseSwofSnippet,
  };
}
