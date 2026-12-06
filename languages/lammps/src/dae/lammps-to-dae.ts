// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/lammps — Direct Linear-Memory DAE Arena Lowering for MD Observables.
 *
 * Lowers LAMMPS molecular dynamics ensemble thermodynamic observables (temperature T,
 * pressure P, kinetic energy E_kin, potential energy E_pot, total energy E_total)
 * and thermostat/barostat relaxation dynamics into ModelScript's zero-GC DAEBuilder.
 */

import { BinOp, Causality, DAEBuilder, EqKind, Variability, VarType } from "@modelscript/runtime";
import type { LammpsDocument } from "../types.js";

export interface LammpsDaeOptions {
  builder?: DAEBuilder | undefined;
  modelName?: string | undefined;
  degreesOfFreedom?: number | undefined;
}

const DEFAULT_TIMESTEP_BY_UNITS: Readonly<Record<string, number>> = {
  lj: 0.005,
  real: 1.0,
  metal: 0.001,
  si: 1e-15,
  cgs: 1e-15,
  electron: 0.5,
  micro: 0.001,
  nano: 0.001,
};

const BOLTZMANN_BY_UNITS: Readonly<Record<string, number>> = {
  lj: 1.0,
  real: 0.00198720425864083, // kcal / (mol * K)
  metal: 8.617333262e-5, // eV / K
  si: 1.380649e-23, // J / K
  cgs: 1.380649e-16, // erg / K
  electron: 3.166811563e-6, // Hartree / K
  micro: 1.380649e-8,
  nano: 1.380649e-2,
};

export function lowerLammpsToDae(doc: LammpsDocument, options?: LammpsDaeOptions): DAEBuilder {
  const rawName = options?.modelName ?? "LammpsMdEnsemble";
  const modelName = rawName.replace(/[^a-zA-Z0-9_]/g, "_") || "LammpsMdEnsemble";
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

  const units = doc.units || "lj";
  const defaultTemp = units === "lj" ? 1.0 : 300.0;
  const dtVal = doc.timestep?.value ?? DEFAULT_TIMESTEP_BY_UNITS[units] ?? 0.005;
  const kBVal = BOLTZMANN_BY_UNITS[units] ?? 1.0;
  const dofVal = options?.degreesOfFreedom ?? 300.0;

  const thermostatFix = doc.fixes.find((f) => f.targetTemp !== undefined);
  const barostatFix = doc.fixes.find((f) => f.targetPress !== undefined);
  const isNve = doc.fixes.some((f) => f.style.toLowerCase().startsWith("nve")) && !thermostatFix;

  const tTargetVal = thermostatFix?.targetTemp ?? doc.initialTemperature ?? defaultTemp;
  const tInitVal = doc.initialTemperature ?? tTargetVal;
  const tauTVal = Math.max(1e-9, thermostatFix?.tempDamp ?? (units === "lj" ? 0.5 : 100.0 * dtVal));
  const pTargetVal = barostatFix?.targetPress ?? (units === "lj" ? 1.0 : 1.0);
  const tauPVal = Math.max(1e-9, barostatFix?.pressDamp ?? (units === "lj" ? 5.0 : 1000.0 * dtVal));

  const firstCoeff = doc.pairCoeffs[0];
  const epsVal = firstCoeff?.epsilon ?? 1.0;
  const sigVal = firstCoeff?.sigma ?? 1.0;
  const rcutVal = firstCoeff?.cutoff ?? doc.pairStyle?.cutoff ?? 2.5 * sigVal;
  const eKinInit = 0.5 * dofVal * kBVal * tInitVal;
  const ePotInit = -epsVal * (dofVal / 3.0) * Math.pow(sigVal / Math.max(1e-9, rcutVal), 3);

  // Parameters
  addParam("dt", dtVal);
  const kBVar = addParam("kB", kBVal);
  const dofVar = addParam("N_dof", dofVal);
  const tTargetVar = addParam("T_target", tTargetVal);
  const tauTVar = addParam("tau_T", tauTVal);
  const pTargetVar = addParam("P_target", pTargetVal);
  const tauPVar = addParam("tau_P", tauPVal);
  addParam("epsilon", epsVal);
  addParam("sigma", sigVal);
  addParam("r_cut", rcutVal);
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

  // 1. Temperature relaxation ODE: der(T) = (T_target - T) / tau_T (or 0 in NVE)
  if (thermostatFix && !isNve) {
    const tempErr = addSub(dae.addName(tTargetVar), dae.addName(tVar));
    dae.addEquation(EqKind.Simple, dae.addDer(tVar), addDiv(tempErr, dae.addName(tauTVar)));
  } else {
    dae.addEquation(EqKind.Simple, dae.addDer(tVar), dae.addRealLiteral(0.0));
  }

  // 2. Pressure relaxation ODE: der(P) = (P_target - P) / tau_P (or 0 without barostat)
  if (barostatFix) {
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
  if (isNve || !thermostatFix) {
    dae.addEquation(EqKind.Simple, dae.addName(ePotVar), addSub(dae.addName(eTot0Var), dae.addName(eKinVar)));
  } else {
    dae.addEquation(EqKind.Simple, dae.addName(ePotVar), dae.addName(ePot0Var));
  }

  // 5. Total Energy: E_total = E_kin + E_pot
  dae.addEquation(EqKind.Simple, dae.addName(eTotVar), addAdd(dae.addName(eKinVar), dae.addName(ePotVar)));

  return dae;
}
