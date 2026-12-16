// SPDX-License-Identifier: AGPL-3.0-or-later

import type {
  EconomicsAssumptions,
  EconomicsSummary,
  ProbabilisticEconomicsReport,
  ProbabilisticStepPoint,
} from "../types.js";

const DAYS_PER_YEAR = 365;

interface AnnualBucket {
  year: number;
  oilProducedBbl: number;
  waterProducedBbl: number;
  activeDays: number;
}

interface TruncatedProduction {
  annualBuckets: AnnualBucket[];
  economicLimitDay: number;
}

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

function sanitizeNonNegative(value: number): number {
  return Number.isFinite(value) && value > 0 ? value : 0;
}

/**
 * Integrates a percentile oil rate trajectory into annual production buckets
 * while applying economic limit rate (ELR) truncation.
 */
function aggregateAnnualProduction(
  sortedProfile: ProbabilisticStepPoint[],
  rateSelector: (pt: ProbabilisticStepPoint) => number,
  economicLimitBpd: number,
): TruncatedProduction {
  if (sortedProfile.length === 0) {
    return { annualBuckets: [], economicLimitDay: 0 };
  }

  const buckets = new Map<number, AnnualBucket>();
  const getOrCreateBucket = (year: number): AnnualBucket => {
    let bucket = buckets.get(year);
    if (!bucket) {
      bucket = { year, oilProducedBbl: 0, waterProducedBbl: 0, activeDays: 0 };
      buckets.set(year, bucket);
    }
    return bucket;
  };

  const addSegmentToBuckets = (
    startDay: number,
    endDay: number,
    startRateBpd: number,
    endRateBpd: number,
    startWc: number,
    endWc: number,
  ): void => {
    if (endDay <= startDay) return;
    const totalSpan = endDay - startDay;
    let cursor = startDay;

    while (cursor < endDay - 1e-9) {
      const year = Math.floor(cursor / DAYS_PER_YEAR) + 1;
      const yearEndDay = year * DAYS_PER_YEAR;
      const segEnd = Math.min(endDay, yearEndDay);
      const dt = segEnd - cursor;

      const f0 = (cursor - startDay) / totalSpan;
      const f1 = (segEnd - startDay) / totalSpan;
      const r0 = startRateBpd + (endRateBpd - startRateBpd) * f0;
      const r1 = startRateBpd + (endRateBpd - startRateBpd) * f1;
      const wc0 = clamp(startWc + (endWc - startWc) * f0, 0, 0.999);
      const wc1 = clamp(startWc + (endWc - startWc) * f1, 0, 0.999);

      const avgOilRate = Math.max(0, 0.5 * (r0 + r1));
      const avgWc = clamp(0.5 * (wc0 + wc1), 0, 0.999);
      const oilBbl = avgOilRate * dt;
      const waterBbl = avgWc > 0 ? oilBbl * (avgWc / (1 - avgWc)) : 0;

      const bucket = getOrCreateBucket(year);
      bucket.oilProducedBbl += oilBbl;
      bucket.waterProducedBbl += waterBbl;
      bucket.activeDays += dt;

      cursor = segEnd;
    }
  };

  const elr = sanitizeNonNegative(economicLimitBpd);
  let economicLimitDay = 0;
  let startedProducing = false;

  const first = sortedProfile[0]!;
  const firstRate = sanitizeNonNegative(rateSelector(first));
  const firstWc = clamp(first.p50WaterCut, 0, 0.999);

  if (first.timeDays > 0) {
    if (elr > 0 && firstRate < elr) {
      return { annualBuckets: [], economicLimitDay: 0 };
    }
    startedProducing = firstRate > 0;
    addSegmentToBuckets(0, first.timeDays, firstRate, firstRate, firstWc, firstWc);
    economicLimitDay = first.timeDays;
  } else {
    startedProducing = firstRate >= elr && firstRate > 0;
    if (elr > 0 && firstRate < elr && sortedProfile.length === 1) {
      return { annualBuckets: [], economicLimitDay: 0 };
    }
  }

  for (let i = 1; i < sortedProfile.length; i++) {
    const prev = sortedProfile[i - 1]!;
    const curr = sortedProfile[i]!;
    const t0 = prev.timeDays;
    const t1 = curr.timeDays;
    if (t1 <= t0) continue;

    const r0 = sanitizeNonNegative(rateSelector(prev));
    const r1 = sanitizeNonNegative(rateSelector(curr));
    const wc0 = clamp(prev.p50WaterCut, 0, 0.999);
    const wc1 = clamp(curr.p50WaterCut, 0, 0.999);

    if (elr > 0) {
      if (r0 < elr && r1 < elr) {
        if (!startedProducing) {
          economicLimitDay = t0;
        }
        break;
      }

      if (r0 >= elr && r1 < elr) {
        const frac = (r0 - elr) / Math.max(1e-12, r0 - r1);
        const tCut = t0 + (t1 - t0) * clamp(frac, 0, 1);
        const wcCut = wc0 + (wc1 - wc0) * clamp(frac, 0, 1);
        addSegmentToBuckets(t0, tCut, r0, elr, wc0, wcCut);
        economicLimitDay = tCut;
        break;
      }

      if (r0 < elr && r1 >= elr) {
        // Ramp-up crossing above ELR: include active portion above ELR
        const frac = (elr - r0) / Math.max(1e-12, r1 - r0);
        const tStart = t0 + (t1 - t0) * clamp(frac, 0, 1);
        const wcStart = wc0 + (wc1 - wc0) * clamp(frac, 0, 1);
        addSegmentToBuckets(tStart, t1, elr, r1, wcStart, wc1);
        startedProducing = true;
        economicLimitDay = t1;
        continue;
      }
    }

    startedProducing = startedProducing || r0 > 0 || r1 > 0;
    addSegmentToBuckets(t0, t1, r0, r1, wc0, wc1);
    economicLimitDay = t1;
  }

  const annualBuckets = [...buckets.values()].sort((a, b) => a.year - b.year);
  return { annualBuckets, economicLimitDay };
}

/**
 * Computes Internal Rate of Return (IRR) using safeguarded Newton-Raphson + bisection.
 */
function computeIrr(cashflows: number[]): number {
  if (cashflows.length <= 1) return 0;

  let hasPositive = false;
  let hasNegative = false;
  for (const cf of cashflows) {
    if (cf > 1e-9) hasPositive = true;
    if (cf < -1e-9) hasNegative = true;
  }
  if (!hasPositive || !hasNegative) return 0;

  const npvAndDeriv = (r: number): { npv: number; dNpv: number } => {
    let npv = 0;
    let dNpv = 0;
    const base = 1 + r;
    for (let t = 0; t < cashflows.length; t++) {
      const cf = cashflows[t] ?? 0;
      const denom = Math.pow(base, t);
      npv += cf / denom;
      if (t > 0) {
        dNpv -= (t * cf) / (denom * base);
      }
    }
    return { npv, dNpv };
  };

  let low = -0.99;
  let high = 10.0;
  let fLow = npvAndDeriv(low).npv;
  let fHigh = npvAndDeriv(high).npv;

  // Expand upper bound if needed for extremely lucrative projects
  for (let i = 0; i < 10 && fLow * fHigh > 0; i++) {
    high *= 2;
    fHigh = npvAndDeriv(high).npv;
  }

  if (fLow * fHigh > 0) {
    return 0;
  }

  let root = 0.1;
  if (root <= low || root >= high) {
    root = 0.5 * (low + high);
  }

  for (let iter = 0; iter < 80; iter++) {
    const { npv, dNpv } = npvAndDeriv(root);
    if (Math.abs(npv) < 1e-6) {
      return root;
    }

    if ((npv > 0 && fLow > 0) || (npv < 0 && fLow < 0)) {
      low = root;
      fLow = npv;
    } else {
      high = root;
      fHigh = npv;
    }

    let next = Math.abs(dNpv) > 1e-12 ? root - npv / dNpv : 0.5 * (low + high);
    if (!Number.isFinite(next) || next <= low || next >= high) {
      next = 0.5 * (low + high);
    }

    if (Math.abs(next - root) < 1e-9) {
      return next;
    }
    root = next;
  }

  return root;
}

interface NormalizedEconomicsParams {
  oilPriceUsdPerBbl: number;
  fixedOpexUsdPerYear: number;
  variableWaterOpexUsdPerBbl: number;
  capexUsd: number;
  royaltyFraction: number;
  taxRate: number;
  discountRate: number;
  economicLimitBpd: number;
}

function buildEconomicsSummary(
  annualBuckets: AnnualBucket[],
  economicLimitDay: number,
  params: NormalizedEconomicsParams,
): EconomicsSummary {
  const buildCashflowsForPrice = (
    oilPrice: number,
  ): {
    npvUsd: number;
    recoverableOilBbl: number;
    totalRevenueUsd: number;
    totalOpexUsd: number;
    cashflows: EconomicsSummary["cashflows"];
  } => {
    const cashflows: EconomicsSummary["cashflows"] = [
      {
        year: 0,
        oilProducedBbl: 0,
        grossRevenueUsd: 0,
        opexUsd: 0,
        capexUsd: params.capexUsd,
        netCashflowUsd: -params.capexUsd,
        discountedCashflowUsd: -params.capexUsd,
      },
    ];

    let recoverableOilBbl = 0;
    let totalRevenueUsd = 0;
    let totalOpexUsd = 0;
    let npvUsd = -params.capexUsd;

    for (const bucket of annualBuckets) {
      const grossRevenueUsd = bucket.oilProducedBbl * oilPrice;
      const royaltyUsd = grossRevenueUsd * params.royaltyFraction;
      const netRevenueUsd = grossRevenueUsd - royaltyUsd;

      const yearFraction = clamp(bucket.activeDays / DAYS_PER_YEAR, 0, 1);
      const fixedOpexUsd = params.fixedOpexUsdPerYear * yearFraction;
      const waterOpexUsd = bucket.waterProducedBbl * params.variableWaterOpexUsdPerBbl;
      const opexUsd = fixedOpexUsd + waterOpexUsd;

      const preTaxCashflow = netRevenueUsd - opexUsd;
      const taxUsd = preTaxCashflow > 0 ? preTaxCashflow * params.taxRate : 0;
      const netCashflowUsd = preTaxCashflow - taxUsd;
      const discountedCashflowUsd = netCashflowUsd / Math.pow(1 + params.discountRate, bucket.year);

      recoverableOilBbl += bucket.oilProducedBbl;
      totalRevenueUsd += grossRevenueUsd;
      totalOpexUsd += opexUsd;
      npvUsd += discountedCashflowUsd;

      cashflows.push({
        year: bucket.year,
        oilProducedBbl: bucket.oilProducedBbl,
        grossRevenueUsd,
        opexUsd,
        capexUsd: 0,
        netCashflowUsd,
        discountedCashflowUsd,
      });
    }

    return { npvUsd, recoverableOilBbl, totalRevenueUsd, totalOpexUsd, cashflows };
  };

  const base = buildCashflowsForPrice(params.oilPriceUsdPerBbl);
  const irr = computeIrr(base.cashflows.map((c) => c.netCashflowUsd));

  // Solve breakeven oil price where NPV(P) = 0
  let breakevenOilPriceUsd = 0;
  if (base.recoverableOilBbl > 1e-6 && params.royaltyFraction < 1 && params.taxRate < 1) {
    let lowP = 0;
    let highP = Math.max(100, params.oilPriceUsdPerBbl * 2);
    while (buildCashflowsForPrice(highP).npvUsd < 0 && highP < 1e7) {
      highP *= 2;
    }
    if (buildCashflowsForPrice(highP).npvUsd >= 0) {
      for (let iter = 0; iter < 64; iter++) {
        const midP = 0.5 * (lowP + highP);
        const midNpv = buildCashflowsForPrice(midP).npvUsd;
        if (Math.abs(midNpv) < 1e-4) {
          lowP = midP;
          highP = midP;
          break;
        }
        if (midNpv < 0) {
          lowP = midP;
        } else {
          highP = midP;
        }
      }
      breakevenOilPriceUsd = 0.5 * (lowP + highP);
    }
  }

  return {
    npvUsd: base.npvUsd,
    irr,
    breakevenOilPriceUsd,
    economicLimitDay,
    recoverableOilBbl: base.recoverableOilBbl,
    totalRevenueUsd: base.totalRevenueUsd,
    totalOpexUsd: base.totalOpexUsd,
    capexUsd: params.capexUsd,
    cashflows: base.cashflows,
  };
}

/**
 * Computes P10, P50, and P90 discounted cash-flow economics from a probabilistic
 * reservoir production profile, enforcing economic limit truncation (`economicLimitBpd`).
 */
export function computeProbabilisticForecastEconomics(
  profile: ProbabilisticStepPoint[],
  economics: EconomicsAssumptions,
): ProbabilisticEconomicsReport {
  const sortedProfile = [...profile].sort((a, b) => a.timeDays - b.timeDays);

  const params: NormalizedEconomicsParams = {
    oilPriceUsdPerBbl: sanitizeNonNegative(economics.oilPriceUsdPerBbl),
    fixedOpexUsdPerYear: sanitizeNonNegative(economics.fixedOpexUsdPerYear),
    variableWaterOpexUsdPerBbl: sanitizeNonNegative(economics.variableWaterOpexUsdPerBbl ?? 0),
    capexUsd: sanitizeNonNegative(economics.capexUsd),
    royaltyFraction: clamp(economics.royaltyFraction ?? 0, 0, 0.9999),
    taxRate: clamp(economics.taxRate ?? 0, 0, 0.9999),
    discountRate: Math.max(0, economics.discountRate ?? 0.1),
    economicLimitBpd: sanitizeNonNegative(economics.economicLimitBpd ?? 0),
  };

  const p10Prod = aggregateAnnualProduction(sortedProfile, (pt) => pt.p10OilRate, params.economicLimitBpd);
  const p50Prod = aggregateAnnualProduction(sortedProfile, (pt) => pt.p50OilRate, params.economicLimitBpd);
  const p90Prod = aggregateAnnualProduction(sortedProfile, (pt) => pt.p90OilRate, params.economicLimitBpd);

  return {
    p10: buildEconomicsSummary(p10Prod.annualBuckets, p10Prod.economicLimitDay, params),
    p50: buildEconomicsSummary(p50Prod.annualBuckets, p50Prod.economicLimitDay, params),
    p90: buildEconomicsSummary(p90Prod.annualBuckets, p90Prod.economicLimitDay, params),
  };
}
