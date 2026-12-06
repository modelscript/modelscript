// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Static Analysis & Domain Validation Linter for `@modelscript/vtk`.
 */

import { VtkErrorCode } from "../errors.js";
import { parseVtk } from "../parser/index.js";
import type { VtkProgram, VtkSpan } from "../types.js";

export interface VtkDiagnostic {
  code: number;
  id: string;
  rule: string;
  severity: "error" | "warning" | "info";
  message: string;
  line: number;
  column: number;
  startOffset: number;
  endOffset: number;
}

const VALID_DATASET_TYPES = new Set<string>([
  "STRUCTURED_POINTS",
  "STRUCTURED_GRID",
  "RECTILINEAR_GRID",
  "POLYDATA",
  "UNSTRUCTURED_GRID",
]);

function diagFromSpan(
  entry: { code: number; id: string; rule: string; severity: "error" | "warning" | "info" },
  message: string,
  span: VtkSpan,
): VtkDiagnostic {
  return {
    code: entry.code,
    id: entry.id,
    rule: entry.rule,
    severity: entry.severity,
    message,
    line: span.line,
    column: span.col,
    startOffset: span.startOffset,
    endOffset: span.endOffset,
  };
}

/**
 * Runs Legacy ASCII VTK structural, semantic, and count-consistency lints.
 */
export function lintVtk(textOrProgram: string | VtkProgram): VtkDiagnostic[] {
  const program = typeof textOrProgram === "string" ? parseVtk(textOrProgram) : textOrProgram;
  const diagnostics: VtkDiagnostic[] = [];
  const defaultSpan: VtkSpan = program.headerSpan ?? { startOffset: 0, endOffset: 0, line: 1, col: 1 };

  // 1. Propagate parser diagnostics
  for (const pd of program.parseDiagnostics) {
    const entry = pd.code === VtkErrorCode.MISSING_HEADER.id ? VtkErrorCode.MISSING_HEADER : VtkErrorCode.SYNTAX_ERROR;
    diagnostics.push(diagFromSpan(entry, pd.message, pd.span));
  }

  // 2. Format & DATASET checks
  if (program.format === null) {
    diagnostics.push(
      diagFromSpan(
        VtkErrorCode.MISSING_DATASET,
        VtkErrorCode.MISSING_DATASET.message("missing 'ASCII' or 'BINARY' format line"),
        program.titleSpan ?? defaultSpan,
      ),
    );
  } else if (program.format !== "ASCII") {
    diagnostics.push(
      diagFromSpan(
        VtkErrorCode.NON_ASCII_FORMAT,
        VtkErrorCode.NON_ASCII_FORMAT.message(program.format),
        program.formatSpan ?? defaultSpan,
      ),
    );
  }

  if (program.datasetType === null) {
    diagnostics.push(
      diagFromSpan(
        VtkErrorCode.MISSING_DATASET,
        VtkErrorCode.MISSING_DATASET.message("missing 'DATASET' topology declaration"),
        program.formatSpan ?? defaultSpan,
      ),
    );
  } else if (!VALID_DATASET_TYPES.has(program.datasetType)) {
    diagnostics.push(
      diagFromSpan(
        VtkErrorCode.MISSING_DATASET,
        VtkErrorCode.MISSING_DATASET.message(`unsupported DATASET type '${program.datasetType}'`),
        program.datasetSpan ?? defaultSpan,
      ),
    );
  }

  // Skip data-count checks on BINARY payloads since binary bytes are not ASCII-tokenized
  if (program.format === "BINARY") {
    return diagnostics;
  }

  // 3. POINTS count consistency
  if (program.declaredPointCount > 0 && program.points.length !== program.declaredPointCount) {
    const ptsStmt = program.statements.find((s) => s.kind === "POINTS");
    diagnostics.push(
      diagFromSpan(
        VtkErrorCode.COUNT_MISMATCH,
        VtkErrorCode.COUNT_MISMATCH.message("POINTS", program.declaredPointCount, program.points.length),
        ptsStmt?.span ?? defaultSpan,
      ),
    );
  }

  // 4. Cell groups count & vertex index bounds
  for (const grp of program.cellGroups) {
    if (grp.parsedIntegerCount !== grp.totalIntegers) {
      diagnostics.push(
        diagFromSpan(
          VtkErrorCode.COUNT_MISMATCH,
          VtkErrorCode.COUNT_MISMATCH.message(
            `${grp.keyword} index payload`,
            grp.totalIntegers,
            grp.parsedIntegerCount,
          ),
          grp.span,
        ),
      );
    }
    if (grp.cells.length !== grp.count) {
      diagnostics.push(
        diagFromSpan(
          VtkErrorCode.COUNT_MISMATCH,
          VtkErrorCode.COUNT_MISMATCH.message(`${grp.keyword} cell count`, grp.count, grp.cells.length),
          grp.span,
        ),
      );
    }
    if (program.pointCount > 0) {
      for (const cell of grp.cells) {
        for (const vIdx of cell) {
          if (vIdx < 0 || vIdx >= program.pointCount) {
            diagnostics.push(
              diagFromSpan(
                VtkErrorCode.INVALID_CELL_INDEX,
                VtkErrorCode.INVALID_CELL_INDEX.message(vIdx, program.pointCount),
                grp.span,
              ),
            );
          }
        }
      }
    }
  }

  // 5. CELL_TYPES count consistency
  if (program.declaredCellTypesCount > 0 && program.cellTypes.length !== program.declaredCellTypesCount) {
    diagnostics.push(
      diagFromSpan(
        VtkErrorCode.COUNT_MISMATCH,
        VtkErrorCode.COUNT_MISMATCH.message("CELL_TYPES", program.declaredCellTypesCount, program.cellTypes.length),
        program.cellTypesSpan ?? defaultSpan,
      ),
    );
  }

  // 6. POINT_DATA & CELL_DATA count vs mesh topology
  if (program.pointDataCount !== undefined && program.pointCount > 0 && program.pointDataCount !== program.pointCount) {
    diagnostics.push(
      diagFromSpan(
        VtkErrorCode.COUNT_MISMATCH,
        VtkErrorCode.COUNT_MISMATCH.message("POINT_DATA", program.pointCount, program.pointDataCount),
        program.pointDataSpan ?? defaultSpan,
      ),
    );
  }

  if (program.cellDataCount !== undefined && program.cellCount > 0 && program.cellDataCount !== program.cellCount) {
    diagnostics.push(
      diagFromSpan(
        VtkErrorCode.COUNT_MISMATCH,
        VtkErrorCode.COUNT_MISMATCH.message("CELL_DATA", program.cellCount, program.cellDataCount),
        program.cellDataSpan ?? defaultSpan,
      ),
    );
  }

  // 7. Duplicate fields, attribute value counts, and LOOKUP_TABLE checks
  const seenPointFields = new Set<string>();
  const seenCellFields = new Set<string>();

  for (const scalar of program.scalars) {
    const seen = scalar.location === "POINT_DATA" ? seenPointFields : seenCellFields;
    if (seen.has(scalar.name)) {
      diagnostics.push(
        diagFromSpan(
          VtkErrorCode.DUPLICATE_FIELD,
          VtkErrorCode.DUPLICATE_FIELD.message(scalar.name, scalar.location),
          scalar.span,
        ),
      );
    } else {
      seen.add(scalar.name);
    }

    const baseCount =
      scalar.location === "POINT_DATA"
        ? (program.pointDataCount ?? program.pointCount)
        : (program.cellDataCount ?? program.cellCount);
    const expectedValues = baseCount * scalar.numComp;
    if (expectedValues > 0 && scalar.values.length !== expectedValues) {
      diagnostics.push(
        diagFromSpan(
          VtkErrorCode.COUNT_MISMATCH,
          VtkErrorCode.COUNT_MISMATCH.message(`SCALARS '${scalar.name}'`, expectedValues, scalar.values.length),
          scalar.span,
        ),
      );
    }

    if (!scalar.hasExplicitLookupTable) {
      diagnostics.push(
        diagFromSpan(
          VtkErrorCode.MISSING_LOOKUP_TABLE,
          VtkErrorCode.MISSING_LOOKUP_TABLE.message(scalar.name),
          scalar.span,
        ),
      );
    }
  }

  for (const vec of program.vectors) {
    const seen = vec.location === "POINT_DATA" ? seenPointFields : seenCellFields;
    if (seen.has(vec.name)) {
      diagnostics.push(
        diagFromSpan(
          VtkErrorCode.DUPLICATE_FIELD,
          VtkErrorCode.DUPLICATE_FIELD.message(vec.name, vec.location),
          vec.span,
        ),
      );
    } else {
      seen.add(vec.name);
    }

    const expectedVecs =
      vec.location === "POINT_DATA"
        ? (program.pointDataCount ?? program.pointCount)
        : (program.cellDataCount ?? program.cellCount);
    if (expectedVecs > 0 && vec.values.length !== expectedVecs) {
      diagnostics.push(
        diagFromSpan(
          VtkErrorCode.COUNT_MISMATCH,
          VtkErrorCode.COUNT_MISMATCH.message(`${vec.kind} '${vec.name}'`, expectedVecs, vec.values.length),
          vec.span,
        ),
      );
    }
  }

  return diagnostics;
}
