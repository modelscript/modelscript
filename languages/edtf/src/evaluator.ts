// SPDX-License-Identifier: AGPL-3.0-or-later

import {
  cstToEdtfDocument,
  parseEdtfSource,
  type EdtfAstItem,
  type EdtfDateAst,
  type EdtfDateOrBound,
  type GenericSyntaxNode,
} from "./ast.js";

export type EdtfKind = "date" | "interval" | "set" | "list" | "open" | "unknown";
export type EdtfPrecision = "year" | "month" | "day" | "season" | "mixed" | "open";

export interface EdtfEvaluationResult {
  readonly source: string;
  readonly kind: EdtfKind;
  readonly minYear: number | null;
  readonly maxYear: number | null;
  readonly minDate: string | null;
  readonly maxDate: string | null;
  readonly uncertain: boolean;
  readonly approximate: boolean;
  readonly unspecified: boolean;
  readonly precision: EdtfPrecision;
  readonly season?: "spring" | "summer" | "autumn" | "winter" | undefined;
  readonly start?: EdtfEvaluationResult | undefined;
  readonly end?: EdtfEvaluationResult | undefined;
  readonly members?: readonly EdtfEvaluationResult[] | undefined;
}

const SEASON_MAP: Readonly<
  Record<
    number,
    { name: "spring" | "summer" | "autumn" | "winter"; minMonth: number; maxMonth: number; maxDay: number }
  >
> = {
  21: { name: "spring", minMonth: 3, maxMonth: 5, maxDay: 31 },
  22: { name: "summer", minMonth: 6, maxMonth: 8, maxDay: 31 },
  23: { name: "autumn", minMonth: 9, maxMonth: 11, maxDay: 30 },
  24: { name: "winter", minMonth: 12, maxMonth: 12, maxDay: 31 },
};

function isLeapYear(year: number): boolean {
  return (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
}

function maxDaysInMonth(year: number | null, month: number): number {
  if (month === 2) {
    if (year === null) return 29;
    return isLeapYear(year) ? 29 : 28;
  }
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

function formatYear(y: number): string {
  if (y < 0) return `-${String(Math.abs(y)).padStart(4, "0")}`;
  return String(y).padStart(4, "0");
}

function formatIsoDate(year: number, month: number, day: number): string {
  return `${formatYear(year)}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function evaluateDateAst(date: EdtfDateAst): EdtfEvaluationResult {
  const qualChars = date.qualifiers.map((q) => q.raw).join("");
  const uncertain = qualChars.includes("?") || qualChars.includes("%");
  const approximate = qualChars.includes("~") || qualChars.includes("%");
  const unspecified =
    date.yearText.includes("X") || (date.monthText?.includes("X") ?? false) || (date.dayText?.includes("X") ?? false);

  if (date.isLongYear) {
    const y = Number.parseInt(date.yearText, 10);
    const validY = Number.isFinite(y) ? y : null;
    return {
      source: date.raw,
      kind: "date",
      minYear: validY,
      maxYear: validY,
      minDate: validY !== null ? formatIsoDate(validY, 1, 1) : null,
      maxDate: validY !== null ? formatIsoDate(validY, 12, 31) : null,
      uncertain,
      approximate,
      unspecified: false,
      precision: "year",
    };
  }

  const minYear = Number.parseInt(date.yearText.replace(/X/g, date.negative ? "9" : "0"), 10);
  const maxYear = Number.parseInt(date.yearText.replace(/X/g, date.negative ? "0" : "9"), 10);
  if (!Number.isFinite(minYear) || !Number.isFinite(maxYear)) {
    return {
      source: date.raw,
      kind: "date",
      minYear: null,
      maxYear: null,
      minDate: null,
      maxDate: null,
      uncertain,
      approximate,
      unspecified,
      precision: "year",
    };
  }

  let precision: EdtfPrecision = "year";
  let seasonName: "spring" | "summer" | "autumn" | "winter" | undefined;
  let minMonth = 1;
  let maxMonth = 12;

  if (date.monthText !== undefined) {
    precision = "month";
    if (!date.monthText.includes("X")) {
      const m = Number.parseInt(date.monthText, 10);
      const season = SEASON_MAP[m];
      if (season) {
        precision = "season";
        seasonName = season.name;
        minMonth = season.minMonth;
        maxMonth = season.maxMonth;
      } else {
        minMonth = Math.max(1, Math.min(12, m));
        maxMonth = minMonth;
      }
    } else {
      minMonth = Math.max(1, Number.parseInt(date.monthText.replace(/X/g, "0"), 10));
      maxMonth = Math.min(12, Number.parseInt(date.monthText.replace(/X/g, "9"), 10));
    }
  }

  let minDay = 1;
  let maxDay = maxDaysInMonth(maxYear, maxMonth);

  if (date.dayText !== undefined) {
    precision = "day";
    if (!date.dayText.includes("X")) {
      const d = Number.parseInt(date.dayText, 10);
      minDay = Math.max(1, d);
      maxDay = Math.min(maxDaysInMonth(maxYear, maxMonth), d);
    } else {
      minDay = Math.max(1, Number.parseInt(date.dayText.replace(/X/g, "0"), 10));
      maxDay = Math.min(maxDaysInMonth(maxYear, maxMonth), Number.parseInt(date.dayText.replace(/X/g, "9"), 10));
    }
  }

  return {
    source: date.raw,
    kind: "date",
    minYear,
    maxYear,
    minDate: formatIsoDate(minYear, minMonth, minDay),
    maxDate: formatIsoDate(maxYear, maxMonth, maxDay),
    uncertain,
    approximate,
    unspecified,
    precision,
    ...(seasonName ? { season: seasonName } : {}),
  };
}

function evaluateBoundAst(bound: EdtfDateOrBound): EdtfEvaluationResult {
  if (bound.kind === "date") return evaluateDateAst(bound);
  return {
    source: bound.raw,
    kind: bound.kind,
    minYear: null,
    maxYear: null,
    minDate: null,
    maxDate: null,
    uncertain: false,
    approximate: false,
    unspecified: false,
    precision: "open",
  };
}

function minNullable(values: ReadonlyArray<number | null>): number | null {
  const nums = values.filter((v): v is number => v !== null);
  return nums.length > 0 ? Math.min(...nums) : null;
}

function maxNullable(values: ReadonlyArray<number | null>): number | null {
  const nums = values.filter((v): v is number => v !== null);
  return nums.length > 0 ? Math.max(...nums) : null;
}

function minDateStr(values: ReadonlyArray<string | null>): string | null {
  const strs = values.filter((v): v is string => v !== null);
  if (strs.length === 0) return null;
  return strs.reduce((a, b) => (a <= b ? a : b));
}

function maxDateStr(values: ReadonlyArray<string | null>): string | null {
  const strs = values.filter((v): v is string => v !== null);
  if (strs.length === 0) return null;
  return strs.reduce((a, b) => (a >= b ? a : b));
}

export function evaluateEdtfItem(item: EdtfAstItem): EdtfEvaluationResult {
  if (item.kind === "date") {
    return evaluateDateAst(item);
  }
  if (item.kind === "interval") {
    const start = evaluateBoundAst(item.start);
    const end = evaluateBoundAst(item.end);
    return {
      source: item.raw,
      kind: "interval",
      minYear: start.minYear,
      maxYear: end.maxYear,
      minDate: start.minDate,
      maxDate: end.maxDate,
      uncertain: start.uncertain || end.uncertain,
      approximate: start.approximate || end.approximate,
      unspecified: start.unspecified || end.unspecified,
      precision: start.precision === end.precision ? start.precision : "mixed",
      start,
      end,
    };
  }

  // set or list
  const evaluatedMembers: EdtfEvaluationResult[] = item.members.map((m) => {
    if (m.kind === "date") return evaluateDateAst(m);
    const start = evaluateBoundAst(m.start);
    const end = evaluateBoundAst(m.end);
    return {
      source: m.raw,
      kind: "interval",
      minYear: start.minYear,
      maxYear: end.maxYear,
      minDate: start.minDate,
      maxDate: end.maxDate,
      uncertain: start.uncertain || end.uncertain,
      approximate: start.approximate || end.approximate,
      unspecified: start.unspecified || end.unspecified,
      precision: start.precision === end.precision ? start.precision : "mixed",
      start,
      end,
    };
  });

  const hasOpenStart = evaluatedMembers.some((m) => m.minYear === null);
  const hasOpenEnd = evaluatedMembers.some((m) => m.maxYear === null);

  return {
    source: item.raw,
    kind: item.kind,
    minYear: hasOpenStart ? null : minNullable(evaluatedMembers.map((m) => m.minYear)),
    maxYear: hasOpenEnd ? null : maxNullable(evaluatedMembers.map((m) => m.maxYear)),
    minDate: hasOpenStart ? null : minDateStr(evaluatedMembers.map((m) => m.minDate)),
    maxDate: hasOpenEnd ? null : maxDateStr(evaluatedMembers.map((m) => m.maxDate)),
    uncertain: evaluatedMembers.some((m) => m.uncertain),
    approximate: evaluatedMembers.some((m) => m.approximate),
    unspecified: evaluatedMembers.some((m) => m.unspecified),
    precision: "mixed",
    members: evaluatedMembers,
  };
}

/**
 * Evaluates a single ISO 8601-2 EDTF expression into normalized interval bounds and uncertainty flags.
 */
export function evaluateEdtf(source: string): EdtfEvaluationResult {
  const doc = parseEdtfSource(source);
  const first = doc.items[0];
  if (!first) {
    return {
      source: source.trim(),
      kind: "unknown",
      minYear: null,
      maxYear: null,
      minDate: null,
      maxDate: null,
      uncertain: false,
      approximate: false,
      unspecified: false,
      precision: "open",
    };
  }
  return evaluateEdtfItem(first);
}

/**
 * Evaluates every EDTF expression in a multi-line `.edtf` document.
 */
export function evaluateEdtfDocument(source: string): EdtfEvaluationResult[] {
  return parseEdtfSource(source).items.map(evaluateEdtfItem);
}

/**
 * Evaluates every EDTF expression in a parsed `@modelscript/edtf` WASM GLR CST.
 */
export function evaluateEdtfCst(rootNode: GenericSyntaxNode, sourceText?: string): EdtfEvaluationResult[] {
  return cstToEdtfDocument(rootNode, sourceText).items.map(evaluateEdtfItem);
}
