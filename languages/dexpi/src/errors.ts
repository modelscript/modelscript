// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/dexpi — Pre-flight Diagnostic Error Definitions.
 *
 * Conforms to OpenModelica-style diagnostic formatting (M8901 - M8908).
 */

import type { DexpiRange } from "./types.js";

export type DiagnosticSeverity = "error" | "warning" | "info";

export interface DiagnosticItem {
  code: number;
  rule: string;
  severity: DiagnosticSeverity;
  message: string;
  range?: DexpiRange | undefined;
  tags?: ("unnecessary" | "deprecated")[] | undefined;
  relatedInformation?:
    | Array<{
        message: string;
        uri?: string | undefined;
        startOffset?: number | undefined;
        endOffset?: number | undefined;
        line?: number | undefined;
        col?: number | undefined;
        endLine?: number | undefined;
        endCol?: number | undefined;
      }>
    | undefined;
}

export const DexpiErrorCode = {
  MISSING_PLANT_MODEL: {
    code: 8901,
    rule: "missing-plant-model",
    severity: "error" as DiagnosticSeverity,
    message: () => `DEXPI document is missing required <PlantModel> root element.`,
  },
  DUPLICATE_TAG_NAME: {
    code: 8902,
    rule: "duplicate-tag-name",
    severity: "error" as DiagnosticSeverity,
    message: (tagName: string, kind: string) => `Duplicate TagName '${tagName}' declared on ${kind} element.`,
  },
  DUPLICATE_ID: {
    code: 8903,
    rule: "duplicate-id",
    severity: "error" as DiagnosticSeverity,
    message: (id: string, kind: string) => `Duplicate ID '${id}' declared on ${kind} element.`,
  },
  DANGLING_PIPING_CONNECTION: {
    code: 8904,
    rule: "dangling-piping-connection",
    severity: "error" as DiagnosticSeverity,
    message: (segmentId: string, direction: string, refId: string) =>
      `Piping segment '${segmentId}' connection ${direction} references undefined element '${refId}'.`,
  },
  MISSING_CONNECTION_ENDPOINT: {
    code: 8905,
    rule: "missing-connection-endpoint",
    severity: "warning" as DiagnosticSeverity,
    message: (segmentId: string, missingEnd: string) =>
      `Piping segment '${segmentId}' connection is missing ${missingEnd} endpoint.`,
  },
  MISSING_EQUIPMENT_CLASS: {
    code: 8906,
    rule: "missing-equipment-class",
    severity: "error" as DiagnosticSeverity,
    message: (equipLabel: string) => `Equipment '${equipLabel}' is missing required 'ComponentClass' attribute.`,
  },
  MISSING_EQUIPMENT_TAG: {
    code: 8907,
    rule: "missing-equipment-tag",
    severity: "warning" as DiagnosticSeverity,
    message: (equipId: string) => `Equipment '${equipId}' is missing 'TagName' attribute.`,
  },
  INVALID_NOMINAL_PARAMETER: {
    code: 8908,
    rule: "invalid-nominal-parameter",
    severity: "error" as DiagnosticSeverity,
    message: (elemId: string, paramName: string, value: number) =>
      `Element '${elemId}' specifies non-positive ${paramName} (${value}).`,
  },
} as const;
