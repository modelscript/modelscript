// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/pharmml — Pre-flight Pharmacometrics Diagnostics Linter.
 */

import { type DiagnosticItem, PharmmlErrorCode } from "../errors.js";
import type { PharmmlDocument } from "../types.js";

const VALID_VARIABILITY_MODEL_TYPES = new Set(["parametervariability", "residualerror"]);

const VALID_VARIABILITY_LEVEL_TYPES = new Set([
  "parametervariability",
  "residualerror",
  "individual",
  "occasion",
  "population",
  "residual",
]);

function classifyPkParameter(symbId: string): "clearance" | "volume" | null {
  const norm = symbId.trim().toLowerCase();
  if (norm === "cl" || norm === "tvcl" || norm === "cl_f" || norm === "q" || norm === "tvq" || /^cl[_0-9]/.test(norm)) {
    return "clearance";
  }
  if (
    norm === "v" ||
    norm === "tvv" ||
    norm === "vc" ||
    norm === "vp" ||
    norm === "v1" ||
    norm === "v2" ||
    norm === "v3" ||
    norm === "vd" ||
    norm === "v_f" ||
    /^v[_0-9]/.test(norm)
  ) {
    return "volume";
  }
  return null;
}

export function lintPharmml(doc: PharmmlDocument): DiagnosticItem[] {
  const diagnostics: DiagnosticItem[] = [];
  const md = doc.modelDefinition;

  const declaredSymbols = new Set<string>(["t", "time"]);
  const declaredVariabilityLevels = new Set<string>();

  // 1. Validate VariabilityModel types and levels
  for (const vm of md.variabilityModels) {
    if (!vm.type || !VALID_VARIABILITY_MODEL_TYPES.has(vm.type.toLowerCase())) {
      diagnostics.push({
        code: PharmmlErrorCode.INVALID_VARIABILITY_LEVEL.code,
        rule: PharmmlErrorCode.INVALID_VARIABILITY_LEVEL.rule,
        severity: PharmmlErrorCode.INVALID_VARIABILITY_LEVEL.severity,
        message: PharmmlErrorCode.INVALID_VARIABILITY_LEVEL.message(vm.id, vm.type || "<missing>"),
        range: vm.range,
      });
    }

    for (const lv of vm.levels) {
      if (!lv.id || lv.id.trim() === "") {
        diagnostics.push({
          code: PharmmlErrorCode.INVALID_VARIABILITY_LEVEL.code,
          rule: PharmmlErrorCode.INVALID_VARIABILITY_LEVEL.rule,
          severity: PharmmlErrorCode.INVALID_VARIABILITY_LEVEL.severity,
          message: PharmmlErrorCode.INVALID_VARIABILITY_LEVEL.message(vm.id, "<empty-level-id>"),
          range: lv.range,
        });
      } else {
        declaredVariabilityLevels.add(lv.id);
      }

      if (lv.type && !VALID_VARIABILITY_LEVEL_TYPES.has(lv.type.toLowerCase())) {
        diagnostics.push({
          code: PharmmlErrorCode.INVALID_VARIABILITY_LEVEL.code,
          rule: PharmmlErrorCode.INVALID_VARIABILITY_LEVEL.rule,
          severity: PharmmlErrorCode.INVALID_VARIABILITY_LEVEL.severity,
          message: PharmmlErrorCode.INVALID_VARIABILITY_LEVEL.message(lv.id || vm.id, lv.type),
          range: lv.range,
        });
      }
    }
  }

  for (const vm of md.variabilityModels) {
    for (const lv of vm.levels) {
      if (lv.referenceLevel && !declaredVariabilityLevels.has(lv.referenceLevel)) {
        diagnostics.push({
          code: PharmmlErrorCode.INVALID_VARIABILITY_LEVEL.code,
          rule: PharmmlErrorCode.INVALID_VARIABILITY_LEVEL.rule,
          severity: PharmmlErrorCode.INVALID_VARIABILITY_LEVEL.severity,
          message: PharmmlErrorCode.INVALID_VARIABILITY_LEVEL.message(lv.id || vm.id, lv.referenceLevel),
          range: lv.range,
        });
      }
    }
  }

  // 2. Collect ParameterModel symbols & check clearance/volume positivity & variability refs
  for (const pm of md.parameterModels) {
    for (const param of pm.parameters.values()) {
      declaredSymbols.add(param.symbId);

      const pkKind = classifyPkParameter(param.symbId);
      if (pkKind && param.value !== undefined && param.value <= 0) {
        diagnostics.push({
          code: PharmmlErrorCode.NEGATIVE_CLEARANCE_OR_VOLUME.code,
          rule: PharmmlErrorCode.NEGATIVE_CLEARANCE_OR_VOLUME.rule,
          severity: PharmmlErrorCode.NEGATIVE_CLEARANCE_OR_VOLUME.severity,
          message: PharmmlErrorCode.NEGATIVE_CLEARANCE_OR_VOLUME.message(param.symbId, pkKind, param.value),
          range: param.range,
        });
      }

      if (param.kind === "random" && param.variabilityLevelRef) {
        if (!declaredVariabilityLevels.has(param.variabilityLevelRef)) {
          diagnostics.push({
            code: PharmmlErrorCode.INVALID_VARIABILITY_LEVEL.code,
            rule: PharmmlErrorCode.INVALID_VARIABILITY_LEVEL.rule,
            severity: PharmmlErrorCode.INVALID_VARIABILITY_LEVEL.severity,
            message: PharmmlErrorCode.INVALID_VARIABILITY_LEVEL.message(param.symbId, param.variabilityLevelRef),
            range: param.range,
          });
        }
      }
    }
  }

  // 3. Collect StructuralModel variables and validate parameter references
  const structuralSymbols = new Set<string>();
  let totalStructuralVars = 0;

  for (const sm of md.structuralModels) {
    for (const v of sm.variables.values()) {
      declaredSymbols.add(v.symbId);
      structuralSymbols.add(v.symbId);
      totalStructuralVars++;
    }
    for (const dv of sm.derivativeVariables.values()) {
      declaredSymbols.add(dv.symbId);
      structuralSymbols.add(dv.symbId);
      totalStructuralVars++;
    }
  }

  if (totalStructuralVars === 0) {
    diagnostics.push({
      code: PharmmlErrorCode.EMPTY_STRUCTURAL_MODEL.code,
      rule: PharmmlErrorCode.EMPTY_STRUCTURAL_MODEL.rule,
      severity: PharmmlErrorCode.EMPTY_STRUCTURAL_MODEL.severity,
      message: PharmmlErrorCode.EMPTY_STRUCTURAL_MODEL.message(md.name || md.id),
      range: md.range,
    });
  }

  for (const sm of md.structuralModels) {
    for (const v of sm.variables.values()) {
      for (const ref of v.referencedSymbols) {
        if (!declaredSymbols.has(ref)) {
          diagnostics.push({
            code: PharmmlErrorCode.MISSING_STRUCTURAL_PARAMETER.code,
            rule: PharmmlErrorCode.MISSING_STRUCTURAL_PARAMETER.rule,
            severity: PharmmlErrorCode.MISSING_STRUCTURAL_PARAMETER.severity,
            message: PharmmlErrorCode.MISSING_STRUCTURAL_PARAMETER.message(v.symbId, ref),
            range: v.range,
          });
        }
      }
    }
    for (const dv of sm.derivativeVariables.values()) {
      for (const ref of dv.referencedSymbols) {
        if (!declaredSymbols.has(ref)) {
          diagnostics.push({
            code: PharmmlErrorCode.MISSING_STRUCTURAL_PARAMETER.code,
            rule: PharmmlErrorCode.MISSING_STRUCTURAL_PARAMETER.rule,
            severity: PharmmlErrorCode.MISSING_STRUCTURAL_PARAMETER.severity,
            message: PharmmlErrorCode.MISSING_STRUCTURAL_PARAMETER.message(dv.symbId, ref),
            range: dv.range,
          });
        }
      }
    }
  }

  // 4. Validate ObservationModel outputs
  for (const om of md.observationModels) {
    for (const obs of om.observations.values()) {
      if (obs.outputRef && !structuralSymbols.has(obs.outputRef) && !declaredSymbols.has(obs.outputRef)) {
        diagnostics.push({
          code: PharmmlErrorCode.UNDEFINED_OBSERVATION_OUTPUT.code,
          rule: PharmmlErrorCode.UNDEFINED_OBSERVATION_OUTPUT.rule,
          severity: PharmmlErrorCode.UNDEFINED_OBSERVATION_OUTPUT.severity,
          message: PharmmlErrorCode.UNDEFINED_OBSERVATION_OUTPUT.message(obs.symbId, obs.outputRef),
          range: obs.range,
        });
      }
    }
  }

  // 5. Validate TrialDesign interventions & arms
  if (doc.trialDesign) {
    for (const inv of doc.trialDesign.interventions.values()) {
      if (inv.doseAmount !== undefined && inv.doseAmount <= 0) {
        diagnostics.push({
          code: PharmmlErrorCode.NEGATIVE_DOSE_AMOUNT.code,
          rule: PharmmlErrorCode.NEGATIVE_DOSE_AMOUNT.rule,
          severity: PharmmlErrorCode.NEGATIVE_DOSE_AMOUNT.severity,
          message: PharmmlErrorCode.NEGATIVE_DOSE_AMOUNT.message(inv.oid, inv.doseAmount),
          range: inv.range,
        });
      }
    }
    for (const arm of doc.trialDesign.arms) {
      if (arm.size !== undefined && arm.size <= 0) {
        diagnostics.push({
          code: PharmmlErrorCode.INVALID_ARM_SIZE.code,
          rule: PharmmlErrorCode.INVALID_ARM_SIZE.rule,
          severity: PharmmlErrorCode.INVALID_ARM_SIZE.severity,
          message: PharmmlErrorCode.INVALID_ARM_SIZE.message(arm.id, arm.size),
          range: arm.range,
        });
      }
    }
  }

  return diagnostics;
}
