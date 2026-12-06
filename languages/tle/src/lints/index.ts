// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static Analysis & Linter for `@modelscript/tle`.
 *
 * Implements diagnostic rules TLE1001–TLE4002 for fixed-column length,
 * syntax completeness, catalog number consistency, modulo-10 checksums,
 * Keplerian element bounds, and orbital regime warnings.
 */

import { TleErrorCode, type TleDiagnosticSeverity } from "../errors.js";
import { parseTle } from "../parser/index.js";
import type { TleProgram, TleSpan } from "../types.js";

export interface TleDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: TleDiagnosticSeverity;
  message: string;
  line: number;
  column: number;
  startOffset: number;
  endOffset: number;
}

function makeDiagnostic(
  code: number,
  id: string,
  rule: string,
  severity: TleDiagnosticSeverity,
  message: string,
  span: TleSpan,
): TleDiagnostic {
  return {
    code,
    id,
    rule,
    severity,
    message,
    line: span.line,
    column: span.col,
    startOffset: span.startOffset,
    endOffset: span.endOffset,
  };
}

/**
 * Runs static semantic and astrodynamic validation on a TLE string or parsed `TleProgram`.
 */
export function lintTle(textOrProgram: string | TleProgram): TleDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseTle(textOrProgram) : textOrProgram;
  const diagnostics: TleDiagnostic[] = [];

  for (const pd of program.parseDiagnostics) {
    const meta = pd.code === "TLE1002" ? TleErrorCode.INVALID_LINE_LENGTH : TleErrorCode.SYNTAX_ERROR;
    diagnostics.push(makeDiagnostic(meta.code, meta.id, meta.rule, meta.severity, pd.message, pd.span));
  }

  if (program.records.length === 0 && program.parseDiagnostics.length === 0) {
    diagnostics.push(
      makeDiagnostic(
        TleErrorCode.SYNTAX_ERROR.code,
        TleErrorCode.SYNTAX_ERROR.id,
        TleErrorCode.SYNTAX_ERROR.rule,
        TleErrorCode.SYNTAX_ERROR.severity,
        TleErrorCode.SYNTAX_ERROR.message("No valid TLE element records found"),
        { startOffset: 0, endOffset: 0, line: 1, col: 1 },
      ),
    );
    return diagnostics;
  }

  const seenCatalogs = new Map<number, number>();

  for (const record of program.records) {
    const { line1, line2, derived } = record;

    // Duplicate catalog number check
    if (line1.catalogNumber > 0) {
      if (seenCatalogs.has(line1.catalogNumber)) {
        diagnostics.push(
          makeDiagnostic(
            TleErrorCode.DUPLICATE_CATALOG_ENTRY.code,
            TleErrorCode.DUPLICATE_CATALOG_ENTRY.id,
            TleErrorCode.DUPLICATE_CATALOG_ENTRY.rule,
            TleErrorCode.DUPLICATE_CATALOG_ENTRY.severity,
            TleErrorCode.DUPLICATE_CATALOG_ENTRY.message(line1.catalogNumber),
            line1.span,
          ),
        );
      } else {
        seenCatalogs.set(line1.catalogNumber, line1.span.line);
      }
    }

    // Line 1 vs Line 2 catalog number match
    if (line1.catalogNumber !== line2.catalogNumber) {
      diagnostics.push(
        makeDiagnostic(
          TleErrorCode.CATALOG_NUMBER_MISMATCH.code,
          TleErrorCode.CATALOG_NUMBER_MISMATCH.id,
          TleErrorCode.CATALOG_NUMBER_MISMATCH.rule,
          TleErrorCode.CATALOG_NUMBER_MISMATCH.severity,
          TleErrorCode.CATALOG_NUMBER_MISMATCH.message(line1.catalogNumber, line2.catalogNumber),
          line2.span,
        ),
      );
    }

    // Modulo-10 checksums (only report when line is 69 columns and checksum digit parsed)
    if (line1.raw.length === 69 && line1.checksum >= 0 && !line1.checksumValid) {
      diagnostics.push(
        makeDiagnostic(
          TleErrorCode.CHECKSUM_MISMATCH.code,
          TleErrorCode.CHECKSUM_MISMATCH.id,
          TleErrorCode.CHECKSUM_MISMATCH.rule,
          TleErrorCode.CHECKSUM_MISMATCH.severity,
          TleErrorCode.CHECKSUM_MISMATCH.message(1, line1.computedChecksum, line1.checksum),
          line1.span,
        ),
      );
    }

    if (line2.raw.length === 69 && line2.checksum >= 0 && !line2.checksumValid) {
      diagnostics.push(
        makeDiagnostic(
          TleErrorCode.CHECKSUM_MISMATCH.code,
          TleErrorCode.CHECKSUM_MISMATCH.id,
          TleErrorCode.CHECKSUM_MISMATCH.rule,
          TleErrorCode.CHECKSUM_MISMATCH.severity,
          TleErrorCode.CHECKSUM_MISMATCH.message(2, line2.computedChecksum, line2.checksum),
          line2.span,
        ),
      );
    }

    // Domain bounds for Line 1 & Line 2 elements
    if (line1.epochDay < 1 || line1.epochDay >= 367) {
      diagnostics.push(
        makeDiagnostic(
          TleErrorCode.ELEMENT_OUT_OF_RANGE.code,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.id,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.rule,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.severity,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.message("epochDay", line1.epochDay, "[1, 367)"),
          line1.span,
        ),
      );
    }

    if (line2.inclination < 0 || line2.inclination > 180) {
      diagnostics.push(
        makeDiagnostic(
          TleErrorCode.ELEMENT_OUT_OF_RANGE.code,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.id,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.rule,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.severity,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.message("inclination", line2.inclination, "[0, 180] deg"),
          line2.span,
        ),
      );
    }

    if (line2.raan < 0 || line2.raan >= 360) {
      diagnostics.push(
        makeDiagnostic(
          TleErrorCode.ELEMENT_OUT_OF_RANGE.code,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.id,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.rule,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.severity,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.message("raan", line2.raan, "[0, 360) deg"),
          line2.span,
        ),
      );
    }

    if (line2.eccentricity < 0 || line2.eccentricity >= 1) {
      diagnostics.push(
        makeDiagnostic(
          TleErrorCode.ELEMENT_OUT_OF_RANGE.code,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.id,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.rule,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.severity,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.message("eccentricity", line2.eccentricity, "[0, 1)"),
          line2.span,
        ),
      );
    }

    if (line2.argPerigee < 0 || line2.argPerigee >= 360) {
      diagnostics.push(
        makeDiagnostic(
          TleErrorCode.ELEMENT_OUT_OF_RANGE.code,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.id,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.rule,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.severity,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.message("argPerigee", line2.argPerigee, "[0, 360) deg"),
          line2.span,
        ),
      );
    }

    if (line2.meanAnomaly < 0 || line2.meanAnomaly >= 360) {
      diagnostics.push(
        makeDiagnostic(
          TleErrorCode.ELEMENT_OUT_OF_RANGE.code,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.id,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.rule,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.severity,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.message("meanAnomaly", line2.meanAnomaly, "[0, 360) deg"),
          line2.span,
        ),
      );
    }

    if (line2.meanMotion <= 0) {
      diagnostics.push(
        makeDiagnostic(
          TleErrorCode.ELEMENT_OUT_OF_RANGE.code,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.id,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.rule,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.severity,
          TleErrorCode.ELEMENT_OUT_OF_RANGE.message("meanMotion", line2.meanMotion, "(0, +inf) rev/day"),
          line2.span,
        ),
      );
    }

    // Regime warnings
    if (line2.eccentricity >= 0.25) {
      diagnostics.push(
        makeDiagnostic(
          TleErrorCode.HIGH_ECCENTRICITY_OR_DECAY.code,
          TleErrorCode.HIGH_ECCENTRICITY_OR_DECAY.id,
          TleErrorCode.HIGH_ECCENTRICITY_OR_DECAY.rule,
          TleErrorCode.HIGH_ECCENTRICITY_OR_DECAY.severity,
          TleErrorCode.HIGH_ECCENTRICITY_OR_DECAY.message(
            `High orbital eccentricity (${line2.eccentricity.toFixed(7)}); verify deep-space SDP4 applicability`,
          ),
          line2.span,
        ),
      );
    } else if (line2.meanMotion > 0 && derived.perigeeAltitudeKm < 120) {
      diagnostics.push(
        makeDiagnostic(
          TleErrorCode.HIGH_ECCENTRICITY_OR_DECAY.code,
          TleErrorCode.HIGH_ECCENTRICITY_OR_DECAY.id,
          TleErrorCode.HIGH_ECCENTRICITY_OR_DECAY.rule,
          TleErrorCode.HIGH_ECCENTRICITY_OR_DECAY.severity,
          TleErrorCode.HIGH_ECCENTRICITY_OR_DECAY.message(
            `Low perigee altitude (${derived.perigeeAltitudeKm.toFixed(1)} km) indicates imminent atmospheric decay`,
          ),
          line2.span,
        ),
      );
    }

    if (line1.ephemerisType !== 0) {
      diagnostics.push(
        makeDiagnostic(
          TleErrorCode.LEGACY_EPHEMERIS_TYPE.code,
          TleErrorCode.LEGACY_EPHEMERIS_TYPE.id,
          TleErrorCode.LEGACY_EPHEMERIS_TYPE.rule,
          TleErrorCode.LEGACY_EPHEMERIS_TYPE.severity,
          TleErrorCode.LEGACY_EPHEMERIS_TYPE.message(line1.ephemerisType),
          line1.span,
        ),
      );
    }
  }

  return diagnostics;
}
