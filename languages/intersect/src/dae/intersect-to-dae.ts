// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/intersect — Direct Linear-Memory DAE Arena Lowering.
 *
 * Calls lowerEclipseToDae on the underlying reservoir deck and emits FM_
 * field-management constraint parameters and algebraic limit variables from IxPy / IXF.
 */

import { lowerEclipseToDae, type EclipseDaeOptions } from "@modelscript/eclipse/dae";
import { Causality, DAEBuilder, EqKind, Variability, VarType } from "@modelscript/runtime";
import type { IntersectDeck } from "../types.js";

export type IntersectDaeOptions = EclipseDaeOptions;

function sanitizeDaeIdent(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_]/g, "_");
}

export function lowerIntersectToDae(deck: IntersectDeck, options?: IntersectDaeOptions): DAEBuilder {
  const modelName = sanitizeDaeIdent(options?.modelName ?? (deck.eclipse.title || "IntersectReservoir"));
  const dae = lowerEclipseToDae(deck.eclipse, {
    ...options,
    modelName,
  });

  const declaredVars = new Set<string>(dae.variables().map((v) => v.name));

  for (const script of deck.ixpyScripts) {
    for (const constraint of script.constraints) {
      const safeTarget = sanitizeDaeIdent(constraint.target);
      const safeType = sanitizeDaeIdent(constraint.constraintType);
      const paramName = `FM_limit_${safeTarget}_${safeType}`;
      const varName = `FM_${safeTarget}_${safeType}`;

      if (declaredVars.has(paramName) || declaredVars.has(varName)) continue;
      declaredVars.add(paramName);
      declaredVars.add(varName);

      const val = Number.isFinite(constraint.value) ? constraint.value : 0.0;
      const limitParam = dae.addVariable(paramName, VarType.Real, Variability.Parameter, Causality.Local, val);
      const limitVar = dae.addVariable(varName, VarType.Real, Variability.Continuous, Causality.Local, val);
      dae.addEquation(EqKind.Simple, dae.addName(limitVar), dae.addName(limitParam));
    }

    for (const action of script.actions) {
      const safeTarget = sanitizeDaeIdent(action.target);
      const safeAction = sanitizeDaeIdent(action.actionType);
      const actionVarName = `FM_action_${safeTarget}_${safeAction}`;
      if (declaredVars.has(actionVarName)) continue;
      declaredVars.add(actionVarName);

      const numericVal =
        typeof action.value === "number" && Number.isFinite(action.value)
          ? action.value
          : action.actionType === "SHUT"
            ? 0.0
            : 1.0;
      const actParam = dae.addVariable(
        `${actionVarName}_flag`,
        VarType.Real,
        Variability.Parameter,
        Causality.Local,
        numericVal,
      );
      const actVar = dae.addVariable(actionVarName, VarType.Real, Variability.Continuous, Causality.Local, numericVal);
      dae.addEquation(EqKind.Simple, dae.addName(actVar), dae.addName(actParam));
    }
  }

  return dae;
}
