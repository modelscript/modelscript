// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/mmcif — Direct Linear-Memory DAE Arena Lowering for Structural Observables.
 *
 * Computes mass-weighted center of mass (com_x, com_y, com_z), total molecular mass (M_total),
 * radius of gyration (R_g), and elastic structural strain energy (E_strain) from `_atom_site`
 * records and lowers them into ModelScript's structurally square zero-GC DAEBuilder.
 */

import { BinOp, Causality, DAEBuilder, EqKind, Variability, VarType } from "@modelscript/runtime";
import type { MmcifDocument } from "../types.js";

export interface MmcifDaeOptions {
  builder?: DAEBuilder | undefined;
  modelName?: string | undefined;
  springConstant?: number | undefined;
  dampingTime?: number | undefined;
}

const ATOMIC_MASS_BY_ELEMENT: Readonly<Record<string, number>> = {
  H: 1.008,
  C: 12.011,
  N: 14.007,
  O: 15.999,
  P: 30.974,
  S: 32.06,
  SE: 78.971,
  FE: 55.845,
  MG: 24.305,
  ZN: 65.38,
  CA: 40.078,
  NA: 22.99,
  CL: 35.45,
  K: 39.098,
};

function getAtomicMass(typeSymbol: string): number {
  const key = typeSymbol.trim().toUpperCase();
  return ATOMIC_MASS_BY_ELEMENT[key] ?? 12.011;
}

export function lowerMmcifToDae(doc: MmcifDocument, options?: MmcifDaeOptions): DAEBuilder {
  const rawName = options?.modelName ?? doc.entryId ?? "MmcifStructure";
  const modelName = rawName.replace(/[^a-zA-Z0-9_]/g, "_") || "MmcifStructure";
  const dae = options?.builder ?? new DAEBuilder(undefined, modelName);

  const addSub = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Sub, a, b);
  const addMul = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Mul, a, b);
  const addDiv = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Div, a, b);

  const addParam = (name: string, val: number): number => {
    const id = dae.addVariable(name, VarType.Real, Variability.Parameter, Causality.Local, val);
    dae.addEquation(EqKind.Simple, dae.addName(id), dae.addRealLiteral(val));
    return id;
  };

  let totalMass = 0;
  let weightedX = 0;
  let weightedY = 0;
  let weightedZ = 0;

  for (const atom of doc.atoms) {
    const m = getAtomicMass(atom.typeSymbol);
    totalMass += m;
    weightedX += m * atom.x;
    weightedY += m * atom.y;
    weightedZ += m * atom.z;
  }

  const comXVal = totalMass > 0 ? weightedX / totalMass : 0;
  const comYVal = totalMass > 0 ? weightedY / totalMass : 0;
  const comZVal = totalMass > 0 ? weightedZ / totalMass : 0;

  let inertiaTrace = 0;
  for (const atom of doc.atoms) {
    const m = getAtomicMass(atom.typeSymbol);
    const dx = atom.x - comXVal;
    const dy = atom.y - comYVal;
    const dz = atom.z - comZVal;
    inertiaTrace += m * (dx * dx + dy * dy + dz * dz);
  }

  const effectiveMass = totalMass > 0 ? totalMass : 1.0;
  const rgRefVal = totalMass > 0 ? Math.sqrt(inertiaTrace / effectiveMass) : 0;
  const kSpringVal = options?.springConstant ?? 10.0;
  const gammaDampVal = Math.max(1e-9, options?.dampingTime ?? 1.0);

  // Structural Parameters
  addParam("N_atoms", doc.atoms.length);
  addParam("M_total", totalMass);
  const comXRefVar = addParam("com_x_ref", comXVal);
  const comYRefVar = addParam("com_y_ref", comYVal);
  const comZRefVar = addParam("com_z_ref", comZVal);
  addParam("I_trace", inertiaTrace);
  const rgRefVar = addParam("R_g_ref", rgRefVal);
  const kSpringVar = addParam("k_spring", kSpringVal);
  const gammaVar = addParam("gamma_damp", gammaDampVal);

  // Continuous Structural Observable Outputs
  const comXVar = dae.addVariable("com_x", VarType.Real, Variability.Continuous, Causality.Output, comXVal);
  const comYVar = dae.addVariable("com_y", VarType.Real, Variability.Continuous, Causality.Output, comYVal);
  const comZVar = dae.addVariable("com_z", VarType.Real, Variability.Continuous, Causality.Output, comZVal);
  const rgVar = dae.addVariable("R_g", VarType.Real, Variability.Continuous, Causality.Output, rgRefVal);
  const rgSqVar = dae.addVariable(
    "R_g_sq",
    VarType.Real,
    Variability.Continuous,
    Causality.Output,
    rgRefVal * rgRefVal,
  );
  const eStrainVar = dae.addVariable("E_strain", VarType.Real, Variability.Continuous, Causality.Output, 0.0);

  // 1-3. Center-of-mass coordinates (Angstrom)
  dae.addEquation(EqKind.Simple, dae.addName(comXVar), dae.addName(comXRefVar));
  dae.addEquation(EqKind.Simple, dae.addName(comYVar), dae.addName(comYRefVar));
  dae.addEquation(EqKind.Simple, dae.addName(comZVar), dae.addName(comZRefVar));

  // 4. Radius of gyration relaxation ODE: der(R_g) = (R_g_ref - R_g) / gamma_damp
  const rgErr = addSub(dae.addName(rgRefVar), dae.addName(rgVar));
  dae.addEquation(EqKind.Simple, dae.addDer(rgVar), addDiv(rgErr, dae.addName(gammaVar)));

  // 5. Squared radius of gyration: R_g_sq = R_g * R_g
  dae.addEquation(EqKind.Simple, dae.addName(rgSqVar), addMul(dae.addName(rgVar), dae.addName(rgVar)));

  // 6. Elastic structural strain energy: E_strain = 0.5 * k_spring * (R_g - R_g_ref)^2
  const deltaRg = addSub(dae.addName(rgVar), dae.addName(rgRefVar));
  const strainRhs = addMul(addMul(dae.addRealLiteral(0.5), dae.addName(kSpringVar)), addMul(deltaRg, deltaRg));
  dae.addEquation(EqKind.Simple, dae.addName(eStrainVar), strainRhs);

  return dae;
}
