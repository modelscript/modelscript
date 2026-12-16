// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/tnavigator — Pre-flight Reservoir & UQ/HM Diagnostics Linter.
 *
 * Delegates base ECLIPSE checks to `lintEclipse(deck.eclipse)` and validates
 * tNavigator extensions (`M9301` - `M9306`).
 */

import { type DiagnosticItem, lintEclipse } from "@modelscript/eclipse";
import { TNavigatorErrorCode } from "../errors.js";
import type { TNavigatorDeck } from "../types.js";

export function lintTNavigator(deck: TNavigatorDeck): DiagnosticItem[] {
  const diagnostics: DiagnosticItem[] = [...lintEclipse(deck.eclipse)];

  // M9301 & M9302: Uncertainty / HM parameter validation
  for (const param of deck.uncertaintyParams) {
    if (!Number.isFinite(param.min) || !Number.isFinite(param.max) || param.min >= param.max) {
      diagnostics.push({
        code: TNavigatorErrorCode.INVALID_UNCERTAINTY_BOUNDS.code,
        rule: TNavigatorErrorCode.INVALID_UNCERTAINTY_BOUNDS.rule,
        severity: TNavigatorErrorCode.INVALID_UNCERTAINTY_BOUNDS.severity,
        message: TNavigatorErrorCode.INVALID_UNCERTAINTY_BOUNDS.message(param.name, param.min, param.max),
        ...(param.range ? { range: param.range } : {}),
      });
    }

    if (
      (param.distribution === "NORMAL" || param.distribution === "LOGNORMAL") &&
      (param.stdDev === undefined || !Number.isFinite(param.stdDev) || param.stdDev <= 0)
    ) {
      diagnostics.push({
        code: TNavigatorErrorCode.INVALID_DISTRIBUTION_STDDEV.code,
        rule: TNavigatorErrorCode.INVALID_DISTRIBUTION_STDDEV.rule,
        severity: TNavigatorErrorCode.INVALID_DISTRIBUTION_STDDEV.severity,
        message: TNavigatorErrorCode.INVALID_DISTRIBUTION_STDDEV.message(param.name, param.distribution, param.stdDev),
        ...(param.range ? { range: param.range } : {}),
      });
    }
  }

  // M9303 & M9304: History matching objective validation
  for (const obj of deck.hmObjectives) {
    if (!Number.isFinite(obj.weight) || obj.weight <= 0) {
      diagnostics.push({
        code: TNavigatorErrorCode.NEGATIVE_HM_WEIGHT.code,
        rule: TNavigatorErrorCode.NEGATIVE_HM_WEIGHT.rule,
        severity: TNavigatorErrorCode.NEGATIVE_HM_WEIGHT.severity,
        message: TNavigatorErrorCode.NEGATIVE_HM_WEIGHT.message(obj.name, obj.weight),
        ...(obj.range ? { range: obj.range } : {}),
      });
    }

    if (obj.wellName && !deck.eclipse.wells.has(obj.wellName)) {
      diagnostics.push({
        code: TNavigatorErrorCode.UNDEFINED_HM_WELL.code,
        rule: TNavigatorErrorCode.UNDEFINED_HM_WELL.rule,
        severity: TNavigatorErrorCode.UNDEFINED_HM_WELL.severity,
        message: TNavigatorErrorCode.UNDEFINED_HM_WELL.message(obj.name, obj.wellName),
        ...(obj.range ? { range: obj.range } : {}),
      });
    }
  }

  // M9305: Empty ARITHMETIC blocks
  for (const range of deck.emptyArithmeticRanges ?? []) {
    diagnostics.push({
      code: TNavigatorErrorCode.EMPTY_ARITHMETIC_BLOCK.code,
      rule: TNavigatorErrorCode.EMPTY_ARITHMETIC_BLOCK.rule,
      severity: TNavigatorErrorCode.EMPTY_ARITHMETIC_BLOCK.severity,
      message: TNavigatorErrorCode.EMPTY_ARITHMETIC_BLOCK.message(),
      range,
    });
  }

  // M9306: Unclosed PYTHON_SCRIPT workflow blocks
  for (const range of deck.unclosedWorkflowRanges ?? []) {
    diagnostics.push({
      code: TNavigatorErrorCode.UNCLOSED_PYTHON_WORKFLOW.code,
      rule: TNavigatorErrorCode.UNCLOSED_PYTHON_WORKFLOW.rule,
      severity: TNavigatorErrorCode.UNCLOSED_PYTHON_WORKFLOW.severity,
      message: TNavigatorErrorCode.UNCLOSED_PYTHON_WORKFLOW.message(),
      range,
    });
  }

  return diagnostics;
}
