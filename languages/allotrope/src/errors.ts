// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/allotrope — Pre-flight Allotrope Simple Model (ASM) Diagnostic Definitions.
 */

import type { AllotropeRange } from "./types.js";

export type DiagnosticSeverity = "error" | "warning" | "info";

export interface DiagnosticItem {
  code: number;
  rule: string;
  severity: DiagnosticSeverity;
  message: string;
  range?: AllotropeRange | undefined;
}

export const AllotropeErrorCode = {
  MISSING_ASM_MANIFEST: {
    code: 9601,
    rule: "missing-asm-manifest",
    severity: "error" as DiagnosticSeverity,
    message: () => `Allotrope ASM document is missing required '$asm.manifest' property.`,
  },
  MISSING_MEASUREMENT_AGGREGATE: {
    code: 9602,
    rule: "missing-measurement-aggregate",
    severity: "warning" as DiagnosticSeverity,
    message: () => `Allotrope ASM document does not contain a 'measurement aggregate document' with measurements.`,
  },
  INVALID_MEASUREMENT_UNIT: {
    code: 9603,
    rule: "invalid-measurement-unit",
    severity: "error" as DiagnosticSeverity,
    message: (quantityName: string, measurementId: string, unit: string) =>
      `Measurement quantity '${quantityName}' in '${measurementId}' specifies invalid or unrecognized unit '${unit}'.`,
  },
  NEGATIVE_PEAK_AREA: {
    code: 9604,
    rule: "negative-peak-area",
    severity: "error" as DiagnosticSeverity,
    message: (peakLabel: string, value: number) =>
      `Chromatography peak '${peakLabel}' specifies negative peak area (${value}).`,
  },
  NEGATIVE_RETENTION_TIME: {
    code: 9605,
    rule: "negative-retention-time",
    severity: "error" as DiagnosticSeverity,
    message: (peakLabel: string, value: number) =>
      `Chromatography peak '${peakLabel}' specifies negative retention time (${value}).`,
  },
  INVALID_QUANTITY_VALUE: {
    code: 9606,
    rule: "invalid-quantity-value",
    severity: "error" as DiagnosticSeverity,
    message: (quantityName: string, measurementId: string) =>
      `Measurement quantity '${quantityName}' in '${measurementId}' specifies non-finite numeric value.`,
  },
  EMPTY_PEAK_LIST: {
    code: 9607,
    rule: "empty-peak-list",
    severity: "warning" as DiagnosticSeverity,
    message: (measurementId: string) => `Chromatography measurement '${measurementId}' declares an empty 'peak list'.`,
  },
  DUPLICATE_MEASUREMENT_ID: {
    code: 9608,
    rule: "duplicate-measurement-id",
    severity: "error" as DiagnosticSeverity,
    message: (measurementId: string) =>
      `Duplicate measurement identifier '${measurementId}' declared in ASM aggregate document.`,
  },
} as const;
