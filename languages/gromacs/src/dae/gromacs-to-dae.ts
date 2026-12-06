// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/gromacs — Direct Linear-Memory DAE Arena Lowering for GROMACS MD Observables.
 *
 * Lowers GROMACS ensemble thermodynamic observables (temperature T, pressure P,
 * kinetic energy E_kin, potential energy E_pot, total energy E_total) and
 * thermostat/barostat relaxation ODEs (in GROMACS units: K, bar, ps, kJ/mol)
 * into ModelScript's structurally square zero-GC DAEBuilder.
 */

import { BinOp, Causality, DAEBuilder, EqKind, Variability, VarType } from "@modelscript/runtime";
import type { GromacsDocument } from "../types.js";

export interface GromacsDaeOptions {
  builder?: DAEBuilder | undefined;
  modelName?: string | undefined;
  degreesOfFreedom?: number | undefined;
}

const GROMACS_KB_KJ_MOL_K = 0.00831446261815464;

export function lowerGromacsToDae(doc: GromacsDocument, options?: GromacsDaeOptions): DAEBuilder {
  const rawName = options?.modelName ?? doc.systemName ?? "GromacsMdEnsemble";
  const modelName = rawName.replace(/[^a-zA-Z0-9_]/g, "_") || "GromacsMdEnsemble";
  const dae = options?.builder ?? new DAEBuilder(undefined, modelName);

  const addAdd = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Add, a, b);
  const addSub = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Sub, a, b);
  const addMul = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Mul, a, b);
  const addDiv = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Div, a, b);

  const addParam = (name: string, val: number): number => {
    const id = dae.addVariable(name, VarType.Real, Variability.Parameter, Causality.Local, val);
    dae.addEquation(EqKind.Simple, dae.addName(id), dae.addRealLiteral(val));
    return id;
  };

  const dtVal = doc.dt ?? 0.002;
  const nstepsVal = doc.nsteps ?? 50000;
  const dofVal = options?.degreesOfFreedom ?? (doc.atoms.length > 0 ? Math.max(3, 3 * doc.atoms.length) : 300.0);

  const hasThermostat = Boolean(doc.tcoupl && doc.tcoupl.toLowerCase() !== "no" && doc.tcoupl.toLowerCase() !== "none");
  const hasBarostat = Boolean(doc.pcoupl && doc.pcoupl.toLowerCase() !== "no" && doc.pcoupl.toLowerCase() !== "none");

  const tTargetVal = doc.refT?.[0] ?? doc.genTemp ?? 300.0;
  const tInitVal = doc.genTemp ?? tTargetVal;
  const tauTVal = Math.max(1e-9, doc.tauT?.[0] ?? 0.1);
  const pTargetVal = doc.refP?.[0] ?? 1.0;
  const tauPVal = Math.max(1e-9, doc.tauP?.[0] ?? 2.0);
  const rCoulVal = doc.rcoulomb ?? 1.0;
  const rVdwVal = doc.rvdw ?? 1.0;

  const eKinInit = 0.5 * dofVal * GROMACS_KB_KJ_MOL_K * tInitVal;
  const ePotInit = -(dofVal / 3.0) * (1.2 / Math.max(0.1, rVdwVal) + 0.8 / Math.max(0.1, rCoulVal));

  // Parameters (each paired with a Simple binding equation)
  addParam("dt", dtVal);
  addParam("nsteps", nstepsVal);
  const kBVar = addParam("kB", GROMACS_KB_KJ_MOL_K);
  const dofVar = addParam("N_dof", dofVal);
  const tTargetVar = addParam("T_target", tTargetVal);
  const tauTVar = addParam("tau_T", tauTVal);
  const pTargetVar = addParam("P_target", pTargetVal);
  const tauPVar = addParam("tau_P", tauPVal);
  addParam("r_coulomb", rCoulVal);
  addParam("r_vdw", rVdwVal);
  const ePot0Var = addParam("E_pot_0", ePotInit);
  const eTot0Var = addParam("E_total_0", eKinInit + ePotInit);

  // Ensemble State & Thermodynamic Observables
  const tVar = dae.addVariable("T", VarType.Real, Variability.Continuous, Causality.Output, tInitVal);
  const pVar = dae.addVariable("P", VarType.Real, Variability.Continuous, Causality.Output, pTargetVal);
  const eKinVar = dae.addVariable("E_kin", VarType.Real, Variability.Continuous, Causality.Output, eKinInit);
  const ePotVar = dae.addVariable("E_pot", VarType.Real, Variability.Continuous, Causality.Output, ePotInit);
  const eTotVar = dae.addVariable(
    "E_total",
    VarType.Real,
    Variability.Continuous,
    Causality.Output,
    eKinInit + ePotInit,
  );

  // 1. Thermostat relaxation ODE: der(T) = (T_target - T) / tau_T (or 0 in NVE)
  if (hasThermostat) {
    const tempErr = addSub(dae.addName(tTargetVar), dae.addName(tVar));
    dae.addEquation(EqKind.Simple, dae.addDer(tVar), addDiv(tempErr, dae.addName(tauTVar)));
  } else {
    dae.addEquation(EqKind.Simple, dae.addDer(tVar), dae.addRealLiteral(0.0));
  }

  // 2. Barostat relaxation ODE: der(P) = (P_target - P) / tau_P (or 0 without barostat)
  if (hasBarostat) {
    const pressErr = addSub(dae.addName(pTargetVar), dae.addName(pVar));
    dae.addEquation(EqKind.Simple, dae.addDer(pVar), addDiv(pressErr, dae.addName(tauPVar)));
  } else {
    dae.addEquation(EqKind.Simple, dae.addDer(pVar), dae.addRealLiteral(0.0));
  }

  // 3. Equipartition Kinetic Energy: E_kin = 0.5 * N_dof * kB * T
  const eKinRhs = addMul(
    addMul(dae.addRealLiteral(0.5), dae.addName(dofVar)),
    addMul(dae.addName(kBVar), dae.addName(tVar)),
  );
  dae.addEquation(EqKind.Simple, dae.addName(eKinVar), eKinRhs);

  // 4. Potential Energy: conserved E_pot = E_total_0 - E_kin in NVE, or baseline E_pot_0 in NVT/NPT
  if (!hasThermostat) {
    dae.addEquation(EqKind.Simple, dae.addName(ePotVar), addSub(dae.addName(eTot0Var), dae.addName(eKinVar)));
  } else {
    dae.addEquation(EqKind.Simple, dae.addName(ePotVar), dae.addName(ePot0Var));
  }

  // 5. Total Energy: E_total = E_kin + E_pot
  dae.addEquation(EqKind.Simple, dae.addName(eTotVar), addAdd(dae.addName(eKinVar), dae.addName(ePotVar)));

  return dae;
}
