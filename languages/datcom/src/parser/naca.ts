// SPDX-License-Identifier: AGPL-3.0-or-later

export interface ParsedNacaDesignation {
  series: 4 | 5 | 6;
  /** Core airfoil designation (e.g. "0012", "23012", "64A204", "64-210"). */
  designation: string;
  /** Design lift coefficient (tenths for 6-series, 0.15*L for 5-series). */
  clDesign: number;
  /** Maximum camber fraction. */
  maxCamber: number;
  /** Thickness-to-chord ratio (t/c). */
  thicknessRatio: number;
  /** Optional NACA 6-series mean-line loading parameter `A=...`. */
  meanLineA?: number | undefined;
}

const NACA_6_RE = /^(6\d(?:,?\d)?[-A-Z]?(\d)(\d{2}))(?:\s*(?:,\s*|\s+)A\s*=\s*([+-]?(?:\d+\.?\d*|\.\d+)))?$/;

/**
 * Parses a NACA 4-, 5-, or 6-series designation string (such as `"2412"`, `"23012"`,
 * `"64A204"`, `"64A204 A=0.8"`, `"64-210"`, `"63,1-012"`).
 * If `expectedSeries` is provided, requires the designation to match that series.
 */
export function parseNacaDesignation(rawDesignation: string, expectedSeries?: number): ParsedNacaDesignation | null {
  let clean = rawDesignation.trim().toUpperCase();
  const cardPrefix = clean.match(/^NACA[\s-]+([WHVF])[\s-]+(\d)[\s-]+(.+)$/);
  if (cardPrefix) {
    const cardSeries = parseInt(cardPrefix[2]!, 10);
    if (expectedSeries !== undefined && expectedSeries !== cardSeries) {
      return null;
    }
    expectedSeries = cardSeries;
    clean = cardPrefix[3]!.trim();
  }

  // 4-series: MPTT (e.g. 0012, 2412)
  if ((expectedSeries === undefined || expectedSeries === 4) && /^\d{4}$/.test(clean)) {
    const m = parseInt(clean[0]!, 10) / 100;
    const tc = Math.max(0.03, Math.min(0.3, parseInt(clean.slice(2, 4), 10) / 100));
    return {
      series: 4,
      designation: clean,
      clDesign: 0,
      maxCamber: m,
      thicknessRatio: tc,
    };
  }

  // 6-series: 6x[a|A|-]ytt [A=val] (check before 5-series when series is unspecified and starts with '6')
  if (expectedSeries === 6 || (expectedSeries === undefined && clean.startsWith("6"))) {
    const m6 = clean.match(NACA_6_RE);
    if (m6) {
      const clDesign = parseInt(m6[2]!, 10) * 0.1;
      const tc = Math.max(0.03, Math.min(0.3, parseInt(m6[3]!, 10) / 100));
      const meanLineA = m6[4] !== undefined ? Number(m6[4]) : undefined;
      if (meanLineA !== undefined && !Number.isFinite(meanLineA)) {
        return null;
      }
      return {
        series: 6,
        designation: m6[1]!,
        clDesign,
        maxCamber: clDesign * 0.05,
        thicknessRatio: tc,
        ...(meanLineA !== undefined ? { meanLineA } : {}),
      };
    }
  }

  // 5-series: LPQTT (e.g. 23012)
  if ((expectedSeries === undefined || expectedSeries === 5) && /^\d{5}$/.test(clean)) {
    const clDesign = parseInt(clean[0]!, 10) * 0.15;
    const tc = Math.max(0.03, Math.min(0.3, parseInt(clean.slice(3, 5), 10) / 100));
    return {
      series: 5,
      designation: clean,
      clDesign,
      maxCamber: clDesign * 0.06,
      thicknessRatio: tc,
    };
  }

  return null;
}

/**
 * Checks whether a NACA airfoil designation is valid for the given series (`4`, `5`, or `6`).
 */
export function isValidNacaDesignation(series: number, designation: string): boolean {
  if (series !== 4 && series !== 5 && series !== 6) return false;
  return parseNacaDesignation(designation, series) !== null;
}
