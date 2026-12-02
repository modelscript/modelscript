// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/usd — OpenUSD & UsdPhysics Semantic Linter.
 */

import { UsdErrorCode } from "../errors.js";
import type { SourceRange, UsdDiagnostic, UsdStage } from "../types.js";

const DEFAULT_RANGE: SourceRange = { startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 };

export function lintUsdStage(stage: UsdStage): UsdDiagnostic[] {
  const diagnostics: UsdDiagnostic[] = [];

  // 1. Stage metadata checks
  if (stage.metadata.upAxis && stage.metadata.upAxis !== "Y" && stage.metadata.upAxis !== "Z") {
    const firstPrim = stage.prims.values().next().value;
    diagnostics.push({
      code: UsdErrorCode.INVALID_UP_AXIS.code,
      rule: UsdErrorCode.INVALID_UP_AXIS.rule,
      severity: UsdErrorCode.INVALID_UP_AXIS.severity,
      message: UsdErrorCode.INVALID_UP_AXIS.message(stage.metadata.upAxis),
      range: firstPrim?.range ?? DEFAULT_RANGE,
    });
  }

  // 2. Prim and relationship verification
  for (const prim of stage.prims.values()) {
    // Check physics mass
    const massAttr = prim.attributes.get("physics:mass");
    if (massAttr && typeof massAttr.value === "number" && massAttr.value <= 0) {
      diagnostics.push({
        code: UsdErrorCode.NON_POSITIVE_MASS.code,
        rule: UsdErrorCode.NON_POSITIVE_MASS.rule,
        severity: UsdErrorCode.NON_POSITIVE_MASS.severity,
        message: UsdErrorCode.NON_POSITIVE_MASS.message(prim.name, massAttr.value),
        range: massAttr.range ?? prim.range ?? DEFAULT_RANGE,
      });
    }

    // Check diagonal inertia
    const inertiaAttr = prim.attributes.get("physics:diagonalInertia");
    if (inertiaAttr && Array.isArray(inertiaAttr.value)) {
      for (const val of inertiaAttr.value) {
        if (typeof val === "number" && val < 0) {
          diagnostics.push({
            code: UsdErrorCode.NEGATIVE_INERTIA.code,
            rule: UsdErrorCode.NEGATIVE_INERTIA.rule,
            severity: UsdErrorCode.NEGATIVE_INERTIA.severity,
            message: UsdErrorCode.NEGATIVE_INERTIA.message(prim.name, val),
            range: inertiaAttr.range ?? prim.range ?? DEFAULT_RANGE,
          });
          break;
        }
      }
    }

    // Check relationships: dangling targets
    for (const rel of prim.relationships.values()) {
      for (const target of rel.targets) {
        if (target && target.startsWith("/")) {
          if (!stage.prims.has(target)) {
            diagnostics.push({
              code: UsdErrorCode.DANGLING_RELATIONSHIP_TARGET.code,
              rule: UsdErrorCode.DANGLING_RELATIONSHIP_TARGET.rule,
              severity: UsdErrorCode.DANGLING_RELATIONSHIP_TARGET.severity,
              message: UsdErrorCode.DANGLING_RELATIONSHIP_TARGET.message(rel.name, prim.name, target),
              range: rel.range ?? prim.range ?? DEFAULT_RANGE,
            });
          }
        }
      }
    }

    // Check joints
    if (prim.typeName.startsWith("Physics") && prim.typeName.includes("Joint")) {
      const lowerAttr = prim.attributes.get("physics:lowerLimit");
      const upperAttr = prim.attributes.get("physics:upperLimit");

      if (
        lowerAttr &&
        upperAttr &&
        typeof lowerAttr.value === "number" &&
        typeof upperAttr.value === "number" &&
        lowerAttr.value > upperAttr.value
      ) {
        diagnostics.push({
          code: UsdErrorCode.INVERTED_JOINT_LIMITS.code,
          rule: UsdErrorCode.INVERTED_JOINT_LIMITS.rule,
          severity: UsdErrorCode.INVERTED_JOINT_LIMITS.severity,
          message: UsdErrorCode.INVERTED_JOINT_LIMITS.message(prim.name, lowerAttr.value, upperAttr.value),
          range: lowerAttr.range ?? prim.range ?? DEFAULT_RANGE,
        });
      }

      const axisAttr = prim.attributes.get("physics:axis");
      if (axisAttr && typeof axisAttr.value === "string") {
        const ax = axisAttr.value.replace(/['"]/g, "");
        if (ax !== "X" && ax !== "Y" && ax !== "Z") {
          diagnostics.push({
            code: UsdErrorCode.INVALID_JOINT_AXIS.code,
            rule: UsdErrorCode.INVALID_JOINT_AXIS.rule,
            severity: UsdErrorCode.INVALID_JOINT_AXIS.severity,
            message: UsdErrorCode.INVALID_JOINT_AXIS.message(ax, prim.name),
            range: axisAttr.range ?? prim.range ?? DEFAULT_RANGE,
          });
        }
      }
    }
  }

  return diagnostics;
}
