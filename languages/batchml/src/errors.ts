// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/batchml — Pre-flight Diagnostic Error Definitions.
 *
 * Conforms to OpenModelica-style diagnostic formatting (M8951 - M8958).
 */

import type { BatchmlRange } from "./types.js";

export type DiagnosticSeverity = "error" | "warning" | "info";

export interface DiagnosticItem {
  code: number;
  rule: string;
  severity: DiagnosticSeverity;
  message: string;
  range?: BatchmlRange | undefined;
  tags?: ("unnecessary" | "deprecated")[] | undefined;
}

export const BatchmlErrorCode = {
  MISSING_MASTER_RECIPE: {
    code: 8951,
    rule: "missing-master-recipe",
    severity: "error" as DiagnosticSeverity,
    message: () => `BatchML document contains no <MasterRecipe> element.`,
  },
  DUPLICATE_ID: {
    code: 8952,
    rule: "duplicate-id",
    severity: "error" as DiagnosticSeverity,
    message: (id: string, kind: string, recipeId: string) =>
      `Duplicate ID '${id}' declared on ${kind} in master recipe '${recipeId}'.`,
  },
  UNREACHABLE_STEP: {
    code: 8953,
    rule: "unreachable-step",
    severity: "error" as DiagnosticSeverity,
    message: (stepId: string, recipeId: string) =>
      `Step '${stepId}' in master recipe '${recipeId}' is unreachable from the initial step.`,
  },
  DANGLING_TRANSITION_REFERENCE: {
    code: 8954,
    rule: "dangling-transition-reference",
    severity: "error" as DiagnosticSeverity,
    message: (transId: string, direction: string, stepId: string) =>
      `Transition '${transId}' ${direction} references undefined step '${stepId}'.`,
  },
  MISSING_EQUIPMENT_REQUIREMENT: {
    code: 8955,
    rule: "missing-equipment-requirement",
    severity: "error" as DiagnosticSeverity,
    message: (targetId: string, eqReqId?: string) =>
      eqReqId
        ? `Recipe element or step '${targetId}' references undefined equipment requirement '${eqReqId}'.`
        : `Master recipe '${targetId}' defines procedure steps or elements without any <EquipmentRequirement>.`,
  },
  MISSING_INITIAL_STEP: {
    code: 8956,
    rule: "missing-initial-step",
    severity: "warning" as DiagnosticSeverity,
    message: (recipeId: string) => `Master recipe '${recipeId}' has steps but no explicit initial (Begin) step.`,
  },
  EMPTY_PROCEDURE_LOGIC: {
    code: 8957,
    rule: "empty-procedure-logic",
    severity: "warning" as DiagnosticSeverity,
    message: (recipeId: string) => `Master recipe '${recipeId}' defines no steps in <ProcedureLogic>.`,
  },
  INVALID_TRANSITION_CONDITION: {
    code: 8958,
    rule: "invalid-transition-condition",
    severity: "warning" as DiagnosticSeverity,
    message: (transId: string) => `Transition '${transId}' is missing a <Condition> expression.`,
  },
} as const;
