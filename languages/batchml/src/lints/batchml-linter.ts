// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/batchml — Pre-flight ISA-88 Master Recipe Diagnostics Linter.
 *
 * Implements OpenModelica-style diagnostic codes (M8951 - M8958):
 * - Duplicate IDs across steps, transitions, recipe elements, parameters, equipment requirements
 * - Unreachable steps in ProcedureLogic SFC graph
 * - Dangling transition FromID/ToID references
 * - Missing or undefined equipment requirements
 */

import { type DiagnosticItem, BatchmlErrorCode } from "../errors.js";
import type { BatchmlDocument, BatchmlMasterRecipe, BatchmlRecipeElement } from "../types.js";

function checkRecipe(recipe: BatchmlMasterRecipe, diagnostics: DiagnosticItem[]): void {
  const recipeId = recipe.id || "MasterRecipe";

  // 1. Duplicate ID detection within MasterRecipe
  const seenIds = new Set<string>();
  const recordId = (id: string, kind: string, range: DiagnosticItem["range"]): void => {
    if (!id) return;
    if (seenIds.has(id)) {
      diagnostics.push({
        code: BatchmlErrorCode.DUPLICATE_ID.code,
        rule: BatchmlErrorCode.DUPLICATE_ID.rule,
        severity: BatchmlErrorCode.DUPLICATE_ID.severity,
        message: BatchmlErrorCode.DUPLICATE_ID.message(id, kind, recipeId),
        range,
      });
    } else {
      seenIds.add(id);
    }
  };

  const eqReqIds = new Set<string>();
  for (const er of recipe.equipmentRequirements) {
    recordId(er.id, "EquipmentRequirement", er.range);
    if (er.id) eqReqIds.add(er.id);
  }

  for (const p of recipe.parameters) {
    recordId(p.id, "Parameter", p.range);
  }

  const recipeElementIds = new Set<string>();
  const visitRecipeElement = (el: BatchmlRecipeElement): void => {
    recordId(el.id, "RecipeElement", el.range);
    if (el.id) recipeElementIds.add(el.id);

    for (const eqReqRef of el.equipmentRequirementIds) {
      if (!eqReqIds.has(eqReqRef)) {
        diagnostics.push({
          code: BatchmlErrorCode.MISSING_EQUIPMENT_REQUIREMENT.code,
          rule: BatchmlErrorCode.MISSING_EQUIPMENT_REQUIREMENT.rule,
          severity: BatchmlErrorCode.MISSING_EQUIPMENT_REQUIREMENT.severity,
          message: BatchmlErrorCode.MISSING_EQUIPMENT_REQUIREMENT.message(el.id || "<anonymous>", eqReqRef),
          range: el.range,
        });
      }
    }

    for (const child of el.childElements) {
      visitRecipeElement(child);
    }
  };

  for (const el of recipe.recipeElements) {
    visitRecipeElement(el);
  }

  // 2. Steps & Transitions
  const stepMap = new Map<string, (typeof recipe.steps)[number]>();
  for (const s of recipe.steps) {
    recordId(s.id, "Step", s.range);
    if (s.id && !stepMap.has(s.id)) {
      stepMap.set(s.id, s);
    }
    if (s.equipmentRequirementId && !eqReqIds.has(s.equipmentRequirementId)) {
      diagnostics.push({
        code: BatchmlErrorCode.MISSING_EQUIPMENT_REQUIREMENT.code,
        rule: BatchmlErrorCode.MISSING_EQUIPMENT_REQUIREMENT.rule,
        severity: BatchmlErrorCode.MISSING_EQUIPMENT_REQUIREMENT.severity,
        message: BatchmlErrorCode.MISSING_EQUIPMENT_REQUIREMENT.message(
          s.id || "<anonymous>",
          s.equipmentRequirementId,
        ),
        range: s.range,
      });
    }
  }

  // Missing recipe-level equipment requirements when procedure defines steps or recipe elements
  if ((recipe.steps.length > 0 || recipe.recipeElements.length > 0) && recipe.equipmentRequirements.length === 0) {
    diagnostics.push({
      code: BatchmlErrorCode.MISSING_EQUIPMENT_REQUIREMENT.code,
      rule: BatchmlErrorCode.MISSING_EQUIPMENT_REQUIREMENT.rule,
      severity: BatchmlErrorCode.MISSING_EQUIPMENT_REQUIREMENT.severity,
      message: BatchmlErrorCode.MISSING_EQUIPMENT_REQUIREMENT.message(recipeId),
      range: recipe.range,
    });
  }

  for (const t of recipe.transitions) {
    recordId(t.id, "Transition", t.range);
    if (!t.condition || t.condition.trim() === "") {
      diagnostics.push({
        code: BatchmlErrorCode.INVALID_TRANSITION_CONDITION.code,
        rule: BatchmlErrorCode.INVALID_TRANSITION_CONDITION.rule,
        severity: BatchmlErrorCode.INVALID_TRANSITION_CONDITION.severity,
        message: BatchmlErrorCode.INVALID_TRANSITION_CONDITION.message(t.id || "<anonymous>"),
        range: t.range,
      });
    }

    for (const fromId of t.fromIds) {
      if (!stepMap.has(fromId)) {
        diagnostics.push({
          code: BatchmlErrorCode.DANGLING_TRANSITION_REFERENCE.code,
          rule: BatchmlErrorCode.DANGLING_TRANSITION_REFERENCE.rule,
          severity: BatchmlErrorCode.DANGLING_TRANSITION_REFERENCE.severity,
          message: BatchmlErrorCode.DANGLING_TRANSITION_REFERENCE.message(t.id || "<anonymous>", "FromID", fromId),
          range: t.range,
        });
      }
    }

    for (const toId of t.toIds) {
      if (!stepMap.has(toId)) {
        diagnostics.push({
          code: BatchmlErrorCode.DANGLING_TRANSITION_REFERENCE.code,
          rule: BatchmlErrorCode.DANGLING_TRANSITION_REFERENCE.rule,
          severity: BatchmlErrorCode.DANGLING_TRANSITION_REFERENCE.severity,
          message: BatchmlErrorCode.DANGLING_TRANSITION_REFERENCE.message(t.id || "<anonymous>", "ToID", toId),
          range: t.range,
        });
      }
    }
  }

  if (recipe.steps.length === 0) {
    diagnostics.push({
      code: BatchmlErrorCode.EMPTY_PROCEDURE_LOGIC.code,
      rule: BatchmlErrorCode.EMPTY_PROCEDURE_LOGIC.rule,
      severity: BatchmlErrorCode.EMPTY_PROCEDURE_LOGIC.severity,
      message: BatchmlErrorCode.EMPTY_PROCEDURE_LOGIC.message(recipeId),
      range: recipe.range,
    });
    return;
  }

  // 3. Unreachable Step Analysis via BFS from initial step(s)
  const adjacency = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  for (const id of stepMap.keys()) {
    adjacency.set(id, []);
    inDegree.set(id, 0);
  }

  for (const t of recipe.transitions) {
    for (const f of t.fromIds) {
      if (!stepMap.has(f)) continue;
      for (const to of t.toIds) {
        if (!stepMap.has(to)) continue;
        adjacency.get(f)!.push(to);
        inDegree.set(to, (inDegree.get(to) ?? 0) + 1);
      }
    }
  }

  const explicitInitials = recipe.steps.filter(
    (s) =>
      s.recipeElementType?.toLowerCase() === "begin" ||
      s.id.toLowerCase() === "begin" ||
      s.id.toLowerCase() === "start" ||
      s.id.toLowerCase() === "init",
  );

  let initialIds: string[] = [];
  if (explicitInitials.length > 0) {
    initialIds = explicitInitials.map((s) => s.id).filter(Boolean);
  } else {
    diagnostics.push({
      code: BatchmlErrorCode.MISSING_INITIAL_STEP.code,
      rule: BatchmlErrorCode.MISSING_INITIAL_STEP.rule,
      severity: BatchmlErrorCode.MISSING_INITIAL_STEP.severity,
      message: BatchmlErrorCode.MISSING_INITIAL_STEP.message(recipeId),
      range: recipe.range,
    });
    const firstRoot = recipe.steps.find((s) => (inDegree.get(s.id) ?? 0) === 0) ?? recipe.steps[0];
    if (firstRoot?.id) initialIds = [firstRoot.id];
  }

  const visited = new Set<string>(initialIds);
  const queue = [...initialIds];
  while (queue.length > 0) {
    const curr = queue.shift()!;
    for (const nxt of adjacency.get(curr) ?? []) {
      if (!visited.has(nxt)) {
        visited.add(nxt);
        queue.push(nxt);
      }
    }
  }

  for (const s of recipe.steps) {
    if (s.id && !visited.has(s.id)) {
      diagnostics.push({
        code: BatchmlErrorCode.UNREACHABLE_STEP.code,
        rule: BatchmlErrorCode.UNREACHABLE_STEP.rule,
        severity: BatchmlErrorCode.UNREACHABLE_STEP.severity,
        message: BatchmlErrorCode.UNREACHABLE_STEP.message(s.id, recipeId),
        range: s.range,
      });
    }
  }
}

export function lintBatchml(doc: BatchmlDocument): DiagnosticItem[] {
  const diagnostics: DiagnosticItem[] = [];

  if (doc.recipes.length === 0) {
    diagnostics.push({
      code: BatchmlErrorCode.MISSING_MASTER_RECIPE.code,
      rule: BatchmlErrorCode.MISSING_MASTER_RECIPE.rule,
      severity: BatchmlErrorCode.MISSING_MASTER_RECIPE.severity,
      message: BatchmlErrorCode.MISSING_MASTER_RECIPE.message(),
    });
    return diagnostics;
  }

  for (const recipe of doc.recipes) {
    checkRecipe(recipe, diagnostics);
  }

  return diagnostics;
}
