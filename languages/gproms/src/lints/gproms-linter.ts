// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/gproms — Pre-flight Process Modeling Diagnostics Linter.
 *
 * Implements OpenModelica-style diagnostic codes (M9451 - M9460) for gPROMS models and processes.
 */

import { type DiagnosticItem, GpromsErrorCode } from "../errors.js";
import type { GpromsDocument, GpromsModel, GpromsProcess, GpromsRange } from "../types.js";

function gpromsRangeToRelated(message: string, range?: GpromsRange) {
  if (!range) return undefined;
  return {
    message,
    startOffset: range.startOffset,
    endOffset: range.endOffset,
    line: range.startLine,
    col: range.startColumn,
    endLine: range.endLine,
    endCol: range.endColumn,
  };
}

function findPriorGpromsDeclRange(
  doc: GpromsDocument,
  dup: { kind: string; name: string; scope: string; range?: GpromsRange | undefined },
): GpromsRange | undefined {
  let candidate: GpromsRange | undefined;
  if (dup.kind === "TYPE") {
    candidate = doc.variableTypes.get(dup.name)?.range;
  } else if (dup.kind === "MODEL") {
    candidate = doc.models.get(dup.name)?.range;
  } else if (dup.kind === "PROCESS") {
    candidate = doc.processes.get(dup.name)?.range;
  } else {
    const model = doc.models.get(dup.scope);
    if (model) {
      if (dup.kind === "PARAMETER") candidate = model.parameters.get(dup.name)?.range;
      else if (dup.kind === "DISTRIBUTION_DOMAIN") candidate = model.domains.get(dup.name)?.range;
      else if (dup.kind === "VARIABLE") candidate = model.variables.get(dup.name)?.range;
    }
  }
  if (!candidate) return undefined;
  if (dup.range && candidate.startOffset === dup.range.startOffset && candidate.endOffset === dup.range.endOffset) {
    return undefined;
  }
  return candidate;
}

function resolveModelsForProcess(doc: GpromsDocument, proc: GpromsProcess): GpromsModel[] {
  const result: GpromsModel[] = [];
  const seen = new Set<string>();
  for (const modelName of proc.units.values()) {
    const m = doc.models.get(modelName);
    if (m && !seen.has(m.name)) {
      seen.add(m.name);
      result.push(m);
    }
  }
  if (result.length === 0 && doc.models.size > 0) {
    const first = doc.models.values().next().value;
    if (first) result.push(first);
  }
  return result;
}

function resolveModelForEntry(
  doc: GpromsDocument,
  proc: GpromsProcess,
  unitName: string | undefined,
): GpromsModel | undefined {
  if (unitName) {
    const modelName = proc.units.get(unitName);
    if (modelName) return doc.models.get(modelName);
  }
  return doc.models.values().next().value;
}

export function lintGproms(doc: GpromsDocument): DiagnosticItem[] {
  const diagnostics: DiagnosticItem[] = [];

  // M9460: Duplicate entity declarations recorded during parsing
  for (const dup of doc.duplicateDeclarations) {
    const priorRange = findPriorGpromsDeclRange(doc, dup);
    const rel = gpromsRangeToRelated(`Previous ${dup.kind} '${dup.name}' in '${dup.scope}' declared here.`, priorRange);
    diagnostics.push({
      code: GpromsErrorCode.DUPLICATE_ENTITY_DECLARATION.code,
      rule: GpromsErrorCode.DUPLICATE_ENTITY_DECLARATION.rule,
      severity: GpromsErrorCode.DUPLICATE_ENTITY_DECLARATION.severity,
      message: GpromsErrorCode.DUPLICATE_ENTITY_DECLARATION.message(dup.kind, dup.name, dup.scope),
      range: dup.range,
      ...(rel ? { relatedInformation: [rel] } : {}),
    });
  }

  // M9459: Empty gPROMS model check (no models in document)
  if (doc.models.size === 0) {
    diagnostics.push({
      code: GpromsErrorCode.EMPTY_GPROMS_MODEL.code,
      rule: GpromsErrorCode.EMPTY_GPROMS_MODEL.rule,
      severity: GpromsErrorCode.EMPTY_GPROMS_MODEL.severity,
      message: GpromsErrorCode.EMPTY_GPROMS_MODEL.message("Document"),
    });
  }

  // M9452: Invalid variable type bounds or default value
  for (const vt of doc.variableTypes.values()) {
    if (vt.lowerBound >= vt.upperBound || vt.defaultValue < vt.lowerBound || vt.defaultValue > vt.upperBound) {
      diagnostics.push({
        code: GpromsErrorCode.INVALID_VARIABLE_BOUNDS.code,
        rule: GpromsErrorCode.INVALID_VARIABLE_BOUNDS.rule,
        severity: GpromsErrorCode.INVALID_VARIABLE_BOUNDS.severity,
        message: GpromsErrorCode.INVALID_VARIABLE_BOUNDS.message(
          vt.name,
          vt.defaultValue,
          vt.lowerBound,
          vt.upperBound,
        ),
        range: vt.range,
      });
    }
  }

  // Model-level checks
  for (const model of doc.models.values()) {
    // M9459: Empty model (no variables and no equations)
    if (model.variables.size === 0 && model.equations.length === 0) {
      diagnostics.push({
        code: GpromsErrorCode.EMPTY_GPROMS_MODEL.code,
        rule: GpromsErrorCode.EMPTY_GPROMS_MODEL.rule,
        severity: GpromsErrorCode.EMPTY_GPROMS_MODEL.severity,
        message: GpromsErrorCode.EMPTY_GPROMS_MODEL.message(model.name),
        range: model.range,
      });
      continue;
    }

    // M9451: Variable references undeclared DECLARE TYPE
    for (const v of model.variables.values()) {
      if (!doc.variableTypes.has(v.typeName)) {
        diagnostics.push({
          code: GpromsErrorCode.UNDECLARED_VARIABLE_TYPE.code,
          rule: GpromsErrorCode.UNDECLARED_VARIABLE_TYPE.rule,
          severity: GpromsErrorCode.UNDECLARED_VARIABLE_TYPE.severity,
          message: GpromsErrorCode.UNDECLARED_VARIABLE_TYPE.message(model.name, v.name, v.typeName),
          range: v.range ?? model.range,
        });
      }
    }

    // M9453: Invalid distribution domain bounds or grid points
    for (const dom of model.domains.values()) {
      if (dom.lowerBound >= dom.upperBound || dom.gridPoints < 2) {
        diagnostics.push({
          code: GpromsErrorCode.INVALID_DISTRIBUTION_DOMAIN.code,
          rule: GpromsErrorCode.INVALID_DISTRIBUTION_DOMAIN.rule,
          severity: GpromsErrorCode.INVALID_DISTRIBUTION_DOMAIN.severity,
          message: GpromsErrorCode.INVALID_DISTRIBUTION_DOMAIN.message(
            model.name,
            dom.name,
            dom.lowerBound,
            dom.upperBound,
            dom.gridPoints,
          ),
          range: dom.range ?? model.range,
        });
      }
    }

    // M9454 & M9457: Equation identifier resolution and PARTIAL domain checks
    const allEquations = [...model.boundaryEquations, ...model.equations];
    const reportedUndef = new Set<string>();

    for (const eq of allEquations) {
      for (const ident of eq.identifiers) {
        const isDeclared = model.variables.has(ident) || model.parameters.has(ident) || model.domains.has(ident);
        if (!isDeclared && !reportedUndef.has(ident)) {
          reportedUndef.add(ident);
          diagnostics.push({
            code: GpromsErrorCode.UNDECLARED_EQUATION_IDENTIFIER.code,
            rule: GpromsErrorCode.UNDECLARED_EQUATION_IDENTIFIER.rule,
            severity: GpromsErrorCode.UNDECLARED_EQUATION_IDENTIFIER.severity,
            message: GpromsErrorCode.UNDECLARED_EQUATION_IDENTIFIER.message(model.name, ident),
            range: eq.range ?? model.range,
          });
        }
      }

      for (const p of eq.partials) {
        const v = model.variables.get(p.variable);
        if (!v || !v.domains.includes(p.domain)) {
          diagnostics.push({
            code: GpromsErrorCode.PARTIAL_ON_NON_DISTRIBUTED_VARIABLE.code,
            rule: GpromsErrorCode.PARTIAL_ON_NON_DISTRIBUTED_VARIABLE.rule,
            severity: GpromsErrorCode.PARTIAL_ON_NON_DISTRIBUTED_VARIABLE.severity,
            message: GpromsErrorCode.PARTIAL_ON_NON_DISTRIBUTED_VARIABLE.message(model.name, p.variable, p.domain),
            range: eq.range ?? model.range,
          });
        }
      }
    }

    // Collect differential state variables ($x) in model
    const diffStateVars = new Set<string>();
    for (const eq of allEquations) {
      for (const dv of eq.differentialVariables) {
        if (model.variables.has(dv)) {
          diffStateVars.add(dv);
        }
      }
    }

    // Find processes that instantiate this model
    const matchingProcesses = Array.from(doc.processes.values()).filter((p) =>
      resolveModelsForProcess(doc, p).some((m) => m.name === model.name),
    );

    if (matchingProcesses.length > 0) {
      for (const proc of matchingProcesses) {
        // Count distinct model variables assigned in ASSIGN
        const assignedModelVars = new Set<string>();
        for (const entry of proc.assignEntries) {
          const entryModel = resolveModelForEntry(doc, proc, entry.unitName);
          if (entryModel?.name === model.name && model.variables.has(entry.entityName)) {
            assignedModelVars.add(entry.entityName);
          }
        }

        const eqCount = model.equations.length;
        const assignCount = assignedModelVars.size;
        const varCount = model.variables.size;
        if (eqCount + assignCount !== varCount) {
          diagnostics.push({
            code: GpromsErrorCode.STRUCTURAL_DOF_MISMATCH.code,
            rule: GpromsErrorCode.STRUCTURAL_DOF_MISMATCH.rule,
            severity: GpromsErrorCode.STRUCTURAL_DOF_MISMATCH.severity,
            message: GpromsErrorCode.STRUCTURAL_DOF_MISMATCH.message(model.name, eqCount, assignCount, varCount),
            range: model.range,
          });
        }

        // M9456: Uninitialized differential state variable in PROCESS
        for (const dVar of diffStateVars) {
          const hasInit = proc.initialEntries.some((entry) => {
            const entryModel = resolveModelForEntry(doc, proc, entry.unitName);
            return entryModel?.name === model.name && entry.entityName === dVar;
          });
          if (!hasInit) {
            diagnostics.push({
              code: GpromsErrorCode.UNINITIALIZED_DIFFERENTIAL_STATE.code,
              rule: GpromsErrorCode.UNINITIALIZED_DIFFERENTIAL_STATE.rule,
              severity: GpromsErrorCode.UNINITIALIZED_DIFFERENTIAL_STATE.severity,
              message: GpromsErrorCode.UNINITIALIZED_DIFFERENTIAL_STATE.message(proc.name, dVar),
              range: proc.range ?? model.range,
            });
          }
        }
      }
    } else {
      // Standalone model DOF check when no PROCESS is present
      const eqCount = model.equations.length;
      const varCount = model.variables.size;
      if (eqCount !== varCount) {
        diagnostics.push({
          code: GpromsErrorCode.STRUCTURAL_DOF_MISMATCH.code,
          rule: GpromsErrorCode.STRUCTURAL_DOF_MISMATCH.rule,
          severity: GpromsErrorCode.STRUCTURAL_DOF_MISMATCH.severity,
          message: GpromsErrorCode.STRUCTURAL_DOF_MISMATCH.message(model.name, eqCount, 0, varCount),
          range: model.range,
        });
      }
    }
  }

  // M9458: Overassigned parameter or variable in PROCESS
  for (const proc of doc.processes.values()) {
    const seenSets = new Map<string, (typeof proc.setEntries)[number]>();
    for (const entry of proc.setEntries) {
      const m = resolveModelForEntry(doc, proc, entry.unitName);
      const priorSet = seenSets.get(entry.target);
      if (priorSet) {
        const rel = gpromsRangeToRelated(
          `Previous SET assignment for '${entry.target}' in '${proc.name}' defined here.`,
          priorSet.range ?? proc.range,
        );
        diagnostics.push({
          code: GpromsErrorCode.OVERASSIGNED_PARAMETER_OR_VARIABLE.code,
          rule: GpromsErrorCode.OVERASSIGNED_PARAMETER_OR_VARIABLE.rule,
          severity: GpromsErrorCode.OVERASSIGNED_PARAMETER_OR_VARIABLE.severity,
          message: GpromsErrorCode.OVERASSIGNED_PARAMETER_OR_VARIABLE.message(
            proc.name,
            entry.target,
            "parameter is specified multiple times in SET",
          ),
          range: entry.range ?? proc.range,
          ...(rel ? { relatedInformation: [rel] } : {}),
        });
      } else {
        seenSets.set(entry.target, entry);
      }

      if (m && m.variables.has(entry.entityName) && !m.parameters.has(entry.entityName)) {
        diagnostics.push({
          code: GpromsErrorCode.OVERASSIGNED_PARAMETER_OR_VARIABLE.code,
          rule: GpromsErrorCode.OVERASSIGNED_PARAMETER_OR_VARIABLE.rule,
          severity: GpromsErrorCode.OVERASSIGNED_PARAMETER_OR_VARIABLE.severity,
          message: GpromsErrorCode.OVERASSIGNED_PARAMETER_OR_VARIABLE.message(
            proc.name,
            entry.target,
            "VARIABLE cannot be specified in SET section (use ASSIGN instead)",
          ),
          range: entry.range ?? proc.range,
        });
      }
    }

    const seenAssigns = new Map<string, (typeof proc.assignEntries)[number]>();
    for (const entry of proc.assignEntries) {
      const m = resolveModelForEntry(doc, proc, entry.unitName);
      const priorAssign = seenAssigns.get(entry.target);
      if (priorAssign) {
        const rel = gpromsRangeToRelated(
          `Previous ASSIGN entry for '${entry.target}' in '${proc.name}' defined here.`,
          priorAssign.range ?? proc.range,
        );
        diagnostics.push({
          code: GpromsErrorCode.OVERASSIGNED_PARAMETER_OR_VARIABLE.code,
          rule: GpromsErrorCode.OVERASSIGNED_PARAMETER_OR_VARIABLE.rule,
          severity: GpromsErrorCode.OVERASSIGNED_PARAMETER_OR_VARIABLE.severity,
          message: GpromsErrorCode.OVERASSIGNED_PARAMETER_OR_VARIABLE.message(
            proc.name,
            entry.target,
            "variable is specified multiple times in ASSIGN",
          ),
          range: entry.range ?? proc.range,
          ...(rel ? { relatedInformation: [rel] } : {}),
        });
      } else {
        seenAssigns.set(entry.target, entry);
      }

      if (m && m.parameters.has(entry.entityName) && !m.variables.has(entry.entityName)) {
        diagnostics.push({
          code: GpromsErrorCode.OVERASSIGNED_PARAMETER_OR_VARIABLE.code,
          rule: GpromsErrorCode.OVERASSIGNED_PARAMETER_OR_VARIABLE.rule,
          severity: GpromsErrorCode.OVERASSIGNED_PARAMETER_OR_VARIABLE.severity,
          message: GpromsErrorCode.OVERASSIGNED_PARAMETER_OR_VARIABLE.message(
            proc.name,
            entry.target,
            "PARAMETER cannot be reassigned in ASSIGN section (use SET instead)",
          ),
          range: entry.range ?? proc.range,
        });
      }
    }

    const seenInitials = new Map<string, (typeof proc.initialEntries)[number]>();
    for (const entry of proc.initialEntries) {
      const priorInit = seenInitials.get(entry.target);
      if (priorInit) {
        const rel = gpromsRangeToRelated(
          `Previous INITIAL entry for '${entry.target}' in '${proc.name}' defined here.`,
          priorInit.range ?? proc.range,
        );
        diagnostics.push({
          code: GpromsErrorCode.OVERASSIGNED_PARAMETER_OR_VARIABLE.code,
          rule: GpromsErrorCode.OVERASSIGNED_PARAMETER_OR_VARIABLE.rule,
          severity: GpromsErrorCode.OVERASSIGNED_PARAMETER_OR_VARIABLE.severity,
          message: GpromsErrorCode.OVERASSIGNED_PARAMETER_OR_VARIABLE.message(
            proc.name,
            entry.target,
            "differential state is initialized multiple times in INITIAL",
          ),
          range: entry.range ?? proc.range,
          ...(rel ? { relatedInformation: [rel] } : {}),
        });
      } else {
        seenInitials.set(entry.target, entry);
      }
    }
  }

  return diagnostics;
}
