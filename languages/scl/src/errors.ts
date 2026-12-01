// SPDX-License-Identifier: AGPL-3.0-or-later

import { SclErrorCode } from "./lints/index.js";

/** Diagnostic rule metadata catalog for IEC 61850 SCL files (`@modelscript/scl`). */
export const SclLintRules = {
  INVALID_HEADER: {
    code: SclErrorCode.INVALID_HEADER,
    rule: "invalid-header",
    severity: "error" as const,
    message: () => "SCL document is missing a valid <Header id> attribute.",
  },
  MISSING_REQUIRED_LN: {
    code: SclErrorCode.MISSING_REQUIRED_LN,
    rule: "missing-required-ln",
    severity: "error" as const,
    message: (iedName: string) => `IED '${iedName}' lacks mandatory logical node zero (LLN0).`,
  },
  UNBOUND_DATASET: {
    code: SclErrorCode.UNBOUND_DATASET,
    rule: "unbound-dataset",
    severity: "error" as const,
    message: (gseName: string, iedName: string, datSet: string) =>
      `GSEControl '${gseName}' in IED '${iedName}' references non-existent DataSet '${datSet}'.`,
  },
  MISSING_SUBNET_ADDRESS: {
    code: SclErrorCode.MISSING_SUBNET_ADDRESS,
    rule: "missing-subnet-address",
    severity: "warning" as const,
    message: (gseName: string, iedName: string) =>
      `GOOSE control '${gseName}' on IED '${iedName}' lacks a <ConnectedAP> address entry in <Communication>.`,
  },
  TRIP_LATENCY_VIOLATION: {
    code: SclErrorCode.TRIP_LATENCY_VIOLATION,
    rule: "trip-latency-violation",
    severity: "error" as const,
    message: (gseName: string, iedName: string, minTimeMs: string) =>
      `GOOSE trip stream '${gseName}' in IED '${iedName}' minTime=${minTimeMs}ms exceeds IEC 61850-5 Type 1A 4ms trip latency limit.`,
  },
  EQUIPMENT_MISSING_TERMINAL: {
    code: SclErrorCode.EQUIPMENT_MISSING_TERMINAL,
    rule: "equipment-missing-terminal",
    severity: "warning" as const,
    message: (equipmentName: string, bayName: string) =>
      `ConductingEquipment '${equipmentName}' in bay '${bayName}' has no defined <Terminal> connections.`,
  },
};
