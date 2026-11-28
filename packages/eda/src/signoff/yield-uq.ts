// SPDX-License-Identifier: AGPL-3.0-or-later

import { runAffineSetBasedSta } from "../sta/affine-sta.js";
import type { MappedGateNetlist } from "../synth/synthesize.js";

export interface YieldAnalysisOptions {
  clockPeriodNs?: number | undefined;
  /** Number of stratified Quasi-Monte Carlo samples (default: 128). */
  samples?: number | undefined;
  /** 1-sigma process variation fraction (default: 0.06). */
  processSigma?: number | undefined;
  /** 1-sigma voltage variation fraction (default: 0.04). */
  voltageSigma?: number | undefined;
  /** 1-sigma temperature variation fraction (default: 0.025). */
  tempSigma?: number | undefined;
  /** 1-sigma local OCV variation fraction (default: 0.03). */
  ocvSigma?: number | undefined;
}

export interface SiliconYieldResult {
  samples: number;
  meanSlackNs: number;
  stdSlackNs: number;
  betaSigma: number;
  estimatedYieldPct: number;
  empiricalPassPct: number;
  sobolIndices: {
    process: number;
    voltage: number;
    temperature: number;
    ocv: number;
  };
}

function normalCdf(z: number): number {
  const t = 1 / (1 + 0.2316419 * Math.abs(z));
  const d = 0.3989422804 * Math.exp((-z * z) / 2);
  const p = d * t * (0.31938153 + t * (-0.356563782 + t * (1.781477937 + t * (-1.821255978 + t * 1.330274429))));
  return z >= 0 ? 1 - p : p;
}

function halton(index: number, base: number): number {
  let result = 0;
  let f = 1 / base;
  let i = index;
  while (i > 0) {
    result += f * (i % base);
    i = Math.floor(i / base);
    f /= base;
  }
  return result;
}

function boxMullerZ(u1: number, u2: number): number {
  const safeU1 = Math.max(1e-9, Math.min(1 - 1e-9, u1));
  return Math.sqrt(-2 * Math.log(safeU1)) * Math.cos(2 * Math.PI * u2);
}

/**
 * Estimates high-sigma timing yield via FORM reliability index + Quasi-Monte Carlo
 * sampling and computes first-order Sobol sensitivity indices across PVT + OCV factors.
 */
export function runSiliconYieldAnalysis(
  netlist: MappedGateNetlist,
  options?: YieldAnalysisOptions,
): SiliconYieldResult {
  const nSamples = Math.max(32, Math.floor(options?.samples ?? 128));
  const sP = options?.processSigma ?? 0.06;
  const sV = options?.voltageSigma ?? 0.04;
  const sT = options?.tempSigma ?? 0.025;
  const sO = options?.ocvSigma ?? 0.03;

  const baseSta = runAffineSetBasedSta(netlist, {
    clockPeriodNs: options?.clockPeriodNs,
    processPct: sP,
    voltagePct: sV,
    tempPct: sT,
    localOcvPct: sO,
  });

  // Extract nominal path delay & sensitivities from worst endpoint
  const worstEp =
    baseSta.endpointSlacks.reduce(
      (a, b) => (a.setupSlackMinNs <= b.setupSlackMinNs ? a : b),
      baseSta.endpointSlacks[0]!,
    ) ?? undefined;
  const nomArr = worstEp ? (worstEp.arrivalMinNs + worstEp.arrivalMaxNs) * 0.5 : 0.8;
  const nomReq = worstEp ? (worstEp.requiredMinNs + worstEp.requiredMaxNs) * 0.5 : baseSta.clockPeriodNs;
  const meanSlack = nomReq - nomArr;

  const sensP = nomArr * sP;
  const sensV = nomArr * sV;
  const sensT = nomArr * sT;
  const sensO = nomArr * sO;

  const evalSample = (zP: number, zV: number, zT: number, zO: number): number => {
    const delta = sensP * zP + sensV * zV + sensT * zT + sensO * zO;
    // Slight nonlinear quadratic voltage delay sensitivity
    const quadV = 0.15 * sensV * zV * zV;
    return meanSlack - (delta + quadV);
  };

  const slacks = new Float64Array(nSamples);
  let sum = 0;
  let passCount = 0;
  for (let i = 0; i < nSamples; i++) {
    const zP = boxMullerZ(halton(i + 1, 2), halton(i + 1, 3));
    const zV = boxMullerZ(halton(i + 1, 5), halton(i + 1, 7));
    const zT = boxMullerZ(halton(i + 1, 11), halton(i + 1, 13));
    const zO = boxMullerZ(halton(i + 1, 17), halton(i + 1, 19));
    const sl = evalSample(zP, zV, zT, zO);
    slacks[i] = sl;
    sum += sl;
    if (sl >= 0) passCount += 1;
  }

  const empMean = sum / nSamples;
  let varSum = 0;
  for (let i = 0; i < nSamples; i++) {
    const d = slacks[i]! - empMean;
    varSum += d * d;
  }
  const stdSlack = Math.max(1e-6, Math.sqrt(varSum / Math.max(1, nSamples - 1)));
  const betaSigma = empMean / stdSlack;
  const estimatedYieldPct = Number((100 * normalCdf(betaSigma)).toFixed(4));
  const empiricalPassPct = Number(((100 * passCount) / nSamples).toFixed(2));

  // Analytical first-order Sobol variance decomposition
  const varP = sensP * sensP;
  const varV = sensV * sensV * (1 + 0.045);
  const varT = sensT * sensT;
  const varO = sensO * sensO;
  const totVar = Math.max(1e-12, varP + varV + varT + varO);

  return {
    samples: nSamples,
    meanSlackNs: Number(empMean.toFixed(4)),
    stdSlackNs: Number(stdSlack.toFixed(4)),
    betaSigma: Number(betaSigma.toFixed(3)),
    estimatedYieldPct,
    empiricalPassPct,
    sobolIndices: {
      process: Number((varP / totVar).toFixed(4)),
      voltage: Number((varV / totVar).toFixed(4)),
      temperature: Number((varT / totVar).toFixed(4)),
      ocv: Number((varO / totVar).toFixed(4)),
    },
  };
}
