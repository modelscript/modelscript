// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/cobra — Direct Linear-Memory DAE Arena Lowering for Metabolic Networks.
 *
 * Compiles COBRA/Escher metabolic networks into ModelScript's zero-GC, structurally square
 * DAEBuilder:
 *   1. Reaction bounds & objective parameters: lb_r, ub_r, obj_c_r, v_ref_r
 *   2. Reaction flux variables: v_r = v_ref_r
 *   3. Linear objective observable: Z_obj = sum(obj_c_r * v_r)
 *   4. Stoichiometric differential balance ODEs: der(M_i) = sum(S_{i,r} * v_r)
 */

import { BinOp, Causality, DAEBuilder, EqKind, Variability, VarType } from "@modelscript/runtime";
import type { CobraDocument } from "../types.js";

export interface CobraDaeOptions {
  builder?: DAEBuilder | undefined;
  modelName?: string | undefined;
  defaultMetaboliteConcentration?: number | undefined;
}

function createUniqueSanitizer(): (raw: string, fallback: string) => string {
  const used = new Set<string>();
  return (raw: string, fallback: string): string => {
    let base = raw.replace(/[^a-zA-Z0-9_]/g, "_").replace(/^_+|_+$/g, "");
    if (!base) base = fallback;
    if (/^[0-9]/.test(base)) base = `S_${base}`;
    let candidate = base;
    let suffix = 2;
    while (used.has(candidate)) {
      candidate = `${base}_${suffix++}`;
    }
    used.add(candidate);
    return candidate;
  };
}

export function lowerCobraToDae(doc: CobraDocument, options?: CobraDaeOptions): DAEBuilder {
  const rawName = options?.modelName ?? (doc.id || "CobraMetabolicModel");
  const modelName = rawName.replace(/[^a-zA-Z0-9_]/g, "_") || "CobraMetabolicModel";
  const dae = options?.builder ?? new DAEBuilder(undefined, modelName);

  const addAdd = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Add, a, b);
  const addSub = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Sub, a, b);
  const addMul = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Mul, a, b);

  const addParam = (name: string, val: number): string => {
    dae.addVariable(name, VarType.Real, Variability.Parameter, Causality.Local, val);
    dae.addEquation(EqKind.Simple, dae.addNameExpr(name), dae.addRealLiteral(val));
    return name;
  };

  const uniqueRxnId = createUniqueSanitizer();
  const uniqueMetId = createUniqueSanitizer();

  const rxnFluxNameMap = new Map<string, string>();
  const rxnObjNameMap = new Map<string, string>();
  const rxnRefValMap = new Map<string, number>();

  // 1. Reaction flux variables & parameter bounds
  for (let i = 0; i < doc.reactions.length; i++) {
    const rxn = doc.reactions[i]!;
    if (rxnFluxNameMap.has(rxn.id)) continue;

    const rid = uniqueRxnId(rxn.id, `R_${i + 1}`);
    const lb = rxn.lower_bound;
    const ub = rxn.upper_bound;
    const objCoeff = rxn.objective_coefficient;
    const nominal = objCoeff !== 0 ? 1.0 : 0.0;
    const clampedFlux = lb <= ub ? Math.min(ub, Math.max(lb, nominal)) : lb;

    addParam(`lb_${rid}`, lb);
    addParam(`ub_${rid}`, ub);
    const objCName = addParam(`obj_c_${rid}`, objCoeff);
    const vRefName = addParam(`v_ref_${rid}`, clampedFlux);

    const vName = `v_${rid}`;
    dae.addVariable(vName, VarType.Real, Variability.Continuous, Causality.Local, clampedFlux);
    dae.addEquation(EqKind.Simple, dae.addNameExpr(vName), dae.addNameExpr(vRefName));

    rxnFluxNameMap.set(rxn.id, vName);
    rxnObjNameMap.set(rxn.id, objCName);
    rxnRefValMap.set(rxn.id, clampedFlux);
  }

  // 2. Objective observable: Z_obj = sum(obj_c_r * v_r)
  let objInit = 0.0;
  let objRhs: number | null = null;
  for (const rxn of doc.reactions) {
    if (rxn.objective_coefficient === 0) continue;
    const vName = rxnFluxNameMap.get(rxn.id);
    const objCName = rxnObjNameMap.get(rxn.id);
    if (vName === undefined || objCName === undefined) continue;
    objInit += rxn.objective_coefficient * (rxnRefValMap.get(rxn.id) ?? 0.0);
    const term = addMul(dae.addNameExpr(objCName), dae.addNameExpr(vName));
    objRhs = objRhs === null ? term : addAdd(objRhs, term);
  }
  dae.addVariable("Z_obj", VarType.Real, Variability.Continuous, Causality.Output, objInit);
  dae.addEquation(EqKind.Simple, dae.addNameExpr("Z_obj"), objRhs ?? dae.addRealLiteral(0.0));

  // 3. Metabolite concentration states & stoichiometric balance ODEs: der(M_i) = sum(S_{i,r} * v_r)
  const defaultConc = options?.defaultMetaboliteConcentration ?? 1.0;
  const emittedMets = new Set<string>();

  for (let i = 0; i < doc.metabolites.length; i++) {
    const met = doc.metabolites[i]!;
    if (emittedMets.has(met.id)) continue;
    emittedMets.add(met.id);

    const mid = uniqueMetId(met.id, `M_${i + 1}`);
    const initConc = met.initialConcentration ?? defaultConc;
    const mName = `M_${mid}`;
    dae.addVariable(mName, VarType.Real, Variability.Continuous, Causality.Local, initConc);

    let netFluxExpr: number | null = null;
    for (const rxn of doc.reactions) {
      const coeff = rxn.metabolites[met.id];
      if (coeff === undefined || coeff === 0) continue;
      const vName = rxnFluxNameMap.get(rxn.id);
      if (vName === undefined) continue;

      if (coeff < 0) {
        const mag = Math.abs(coeff);
        const term = mag === 1 ? dae.addNameExpr(vName) : addMul(dae.addRealLiteral(mag), dae.addNameExpr(vName));
        netFluxExpr = netFluxExpr === null ? addSub(dae.addRealLiteral(0.0), term) : addSub(netFluxExpr, term);
      } else {
        const term = coeff === 1 ? dae.addNameExpr(vName) : addMul(dae.addRealLiteral(coeff), dae.addNameExpr(vName));
        netFluxExpr = netFluxExpr === null ? term : addAdd(netFluxExpr, term);
      }
    }

    dae.addEquation(EqKind.Simple, dae.addDerExpr(dae.addNameExpr(mName)), netFluxExpr ?? dae.addRealLiteral(0.0));
  }

  return dae;
}
