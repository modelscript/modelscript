// SPDX-License-Identifier: AGPL-3.0-or-later

import { ZenerErrorCode } from "../errors.js";
import { evaluateZener, type ZenerEvalOptions } from "../evaluator.js";
import type { ZenerDiagnostic } from "../types.js";

/**
 * Runs syntax, Starlark elaboration, design-check (`check()`), and structural
 * netlist connectivity lints (`Z1001`–`Z4003`) on a Zener (`.zen`) file.
 */
export function lintZener(source: string, options?: ZenerEvalOptions): ZenerDiagnostic[] {
  const result = evaluateZener(source, options);
  const diagnostics: ZenerDiagnostic[] = [...result.diagnostics];

  for (const net of result.nets) {
    if (net.kind === "net" && net.pins.length > 0 && net.pins.length < 2) {
      diagnostics.push({
        code: ZenerErrorCode.DANGLING_NET.code,
        severity: "warning",
        message: ZenerErrorCode.DANGLING_NET.message(net.name),
      });
    }
  }

  for (const comp of result.components) {
    if (
      (comp.kind === "Resistor" || comp.kind === "Capacitor" || comp.kind === "Inductor") &&
      comp.value !== undefined &&
      comp.physicalValue === undefined
    ) {
      diagnostics.push({
        code: ZenerErrorCode.INVALID_PHYSICAL_VALUE.code,
        severity: "warning",
        message: ZenerErrorCode.INVALID_PHYSICAL_VALUE.message(comp.refDes, comp.value),
      });
    }
  }

  return diagnostics;
}
