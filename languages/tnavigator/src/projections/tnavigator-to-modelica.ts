// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/tnavigator — Modelica 3.x Projection with UQ Parameters & HM Residuals.
 */

import { eclipseToModelica } from "@modelscript/eclipse";
import type { TNavigatorDeck } from "../types.js";

function sanitizeIdent(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_]/g, "_");
}

function metricToModelicaVar(metric: string, wellName?: string): string {
  const w = wellName ? sanitizeIdent(wellName) : "";
  switch (metric) {
    case "WOPR":
      return w ? `q_oil_${w}` : "Q_oil_total";
    case "WWPR":
      return w ? `q_water_${w}` : "Q_water_total";
    case "WGPR":
      return w ? `q_gas_${w}` : "Q_gas_total";
    case "WBHP":
      return w ? `bhp_${w}` : "P_avg";
    case "FPR":
      return "P_avg";
    default:
      return "Q_oil_total";
  }
}

export function tnavigatorToModelica(deck: TNavigatorDeck, modelName = "TNavigatorSimulation"): string {
  const safeModelName = sanitizeIdent(modelName);
  const baseModelica = eclipseToModelica(deck.eclipse, safeModelName);

  if (deck.uncertaintyParams.length === 0 && deck.hmObjectives.length === 0) {
    return baseModelica;
  }

  const paramLines: string[] = [];
  if (deck.uncertaintyParams.length > 0) {
    paramLines.push(`  // --- tNavigator Uncertainty Parameters ---`);
    for (const p of deck.uncertaintyParams) {
      const ident = `UQ_${sanitizeIdent(p.name)}`;
      const nominal = p.mean ?? p.mode ?? 0.5 * (p.min + p.max);
      paramLines.push(
        `  parameter Real ${ident}(min = ${p.min}, max = ${p.max}) = ${nominal} "UQ ${p.distribution} multiplier for ${p.targetProperty}";`,
      );
    }
  }

  if (deck.hmObjectives.length > 0) {
    paramLines.push(`  // --- tNavigator History Matching Residuals ---`);
    for (const obj of deck.hmObjectives) {
      const ident = `HM_${sanitizeIdent(obj.name)}`;
      paramLines.push(`  Real ${ident}(start = 0.0) "HM residual for ${obj.metric}";`);
    }
  }

  const eqLines: string[] = [];
  if (deck.hmObjectives.length > 0) {
    eqLines.push(`  // --- History Matching Objective Equations ---`);
    for (const obj of deck.hmObjectives) {
      const ident = `HM_${sanitizeIdent(obj.name)}`;
      const simVar = metricToModelicaVar(obj.metric, obj.wellName);
      eqLines.push(`  ${ident} = ${obj.weight} * (${simVar} - ${obj.observedValue});`);
    }
  }

  let result = baseModelica;
  if (paramLines.length > 0) {
    result = result.replace(/\nequation\n/, `\n${paramLines.join("\n")}\n\nequation\n`);
  }
  if (eqLines.length > 0) {
    const endMarker = `\nend ${safeModelName};`;
    result = result.replace(endMarker, `\n${eqLines.join("\n")}${endMarker}`);
  }
  return result;
}
