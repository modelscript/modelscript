// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/simulate — Quantitative Systems Pharmacology (QSP) & Systems Biology Estimators.
 *
 * Implements:
 *   1. PEtab Multi-Condition Likelihood & Residual Evaluator (normal, logNormal, log10Normal)
 *   2. Practical Identifiability Analysis (Sensitivity Jacobian, FIM, SVD, Standard Errors, Collinearity)
 *   3. Nonlinear Mixed-Effects (NLME) Population PK/PD Fitting (Two-Stage / FOCE-EM)
 *   4. Dynamic Flux Balance Analysis (dFBA) for Fed-Batch Bioreactors
 */

import { matInv, solveDenseLinear, svdJacobi } from "@modelscript/runtime";
import { solveFluxBalanceAnalysis } from "./systems-biology.js";

const LN10 = Math.LN10;
const LN_2PI = Math.log(2 * Math.PI);

// ─────────────────────────────────────────────────────────────────────────────
// 1. PEtab Likelihood Evaluation
// ─────────────────────────────────────────────────────────────────────────────

export type PetabNoiseDistribution = "normal" | "logNormal" | "log10Normal";

export interface PetabMeasurementRow {
  readonly observableId: string;
  readonly conditionId: string;
  readonly time: number;
  readonly measurement: number;
  readonly noiseParameters?: number | readonly number[] | undefined;
  readonly noiseDistribution?: PetabNoiseDistribution | undefined;
}

export interface PetabObservableSpec {
  readonly noiseDistribution?: PetabNoiseDistribution | undefined;
  readonly noiseParameters?: number | readonly number[] | undefined;
}

export interface PetabSpec {
  readonly theta: Readonly<Record<string, number>>;
  readonly conditions: Readonly<Record<string, Readonly<Record<string, number>>>>;
  readonly measurements: readonly PetabMeasurementRow[];
  readonly observables?: Readonly<Record<string, PetabObservableSpec>> | undefined;
}

export type PetabSimulateFn = (
  conditionId: string,
  times: readonly number[],
  theta: Readonly<Record<string, number>>,
  conditionParameters: Readonly<Record<string, number>>,
) => Readonly<Record<string, readonly number[]>>;

export interface PetabLikelihoodResult {
  /** Total negative log-likelihood across all measurements. */
  readonly nll: number;
  /** Sum of squared standardized residuals (chi-squared). */
  readonly chi2: number;
  /** Standardized residuals aligned with input `measurements`. */
  readonly residuals: Float64Array;
  /** Model predictions aligned with input `measurements`. */
  readonly predictions: Float64Array;
  /** Number of evaluated measurement rows. */
  readonly count: number;
}

function resolveNoiseSigma(noiseParam: number | readonly number[] | undefined, prediction: number): number {
  if (noiseParam === undefined) return 1.0;
  if (typeof noiseParam === "number") return Math.max(1e-12, noiseParam);
  if (noiseParam.length === 0) return 1.0;
  if (noiseParam.length === 1) return Math.max(1e-12, noiseParam[0]!);
  // Additive + proportional error model: sigma0 + sigma1 * |prediction|
  return Math.max(1e-12, noiseParam[0]! + noiseParam[1]! * Math.abs(prediction));
}

/**
 * Evaluates negative log-likelihood (NLL) and standardized residuals across multi-condition
 * PEtab experimental datasets supporting `"normal"`, `"logNormal"`, and `"log10Normal"` noise models.
 */
export function evaluatePetabLikelihood(spec: PetabSpec, simulateFn: PetabSimulateFn): PetabLikelihoodResult {
  const mCount = spec.measurements.length;
  const residuals = new Float64Array(mCount);
  const predictions = new Float64Array(mCount);

  // Group row indices by conditionId and collect unique sorted simulation times per condition
  const rowsByCond = new Map<string, number[]>();
  for (let i = 0; i < mCount; i++) {
    const condId = spec.measurements[i]!.conditionId;
    let list = rowsByCond.get(condId);
    if (!list) {
      list = [];
      rowsByCond.set(condId, list);
    }
    list.push(i);
  }

  let nll = 0;
  let chi2 = 0;

  for (const [condId, rowIndices] of rowsByCond.entries()) {
    const condParams = spec.conditions[condId] ?? {};
    const timeSet = new Set<number>();
    for (const idx of rowIndices) timeSet.add(spec.measurements[idx]!.time);
    const uniqueTimes = Array.from(timeSet).sort((a, b) => a - b);
    const timeToPos = new Map<number, number>();
    for (let k = 0; k < uniqueTimes.length; k++) timeToPos.set(uniqueTimes[k]!, k);

    const simOut = simulateFn(condId, uniqueTimes, spec.theta, condParams);

    for (const idx of rowIndices) {
      const row = spec.measurements[idx]!;
      const obsSeries = simOut[row.observableId];
      if (!obsSeries) {
        throw new Error(`Observable '${row.observableId}' missing from simulation output for condition '${condId}'.`);
      }
      const tPos = timeToPos.get(row.time)!;
      const pred = obsSeries[tPos];
      if (pred === undefined || !Number.isFinite(pred)) {
        throw new Error(
          `Non-finite prediction for observable '${row.observableId}' at t=${row.time} in condition '${condId}'.`,
        );
      }
      predictions[idx] = pred;

      const obsSpec = spec.observables?.[row.observableId];
      const dist = row.noiseDistribution ?? obsSpec?.noiseDistribution ?? "normal";
      const sigma = resolveNoiseSigma(row.noiseParameters ?? obsSpec?.noiseParameters, pred);
      const y = row.measurement;

      let r = 0;
      let rowNll = 0;
      if (dist === "normal") {
        r = (y - pred) / sigma;
        rowNll = 0.5 * (LN_2PI + 2 * Math.log(sigma) + r * r);
      } else if (dist === "logNormal") {
        if (y <= 0 || pred <= 0) {
          throw new Error(`logNormal noise requires positive measurement (${y}) and prediction (${pred}).`);
        }
        r = (Math.log(y) - Math.log(pred)) / sigma;
        rowNll = 0.5 * (LN_2PI + 2 * Math.log(sigma) + r * r) + Math.log(y);
      } else {
        if (y <= 0 || pred <= 0) {
          throw new Error(`log10Normal noise requires positive measurement (${y}) and prediction (${pred}).`);
        }
        r = (Math.log10(y) - Math.log10(pred)) / sigma;
        rowNll = 0.5 * (LN_2PI + 2 * Math.log(sigma) + r * r) + Math.log(y * LN10);
      }

      residuals[idx] = r;
      chi2 += r * r;
      nll += rowNll;
    }
  }

  return {
    nll,
    chi2,
    residuals,
    predictions,
    count: mCount,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 2. Practical Identifiability Analysis (Sensitivity + FIM + Collinearity)
// ─────────────────────────────────────────────────────────────────────────────

export interface IdentifiabilityResult {
  readonly paramNames: readonly string[];
  /** Finite-difference sensitivity Jacobian J (numObservables x numParams, row-major). */
  readonly jacobian: Float64Array;
  /** Fisher Information Matrix FIM = J^T * W * J (numParams x numParams, row-major). */
  readonly fim: Float64Array;
  /** Estimated parameter covariance matrix FIM^+ (numParams x numParams, row-major). */
  readonly covariance: Float64Array;
  /** Asymptotic standard errors sqrt(diag(FIM^+)). Infinity if non-identifiable. */
  readonly standardErrors: Float64Array;
  /** Singular values of FIM sorted descending. */
  readonly singularValues: Float64Array;
  /** Condition number sigma_max / sigma_min of FIM. */
  readonly conditionNumber: number;
  /** Numerical rank of FIM. */
  readonly rank: number;
  /** Brun collinearity index 1 / s_min(J_norm); values > 20 indicate collinearity. */
  readonly collinearityIndex: number;
  /** Per-parameter practical identifiability flags. */
  readonly identifiable: boolean[];
  /** True if all parameters are practically identifiable and FIM is full rank. */
  readonly isIdentifiable: boolean;
}

/**
 * Computes practical parameter identifiability via central finite-difference sensitivity
 * Jacobian `J`, Fisher Information Matrix `FIM = J^T W J`, SVD rank/conditioning,
 * asymptotic parameter standard errors, and Brun collinearity index.
 */
export function computeIdentifiability(
  paramNames: readonly string[],
  theta: readonly number[] | Readonly<Record<string, number>>,
  simulateObservables: (thetaVec: readonly number[]) => readonly number[],
  sigma: number | readonly number[] = 1.0,
): IdentifiabilityResult {
  const p = paramNames.length;
  if (p === 0) throw new Error("paramNames must not be empty.");

  const thetaVec: number[] = Array.isArray(theta)
    ? [...theta]
    : paramNames.map((name) => {
        const val = (theta as Readonly<Record<string, number>>)[name];
        if (val === undefined) throw new Error(`Missing parameter '${name}' in theta.`);
        return val;
      });
  if (thetaVec.length !== p) {
    throw new Error(`theta length (${thetaVec.length}) does not match paramNames (${p}).`);
  }

  const y0 = simulateObservables(thetaVec);
  const m = y0.length;
  if (m === 0) throw new Error("simulateObservables must return at least one observable.");

  // Build observation weights W_ii = 1 / sigma_i^2
  const invSigma = new Float64Array(m);
  for (let i = 0; i < m; i++) {
    const s = typeof sigma === "number" ? sigma : (sigma[i] ?? 1.0);
    invSigma[i] = 1.0 / Math.max(1e-12, Math.abs(s));
  }

  // Central finite-difference Jacobian J (m x p) and weighted Jacobian Jw = W^(1/2) J
  const J = new Float64Array(m * p);
  const Jw = new Float64Array(m * p);
  const eps = 1e-6;

  for (let j = 0; j < p; j++) {
    const h = eps * Math.max(1.0, Math.abs(thetaVec[j]!));
    const tPlus = [...thetaVec];
    const tMinus = [...thetaVec];
    tPlus[j] = thetaVec[j]! + h;
    tMinus[j] = thetaVec[j]! - h;
    const yPlus = simulateObservables(tPlus);
    const yMinus = simulateObservables(tMinus);
    const inv2h = 1.0 / (2 * h);
    for (let i = 0; i < m; i++) {
      const deriv = (yPlus[i]! - yMinus[i]!) * inv2h;
      J[i * p + j] = deriv;
      Jw[i * p + j] = deriv * invSigma[i]!;
    }
  }

  // FIM = Jw^T * Jw (p x p)
  const fim = new Float64Array(p * p);
  for (let a = 0; a < p; a++) {
    for (let b = a; b < p; b++) {
      let sum = 0;
      for (let i = 0; i < m; i++) {
        sum += Jw[i * p + a]! * Jw[i * p + b]!;
      }
      fim[a * p + b] = sum;
      fim[b * p + a] = sum;
    }
  }

  const svdFim = svdJacobi(fim, p, p);
  const sMax = svdFim.S[0] ?? 0;
  const sMin = svdFim.S[p - 1] ?? 0;
  const rankTol = Math.max(1e-12, 1e-10 * sMax);

  let rank = 0;
  for (let k = 0; k < p; k++) {
    if (svdFim.S[k]! > rankTol) rank++;
  }
  const conditionNumber = sMax > 0 ? sMax / Math.max(sMin, 1e-16) : Infinity;

  // Covariance matrix via SVD pseudo-inverse (equals FIM^-1 when full rank)
  const covariance = new Float64Array(p * p);
  for (let k = 0; k < p; k++) {
    const sk = svdFim.S[k]!;
    if (sk <= rankTol) continue;
    const invSk = 1.0 / sk;
    for (let a = 0; a < p; a++) {
      for (let b = 0; b < p; b++) {
        covariance[a * p + b] = covariance[a * p + b]! + svdFim.V[a * p + k]! * invSk * svdFim.U[b * p + k]!;
      }
    }
  }

  // Per-parameter identifiability: column norm > 0 and minimal projection onto nullspace
  const colNorms = new Float64Array(p);
  const Jnorm = new Float64Array(m * p);
  for (let j = 0; j < p; j++) {
    let nrmSq = 0;
    for (let i = 0; i < m; i++) {
      const v = Jw[i * p + j]!;
      nrmSq += v * v;
    }
    const nrm = Math.sqrt(nrmSq);
    colNorms[j] = nrm;
    if (nrm > 1e-14) {
      for (let i = 0; i < m; i++) Jnorm[i * p + j] = Jw[i * p + j]! / nrm;
    }
  }

  // Collinearity index = 1 / smallest singular value of column-normalized Jw
  const svdNorm = svdJacobi(Jnorm, m, p);
  const sNormMin = svdNorm.S[Math.min(m, p) - 1] ?? 0;
  const collinearityIndex = sNormMin > 1e-15 ? 1.0 / sNormMin : Infinity;

  const standardErrors = new Float64Array(p);
  const identifiable = new Array<boolean>(p).fill(false);

  for (let j = 0; j < p; j++) {
    let nullProjSq = 0;
    for (let k = 0; k < p; k++) {
      if (svdFim.S[k]! <= rankTol) {
        const vjk = svdFim.V[j * p + k]!;
        nullProjSq += vjk * vjk;
      }
    }
    const isParamIdent = colNorms[j]! > 1e-10 && nullProjSq < 0.05;
    identifiable[j] = isParamIdent;
    standardErrors[j] = isParamIdent ? Math.sqrt(Math.max(0, covariance[j * p + j]!)) : Infinity;
  }

  return {
    paramNames: [...paramNames],
    jacobian: J,
    fim,
    covariance,
    standardErrors,
    singularValues: svdFim.S,
    conditionNumber,
    rank,
    collinearityIndex,
    identifiable,
    isIdentifiable: rank === p && identifiable.every(Boolean),
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 3. Nonlinear Mixed-Effects (NLME) Population PK/PD Estimation
// ─────────────────────────────────────────────────────────────────────────────

export interface NlmeSubject {
  readonly id?: string | undefined;
  readonly times: readonly number[];
  readonly observations: readonly number[];
  readonly covariates?: Readonly<Record<string, number>> | undefined;
}

export type NlmeModelFn = (
  times: readonly number[],
  params: readonly number[],
  covariates?: Readonly<Record<string, number>>,
) => readonly number[];

export interface NlmeOptions {
  readonly maxOuterIterations?: number | undefined;
  readonly maxInnerIterations?: number | undefined;
  readonly tolerance?: number | undefined;
  readonly initialSigma?: number | undefined;
  readonly initialOmega?: readonly (readonly number[])[] | undefined;
  readonly parameterization?: "additive" | "exponential" | undefined;
}

export interface NlmeResult {
  /** Population typical fixed-effect parameter vector theta. */
  readonly theta: Float64Array;
  /** Individual random effects eta_i (numSubjects x numParams). */
  readonly etas: number[][];
  /** Inter-individual random-effects covariance matrix Omega (numParams x numParams). */
  readonly omega: number[][];
  /** Estimated residual error standard deviation sigma. */
  readonly sigma: number;
  /** Individual subject parameter vectors phi_i = phi(theta, eta_i). */
  readonly individualParams: number[][];
  /** FOCE Laplace -2*log-likelihood objective value. */
  readonly objective: number;
  readonly converged: boolean;
  readonly iterations: number;
}

function mapSubjectParams(
  theta: readonly number[],
  eta: readonly number[],
  mode: "additive" | "exponential",
): number[] {
  const p = theta.length;
  const phi = new Array<number>(p);
  for (let j = 0; j < p; j++) {
    phi[j] = mode === "exponential" ? theta[j]! * Math.exp(eta[j]!) : theta[j]! + eta[j]!;
  }
  return phi;
}

/**
 * Fits a Nonlinear Mixed-Effects (NLME) population PK/PD model via iterative
 * Two-Stage / FOCE-like Empirical Bayes MAP estimation with EM covariance updates.
 */
export function fitNlmePopulation(
  subjects: readonly NlmeSubject[],
  modelFn: NlmeModelFn,
  initialTheta: readonly number[],
  opts?: NlmeOptions,
): NlmeResult {
  const N = subjects.length;
  const p = initialTheta.length;
  if (N === 0) throw new Error("At least one subject is required for NLME fitting.");
  if (p === 0) throw new Error("initialTheta must not be empty.");

  const maxOuter = opts?.maxOuterIterations ?? 18;
  const maxInner = opts?.maxInnerIterations ?? 25;
  const tol = opts?.tolerance ?? 1e-5;
  const mode = opts?.parameterization ?? "additive";

  let theta = new Float64Array(initialTheta);
  let sigmaSq = Math.pow(opts?.initialSigma ?? 0.5, 2);

  // Initialize Omega
  const omega: number[][] = Array.from({ length: p }, (_, i) =>
    Array.from({ length: p }, (__, j) => opts?.initialOmega?.[i]?.[j] ?? (i === j ? 0.5 : 0)),
  );

  let etas: number[][] = Array.from({ length: N }, () => new Array<number>(p).fill(0));

  const evalJacobianWrtEta = (
    subj: NlmeSubject,
    curTheta: Float64Array,
    eta: readonly number[],
  ): { pred: readonly number[]; J: Float64Array } => {
    const phi0 = mapSubjectParams(Array.from(curTheta), eta, mode);
    const pred = modelFn(subj.times, phi0, subj.covariates);
    const m = pred.length;
    const J = new Float64Array(m * p);
    const eps = 1e-6;
    for (let j = 0; j < p; j++) {
      const h = eps * Math.max(1.0, Math.abs(eta[j]!));
      const eP = [...eta];
      const eM = [...eta];
      eP[j] = eta[j]! + h;
      eM[j] = eta[j]! - h;
      const yP = modelFn(subj.times, mapSubjectParams(Array.from(curTheta), eP, mode), subj.covariates);
      const yM = modelFn(subj.times, mapSubjectParams(Array.from(curTheta), eM, mode), subj.covariates);
      const inv2h = 1.0 / (2 * h);
      for (let i = 0; i < m; i++) {
        J[i * p + j] = (yP[i]! - yM[i]!) * inv2h;
      }
    }
    return { pred, J };
  };

  // Stage 1: Initial individual Levenberg-Marquardt fits (weak prior) to warm-start theta and Omega
  const fitSubjectMap = (
    subj: NlmeSubject,
    curTheta: Float64Array,
    etaInit: readonly number[],
    omegaInv: Float64Array | null,
    invSigmaSq: number,
  ): { eta: number[]; postCov: Float64Array; sse: number; H: Float64Array } => {
    const eta = [...etaInit];
    const y = subj.observations;
    const m = y.length;

    const mapObj = (e: readonly number[]): number => {
      const pred = modelFn(subj.times, mapSubjectParams(Array.from(curTheta), e, mode), subj.covariates);
      let sse = 0;
      for (let i = 0; i < m; i++) {
        const d = y[i]! - pred[i]!;
        sse += d * d;
      }
      let prior = 0;
      if (omegaInv) {
        for (let a = 0; a < p; a++) {
          for (let b = 0; b < p; b++) {
            prior += e[a]! * omegaInv[a * p + b]! * e[b]!;
          }
        }
      }
      return invSigmaSq * sse + prior;
    };

    let lambda = 1e-3;
    let curObj = mapObj(eta);

    for (let it = 0; it < maxInner; it++) {
      const { pred, J } = evalJacobianWrtEta(subj, curTheta, eta);
      const r = new Float64Array(m);
      for (let i = 0; i < m; i++) r[i] = y[i]! - pred[i]!;

      const H = new Float64Array(p * p);
      const g = new Float64Array(p);
      for (let a = 0; a < p; a++) {
        let ga = 0;
        for (let i = 0; i < m; i++) ga += J[i * p + a]! * r[i]!;
        ga *= invSigmaSq;
        if (omegaInv) {
          for (let b = 0; b < p; b++) ga -= omegaInv[a * p + b]! * eta[b]!;
        }
        g[a] = ga;

        for (let b = a; b < p; b++) {
          let hab = 0;
          for (let i = 0; i < m; i++) hab += J[i * p + a]! * J[i * p + b]!;
          hab *= invSigmaSq;
          if (omegaInv) hab += omegaInv[a * p + b]!;
          H[a * p + b] = hab;
          H[b * p + a] = hab;
        }
      }

      const Hreg = new Float64Array(H);
      for (let a = 0; a < p; a++) {
        Hreg[a * p + a] = Hreg[a * p + a]! + lambda * Math.max(1.0, Math.abs(Hreg[a * p + a]!));
      }

      const delta = solveDenseLinear(Hreg, g, p);
      let stepNorm = 0;
      for (let a = 0; a < p; a++) stepNorm = Math.max(stepNorm, Math.abs(delta[a]!));
      if (stepNorm < 1e-8) break;

      let accepted = false;
      for (let ls = 0; ls < 6; ls++) {
        const alpha = Math.pow(0.5, ls);
        const cand = eta.map((v, idx) => v + alpha * delta[idx]!);
        const candObj = mapObj(cand);
        if (candObj < curObj) {
          for (let a = 0; a < p; a++) eta[a] = cand[a]!;
          curObj = candObj;
          lambda = Math.max(1e-7, lambda * 0.3);
          accepted = true;
          break;
        }
      }
      if (!accepted) {
        lambda *= 10;
        if (lambda > 1e8) break;
      }
    }

    const { pred, J } = evalJacobianWrtEta(subj, curTheta, eta);
    let sse = 0;
    for (let i = 0; i < m; i++) {
      const d = y[i]! - pred[i]!;
      sse += d * d;
    }
    const H = new Float64Array(p * p);
    for (let a = 0; a < p; a++) {
      for (let b = a; b < p; b++) {
        let hab = 0;
        for (let i = 0; i < m; i++) hab += J[i * p + a]! * J[i * p + b]!;
        hab *= invSigmaSq;
        if (omegaInv) hab += omegaInv[a * p + b]!;
        else if (a === b) hab += 1e-8;
        H[a * p + b] = hab;
        H[b * p + a] = hab;
      }
    }
    const postCov = matInv(H, p);
    return { eta, postCov, sse, H };
  };

  // Stage 1 warm-start with tiny ridge (no Omega prior yet)
  const weakPrior = new Float64Array(p * p);
  for (let a = 0; a < p; a++) weakPrior[a * p + a] = 1e-4;
  const stage1Phis: number[][] = [];
  let totalObs = 0;
  let stage1Sse = 0;
  for (let i = 0; i < N; i++) {
    const subj = subjects[i]!;
    totalObs += subj.observations.length;
    const fit = fitSubjectMap(subj, theta, etas[i]!, weakPrior, 1.0);
    stage1Sse += fit.sse;
    stage1Phis.push(mapSubjectParams(Array.from(theta), fit.eta, mode));
  }
  sigmaSq = Math.max(1e-8, stage1Sse / Math.max(1, totalObs - N * p * 0.2));

  // Center initial theta from Stage-1 individual estimates
  for (let j = 0; j < p; j++) {
    if (mode === "exponential") {
      let sumLog = 0;
      for (let i = 0; i < N; i++) sumLog += Math.log(Math.max(1e-12, stage1Phis[i]![j]!));
      theta[j] = Math.exp(sumLog / N);
    } else {
      let sum = 0;
      for (let i = 0; i < N; i++) sum += stage1Phis[i]![j]!;
      theta[j] = sum / N;
    }
  }
  for (let i = 0; i < N; i++) {
    for (let j = 0; j < p; j++) {
      etas[i]![j] =
        mode === "exponential"
          ? Math.log(Math.max(1e-12, stage1Phis[i]![j]!) / Math.max(1e-12, theta[j]!))
          : stage1Phis[i]![j]! - theta[j]!;
    }
  }
  for (let a = 0; a < p; a++) {
    for (let b = 0; b < p; b++) {
      let cov = 0;
      for (let i = 0; i < N; i++) cov += etas[i]![a]! * etas[i]![b]!;
      omega[a]![b] = cov / N + (a === b ? 1e-4 : 0);
    }
  }

  let converged = false;
  let iterations = 0;
  let finalObjective = Infinity;

  // Stage 2: Outer FOCE-EM loop
  for (let outer = 1; outer <= maxOuter; outer++) {
    iterations = outer;

    const omegaFlat = new Float64Array(p * p);
    for (let a = 0; a < p; a++) {
      for (let b = 0; b < p; b++) {
        omegaFlat[a * p + b] = omega[a]![b]! + (a === b ? 1e-8 : 0);
      }
    }
    const omegaInv = matInv(omegaFlat, p);
    const invSigmaSq = 1.0 / Math.max(1e-10, sigmaSq);

    const postCovs: Float64Array[] = [];
    const hessians: Float64Array[] = [];
    const nextEtas: number[][] = [];
    let totalSse = 0;

    for (let i = 0; i < N; i++) {
      const fit = fitSubjectMap(subjects[i]!, theta, etas[i]!, omegaInv, invSigmaSq);
      nextEtas.push(fit.eta);
      postCovs.push(fit.postCov);
      hessians.push(fit.H);
      totalSse += fit.sse;
    }

    // Update theta by centering mean random effects to 0
    const meanEta = new Float64Array(p);
    for (let i = 0; i < N; i++) {
      for (let j = 0; j < p; j++) meanEta[j] = meanEta[j]! + nextEtas[i]![j]! / N;
    }

    let maxThetaDiff = 0;
    const nextTheta = new Float64Array(p);
    for (let j = 0; j < p; j++) {
      nextTheta[j] = mode === "exponential" ? theta[j]! * Math.exp(meanEta[j]!) : theta[j]! + meanEta[j]!;
      maxThetaDiff = Math.max(maxThetaDiff, Math.abs(nextTheta[j]! - theta[j]!));
    }

    for (let i = 0; i < N; i++) {
      for (let j = 0; j < p; j++) {
        nextEtas[i]![j] = nextEtas[i]![j]! - meanEta[j]!;
      }
    }

    // EM update for Omega and sigmaSq
    let maxOmegaDiff = 0;
    for (let a = 0; a < p; a++) {
      for (let b = 0; b < p; b++) {
        let sum = 0;
        for (let i = 0; i < N; i++) {
          sum += nextEtas[i]![a]! * nextEtas[i]![b]! + postCovs[i]![a * p + b]!;
        }
        const nextVal = sum / N + (a === b ? 1e-8 : 0);
        maxOmegaDiff = Math.max(maxOmegaDiff, Math.abs(nextVal - omega[a]![b]!));
        omega[a]![b] = nextVal;
      }
    }

    const nextSigmaSq = Math.max(1e-10, totalSse / Math.max(1, totalObs));
    theta = nextTheta;
    etas = nextEtas;
    sigmaSq = nextSigmaSq;

    // Evaluate FOCE Laplace -2 log likelihood
    const svdOm = svdJacobi(omegaFlat, p, p);
    let logDetOm = 0;
    for (let k = 0; k < p; k++) logDetOm += Math.log(Math.max(1e-30, svdOm.S[k]!));

    let obj = totalObs * (LN_2PI + Math.log(sigmaSq)) + totalSse / sigmaSq;
    for (let i = 0; i < N; i++) {
      const e = etas[i]!;
      let quad = 0;
      for (let a = 0; a < p; a++) {
        for (let b = 0; b < p; b++) {
          quad += e[a]! * omegaInv[a * p + b]! * e[b]!;
        }
      }
      const svdH = svdJacobi(hessians[i]!, p, p);
      let logDetH = 0;
      for (let k = 0; k < p; k++) logDetH += Math.log(Math.max(1e-30, svdH.S[k]!));
      obj += quad + logDetOm + logDetH;
    }
    finalObjective = obj;

    if (maxThetaDiff < tol && maxOmegaDiff < tol) {
      converged = true;
      break;
    }
  }

  const individualParams = etas.map((e) => mapSubjectParams(Array.from(theta), e, mode));

  return {
    theta,
    etas,
    omega,
    sigma: Math.sqrt(sigmaSq),
    individualParams,
    objective: finalObjective,
    converged,
    iterations,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 4. Dynamic Flux Balance Analysis (dFBA) for Fed-Batch Bioreactors
// ─────────────────────────────────────────────────────────────────────────────

export interface DfbaMetaboliteConfig {
  readonly name: string;
  /** Column index in stoichiometry matrix S (convention: negative flux = uptake, positive = secretion). */
  readonly exchangeFluxIndex: number;
  /** Initial extracellular concentration (mmol/L or g/L). */
  readonly initialConcentration: number;
  /** Feed stream concentration for fed-batch operation (default: 0). */
  readonly feedConcentration?: number | undefined;
  /** Michaelis-Menten maximum specific uptake rate Vmax (units matching flux, > 0). */
  readonly vmax?: number | undefined;
  /** Michaelis-Menten half-saturation constant Km (concentration units). */
  readonly km?: number | undefined;
  /** Mark as substrate whose uptake is dynamically capped by Michaelis-Menten and availability. */
  readonly isSubstrate?: boolean | undefined;
}

export interface DfbaConfig {
  /** Stoichiometric matrix S (metabolites x reactions). */
  readonly stoichiometry: readonly (readonly number[])[];
  /** Baseline flux lower bounds. */
  readonly lowerBounds: readonly number[];
  /** Baseline flux upper bounds. */
  readonly upperBounds: readonly number[];
  /** Linear objective vector c for max c^T v. */
  readonly objective: readonly number[];
  /** Reaction index corresponding to specific growth rate mu (1/h). */
  readonly biomassFluxIndex: number;
  /** Initial biomass concentration X0 (gDW/L). */
  readonly initialBiomass: number;
  /** Initial reactor liquid volume V0 (L, default: 1.0). */
  readonly initialVolume?: number | undefined;
  /** Fed-batch feed flowrate F(t) (L/h, default: 0). */
  readonly feedRate?: number | ((t: number) => number) | undefined;
  /** Extracellular metabolites coupled to exchange fluxes. */
  readonly metabolites: readonly DfbaMetaboliteConfig[];
  /** Simulation horizon (h). */
  readonly tEnd: number;
  /** Integration step size dt (h). */
  readonly dt: number;
  /** FBA LP inner iterations (default: 1500). */
  readonly maxFbaIterations?: number | undefined;
}

export interface DfbaResult {
  readonly times: number[];
  readonly volume: number[];
  readonly biomass: number[];
  readonly metabolites: Record<string, number[]>;
  readonly growthRates: number[];
  readonly feasibleSteps: number;
}

/**
 * Dynamic Flux Balance Analysis (dFBA) coupling `solveFluxBalanceAnalysis` with
 * fed-batch bioreactor ODEs (liquid volume V, biomass X, Michaelis-Menten substrate
 * uptake bounds, and product accumulation).
 */
export function runDynamicFba(config: DfbaConfig): DfbaResult {
  if (config.tEnd < 0 || config.dt <= 0) {
    throw new Error("dFBA requires tEnd >= 0 and dt > 0.");
  }
  const numRxns = config.objective.length;
  const maxFbaIter = config.maxFbaIterations ?? 1500;

  let t = 0;
  let V = config.initialVolume ?? 1.0;
  let X = Math.max(0, config.initialBiomass);
  const conc = new Float64Array(config.metabolites.length);
  const metHistory: Record<string, number[]> = {};
  for (let k = 0; k < config.metabolites.length; k++) {
    const m = config.metabolites[k]!;
    conc[k] = Math.max(0, m.initialConcentration);
    metHistory[m.name] = [conc[k]!];
  }

  const times: number[] = [0];
  const volume: number[] = [V];
  const biomass: number[] = [X];
  const growthRates: number[] = [];
  let feasibleSteps = 0;

  const evalFeed = (time: number): number =>
    typeof config.feedRate === "function" ? Math.max(0, config.feedRate(time)) : Math.max(0, config.feedRate ?? 0);

  // Scale S by its Frobenius norm so S*v = 0 is unchanged while keeping solveFluxBalanceAnalysis
  // within its augmented-Lagrangian step-size stability bound for arbitrary stoichiometric coefficients.
  let sNormSq = 0;
  for (let i = 0; i < config.stoichiometry.length; i++) {
    const row = config.stoichiometry[i]!;
    for (let j = 0; j < row.length; j++) {
      sNormSq += row[j]! * row[j]!;
    }
  }
  const sScale = Math.max(1.0, Math.sqrt(sNormSq));
  const scaledStoich =
    sScale > 1.0 ? config.stoichiometry.map((row) => row.map((v) => v / sScale)) : config.stoichiometry;

  const solveStepFba = (
    curC: Float64Array,
    curX: number,
    h: number,
  ): { mu: number; fluxes: Float64Array; feasible: boolean } => {
    const lb = [...config.lowerBounds];
    const ub = [...config.upperBounds];

    for (let k = 0; k < config.metabolites.length; k++) {
      const m = config.metabolites[k]!;
      const idx = m.exchangeFluxIndex;
      if (idx < 0 || idx >= numRxns) {
        throw new Error(`Exchange flux index ${idx} out of bounds for metabolite '${m.name}'.`);
      }
      const cVal = Math.max(0, curC[k]!);
      const isSub = m.isSubstrate ?? m.vmax !== undefined;
      if (isSub) {
        let maxUptake =
          m.vmax !== undefined
            ? (m.vmax * cVal) / Math.max(1e-12, (m.km ?? 0) + cVal)
            : Math.abs(Math.min(0, config.lowerBounds[idx]!));
        // Availability cap so substrate concentration cannot go negative in step h
        if (curX > 1e-12 && h > 0) {
          maxUptake = Math.min(maxUptake, cVal / (curX * h));
        }
        lb[idx] = Math.max(config.lowerBounds[idx]!, -maxUptake);
      }
    }

    const fba = solveFluxBalanceAnalysis(scaledStoich, lb, ub, config.objective, maxFbaIter);
    let maxOrigRes = 0;
    for (let i = 0; i < config.stoichiometry.length; i++) {
      let sum = 0;
      const row = config.stoichiometry[i]!;
      for (let j = 0; j < numRxns; j++) sum += row[j]! * fba.fluxes[j]!;
      maxOrigRes = Math.max(maxOrigRes, Math.abs(sum));
    }
    const feasible = fba.feasible && maxOrigRes < 5e-2;
    const mu = feasible ? Math.max(0, fba.fluxes[config.biomassFluxIndex]!) : 0;
    return { mu, fluxes: fba.fluxes, feasible };
  };

  const numSteps = Math.max(0, Math.ceil((config.tEnd - 1e-12) / config.dt));
  for (let step = 0; step < numSteps; step++) {
    const h = Math.min(config.dt, config.tEnd - t);
    if (h <= 0) break;

    const F = evalFeed(t);
    const D = V > 1e-12 ? F / V : 0;
    const fbaRes = solveStepFba(conc, X, h);
    if (fbaRes.feasible) feasibleSteps++;
    const mu = fbaRes.mu;
    growthRates.push(mu);

    // Explicit Euler / exponential-exact biomass update with non-negativity
    const nextV = V + F * h;
    const nextX = Math.max(0, X * Math.exp((mu - D) * h));
    const avgX = 0.5 * (X + nextX);

    for (let k = 0; k < config.metabolites.length; k++) {
      const m = config.metabolites[k]!;
      const vEx = fbaRes.feasible ? fbaRes.fluxes[m.exchangeFluxIndex]! : 0;
      const cFeed = m.feedConcentration ?? 0;
      const dC = vEx * avgX + D * (cFeed - conc[k]!);
      conc[k] = Math.max(0, conc[k]! + h * dC);
      metHistory[m.name]!.push(conc[k]!);
    }

    V = nextV;
    X = nextX;
    t += h;

    times.push(t);
    volume.push(V);
    biomass.push(X);
  }

  // Record final growth rate at tEnd for length parity if needed
  if (growthRates.length < times.length) {
    const finalFba = solveStepFba(conc, X, config.dt);
    growthRates.push(finalFba.mu);
  }

  return {
    times,
    volume,
    biomass,
    metabolites: metHistory,
    growthRates,
    feasibleSteps,
  };
}
