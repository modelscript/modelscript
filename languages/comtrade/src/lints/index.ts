// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Diagnostic Linter for IEEE C37.111 / IEC 60255-24 COMTRADE Records.
 */

import type { ComtradeConfig, ComtradeRecord } from "../types.js";

export interface ComtradeDiagnostic {
  code: string;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  channelName?: string | undefined;
  line?: number | undefined;
  column?: number | undefined;
  endLine?: number | undefined;
  endColumn?: number | undefined;
  tags?: ("unnecessary" | "deprecated")[] | undefined;
}

export const ComtradeErrorCode = {
  EMPTY_RECORD: "CT4001",
  NON_MONOTONIC_TIME: "CT2001",
  CHANNEL_COUNT_MISMATCH: "CT3001",
  ZERO_MULTIPLIER: "CT3001",
  INVALID_LINE_FREQUENCY: "CT3002",
  INDEX_MISMATCH: "CT1001",
  INVALID_SAMPLE_RATE: "CT4001",
} as const;

export const COMTRADE_ERROR_CODES = ComtradeErrorCode;

interface ComtradeSpan {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

function findComtradeLineSpan(lines: string[] | null, line1Based: number, csvFieldIdx?: number): ComtradeSpan {
  const safeLine = Math.max(1, line1Based);
  if (!lines || safeLine > lines.length) {
    return { line: safeLine, column: 1, endLine: safeLine, endColumn: 2 };
  }
  const raw = lines[safeLine - 1] ?? "";
  if (csvFieldIdx !== undefined) {
    let start = 0;
    let current = 0;
    for (let i = 0; i <= raw.length; i++) {
      if (i === raw.length || raw[i] === ",") {
        if (current === csvFieldIdx) {
          const seg = raw.slice(start, i);
          const trimmed = seg.trim();
          if (trimmed.length > 0) {
            const lead = seg.length - seg.trimStart().length;
            const col = start + lead + 1;
            return { line: safeLine, column: col, endLine: safeLine, endColumn: col + trimmed.length };
          }
          break;
        }
        current++;
        start = i + 1;
      }
    }
  }
  const trimmed = raw.trim();
  const lead = raw.search(/\S/);
  if (lead >= 0 && trimmed.length > 0) {
    const col = lead + 1;
    return { line: safeLine, column: col, endLine: safeLine, endColumn: col + trimmed.length };
  }
  return { line: safeLine, column: 1, endLine: safeLine, endColumn: Math.max(2, raw.trimEnd().length + 1) };
}

/**
 * Validates a ComtradeConfig schema for standard compliance.
 */
export function lintComtradeCfg(cfg: ComtradeConfig): ComtradeDiagnostic[] {
  const diagnostics: ComtradeDiagnostic[] = [];
  const lines = cfg.rawText !== undefined ? cfg.rawText.split(/\r?\n/) : null;

  const analogs = cfg.analogChannels ?? cfg.analogs ?? [];
  const digitals = cfg.digitalChannels ?? cfg.digitals ?? [];
  const nAnalog = cfg.analogCount ?? analogs.length;
  const nDigital = cfg.digitalCount ?? digitals.length;
  const nTotal = cfg.totalChannels ?? nAnalog + nDigital;

  // CT1001: Header total channels mismatch
  if (nTotal !== nAnalog + nDigital) {
    diagnostics.push({
      code: ComtradeErrorCode.INDEX_MISMATCH,
      rule: "index-mismatch",
      severity: "error",
      message: `Declared total channels (${nTotal}) does not match sum of analog (${nAnalog}) + digital (${nDigital}) channels.`,
      ...findComtradeLineSpan(lines, 2, 0),
    });
  }

  // CT3002: Line frequency validation
  const lineFreq = cfg.lineFrequencyHz ?? cfg.nominalFrequency ?? 60;
  if (lineFreq <= 0) {
    const freqLine = 3 + nAnalog + nDigital;
    diagnostics.push({
      code: ComtradeErrorCode.INVALID_LINE_FREQUENCY,
      rule: "invalid-line-frequency",
      severity: "error",
      message: `Invalid non-positive line frequency (${lineFreq} Hz). Expected 50 or 60 Hz.`,
      ...findComtradeLineSpan(lines, freqLine),
    });
  }

  // CT4001: Sampling rates validation
  const rates = cfg.samplingRates ?? cfg.sampleRates ?? [];
  if (rates.length === 0) {
    const rateLine = 4 + nAnalog + nDigital;
    diagnostics.push({
      code: ComtradeErrorCode.INVALID_SAMPLE_RATE,
      rule: "invalid-sample-rate",
      severity: "error",
      message: "No sampling rates defined in COMTRADE configuration.",
      ...findComtradeLineSpan(lines, rateLine),
    });
  } else {
    for (let r = 0; r < rates.length; r++) {
      const rateHz = rates[r]!.rateHz ?? rates[r]!.rate ?? 0;
      if (rateHz <= 0) {
        const rateLine = 5 + nAnalog + nDigital + r;
        diagnostics.push({
          code: ComtradeErrorCode.INVALID_SAMPLE_RATE,
          rule: "invalid-sample-rate",
          severity: "error",
          message: `Sampling rate at index ${r} must be strictly positive (got ${rateHz} Hz).`,
          ...findComtradeLineSpan(lines, rateLine, 0),
        });
      }
    }
  }

  // Check analog multiplier
  for (let i = 0; i < analogs.length; i++) {
    const ch = analogs[i]!;
    const multA = ch.multiplierA ?? ch.a ?? 1.0;
    if (multA === 0) {
      const chLine = ch.line ?? 3 + i;
      diagnostics.push({
        code: ComtradeErrorCode.ZERO_MULTIPLIER,
        rule: "zero-multiplier",
        severity: "warning",
        message: `Analog channel '${ch.name ?? ch.chId}' has zero multiplier A=0.0. Measurements will be flat offset.`,
        channelName: ch.name ?? ch.chId,
        ...findComtradeLineSpan(lines, chLine, 5),
      });
    }
  }

  return diagnostics;
}

/**
 * Validates a ComtradeRecord for standard compliance, sampling monotonicity, and scaling sanity.
 */
export function lintComtradeRecord(record: ComtradeRecord): ComtradeDiagnostic[] {
  const cfg = record.config ?? record.cfg;
  const diagnostics: ComtradeDiagnostic[] = cfg ? lintComtradeCfg(cfg) : [];
  const lines = cfg?.rawText !== undefined ? cfg.rawText.split(/\r?\n/) : null;

  const times = record.timeSec ?? record.timestamps ?? [];
  const nSamples = times.length;

  if (nSamples === 0) {
    diagnostics.push({
      code: ComtradeErrorCode.EMPTY_RECORD,
      rule: "empty-record",
      severity: "error",
      message: "COMTRADE record contains zero time samples.",
      ...findComtradeLineSpan(lines, 1),
    });
    return diagnostics;
  }

  // CT2001: Timestamp monotonicity
  for (let i = 1; i < nSamples; i++) {
    if (times[i]! < times[i - 1]!) {
      diagnostics.push({
        code: ComtradeErrorCode.NON_MONOTONIC_TIME,
        rule: "non-monotonic-time",
        severity: "error",
        message: `Retrograde/non-monotonic timestamp at sample ${i}: t[${i}]=${times[i]} < t[${i - 1}]=${times[i - 1]}.`,
        ...findComtradeLineSpan(lines, 1),
      });
      break;
    }
  }

  // CT3001: Channel count mismatch in data
  if (cfg) {
    const expectedAnalogs = cfg.analogCount ?? (cfg.analogChannels ?? cfg.analogs ?? []).length;
    if (Array.isArray(record.analogData) && record.analogData.length !== expectedAnalogs) {
      diagnostics.push({
        code: ComtradeErrorCode.CHANNEL_COUNT_MISMATCH,
        rule: "channel-count-mismatch",
        severity: "error",
        message: `Analog data channel series count (${record.analogData.length}) does not match CFG analog count (${expectedAnalogs}).`,
        ...findComtradeLineSpan(lines, 2, 1),
      });
    }

    const expectedDigitals = cfg.digitalCount ?? (cfg.digitalChannels ?? cfg.digitals ?? []).length;
    if (Array.isArray(record.digitalData) && record.digitalData.length !== expectedDigitals) {
      diagnostics.push({
        code: ComtradeErrorCode.CHANNEL_COUNT_MISMATCH,
        rule: "channel-count-mismatch",
        severity: "error",
        message: `Digital data channel series count (${record.digitalData.length}) does not match CFG digital count (${expectedDigitals}).`,
        ...findComtradeLineSpan(lines, 2, 2),
      });
    }
  }

  return diagnostics;
}
