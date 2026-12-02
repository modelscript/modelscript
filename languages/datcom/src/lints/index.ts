// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Semantic and structural lint rules for USAF Stability and Control Digital DATCOM (`DAT1001`–`DAT5006`).
 */

import { DatcomErrorCode, type DatcomDiagnostic } from "../errors.js";
import { isValidNacaDesignation } from "../parser/naca.js";
import { solveDatcomCase } from "../solver/aero-solver.js";
import { KNOWN_NAMELIST_GROUPS, type DatcomCase, type DatcomDeck, type PlanformParams } from "../types.js";

export { DatcomErrorCode, type DatcomDiagnostic };

const KNOWN_GROUPS_SET = new Set<string>(KNOWN_NAMELIST_GROUPS);

interface DatcomSpan {
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
}

function findDatcomSpan(
  lines: string[] | null,
  startLine: number | undefined,
  maxLookaheadLines: number,
  ...patterns: Array<RegExp | string>
): DatcomSpan {
  const safeLine = Math.max(1, startLine ?? 1);
  if (!lines || safeLine > lines.length) {
    const firstStr = patterns.find((p): p is string => typeof p === "string" && p.length > 0);
    return {
      line: safeLine,
      column: 1,
      endLine: safeLine,
      endColumn: firstStr ? 1 + firstStr.length : 2,
    };
  }
  const endLine = Math.min(lines.length, safeLine + maxLookaheadLines);
  for (let ln = safeLine; ln <= endLine; ln++) {
    const raw = lines[ln - 1] ?? "";
    const bangIdx = raw.indexOf("!");
    const codePart = bangIdx >= 0 ? raw.slice(0, bangIdx) : raw;
    for (const pat of patterns) {
      if (!pat) continue;
      const re =
        typeof pat === "string"
          ? new RegExp(
              `(?<!\\S)${pat.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?!\\S)|${pat.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
              "i",
            )
          : pat;
      const m = re.exec(codePart);
      if (m && m.index !== undefined && m[0].length > 0) {
        const col = m.index + 1;
        return { line: ln, column: col, endLine: ln, endColumn: col + m[0].length };
      }
    }
    if (ln > safeLine && /\$/.test(codePart)) break;
  }
  const raw = lines[safeLine - 1] ?? "";
  const trimmed = raw.trim();
  const lead = raw.search(/\S/);
  if (lead >= 0 && trimmed.length > 0) {
    const col = lead + 1;
    return { line: safeLine, column: col, endLine: safeLine, endColumn: col + trimmed.length };
  }
  return { line: safeLine, column: 1, endLine: safeLine, endColumn: Math.max(2, raw.trimEnd().length + 1) };
}

function findFirstNonEmptyDatcomLine(lines: string[] | null, caseStartOffset = 0, rawSource?: string): number {
  if (!lines) return 1;
  let startIdx = 0;
  if (rawSource && caseStartOffset > 0) {
    startIdx = Math.max(0, rawSource.slice(0, caseStartOffset).split(/\r?\n/).length - 1);
  }
  for (let i = startIdx; i < lines.length; i++) {
    if ((lines[i] ?? "").trim().length > 0) return i + 1;
  }
  return startIdx + 1;
}

function checkPlanform(
  group: string,
  plnf: PlanformParams,
  line: number | undefined,
  lines: string[] | null,
  diags: DatcomDiagnostic[],
): void {
  if ((plnf.SSPN !== undefined && plnf.SSPN <= 0) || (plnf.CHRDR !== undefined && plnf.CHRDR <= 0)) {
    const pat =
      plnf.SSPN !== undefined && plnf.SSPN <= 0
        ? /\bSSPN\s*=\s*[-+]?[\d.eEdD+-]+/i
        : /\bCHRDR\s*=\s*[-+]?[\d.eEdD+-]+/i;
    diags.push({
      id: DatcomErrorCode.INVALID_SPAN_GEOMETRY.id,
      code: DatcomErrorCode.INVALID_SPAN_GEOMETRY.code,
      rule: DatcomErrorCode.INVALID_SPAN_GEOMETRY.rule,
      severity: DatcomErrorCode.INVALID_SPAN_GEOMETRY.severity,
      message: DatcomErrorCode.INVALID_SPAN_GEOMETRY.message(group),
      ...findDatcomSpan(lines, line, 12, pat, `$${group}`),
      group,
    });
  }
  if (plnf.CHRDR !== undefined && plnf.CHRDR > 0 && plnf.CHRDTP !== undefined) {
    const taper = plnf.CHRDTP / plnf.CHRDR;
    if (taper < 0 || taper > 1.5) {
      diags.push({
        id: DatcomErrorCode.INVALID_TAPER_RATIO.id,
        code: DatcomErrorCode.INVALID_TAPER_RATIO.code,
        rule: DatcomErrorCode.INVALID_TAPER_RATIO.rule,
        severity: DatcomErrorCode.INVALID_TAPER_RATIO.severity,
        message: DatcomErrorCode.INVALID_TAPER_RATIO.message(group, taper),
        ...findDatcomSpan(lines, line, 12, /\bCHRDTP\s*=\s*[-+]?[\d.eEdD+-]+/i, `$${group}`),
        group,
      });
    }
  }
  if (plnf.SAVSI !== undefined && (plnf.SAVSI <= -60 || plnf.SAVSI >= 80)) {
    diags.push({
      id: DatcomErrorCode.INVALID_SWEEP_ANGLE.id,
      code: DatcomErrorCode.INVALID_SWEEP_ANGLE.code,
      rule: DatcomErrorCode.INVALID_SWEEP_ANGLE.rule,
      severity: DatcomErrorCode.INVALID_SWEEP_ANGLE.severity,
      message: DatcomErrorCode.INVALID_SWEEP_ANGLE.message(group, plnf.SAVSI),
      ...findDatcomSpan(lines, line, 12, /\bSAVSI\s*=\s*[-+]?[\d.eEdD+-]+/i, `$${group}`),
      group,
    });
  }
}

/**
 * Lints a single Digital DATCOM case and returns all diagnostics.
 */
export function lintDatcomCase(c: DatcomCase, rawLines?: string[] | null): DatcomDiagnostic[] {
  const diags: DatcomDiagnostic[] = [];
  const lines = rawLines ?? (c.rawText !== undefined ? c.rawText.split(/\r?\n/) : null);

  // 1. Parser errors (DAT1001, DAT1002)
  for (const err of c.parseErrors) {
    const isUnterm = err.code === DatcomErrorCode.UNTERMINATED_NAMELIST.id;
    const spec = isUnterm ? DatcomErrorCode.UNTERMINATED_NAMELIST : DatcomErrorCode.SYNTAX_ERROR;
    const span = findDatcomSpan(lines, err.line, 0);
    const col = err.column > 1 ? err.column : span.column;
    const endCol = Math.max(col + 1, span.endColumn);
    diags.push({
      id: spec.id,
      code: spec.code,
      rule: spec.rule,
      severity: spec.severity,
      message: err.message,
      line: err.line,
      column: col,
      endLine: err.line,
      endColumn: endCol,
    });
  }

  // 2. Unknown NAMELIST groups (DAT2001)
  const groupLineMap = new Map<string, number>();
  for (const nl of c.namelists) {
    if (!groupLineMap.has(nl.group)) groupLineMap.set(nl.group, nl.line);
    if (!KNOWN_GROUPS_SET.has(nl.group)) {
      diags.push({
        id: DatcomErrorCode.UNKNOWN_NAMELIST_GROUP.id,
        code: DatcomErrorCode.UNKNOWN_NAMELIST_GROUP.code,
        rule: DatcomErrorCode.UNKNOWN_NAMELIST_GROUP.rule,
        severity: DatcomErrorCode.UNKNOWN_NAMELIST_GROUP.severity,
        message: DatcomErrorCode.UNKNOWN_NAMELIST_GROUP.message(nl.group),
        ...findDatcomSpan(lines, nl.line, 0, `$${nl.group}`),
        group: nl.group,
      });
    }
  }

  // 3. Invalid NACA designations (DAT2002)
  for (const naca of c.nacaCards) {
    if (!isValidNacaDesignation(naca.series, naca.designation)) {
      diags.push({
        id: DatcomErrorCode.INVALID_NACA_DESIGNATION.id,
        code: DatcomErrorCode.INVALID_NACA_DESIGNATION.code,
        rule: DatcomErrorCode.INVALID_NACA_DESIGNATION.rule,
        severity: DatcomErrorCode.INVALID_NACA_DESIGNATION.severity,
        message: DatcomErrorCode.INVALID_NACA_DESIGNATION.message(naca.raw),
        ...findDatcomSpan(lines, naca.line, 0, naca.raw),
      });
    }
  }

  // 4. Required $FLTCON and $WGPLNF (DAT3001, DAT3002)
  const fallbackCaseLine = findFirstNonEmptyDatcomLine(lines, c.startOffset, c.rawText);
  if (!c.fltcon) {
    diags.push({
      id: DatcomErrorCode.MISSING_FLTCON.id,
      code: DatcomErrorCode.MISSING_FLTCON.code,
      rule: DatcomErrorCode.MISSING_FLTCON.rule,
      severity: DatcomErrorCode.MISSING_FLTCON.severity,
      message: DatcomErrorCode.MISSING_FLTCON.message(c.caseId),
      ...findDatcomSpan(lines, fallbackCaseLine, 0),
      group: "FLTCON",
    });
  }
  if (!c.wgplnf) {
    diags.push({
      id: DatcomErrorCode.MISSING_WGPLNF.id,
      code: DatcomErrorCode.MISSING_WGPLNF.code,
      rule: DatcomErrorCode.MISSING_WGPLNF.rule,
      severity: DatcomErrorCode.MISSING_WGPLNF.severity,
      message: DatcomErrorCode.MISSING_WGPLNF.message(c.caseId),
      ...findDatcomSpan(lines, fallbackCaseLine, 0),
      group: "WGPLNF",
    });
  }

  // 5. $FLTCON array length consistency (DAT3003), transonic info (DAT5003), missing WT (DAT5004)
  if (c.fltcon) {
    const fltLine = groupLineMap.get("FLTCON");
    if (c.fltcon.NMACH !== undefined && c.fltcon.MACH !== undefined) {
      const expected = Math.round(c.fltcon.NMACH);
      if (expected !== c.fltcon.MACH.length) {
        diags.push({
          id: DatcomErrorCode.MISMATCHED_ARRAY_LENGTH.id,
          code: DatcomErrorCode.MISMATCHED_ARRAY_LENGTH.code,
          rule: DatcomErrorCode.MISMATCHED_ARRAY_LENGTH.rule,
          severity: DatcomErrorCode.MISMATCHED_ARRAY_LENGTH.severity,
          message: DatcomErrorCode.MISMATCHED_ARRAY_LENGTH.message("NMACH", expected, "MACH", c.fltcon.MACH.length),
          ...findDatcomSpan(lines, fltLine, 12, /\bNMACH\s*=\s*[-+]?[\d.eEdD+-]+/i, "$FLTCON"),
          group: "FLTCON",
        });
      }
    }
    if (c.fltcon.NALPHA !== undefined && c.fltcon.ALSCHD !== undefined) {
      const expected = Math.round(c.fltcon.NALPHA);
      if (expected !== c.fltcon.ALSCHD.length) {
        diags.push({
          id: DatcomErrorCode.MISMATCHED_ARRAY_LENGTH.id,
          code: DatcomErrorCode.MISMATCHED_ARRAY_LENGTH.code,
          rule: DatcomErrorCode.MISMATCHED_ARRAY_LENGTH.rule,
          severity: DatcomErrorCode.MISMATCHED_ARRAY_LENGTH.severity,
          message: DatcomErrorCode.MISMATCHED_ARRAY_LENGTH.message(
            "NALPHA",
            expected,
            "ALSCHD",
            c.fltcon.ALSCHD.length,
          ),
          ...findDatcomSpan(lines, fltLine, 12, /\bNALPHA\s*=\s*[-+]?[\d.eEdD+-]+/i, "$FLTCON"),
          group: "FLTCON",
        });
      }
    }
    if (c.fltcon.NALT !== undefined && c.fltcon.ALT !== undefined) {
      const expected = Math.round(c.fltcon.NALT);
      if (expected !== c.fltcon.ALT.length) {
        diags.push({
          id: DatcomErrorCode.MISMATCHED_ARRAY_LENGTH.id,
          code: DatcomErrorCode.MISMATCHED_ARRAY_LENGTH.code,
          rule: DatcomErrorCode.MISMATCHED_ARRAY_LENGTH.rule,
          severity: DatcomErrorCode.MISMATCHED_ARRAY_LENGTH.severity,
          message: DatcomErrorCode.MISMATCHED_ARRAY_LENGTH.message("NALT", expected, "ALT", c.fltcon.ALT.length),
          ...findDatcomSpan(lines, fltLine, 12, /\bNALT\s*=\s*[-+]?[\d.eEdD+-]+/i, "$FLTCON"),
          group: "FLTCON",
        });
      }
    }
    if (c.fltcon.MACH) {
      for (const m of c.fltcon.MACH) {
        if (m >= 0.8 && m <= 1.2) {
          diags.push({
            id: DatcomErrorCode.TRANSONIC_REGIME_INFO.id,
            code: DatcomErrorCode.TRANSONIC_REGIME_INFO.code,
            rule: DatcomErrorCode.TRANSONIC_REGIME_INFO.rule,
            severity: DatcomErrorCode.TRANSONIC_REGIME_INFO.severity,
            message: DatcomErrorCode.TRANSONIC_REGIME_INFO.message(m),
            ...findDatcomSpan(lines, fltLine, 12, /\bMACH(?:\([^)]*\))?\s*=\s*[^$\n]+/i, "$FLTCON"),
            group: "FLTCON",
          });
        }
      }
    }
    if (c.damp && (c.fltcon.WT === undefined || c.fltcon.WT <= 0)) {
      diags.push({
        id: DatcomErrorCode.MISSING_AIRCRAFT_WEIGHT.id,
        code: DatcomErrorCode.MISSING_AIRCRAFT_WEIGHT.code,
        rule: DatcomErrorCode.MISSING_AIRCRAFT_WEIGHT.rule,
        severity: DatcomErrorCode.MISSING_AIRCRAFT_WEIGHT.severity,
        message: DatcomErrorCode.MISSING_AIRCRAFT_WEIGHT.message(c.caseId),
        ...findDatcomSpan(lines, fltLine, 12, /\bWT\s*=\s*[-+]?[\d.eEdD+-]+/i, "$FLTCON"),
        group: "FLTCON",
      });
    }
  }

  // 6. $OPTINS reference geometry (DAT4001, DAT4002, DAT4003)
  if (c.optins) {
    const optLine = groupLineMap.get("OPTINS");
    if (c.optins.SREF !== undefined && c.optins.SREF <= 0) {
      diags.push({
        id: DatcomErrorCode.NON_POSITIVE_SREF.id,
        code: DatcomErrorCode.NON_POSITIVE_SREF.code,
        rule: DatcomErrorCode.NON_POSITIVE_SREF.rule,
        severity: DatcomErrorCode.NON_POSITIVE_SREF.severity,
        message: DatcomErrorCode.NON_POSITIVE_SREF.message(c.optins.SREF),
        ...findDatcomSpan(lines, optLine, 12, /\bSREF\s*=\s*[-+]?[\d.eEdD+-]+/i, "$OPTINS"),
        group: "OPTINS",
      });
    }
    if (c.optins.CBARR !== undefined && c.optins.CBARR <= 0) {
      diags.push({
        id: DatcomErrorCode.NON_POSITIVE_CBARR.id,
        code: DatcomErrorCode.NON_POSITIVE_CBARR.code,
        rule: DatcomErrorCode.NON_POSITIVE_CBARR.rule,
        severity: DatcomErrorCode.NON_POSITIVE_CBARR.severity,
        message: DatcomErrorCode.NON_POSITIVE_CBARR.message(c.optins.CBARR),
        ...findDatcomSpan(lines, optLine, 12, /\bCBARR\s*=\s*[-+]?[\d.eEdD+-]+/i, "$OPTINS"),
        group: "OPTINS",
      });
    }
    if (c.optins.BLREF !== undefined && c.optins.BLREF <= 0) {
      diags.push({
        id: DatcomErrorCode.NON_POSITIVE_BLREF.id,
        code: DatcomErrorCode.NON_POSITIVE_BLREF.code,
        rule: DatcomErrorCode.NON_POSITIVE_BLREF.rule,
        severity: DatcomErrorCode.NON_POSITIVE_BLREF.severity,
        message: DatcomErrorCode.NON_POSITIVE_BLREF.message(c.optins.BLREF),
        ...findDatcomSpan(lines, optLine, 12, /\bBLREF\s*=\s*[-+]?[\d.eEdD+-]+/i, "$OPTINS"),
        group: "OPTINS",
      });
    }
  }

  // 7. Planform taper ratio, sweep angle, span checks (DAT4004, DAT4005, DAT5005)
  if (c.wgplnf) checkPlanform("WGPLNF", c.wgplnf, groupLineMap.get("WGPLNF"), lines, diags);
  if (c.htplnf) checkPlanform("HTPLNF", c.htplnf, groupLineMap.get("HTPLNF"), lines, diags);
  if (c.vtplnf) checkPlanform("VTPLNF", c.vtplnf, groupLineMap.get("VTPLNF"), lines, diags);
  if (c.vfplnf) checkPlanform("VFPLNF", c.vfplnf, groupLineMap.get("VFPLNF"), lines, diags);

  // 8. Flap chord vs wing chord check (DAT5006)
  if (c.symflp && c.wgplnf && c.wgplnf.CHRDR !== undefined && c.wgplnf.CHRDR > 0) {
    const flapLine = groupLineMap.get("SYMFLP");
    if (c.symflp.CHRDFI !== undefined && c.symflp.CHRDFI > c.wgplnf.CHRDR) {
      diags.push({
        id: DatcomErrorCode.FLAP_CHORD_EXCEEDS_WING.id,
        code: DatcomErrorCode.FLAP_CHORD_EXCEEDS_WING.code,
        rule: DatcomErrorCode.FLAP_CHORD_EXCEEDS_WING.rule,
        severity: DatcomErrorCode.FLAP_CHORD_EXCEEDS_WING.severity,
        message: DatcomErrorCode.FLAP_CHORD_EXCEEDS_WING.message(c.symflp.CHRDFI, c.wgplnf.CHRDR),
        ...findDatcomSpan(lines, flapLine, 12, /\bCHRDFI\s*=\s*[-+]?[\d.eEdD+-]+/i, "$SYMFLP"),
        group: "SYMFLP",
      });
    }
  }

  // 9. Static longitudinal stability check: CG vs Neutral Point (DAT5001, DAT5002)
  if (c.fltcon && c.wgplnf && c.synths?.XCG !== undefined) {
    const solved = solveDatcomCase(c);
    const synLine = groupLineMap.get("SYNTHS");
    const smPct = solved.staticMargin * 100;
    if (solved.cgX > solved.neutralPointX) {
      diags.push({
        id: DatcomErrorCode.STATIC_INSTABILITY_CG_AFT.id,
        code: DatcomErrorCode.STATIC_INSTABILITY_CG_AFT.code,
        rule: DatcomErrorCode.STATIC_INSTABILITY_CG_AFT.rule,
        severity: DatcomErrorCode.STATIC_INSTABILITY_CG_AFT.severity,
        message: DatcomErrorCode.STATIC_INSTABILITY_CG_AFT.message(solved.cgX, solved.neutralPointX, smPct),
        ...findDatcomSpan(lines, synLine, 12, /\bXCG\s*=\s*[-+]?[\d.eEdD+-]+/i, "$SYNTHS"),
        group: "SYNTHS",
      });
    } else if (smPct > 45.0) {
      diags.push({
        id: DatcomErrorCode.EXCESSIVE_STATIC_MARGIN.id,
        code: DatcomErrorCode.EXCESSIVE_STATIC_MARGIN.code,
        rule: DatcomErrorCode.EXCESSIVE_STATIC_MARGIN.rule,
        severity: DatcomErrorCode.EXCESSIVE_STATIC_MARGIN.severity,
        message: DatcomErrorCode.EXCESSIVE_STATIC_MARGIN.message(smPct),
        ...findDatcomSpan(lines, synLine, 12, /\bXCG\s*=\s*[-+]?[\d.eEdD+-]+/i, "$SYNTHS"),
        group: "SYNTHS",
      });
    }
  }

  return diags;
}

/**
 * Lints all cases in a parsed Digital DATCOM deck.
 */
export function lintDatcom(deck: DatcomDeck): DatcomDiagnostic[] {
  const diags: DatcomDiagnostic[] = [];
  const rawLines = deck.rawText !== undefined ? deck.rawText.split(/\r?\n/) : null;
  for (const c of deck.cases) {
    diags.push(...lintDatcomCase(c, rawLines));
  }
  return diags;
}
