// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Semantic and structural lint rules for `@modelscript/avl` (`AVL1001`–`AVL4003`).
 */

import { AvlErrorCode } from "../errors.js";
import { parseAvl } from "../parser/index.js";
import type { AvlDiagnosticSeverity, AvlProgram, AvlSpan } from "../types.js";

export interface AvlDiagnostic {
  id: string;
  code: number;
  rule: string;
  severity: AvlDiagnosticSeverity;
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
    readonly severity: AvlDiagnosticSeverity;
  },
  message: string,
  span: AvlSpan,
): AvlDiagnostic {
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
 * Runs syntactic and domain-specific semantic validation on an AVL/XFOIL deck or parsed program.
 */
export function lintAvl(textOrProgram: string | AvlProgram): AvlDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseAvl(textOrProgram) : textOrProgram;
  const diagnostics: AvlDiagnostic[] = [];

  for (const pd of program.parseDiagnostics) {
    const entry =
      pd.code === AvlErrorCode.INVALID_NUMERIC_DATA.id ? AvlErrorCode.INVALID_NUMERIC_DATA : AvlErrorCode.SYNTAX_ERROR;
    diagnostics.push(makeDiag(entry, pd.message, pd.span));
  }

  if (program.kind === "airfoil") {
    if (program.airfoilPoints.length > 0 && program.airfoilPoints.length < 3) {
      diagnostics.push(
        makeDiag(
          AvlErrorCode.INVALID_SECTION_GEOMETRY,
          AvlErrorCode.INVALID_SECTION_GEOMETRY.message(
            `airfoil coordinate table has only ${program.airfoilPoints.length} point(s); at least 3 required`,
          ),
          program.header.titleSpan,
        ),
      );
    }
    for (const pt of program.airfoilPoints) {
      if (pt.x < -0.05 || pt.x > 1.05) {
        diagnostics.push(
          makeDiag(
            AvlErrorCode.NON_MONOTONIC_COORDINATES,
            AvlErrorCode.NON_MONOTONIC_COORDINATES.message(
              `normalized chordwise coordinate x=${pt.x} lies outside [0, 1]`,
            ),
            pt.span,
          ),
        );
        break;
      }
    }
    return diagnostics;
  }

  if (program.kind === "mass" || program.kind === "run") {
    return diagnostics;
  }

  // .avl aerodynamic configuration checks
  const { header } = program;
  if (header.mach !== undefined) {
    const machSpan = header.machSpan ?? header.titleSpan;
    if (header.mach < 0 || header.mach >= 1.0) {
      diagnostics.push(
        makeDiag(AvlErrorCode.INVALID_MACH_NUMBER, AvlErrorCode.INVALID_MACH_NUMBER.message(header.mach), machSpan),
      );
    } else if (header.mach >= 0.8) {
      diagnostics.push(
        makeDiag(AvlErrorCode.HIGH_SUBSONIC_MACH, AvlErrorCode.HIGH_SUBSONIC_MACH.message(header.mach), machSpan),
      );
    }
  }

  const refSpan = header.refSpan ?? header.titleSpan;
  if (header.sRef !== undefined && header.sRef <= 0) {
    diagnostics.push(
      makeDiag(
        AvlErrorCode.INVALID_REFERENCE_GEOMETRY,
        AvlErrorCode.INVALID_REFERENCE_GEOMETRY.message("Sref", header.sRef),
        refSpan,
      ),
    );
  }
  if (header.cRef !== undefined && header.cRef <= 0) {
    diagnostics.push(
      makeDiag(
        AvlErrorCode.INVALID_REFERENCE_GEOMETRY,
        AvlErrorCode.INVALID_REFERENCE_GEOMETRY.message("Cref", header.cRef),
        refSpan,
      ),
    );
  }
  if (header.bRef !== undefined && header.bRef <= 0) {
    diagnostics.push(
      makeDiag(
        AvlErrorCode.INVALID_REFERENCE_GEOMETRY,
        AvlErrorCode.INVALID_REFERENCE_GEOMETRY.message("Bref", header.bRef),
        refSpan,
      ),
    );
  }

  const seenSurfaces = new Set<string>();
  for (const surface of program.surfaces) {
    const surfKey = surface.name.trim().toLowerCase();
    if (seenSurfaces.has(surfKey)) {
      diagnostics.push(
        makeDiag(AvlErrorCode.DUPLICATE_SURFACE, AvlErrorCode.DUPLICATE_SURFACE.message(surface.name), surface.span),
      );
    }
    seenSurfaces.add(surfKey);

    if (surface.nChordwise <= 0) {
      diagnostics.push(
        makeDiag(
          AvlErrorCode.INVALID_SECTION_GEOMETRY,
          AvlErrorCode.INVALID_SECTION_GEOMETRY.message(
            `SURFACE '${surface.name}' Nchordwise must be positive (got ${surface.nChordwise})`,
          ),
          surface.span,
        ),
      );
    }

    if (surface.sections.length < 2) {
      diagnostics.push(
        makeDiag(
          AvlErrorCode.INSUFFICIENT_SECTIONS,
          AvlErrorCode.INSUFFICIENT_SECTIONS.message(surface.name, surface.sections.length),
          surface.span,
        ),
      );
    }

    for (const section of surface.sections) {
      if (section.chord <= 0) {
        diagnostics.push(
          makeDiag(
            AvlErrorCode.INVALID_SECTION_GEOMETRY,
            AvlErrorCode.INVALID_SECTION_GEOMETRY.message(
              `Section #${section.index} of '${surface.name}' has non-positive chord ${section.chord}`,
            ),
            section.span,
          ),
        );
      }

      if (!section.airfoil) {
        diagnostics.push(
          makeDiag(
            AvlErrorCode.MISSING_AIRFOIL_SPEC,
            AvlErrorCode.MISSING_AIRFOIL_SPEC.message(surface.name, section.index),
            section.span,
          ),
        );
      } else if (
        (section.airfoil.kind === "AFILE" || section.airfoil.kind === "AFIL" || section.airfoil.kind === "NACA") &&
        section.airfoil.value.trim().length === 0
      ) {
        diagnostics.push(
          makeDiag(
            AvlErrorCode.UNDEFINED_AIRFOIL_REF,
            AvlErrorCode.UNDEFINED_AIRFOIL_REF.message(section.airfoil.kind),
            section.airfoil.span,
          ),
        );
      }

      const seenControls = new Set<string>();
      for (const ctrl of section.controls) {
        const ctrlKey = ctrl.name.toLowerCase();
        if (seenControls.has(ctrlKey)) {
          diagnostics.push(
            makeDiag(
              AvlErrorCode.DUPLICATE_CONTROL,
              AvlErrorCode.DUPLICATE_CONTROL.message(ctrl.name, surface.name),
              ctrl.span,
            ),
          );
        }
        seenControls.add(ctrlKey);
      }
    }
  }

  return diagnostics;
}
