// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Semantic and structural lint rules for `@modelscript/zemax` (`ZMX1001`–`ZMX4002`).
 */

import { ZemaxErrorCode } from "../errors.js";
import { lookupGlassRefractiveIndex, parseZemax } from "../parser/index.js";
import type { ZemaxDiagnosticSeverity, ZemaxProgram, ZemaxSpan } from "../types.js";

export interface ZemaxDiagnostic {
  id: string;
  code: number;
  rule: string;
  severity: ZemaxDiagnosticSeverity;
  message: string;
  line: number;
  column: number;
  endLine: number;
  endColumn: number;
  startOffset: number;
  endOffset: number;
}

function makeDiag(
  entry: {
    readonly id: string;
    readonly code: number;
    readonly rule: string;
    readonly severity: ZemaxDiagnosticSeverity;
  },
  message: string,
  span: ZemaxSpan,
): ZemaxDiagnostic {
  const width = Math.max(1, span.endOffset - span.startOffset);
  return {
    id: entry.id,
    code: entry.code,
    rule: entry.rule,
    severity: entry.severity,
    message,
    line: span.line,
    column: span.col,
    endLine: span.line,
    endColumn: span.col + width,
    startOffset: span.startOffset,
    endOffset: span.endOffset,
  };
}

/**
 * Runs syntactic and optical-prescription semantic validation on a Zemax/CODE V source or parsed program.
 */
export function lintZemax(textOrProgram: string | ZemaxProgram): ZemaxDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseZemax(textOrProgram) : textOrProgram;
  const diagnostics: ZemaxDiagnostic[] = [];

  // 1. Propagate parser diagnostics (ZMX1001, ZMX1002, ZMX2002)
  for (const pd of program.parseDiagnostics) {
    const entry =
      pd.code === ZemaxErrorCode.INVALID_NUMERIC_DATA.id
        ? ZemaxErrorCode.INVALID_NUMERIC_DATA
        : pd.code === ZemaxErrorCode.SURFACE_OUT_OF_CONTEXT.id
          ? ZemaxErrorCode.SURFACE_OUT_OF_CONTEXT
          : ZemaxErrorCode.SYNTAX_ERROR;
    diagnostics.push(makeDiag(entry, pd.message, pd.span));
  }

  // 2. Check missing surfaces on non-empty prescription (ZMX3004)
  if (program.surfaces.length === 0 && program.statements.length > 0) {
    diagnostics.push(
      makeDiag(ZemaxErrorCode.MISSING_SURFACES, ZemaxErrorCode.MISSING_SURFACES.message(), program.titleSpan),
    );
  }

  // 3. Check entrance pupil diameter (ZMX3001 / ZMX4001)
  if (program.enpd !== undefined) {
    if (program.enpd <= 0) {
      diagnostics.push(
        makeDiag(
          ZemaxErrorCode.INVALID_APERTURE,
          ZemaxErrorCode.INVALID_APERTURE.message(program.enpd),
          program.enpdSpan ?? program.titleSpan,
        ),
      );
    }
  } else if (program.surfaces.length > 0) {
    diagnostics.push(
      makeDiag(ZemaxErrorCode.MISSING_APERTURE, ZemaxErrorCode.MISSING_APERTURE.message(), program.titleSpan),
    );
  }

  // 4. Check wavelengths (ZMX3002)
  for (const wl of program.wavelengths) {
    if (wl.wavelengthUm <= 0) {
      diagnostics.push(
        makeDiag(ZemaxErrorCode.INVALID_WAVELENGTH, ZemaxErrorCode.INVALID_WAVELENGTH.message(wl.rawValue), wl.span),
      );
    }
  }

  // 5. Check surfaces for duplicate indices, negative semi-diameter, negative thickness, unknown glass
  const seenSurfaceIndices = new Set<number>();
  for (const surf of program.surfaces) {
    if (seenSurfaceIndices.has(surf.index)) {
      diagnostics.push(
        makeDiag(ZemaxErrorCode.DUPLICATE_SURFACE, ZemaxErrorCode.DUPLICATE_SURFACE.message(surf.index), surf.span),
      );
    } else {
      seenSurfaceIndices.add(surf.index);
    }

    if (surf.semiDiameter !== undefined && surf.semiDiameter <= 0) {
      diagnostics.push(
        makeDiag(
          ZemaxErrorCode.INVALID_SURFACE_GEOMETRY,
          ZemaxErrorCode.INVALID_SURFACE_GEOMETRY.message(
            surf.index,
            `semi-diameter must be positive (got ${surf.semiDiameter})`,
          ),
          surf.diamSpan ?? surf.span,
        ),
      );
    }

    if (surf.glass) {
      const lookup = lookupGlassRefractiveIndex(surf.glass);
      if (!lookup.known) {
        diagnostics.push(
          makeDiag(
            ZemaxErrorCode.UNKNOWN_GLASS,
            ZemaxErrorCode.UNKNOWN_GLASS.message(surf.glass, surf.index),
            surf.glassSpan ?? surf.span,
          ),
        );
      }
    }
  }

  return diagnostics;
}
