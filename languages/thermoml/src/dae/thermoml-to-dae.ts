// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/thermoml — Direct Linear-Memory DAE Arena Lowering for Thermophysical Observables.
 *
 * Compiles ThermoML <PureOrMixtureData> datasets, state variables, measured property
 * observables, and combined uncertainty bounds directly into ModelScript's zero-GC
 * DAEBuilder struct-of-arrays arena as a structurally square system:
 *   1. Independent state variables per data point: state_d<N>_v<V>_pt<K>
 *   2. Property observable & uncertainty parameters: nom_..., unc_..., obs_...
 *   3. Uncertainty interval bounds: lb_... = obs_... - unc_..., ub_... = obs_... + unc_...
 */

import { BinOp, Causality, DAEBuilder, EqKind, Variability, VarType } from "@modelscript/runtime";
import type { ThermoMLDocument } from "../types.js";

export interface ThermoMLDaeOptions {
  builder?: DAEBuilder | undefined;
  modelName?: string | undefined;
}

function sanitizeId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_]/g, "_");
  return cleaned.length > 0 ? cleaned : "unnamed";
}

export function lowerThermoMLToDae(doc: ThermoMLDocument, options?: ThermoMLDaeOptions): DAEBuilder {
  const report = doc.report;
  const rawName = options?.modelName ?? (report.citation.title || "ThermoMLDataReport");
  const modelName = sanitizeId(rawName).slice(0, 48);
  const dae = options?.builder ?? new DAEBuilder(undefined, modelName);

  const addAdd = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Add, a, b);
  const addSub = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Sub, a, b);

  const usedNames = new Set<string>();
  const uniqueVarName = (base: string): string => {
    let candidate = base;
    let idx = 1;
    while (usedNames.has(candidate)) {
      candidate = `${base}_${idx++}`;
    }
    usedNames.add(candidate);
    return candidate;
  };

  for (let dIdx = 0; dIdx < report.pureOrMixtureData.length; dIdx++) {
    const dataset = report.pureOrMixtureData[dIdx]!;
    const dNum = dataset.dataNumber || dIdx + 1;

    // 1. State variable summary parameters across dataset
    for (const v of dataset.variables) {
      const vals = dataset.numValues.flatMap((nv) =>
        nv.variableValues.filter((vv) => vv.varNumber === v.varNumber).map((vv) => vv.value),
      );
      const meanVal = vals.length > 0 ? vals.reduce((a, b) => a + b, 0) / vals.length : 0.0;
      const vSlug = sanitizeId(v.varName).slice(0, 20);
      const stateVar = dae.addVariable(
        uniqueVarName(`state_d${dNum}_v${v.varNumber}_${vSlug}`),
        VarType.Real,
        Variability.Parameter,
        Causality.Local,
        meanVal,
      );
      dae.addEquation(EqKind.Simple, dae.addName(stateVar), dae.addRealLiteral(meanVal));
    }

    // 2. Data point variable values and property observable + uncertainty bounds
    for (let ptIdx = 0; ptIdx < dataset.numValues.length; ptIdx++) {
      const nv = dataset.numValues[ptIdx]!;
      const ptNum = ptIdx + 1;

      for (const vv of nv.variableValues) {
        const vVar = dae.addVariable(
          uniqueVarName(`var_d${dNum}_v${vv.varNumber}_pt${ptNum}`),
          VarType.Real,
          Variability.Parameter,
          Causality.Local,
          vv.value,
        );
        dae.addEquation(EqKind.Simple, dae.addName(vVar), dae.addRealLiteral(vv.value));
      }

      for (const pv of nv.propertyValues) {
        const propDef = dataset.properties.find((p) => p.propNumber === pv.propNumber);
        const fallbackUnc =
          propDef?.combinedUncertainty?.expandedUncertainty ?? propDef?.combinedUncertainty?.standardUncertainty ?? 0.0;
        const uncVal = Math.max(0.0, pv.uncertainty ?? fallbackUnc);
        const prefix = `d${dNum}_p${pv.propNumber}_pt${ptNum}`;

        const nomVar = dae.addVariable(
          uniqueVarName(`nom_${prefix}`),
          VarType.Real,
          Variability.Parameter,
          Causality.Local,
          pv.value,
        );
        const uncVar = dae.addVariable(
          uniqueVarName(`unc_${prefix}`),
          VarType.Real,
          Variability.Parameter,
          Causality.Local,
          uncVal,
        );
        const obsVar = dae.addVariable(
          uniqueVarName(`obs_${prefix}`),
          VarType.Real,
          Variability.Continuous,
          Causality.Output,
          pv.value,
        );
        const lbVar = dae.addVariable(
          uniqueVarName(`lb_${prefix}`),
          VarType.Real,
          Variability.Continuous,
          Causality.Output,
          pv.value - uncVal,
        );
        const ubVar = dae.addVariable(
          uniqueVarName(`ub_${prefix}`),
          VarType.Real,
          Variability.Continuous,
          Causality.Output,
          pv.value + uncVal,
        );

        dae.addEquation(EqKind.Simple, dae.addName(nomVar), dae.addRealLiteral(pv.value));
        dae.addEquation(EqKind.Simple, dae.addName(uncVar), dae.addRealLiteral(uncVal));
        dae.addEquation(EqKind.Simple, dae.addName(obsVar), dae.addName(nomVar));
        dae.addEquation(EqKind.Simple, dae.addName(lbVar), addSub(dae.addName(obsVar), dae.addName(uncVar)));
        dae.addEquation(EqKind.Simple, dae.addName(ubVar), addAdd(dae.addName(obsVar), dae.addName(uncVar)));
      }
    }

    // 3. Ensure properties declared without NumValues still get observable/uncertainty equations
    for (const p of dataset.properties) {
      const hasPoints = dataset.numValues.some((nv) => nv.propertyValues.some((pv) => pv.propNumber === p.propNumber));
      if (hasPoints) continue;

      const uncVal = Math.max(
        0.0,
        p.combinedUncertainty?.expandedUncertainty ?? p.combinedUncertainty?.standardUncertainty ?? 0.0,
      );
      const prefix = `d${dNum}_p${p.propNumber}`;

      const obsVar = dae.addVariable(
        uniqueVarName(`obs_${prefix}`),
        VarType.Real,
        Variability.Continuous,
        Causality.Output,
        0.0,
      );
      const uncVar = dae.addVariable(
        uniqueVarName(`unc_${prefix}`),
        VarType.Real,
        Variability.Parameter,
        Causality.Local,
        uncVal,
      );
      const lbVar = dae.addVariable(
        uniqueVarName(`lb_${prefix}`),
        VarType.Real,
        Variability.Continuous,
        Causality.Output,
        -uncVal,
      );
      const ubVar = dae.addVariable(
        uniqueVarName(`ub_${prefix}`),
        VarType.Real,
        Variability.Continuous,
        Causality.Output,
        uncVal,
      );

      dae.addEquation(EqKind.Simple, dae.addName(obsVar), dae.addRealLiteral(0.0));
      dae.addEquation(EqKind.Simple, dae.addName(uncVar), dae.addRealLiteral(uncVal));
      dae.addEquation(EqKind.Simple, dae.addName(lbVar), addSub(dae.addName(obsVar), dae.addName(uncVar)));
      dae.addEquation(EqKind.Simple, dae.addName(ubVar), addAdd(dae.addName(obsVar), dae.addName(uncVar)));
    }
  }

  return dae;
}
