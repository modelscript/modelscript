// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * ARINC 429 avionics bus schema and 32-bit word linter (`A4291001`–`A4295006`).
 */

import { Arinc429ErrorCode } from "../errors.js";
import { decodeArinc429Word } from "../parser/codec.js";
import { analyzeBusUtilization, findLabelDef } from "../solver/index.js";
import type { Arinc429Diagnostic, Arinc429Document } from "../types.js";

export { Arinc429ErrorCode };

interface SpanResult {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

function findNonWsLineSpan(lines: string[] | null, line: number, token?: string): SpanResult {
  if (!lines || line < 1 || line > lines.length) {
    return {
      line,
      column: 1,
      endLine: line,
      endColumn: token ? 1 + token.length : 2,
    };
  }
  const raw = lines[line - 1] ?? "";
  const hashIdx = raw.indexOf("#");
  const codePart = hashIdx >= 0 ? raw.slice(0, hashIdx) : raw;
  const trimmed = codePart.trim();
  const baseLead = codePart.search(/\S/);

  if (token) {
    const escaped = token.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const m = new RegExp(`(?<!\\S)${escaped}(?!\\S)|${escaped}`, "i").exec(codePart);
    if (m && m.index !== undefined) {
      const col = m.index + 1;
      return {
        line,
        column: col,
        endLine: line,
        endColumn: col + m[0].length,
      };
    }
  }

  if (baseLead >= 0 && trimmed.length > 0) {
    const col = baseLead + 1;
    return {
      line,
      column: col,
      endLine: line,
      endColumn: col + trimmed.length,
    };
  }
  return {
    line,
    column: 1,
    endLine: line,
    endColumn: Math.max(2, raw.trimEnd().length + 1),
  };
}

function findDirectiveLine(lines: string[] | null, pattern: RegExp): number {
  if (!lines) return 1;
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i] ?? "";
    const body = (raw.includes("#") ? raw.slice(0, raw.indexOf("#")) : raw).trim();
    if (body && pattern.test(body)) return i + 1;
  }
  for (let i = 0; i < lines.length; i++) {
    if ((lines[i] ?? "").trim().length > 0) return i + 1;
  }
  return 1;
}

/**
 * Runs all ARINC 429 lint rules (`A4291001`–`A4295006`) on a parsed document.
 */
export function lintArinc429(doc: Arinc429Document): Arinc429Diagnostic[] {
  const diagnostics: Arinc429Diagnostic[] = [];
  const lines = doc.rawText !== undefined ? doc.rawText.split(/\r?\n/) : null;

  // 1. Syntax errors (A4291001)
  for (const err of doc.parseErrors) {
    const span = findNonWsLineSpan(lines, err.line);
    const col = err.column > 1 ? err.column : span.column;
    const endCol = err.endColumn ?? Math.max(col + 1, span.endColumn);
    diagnostics.push({
      code: Arinc429ErrorCode.SYNTAX_ERROR.code,
      rule: Arinc429ErrorCode.SYNTAX_ERROR.rule,
      severity: Arinc429ErrorCode.SYNTAX_ERROR.severity,
      message: Arinc429ErrorCode.SYNTAX_ERROR.message(err.message),
      line: err.line,
      column: col,
      endLine: err.line,
      endColumn: endCol,
    });
  }

  // 2. Missing explicit bus rate (A4295006)
  if (!doc.rateExplicit && (doc.labels.length > 0 || doc.frames.length > 0)) {
    const busLine = findDirectiveLine(lines, /^BUS\b/i);
    const span = findNonWsLineSpan(lines, busLine);
    diagnostics.push({
      code: Arinc429ErrorCode.MISSING_BUS_RATE.code,
      rule: Arinc429ErrorCode.MISSING_BUS_RATE.rule,
      severity: Arinc429ErrorCode.MISSING_BUS_RATE.severity,
      message: Arinc429ErrorCode.MISSING_BUS_RATE.message(doc.busName),
      ...span,
    });
  }

  // 3. Label schema checks: octal validity (A4292001), SDI bounds (A4295005), duplicates (A4292002)
  const seenLabels = new Set<string>();
  for (const label of doc.labels) {
    const line = label.line ?? 1;

    if (Number.isNaN(label.labelValue) || label.labelValue < 1 || label.labelValue > 0o377) {
      const span = findNonWsLineSpan(lines, line, label.labelOctal);
      diagnostics.push({
        code: Arinc429ErrorCode.INVALID_OCTAL_LABEL.code,
        rule: Arinc429ErrorCode.INVALID_OCTAL_LABEL.rule,
        severity: Arinc429ErrorCode.INVALID_OCTAL_LABEL.severity,
        message: Arinc429ErrorCode.INVALID_OCTAL_LABEL.message(label.labelOctal),
        ...span,
        labelOctal: label.labelOctal,
      });
    } else {
      const sdiKey = label.sdi !== undefined ? String(label.sdi) : "*";
      const dupKey = `${label.labelOctal}:${sdiKey}`;
      if (seenLabels.has(dupKey)) {
        const span = findNonWsLineSpan(lines, line, label.labelOctal);
        diagnostics.push({
          code: Arinc429ErrorCode.DUPLICATE_LABEL.code,
          rule: Arinc429ErrorCode.DUPLICATE_LABEL.rule,
          severity: Arinc429ErrorCode.DUPLICATE_LABEL.severity,
          message: Arinc429ErrorCode.DUPLICATE_LABEL.message(label.labelOctal, sdiKey),
          ...span,
          labelOctal: label.labelOctal,
        });
      } else {
        seenLabels.add(dupKey);
      }
    }

    if (label.sdi !== undefined && (label.sdi < 0 || label.sdi > 3)) {
      const span = findNonWsLineSpan(lines, line, `SDI ${label.sdi}`);
      diagnostics.push({
        code: Arinc429ErrorCode.INVALID_SDI.code,
        rule: Arinc429ErrorCode.INVALID_SDI.rule,
        severity: Arinc429ErrorCode.INVALID_SDI.severity,
        message: Arinc429ErrorCode.INVALID_SDI.message(String(label.sdi), label.labelOctal),
        ...span,
        labelOctal: label.labelOctal,
      });
    }
  }

  // 4. Bus bandwidth utilization checks (A4295001 > 100%, A4295002 > 80%)
  const util = analyzeBusUtilization(doc);
  if (util.utilizationPct > 100) {
    const targetLine = findDirectiveLine(lines, /^(?:RATE|BUS)\b/i);
    const span = findNonWsLineSpan(lines, targetLine);
    diagnostics.push({
      code: Arinc429ErrorCode.BUS_BANDWIDTH_EXCEEDED.code,
      rule: Arinc429ErrorCode.BUS_BANDWIDTH_EXCEEDED.rule,
      severity: Arinc429ErrorCode.BUS_BANDWIDTH_EXCEEDED.severity,
      message: Arinc429ErrorCode.BUS_BANDWIDTH_EXCEEDED.message(
        util.utilizationPct.toFixed(1),
        util.rate,
        String(util.bitRateBps),
      ),
      ...span,
    });
  } else if (util.utilizationPct > 80) {
    const targetLine = findDirectiveLine(lines, /^(?:RATE|BUS)\b/i);
    const span = findNonWsLineSpan(lines, targetLine);
    diagnostics.push({
      code: Arinc429ErrorCode.BUS_BANDWIDTH_HIGH.code,
      rule: Arinc429ErrorCode.BUS_BANDWIDTH_HIGH.rule,
      severity: Arinc429ErrorCode.BUS_BANDWIDTH_HIGH.severity,
      message: Arinc429ErrorCode.BUS_BANDWIDTH_HIGH.message(util.utilizationPct.toFixed(1), util.rate),
      ...span,
    });
  }

  // 5. Trace word checks: parity (A4293001), BCD nibbles (A4293002), SSM FW/NCD (A4294001/A4294002),
  //    unknown label (A4295003), range exceeded (A4295004)
  for (const frame of doc.frames) {
    const line = frame.line ?? 1;
    const prelim = decodeArinc429Word(frame.rawWord);
    const labelDef = findLabelDef(doc, prelim.labelOctal, prelim.sdi);
    const decoded = labelDef ? decodeArinc429Word(frame.rawWord, labelDef) : prelim;
    const hexSpan = findNonWsLineSpan(lines, line, decoded.rawHex);

    // Odd parity check
    if (!decoded.parityValid) {
      diagnostics.push({
        code: Arinc429ErrorCode.PARITY_ERROR.code,
        rule: Arinc429ErrorCode.PARITY_ERROR.rule,
        severity: Arinc429ErrorCode.PARITY_ERROR.severity,
        message: Arinc429ErrorCode.PARITY_ERROR.message(decoded.rawHex, decoded.labelOctal),
        ...hexSpan,
        labelOctal: decoded.labelOctal,
      });
    }

    // Undeclared label when bus schema defines labels
    if (doc.labels.length > 0 && !labelDef) {
      diagnostics.push({
        code: Arinc429ErrorCode.UNKNOWN_WORD_LABEL.code,
        rule: Arinc429ErrorCode.UNKNOWN_WORD_LABEL.rule,
        severity: Arinc429ErrorCode.UNKNOWN_WORD_LABEL.severity,
        message: Arinc429ErrorCode.UNKNOWN_WORD_LABEL.message(decoded.labelOctal, decoded.rawHex),
        ...hexSpan,
        labelOctal: decoded.labelOctal,
      });
    }

    // BCD nibble validity check
    if (decoded.encoding === "BCD" && !decoded.bcdValid) {
      diagnostics.push({
        code: Arinc429ErrorCode.INVALID_BCD_NIBBLE.code,
        rule: Arinc429ErrorCode.INVALID_BCD_NIBBLE.rule,
        severity: Arinc429ErrorCode.INVALID_BCD_NIBBLE.severity,
        message: Arinc429ErrorCode.INVALID_BCD_NIBBLE.message(decoded.rawHex, decoded.invalidBcdDigits.join(", ")),
        ...hexSpan,
        labelOctal: decoded.labelOctal,
      });
    }

    // SSM Failure Warning / No Computed Data
    if (decoded.ssmMeaning === "FAILURE_WARNING") {
      diagnostics.push({
        code: Arinc429ErrorCode.SSM_FAILURE_WARNING.code,
        rule: Arinc429ErrorCode.SSM_FAILURE_WARNING.rule,
        severity: Arinc429ErrorCode.SSM_FAILURE_WARNING.severity,
        message: Arinc429ErrorCode.SSM_FAILURE_WARNING.message(decoded.rawHex, decoded.labelOctal),
        ...hexSpan,
        labelOctal: decoded.labelOctal,
      });
    } else if (decoded.ssmMeaning === "NO_COMPUTED_DATA") {
      diagnostics.push({
        code: Arinc429ErrorCode.SSM_NO_COMPUTED_DATA.code,
        rule: Arinc429ErrorCode.SSM_NO_COMPUTED_DATA.rule,
        severity: Arinc429ErrorCode.SSM_NO_COMPUTED_DATA.severity,
        message: Arinc429ErrorCode.SSM_NO_COMPUTED_DATA.message(decoded.rawHex, decoded.labelOctal),
        ...hexSpan,
        labelOctal: decoded.labelOctal,
      });
    }

    // Engineering range check
    if (
      labelDef?.range !== undefined &&
      decoded.encoding !== "DISCRETE" &&
      Math.abs(decoded.engineeringValue) > labelDef.range * 1.0001
    ) {
      diagnostics.push({
        code: Arinc429ErrorCode.RANGE_EXCEEDED.code,
        rule: Arinc429ErrorCode.RANGE_EXCEEDED.rule,
        severity: Arinc429ErrorCode.RANGE_EXCEEDED.severity,
        message: Arinc429ErrorCode.RANGE_EXCEEDED.message(
          decoded.labelOctal,
          decoded.engineeringValue.toFixed(3),
          String(labelDef.range),
        ),
        ...hexSpan,
        labelOctal: decoded.labelOctal,
      });
    }
  }

  return diagnostics;
}
