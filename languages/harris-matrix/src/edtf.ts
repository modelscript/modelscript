// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Closed/open numeric year interval parsed from an EDTF (ISO 8601-2) string.
 * Astronomical year numbering is used (`0` = 1 BCE, `-450` = 451 BCE).
 */
export interface EdtfYearRange {
  readonly raw: string;
  readonly minYear: number;
  readonly maxYear: number;
}

function parseSingleEdtfBound(expr: string): { minYear: number; maxYear: number } | null {
  let s = expr.trim();
  if (!s) return null;

  // Strip trailing EDTF qualification flags (?, ~, %)
  s = s.replace(/[?~%]+$/, "");
  if (!s) return null;

  // Handle year with unspecified digits (e.g., 192X, 19XX, -04XX)
  const unspecMatch = /^([+-]?)([0-9Xx]{3,})$/.exec(s);
  if (unspecMatch && /[Xx]/.test(unspecMatch[2]!)) {
    const sign = unspecMatch[1] === "-" ? -1 : 1;
    const digits = unspecMatch[2]!;
    const minDigits = digits.replace(/[Xx]/g, "0");
    const maxDigits = digits.replace(/[Xx]/g, "9");
    const a = sign * Number.parseInt(minDigits, 10);
    const b = sign * Number.parseInt(maxDigits, 10);
    return { minYear: Math.min(a, b), maxYear: Math.max(a, b) };
  }

  // Handle YYYY, YYYY-MM, YYYY-MM-DD (optional leading sign)
  const dateMatch = /^([+-]?\d{1,6})(?:-(\d{2}|[Xx]{2})(?:-(\d{2}|[Xx]{2}))?)?$/.exec(s);
  if (!dateMatch) return null;

  const year = Number.parseInt(dateMatch[1]!, 10);
  if (!Number.isFinite(year)) return null;

  const monthRaw = dateMatch[2];
  const dayRaw = dateMatch[3];
  if (!monthRaw) {
    return { minYear: year, maxYear: year };
  }

  if (/[Xx]/.test(monthRaw)) {
    return { minYear: year, maxYear: year + 11 / 12 + 30 / 372 };
  }
  const month = Number.parseInt(monthRaw, 10);
  if (month < 1 || month > 12) return null;

  if (!dayRaw) {
    const base = year + (month - 1) / 12;
    return { minYear: base, maxYear: base + 30 / 372 };
  }
  if (/[Xx]/.test(dayRaw)) {
    const base = year + (month - 1) / 12;
    return { minYear: base, maxYear: base + 30 / 372 };
  }
  const day = Number.parseInt(dayRaw, 10);
  if (day < 1 || day > 31) return null;
  const exact = year + (month - 1) / 12 + (day - 1) / 372;
  return { minYear: exact, maxYear: exact };
}

/**
 * Parses an EDTF expression (single date, uncertain/unspecified year, or `start/end` interval)
 * into a comparable `[minYear, maxYear]` interval. Returns `null` if unparseable.
 */
export function parseEdtfRange(raw: string | undefined): EdtfYearRange | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  // Interval: left/right
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx !== -1) {
    const leftRaw = trimmed.slice(0, slashIdx).trim();
    const rightRaw = trimmed.slice(slashIdx + 1).trim();
    const minYear = leftRaw === ".." || leftRaw === "" ? -Infinity : (parseSingleEdtfBound(leftRaw)?.minYear ?? null);
    const maxYear = rightRaw === ".." || rightRaw === "" ? Infinity : (parseSingleEdtfBound(rightRaw)?.maxYear ?? null);
    if (minYear === null || maxYear === null) return null;
    if (minYear === -Infinity && maxYear === Infinity) return null;
    return {
      raw: trimmed,
      minYear: Math.min(minYear, maxYear),
      maxYear: Math.max(minYear, maxYear),
    };
  }

  // Set/list notation: [a,b] or {a,b}
  if ((trimmed.startsWith("[") && trimmed.endsWith("]")) || (trimmed.startsWith("{") && trimmed.endsWith("}"))) {
    const inner = trimmed.slice(1, -1).trim();
    const parts = inner
      .split(",")
      .map((p) => p.trim())
      .filter(Boolean);
    if (parts.length === 0) return null;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const p of parts) {
      const b = parseSingleEdtfBound(p);
      if (!b) return null;
      if (b.minYear < minY) minY = b.minYear;
      if (b.maxYear > maxY) maxY = b.maxYear;
    }
    return { raw: trimmed, minYear: minY, maxYear: maxY };
  }

  const single = parseSingleEdtfBound(trimmed);
  if (!single) return null;
  return { raw: trimmed, minYear: single.minYear, maxYear: single.maxYear };
}
