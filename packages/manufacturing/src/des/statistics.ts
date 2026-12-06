// SPDX-License-Identifier: AGPL-3.0-or-later

/** Result of fitting a parametric probability distribution to empirical samples. */
export interface FittedDistribution {
  kind: "exponential" | "normal" | "lognormal" | "weibull";
  params: Record<string, number>;
  mean: number;
  std: number;
  ksDistance: number;
}

/** Result of an adaptive replicated simulation experiment. */
export interface ReplicatedExperimentResult {
  replications: number;
  mean: number;
  std: number;
  ci95HalfWidth: number;
  converged: boolean;
}

/** Options controlling adaptive replication stopping in `runReplicatedExperiment`. */
export interface ReplicatedExperimentOptions {
  minReplications?: number | undefined;
  maxReplications?: number | undefined;
  targetHalfWidthRatio?: number | undefined;
  baseSeed?: number | undefined;
}

function computeMeanAndStd(values: readonly number[]): { mean: number; std: number } {
  const n = values.length;
  if (n === 0) {
    return { mean: 0, std: 0 };
  }
  let sum = 0;
  for (const v of values) {
    sum += v;
  }
  const mean = sum / n;
  if (n === 1) {
    return { mean, std: 0 };
  }
  let sqDiffSum = 0;
  for (const v of values) {
    const diff = v - mean;
    sqDiffSum += diff * diff;
  }
  return { mean, std: Math.sqrt(sqDiffSum / (n - 1)) };
}

/** Error function approximation (Abramowitz & Stegun 7.1.26, max error 1.5e-7). */
function erf(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const absX = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * absX);
  const y =
    1 -
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) *
      t *
      Math.exp(-absX * absX);
  return sign * y;
}

function normalCdf(x: number, mean: number, std: number): number {
  const s = Math.max(1e-12, std);
  return 0.5 * (1 + erf((x - mean) / (s * Math.SQRT2)));
}

/** Lanczos approximation of the Gamma function for `z > 0`. */
function gammaFn(z: number): number {
  const coeffs = [
    0.9999999999998099, 676.5203681218851, -1259.1392167224028, 771.3234287776531, -176.6150291621406,
    12.507343278686905, -0.13857109526572012, 9.984369578019572e-6, 1.5056327351493116e-7,
  ];
  if (z < 0.5) {
    return Math.PI / (Math.sin(Math.PI * z) * gammaFn(1 - z));
  }
  const shifted = z - 1;
  let x = coeffs[0] ?? 1;
  for (let i = 1; i < coeffs.length; i++) {
    const c = coeffs[i] ?? 0;
    x += c / (shifted + i);
  }
  const t = shifted + 7.5;
  return Math.sqrt(2 * Math.PI) * Math.pow(t, shifted + 0.5) * Math.exp(-t) * x;
}

function computeKsDistance(sorted: readonly number[], cdf: (x: number) => number): number {
  const n = sorted.length;
  let maxDist = 0;
  for (let i = 0; i < n; i++) {
    const x = sorted[i] ?? 0;
    const f = Math.min(1, Math.max(0, cdf(x)));
    const dPlus = Math.abs((i + 1) / n - f);
    const dMinus = Math.abs(f - i / n);
    if (dPlus > maxDist) {
      maxDist = dPlus;
    }
    if (dMinus > maxDist) {
      maxDist = dMinus;
    }
  }
  return maxDist;
}

function fitWeibullMoM(mean: number, std: number): { shape: number; scale: number } {
  if (mean <= 0) {
    return { shape: 1, scale: 1 };
  }
  if (std <= 1e-12) {
    return { shape: 20, scale: mean };
  }
  const targetCvSq = (std / mean) * (std / mean);
  // Bisection on shape k in [0.15, 25]; CV^2 is strictly decreasing with k
  let low = 0.15;
  let high = 25;
  for (let iter = 0; iter < 40; iter++) {
    const mid = 0.5 * (low + high);
    const g1 = gammaFn(1 + 1 / mid);
    const g2 = gammaFn(1 + 2 / mid);
    const cvSq = g2 / (g1 * g1) - 1;
    if (cvSq > targetCvSq) {
      low = mid;
    } else {
      high = mid;
    }
  }
  const shape = 0.5 * (low + high);
  const scale = mean / gammaFn(1 + 1 / shape);
  return { shape, scale };
}

/**
 * Fits Exponential, Normal, Lognormal (for strictly positive samples), and Weibull
 * (method-of-moments shape/scale) distributions, returning the candidate with the lowest
 * Kolmogorov-Smirnov distance against the empirical CDF.
 */
export function fitDistribution(samples: readonly number[]): FittedDistribution {
  if (samples.length === 0) {
    throw new Error("fitDistribution requires at least one sample.");
  }

  const sorted = [...samples].sort((a, b) => a - b);
  const minVal = sorted[0] ?? 0;
  const { mean, std } = computeMeanAndStd(sorted);
  const candidates: FittedDistribution[] = [];

  // Normal
  const normalStd = Math.max(1e-9, std);
  candidates.push({
    kind: "normal",
    params: { mean, std: normalStd },
    mean,
    std,
    ksDistance: computeKsDistance(sorted, (x) => normalCdf(x, mean, normalStd)),
  });

  // Exponential (non-negative samples with positive mean)
  if (minVal >= 0 && mean > 0) {
    const rate = 1 / mean;
    candidates.push({
      kind: "exponential",
      params: { rate },
      mean,
      std,
      ksDistance: computeKsDistance(sorted, (x) => (x <= 0 ? 0 : 1 - Math.exp(-rate * x))),
    });
  }

  // Lognormal (strictly positive samples)
  if (minVal > 0) {
    const logs = sorted.map((x) => Math.log(x));
    const logStats = computeMeanAndStd(logs);
    const sigmaLog = Math.max(1e-9, logStats.std);
    candidates.push({
      kind: "lognormal",
      params: { muLog: logStats.mean, sigmaLog },
      mean,
      std,
      ksDistance: computeKsDistance(sorted, (x) => (x <= 0 ? 0 : normalCdf(Math.log(x), logStats.mean, sigmaLog))),
    });
  }

  // Weibull (non-negative samples with positive mean)
  if (minVal >= 0 && mean > 0) {
    const { shape, scale } = fitWeibullMoM(mean, std);
    candidates.push({
      kind: "weibull",
      params: { shape, scale },
      mean,
      std,
      ksDistance: computeKsDistance(sorted, (x) => (x <= 0 ? 0 : 1 - Math.exp(-Math.pow(x / scale, shape)))),
    });
  }

  let best = candidates[0] as FittedDistribution;
  for (let i = 1; i < candidates.length; i++) {
    const candidate = candidates[i];
    if (candidate && candidate.ksDistance < best.ksDistance) {
      best = candidate;
    }
  }
  return best;
}

/**
 * Applies Welch's moving-average smoothing procedure to detect the steady-state
 * warmup truncation index of a simulation output series.
 */
export function detectWelchWarmupIndex(series: readonly number[], windowSize?: number): number {
  const n = series.length;
  if (n <= 2) {
    return 0;
  }

  const w = Math.max(1, Math.min(Math.floor(n / 2), windowSize ?? Math.max(2, Math.floor(n / 10))));
  const smoothed: number[] = [];

  for (let i = 0; i < n; i++) {
    const halfSpan = i < w ? i : Math.min(w, n - 1 - i);
    const start = i - halfSpan;
    const end = i + halfSpan;
    let sum = 0;
    for (let j = start; j <= end; j++) {
      sum += series[j] ?? 0;
    }
    smoothed.push(sum / (end - start + 1));
  }

  // Tail mean over final 25% of smoothed observations
  const tailStart = Math.max(0, Math.floor(n * 0.75));
  let tailSum = 0;
  for (let i = tailStart; i < n; i++) {
    tailSum += smoothed[i] ?? 0;
  }
  const tailMean = tailSum / Math.max(1, n - tailStart);

  let minS = Infinity;
  let maxS = -Infinity;
  for (const v of smoothed) {
    if (v < minS) minS = v;
    if (v > maxS) maxS = v;
  }
  const span = maxS - minS;
  if (span <= 1e-12) {
    return 0;
  }
  const tolerance = Math.max(0.05 * Math.abs(tailMean), 0.05 * span);

  const searchLimit = Math.floor(n * 0.75);
  for (let i = 0; i < searchLimit; i++) {
    let allWithin = true;
    for (let j = i; j < n; j++) {
      if (Math.abs((smoothed[j] ?? 0) - tailMean) > tolerance) {
        allWithin = false;
        break;
      }
    }
    if (allWithin) {
      return i;
    }
  }

  return searchLimit;
}

const T_CRIT_95: readonly number[] = [
  12.706, 4.303, 3.182, 2.776, 2.571, 2.447, 2.365, 2.306, 2.262, 2.228, 2.201, 2.179, 2.16, 2.145, 2.131, 2.12, 2.11,
  2.101, 2.093, 2.086, 2.08, 2.074, 2.069, 2.064, 2.06, 2.056, 2.052, 2.048, 2.045, 2.042,
];

function tCritical95(df: number): number {
  if (df <= 0) {
    return 12.706;
  }
  if (df <= T_CRIT_95.length) {
    return T_CRIT_95[df - 1] ?? 1.96;
  }
  return 1.96;
}

/**
 * Runs independent seeded replications until the 95% confidence interval half-width
 * satisfies `targetHalfWidthRatio` or `maxReplications` is reached.
 */
export function runReplicatedExperiment(
  runFn: (seed: number) => number,
  options?: ReplicatedExperimentOptions,
): ReplicatedExperimentResult {
  const minReplications = Math.max(2, options?.minReplications ?? 5);
  const maxReplications = Math.max(minReplications, options?.maxReplications ?? 50);
  const targetHalfWidthRatio = Math.max(0, options?.targetHalfWidthRatio ?? 0.05);
  const baseSeed = options?.baseSeed ?? 1;

  const values: number[] = [];
  let mean = 0;
  let std = 0;
  let ci95HalfWidth = 0;
  let converged = false;

  for (let rep = 0; rep < maxReplications; rep++) {
    values.push(runFn(baseSeed + rep));
    const n = values.length;
    const stats = computeMeanAndStd(values);
    mean = stats.mean;
    std = stats.std;
    ci95HalfWidth = (tCritical95(n - 1) * std) / Math.sqrt(n);

    if (n >= minReplications) {
      const ratio = Math.abs(mean) > 1e-12 ? ci95HalfWidth / Math.abs(mean) : ci95HalfWidth;
      if (ratio <= targetHalfWidthRatio) {
        converged = true;
        break;
      }
    }
  }

  return {
    replications: values.length,
    mean,
    std,
    ci95HalfWidth,
    converged,
  };
}
