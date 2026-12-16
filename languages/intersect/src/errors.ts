// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/intersect — Pre-flight Diagnostic Error Definitions (M9201 - M9206).
 */

import type { DiagnosticItem, DiagnosticSeverity } from "@modelscript/eclipse";
import type { IntersectRange } from "./types.js";

export type { DiagnosticItem, DiagnosticSeverity };

export interface IntersectDiagnosticItem extends DiagnosticItem {
  range?: IntersectRange | undefined;
}

export const IntersectErrorCode = {
  IXPY_UNDEFINED_WELL: {
    code: 9201,
    rule: "ixpy-undefined-well",
    severity: "error" as DiagnosticSeverity,
    message: (wellName: string) =>
      `IxPy script references well '${wellName}' not declared in WELSPECS or Well definitions.`,
  },
  IXPY_UNDEFINED_GROUP: {
    code: 9202,
    rule: "ixpy-undefined-group",
    severity: "error" as DiagnosticSeverity,
    message: (groupName: string) =>
      `IxPy script references group '${groupName}' not declared in WELSPECS, GRUPTREE, or Group definitions.`,
  },
  IXPY_INVALID_CONSTRAINT: {
    code: 9203,
    rule: "ixpy-invalid-constraint",
    severity: "error" as DiagnosticSeverity,
    message: (target: string, constraintType: string, value: number) =>
      `Invalid negative '${constraintType}' constraint (${value}) for '${target}' in IxPy / WELL_CONSTRAINT.`,
  },
  IXF_EMPTY_BLOCK: {
    code: 9204,
    rule: "ixf-empty-block",
    severity: "error" as DiagnosticSeverity,
    message: (blockKind: string, blockName: string) =>
      `IXF '${blockKind}' block${blockName ? ` '${blockName}'` : ""} is empty.`,
  },
  IXPY_SYNTAX_MISMATCH: {
    code: 9205,
    rule: "ixpy-syntax-mismatch",
    severity: "error" as DiagnosticSeverity,
    message: (detail: string) => `Unclosed or mismatched START_PYTHON / END_PYTHON block (${detail}).`,
  },
  CONFLICTING_FM_ACTION: {
    code: 9206,
    rule: "conflicting-fm-action",
    severity: "error" as DiagnosticSeverity,
    message: (target: string, detail: string) => `Conflicting FM_ACTION target '${target}': ${detail}.`,
  },
} as const;
