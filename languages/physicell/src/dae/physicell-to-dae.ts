// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/physicell — Direct Linear-Memory DAE Arena Lowering for PhysiCell Models.
 *
 * Compiles PhysiCell microenvironment substrates (diffusion, decay, boundary exchange,
 * cellular secretion/uptake) and cell definition population dynamics (cycle growth minus death)
 * into a structurally square zero-GC DAEBuilder.
 */

import { BinOp, Causality, DAEBuilder, EqKind, Variability, VarType } from "@modelscript/runtime";
import type { PhysiCellDocument } from "../types.js";

export interface PhysiCellDaeOptions {
  builder?: DAEBuilder | undefined;
  modelName?: string | undefined;
}

function sanitizeId(raw: string): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned) return "entity";
  return /^[0-9]/.test(cleaned) ? `v_${cleaned}` : cleaned;
}

export function lowerPhysicellToDae(doc: PhysiCellDocument, options?: PhysiCellDaeOptions): DAEBuilder {
  const rawName = options?.modelName ?? doc.rootTagName ?? "PhysiCellModel";
  const modelName = sanitizeId(rawName);
  const dae = options?.builder ?? new DAEBuilder(undefined, modelName);

  const addAdd = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Add, a, b);
  const addSub = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Sub, a, b);
  const addMul = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Mul, a, b);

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

  const dx = doc.domain?.dx && doc.domain.dx > 0 ? doc.domain.dx : 20.0;
  const charLengthSq = dx * dx;

  // 1. Pre-register cell population state variables & growth/death parameters
  interface CellVarBundle {
    popVar: number;
    growthVar: number;
    deathVar: number;
    label: string;
  }
  const cellBundles = new Map<string, CellVarBundle>();

  for (let i = 0; i < doc.cellDefinitions.length; i++) {
    const cell = doc.cellDefinitions[i]!;
    const label = sanitizeId(cell.name || cell.id || `cell_${i + 1}`);
    const initPop =
      cell.initialPopulation !== undefined && cell.initialPopulation >= 0 ? cell.initialPopulation : 100.0;

    // Effective cycle proliferation rate from phase transition rates
    const rates = cell.cycle?.phaseTransitionRates ?? [];
    let growthVal = 0.0;
    if (rates.length > 0) {
      const positiveRates = rates.filter((r) => r.rate > 0).map((r) => r.rate);
      if (positiveRates.length > 0) {
        const invSum = positiveRates.reduce((acc, r) => acc + 1.0 / r, 0.0);
        growthVal = invSum > 0 ? 1.0 / invSum : 0.0;
      }
    }

    const deathVal = cell.deathModels.reduce(
      (acc, dm) => acc + (dm.deathRate && dm.deathRate > 0 ? dm.deathRate : 0.0),
      0.0,
    );

    const popVar = dae.addVariable(
      uniqueVarName(`N_${label}`),
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      initPop,
    );
    const growthVar = dae.addVariable(
      uniqueVarName(`r_growth_${label}`),
      VarType.Real,
      Variability.Parameter,
      Causality.Local,
      growthVal,
    );
    dae.addEquation(EqKind.Simple, dae.addName(growthVar), dae.addRealLiteral(growthVal));

    const deathVar = dae.addVariable(
      uniqueVarName(`r_death_${label}`),
      VarType.Real,
      Variability.Parameter,
      Causality.Local,
      deathVal,
    );
    dae.addEquation(EqKind.Simple, dae.addName(deathVar), dae.addRealLiteral(deathVal));

    cellBundles.set(cell.name, { popVar, growthVar, deathVar, label });
  }

  // 2. Register substrate concentration states and diffusion/decay parameters
  const substrateVars = new Map<string, number>();
  for (let i = 0; i < doc.substrates.length; i++) {
    const sub = doc.substrates[i]!;
    const label = sanitizeId(sub.name || sub.id || `sub_${i + 1}`);
    const initConc = sub.initialCondition ?? 0.0;
    const diffVal = sub.diffusionCoefficient ?? 0.0;
    const decayVal = sub.decayRate ?? 0.0;
    const bndVal = sub.dirichletBoundaryValue ?? initConc;
    const kDiffVal = diffVal / charLengthSq;

    const cVar = dae.addVariable(
      uniqueVarName(`C_${label}`),
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      initConc,
    );
    substrateVars.set(sub.name, cVar);

    const dVar = dae.addVariable(
      uniqueVarName(`D_${label}`),
      VarType.Real,
      Variability.Parameter,
      Causality.Local,
      diffVal,
    );
    dae.addEquation(EqKind.Simple, dae.addName(dVar), dae.addRealLiteral(diffVal));

    const kDiffVar = dae.addVariable(
      uniqueVarName(`k_diff_${label}`),
      VarType.Real,
      Variability.Parameter,
      Causality.Local,
      kDiffVal,
    );
    dae.addEquation(EqKind.Simple, dae.addName(kDiffVar), dae.addRealLiteral(kDiffVal));

    const decayVar = dae.addVariable(
      uniqueVarName(`lambda_${label}`),
      VarType.Real,
      Variability.Parameter,
      Causality.Local,
      decayVal,
    );
    dae.addEquation(EqKind.Simple, dae.addName(decayVar), dae.addRealLiteral(decayVal));

    const bndVar = dae.addVariable(
      uniqueVarName(`C_bnd_${label}`),
      VarType.Real,
      Variability.Parameter,
      Causality.Local,
      bndVal,
    );
    dae.addEquation(EqKind.Simple, dae.addName(bndVar), dae.addRealLiteral(bndVal));

    // Base PDE-lumped diffusion & decay term: k_diff * (C_bnd - C) - lambda * C
    const diffTerm = addMul(dae.addName(kDiffVar), addSub(dae.addName(bndVar), dae.addName(cVar)));
    const decayTerm = addMul(dae.addName(decayVar), dae.addName(cVar));
    let rhs = addSub(diffTerm, decayTerm);

    // Cellular secretion and uptake source/sink coupling
    for (const cell of doc.cellDefinitions) {
      const bundle = cellBundles.get(cell.name);
      if (!bundle) continue;
      for (const sec of cell.secretions) {
        if (sec.substrateName !== sub.name) continue;
        const sRate = sec.secretionRate ?? 0.0;
        const uRate = sec.uptakeRate ?? 0.0;
        const sTarget = sec.secretionTarget ?? 1.0;

        if (sRate > 0) {
          const secParam = dae.addVariable(
            uniqueVarName(`k_sec_${bundle.label}_${label}`),
            VarType.Real,
            Variability.Parameter,
            Causality.Local,
            sRate,
          );
          dae.addEquation(EqKind.Simple, dae.addName(secParam), dae.addRealLiteral(sRate));
          const secDrive = addSub(dae.addRealLiteral(sTarget), dae.addName(cVar));
          const secFlux = addMul(dae.addName(secParam), addMul(secDrive, dae.addName(bundle.popVar)));
          rhs = addAdd(rhs, secFlux);
        }

        if (uRate > 0) {
          const upParam = dae.addVariable(
            uniqueVarName(`k_up_${bundle.label}_${label}`),
            VarType.Real,
            Variability.Parameter,
            Causality.Local,
            uRate,
          );
          dae.addEquation(EqKind.Simple, dae.addName(upParam), dae.addRealLiteral(uRate));
          const upFlux = addMul(dae.addName(upParam), addMul(dae.addName(cVar), dae.addName(bundle.popVar)));
          rhs = addSub(rhs, upFlux);
        }
      }
    }

    dae.addEquation(EqKind.Simple, dae.addDer(cVar), rhs);
  }

  // 3. Emit cell population ODEs: der(N_cell) = (r_growth - r_death) * N_cell
  for (const bundle of cellBundles.values()) {
    const netRate = addSub(dae.addName(bundle.growthVar), dae.addName(bundle.deathVar));
    const rhs = addMul(netRate, dae.addName(bundle.popVar));
    dae.addEquation(EqKind.Simple, dae.addDer(bundle.popVar), rhs);
  }

  return dae;
}
