// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/tnavigator — Direct Linear-Memory DAE Arena Lowering.
 *
 * Delegates base reservoir physics to `lowerEclipseToDae(deck.eclipse)` and
 * registers tNavigator UQ parameters (`UQ_<name>`) and History Matching
 * objective residuals (`HM_<name>`) directly in `DAEBuilder`.
 */

import { type EclipseDaeOptions, lowerEclipseToDae } from "@modelscript/eclipse";
import { BinOp, Causality, type DAEBuilder, EqKind, Variability, VarType } from "@modelscript/runtime";
import type { TNavigatorDeck, TNavigatorHmObjective } from "../types.js";

export type TNavigatorDaeOptions = EclipseDaeOptions;

function sanitizeIdentifier(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_]/g, "_");
}

function resolveObjectiveMetricVar(dae: DAEBuilder, obj: TNavigatorHmObjective): number {
  const safeWell = obj.wellName ? sanitizeIdentifier(obj.wellName) : "";
  const candidates: string[] = [];

  switch (obj.metric) {
    case "WOPR":
      if (safeWell) candidates.push(`q_oil_${safeWell}`);
      candidates.push("Q_oil_total");
      break;
    case "WWPR":
      if (safeWell) candidates.push(`q_water_${safeWell}`);
      candidates.push("Q_water_total");
      break;
    case "WGPR":
      if (safeWell) candidates.push(`q_gas_${safeWell}`);
      candidates.push("Q_gas_total");
      break;
    case "WBHP":
      if (safeWell) candidates.push(`bhp_${safeWell}`);
      candidates.push("P_avg");
      break;
    case "FOPR":
      candidates.push("Q_oil_total");
      break;
    case "FPR":
      candidates.push("P_avg");
      break;
  }

  for (const name of candidates) {
    const idx = dae.lookupVariable(name);
    if (idx !== -1) return idx;
  }
  return -1;
}

export function lowerTNavigatorToDae(deck: TNavigatorDeck, options?: TNavigatorDaeOptions): DAEBuilder {
  const dae = lowerEclipseToDae(deck.eclipse, options);

  // Register UQ / HM parameters as DAE Input Parameters
  for (const param of deck.uncertaintyParams) {
    const varName = `UQ_${sanitizeIdentifier(param.name)}`;
    const nominal = param.mean ?? param.mode ?? 0.5 * (param.min + param.max);
    if (dae.lookupVariable(varName) === -1) {
      dae.addVariable(varName, VarType.Real, Variability.Parameter, Causality.Input, nominal);
    }
  }

  // Register History Matching objective residuals: HM_<name> = weight * (sim - obs)
  for (const obj of deck.hmObjectives) {
    const varName = `HM_${sanitizeIdentifier(obj.name)}`;
    const hmVar =
      dae.lookupVariable(varName) === -1
        ? dae.addVariable(varName, VarType.Real, Variability.Continuous, Causality.Output, 0.0)
        : dae.lookupVariable(varName);

    const targetVar = resolveObjectiveMetricVar(dae, obj);
    const simExpr = targetVar !== -1 ? dae.addName(targetVar) : dae.addRealLiteral(0.0);
    const diffExpr = dae.addBinaryExpr(BinOp.Sub, simExpr, dae.addRealLiteral(obj.observedValue));
    const weightedExpr = dae.addBinaryExpr(BinOp.Mul, dae.addRealLiteral(obj.weight), diffExpr);
    dae.addEquation(EqKind.Simple, dae.addName(hmVar), weightedExpr);
  }

  return dae;
}
