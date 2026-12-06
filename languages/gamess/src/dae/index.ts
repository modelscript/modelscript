// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for GAMESS / MOPAC Quantum Chemistry Decks.
 *
 * Lowers atom counts, nuclear charge, net molecular charge, spin multiplicity,
 * electron count balance, IUPAC molecular mass summation, and first-order
 * SCF/geometry convergence relaxation equations into `@modelscript/runtime`'s `DAEBuilder`.
 */

import {
  BinOp,
  Causality,
  DAEBuilder,
  EqKind,
  type IDaeBuilder,
  UnaryOp,
  VarType,
  Variability,
} from "@modelscript/runtime";
import { parseGamess } from "../parser/index.js";
import type { GamessProgram } from "../types.js";

export interface GamessDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

/**
 * Lowers a `GamessProgram` or raw GAMESS/MOPAC input string directly into `@modelscript/runtime`'s `IDaeBuilder`.
 */
export function lowerGamessToDae(programOrText: GamessProgram | string, dae?: IDaeBuilder): GamessDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseGamess(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  let equationCount = 0;

  function addTrackedVar(
    name: string,
    varType: VarType,
    variability: Variability,
    causality: Causality,
    startVal: number,
  ): number {
    const existing = variableMap.get(name);
    if (existing !== undefined) return existing;

    const lookedUp = builder.lookupVariable(name);
    if (lookedUp !== -1) {
      variableMap.set(name, lookedUp);
      return lookedUp;
    }

    const idx = builder.addVariable(name, varType, variability, causality, startVal);
    variableMap.set(name, idx);
    if (variability === Variability.Parameter) {
      parameterIndices.push(idx);
    }
    return idx;
  }

  // Core stoichiometric & electronic parameters
  addTrackedVar("unique_atom_count", VarType.Integer, Variability.Parameter, Causality.Local, program.uniqueAtomCount);
  addTrackedVar("atom_count", VarType.Integer, Variability.Parameter, Causality.Local, program.effectiveAtomCount);
  const netChargeId = addTrackedVar(
    "net_charge",
    VarType.Integer,
    Variability.Parameter,
    Causality.Input,
    program.charge,
  );
  const multId = addTrackedVar(
    "multiplicity",
    VarType.Integer,
    Variability.Parameter,
    Causality.Input,
    program.multiplicity,
  );
  const nucChargeSumId = addTrackedVar(
    "nuclear_charge_sum",
    VarType.Real,
    Variability.Parameter,
    Causality.Local,
    program.totalNuclearCharge,
  );
  const scfDampingId = addTrackedVar("scf_damping", VarType.Real, Variability.Parameter, Causality.Local, 1.0);
  const geomStepRateId = addTrackedVar("geom_step_rate", VarType.Real, Variability.Parameter, Causality.Local, 0.5);

  // Lower numeric deck parameters ($SYSTEM TIMLIM/MEMORY, $BASIS NGAUSS/NDFUNC, etc.)
  const reservedNames = new Set([
    "unique_atom_count",
    "atom_count",
    "net_charge",
    "multiplicity",
    "nuclear_charge_sum",
    "electron_count",
    "spin_unpaired",
    "molecular_mass",
    "is_open_shell",
    "scf_damping",
    "geom_step_rate",
    "scf_convergence_residual",
    "geom_grad_norm",
    "icharg",
    "mult",
    "charge",
  ]);
  for (const param of program.params) {
    if (param.numericValue === undefined) continue;
    const sanitized = param.name.toLowerCase().replace(/[^a-z0-9_]/g, "_");
    if (!sanitized || reservedNames.has(sanitized) || variableMap.has(sanitized)) continue;
    const vType = param.valueType === "integer" ? VarType.Integer : VarType.Real;
    addTrackedVar(sanitized, vType, Variability.Parameter, Causality.Local, param.numericValue);
  }

  // Discrete spin-shell flag
  addTrackedVar(
    "is_open_shell",
    VarType.Boolean,
    Variability.Discrete,
    Causality.Local,
    program.multiplicity > 1 ? 1 : 0,
  );

  // Per-atom mass parameters & molecular mass summation equation
  const massTermIds: number[] = [];
  for (const atom of program.atoms) {
    const symLower = atom.symbol.toLowerCase();
    const massParamName = `mass_${symLower}_${atom.index}`;
    const effMass = atom.atomicMass * atom.symmetryMultiplicity;
    const massParamId = addTrackedVar(massParamName, VarType.Real, Variability.Parameter, Causality.Local, effMass);
    massTermIds.push(builder.addName(massParamId));

    const zParamName = `z_${symLower}_${atom.index}`;
    const effZ = atom.atomicNumber * atom.symmetryMultiplicity;
    addTrackedVar(zParamName, VarType.Real, Variability.Parameter, Causality.Local, effZ);
  }

  // Output algebraic variables + equations
  const electronCountId = addTrackedVar(
    "electron_count",
    VarType.Real,
    Variability.Continuous,
    Causality.Output,
    program.electronCount,
  );
  builder.addEquation(
    EqKind.Simple,
    builder.addName(electronCountId),
    builder.addBinaryExpr(BinOp.Sub, builder.addName(nucChargeSumId), builder.addName(netChargeId)),
  );
  equationCount++;

  const spinUnpairedId = addTrackedVar(
    "spin_unpaired",
    VarType.Real,
    Variability.Continuous,
    Causality.Output,
    Math.max(0, program.multiplicity - 1),
  );
  builder.addEquation(
    EqKind.Simple,
    builder.addName(spinUnpairedId),
    builder.addBinaryExpr(BinOp.Sub, builder.addName(multId), builder.addRealLiteral(1.0)),
  );
  equationCount++;

  const molecularMassId = addTrackedVar(
    "molecular_mass",
    VarType.Real,
    Variability.Continuous,
    Causality.Output,
    program.molecularMass,
  );
  let massSumExpr: number;
  if (massTermIds.length === 0) {
    massSumExpr = builder.addRealLiteral(0.0);
  } else {
    massSumExpr = massTermIds[0]!;
    for (let i = 1; i < massTermIds.length; i++) {
      massSumExpr = builder.addBinaryExpr(BinOp.Add, massSumExpr, massTermIds[i]!);
    }
  }
  builder.addEquation(EqKind.Simple, builder.addName(molecularMassId), massSumExpr);
  equationCount++;

  // Continuous SCF & geometry optimization convergence dynamics
  const scfResId = addTrackedVar(
    "scf_convergence_residual",
    VarType.Real,
    Variability.Continuous,
    Causality.Local,
    1.0,
  );
  stateVarIndices.push(scfResId);
  builder.addEquation(
    EqKind.Simple,
    builder.addDer(scfResId),
    builder.addBinaryExpr(
      BinOp.Mul,
      builder.addUnaryExpr(UnaryOp.Negate, builder.addName(scfDampingId)),
      builder.addName(scfResId),
    ),
  );
  equationCount++;

  const geomNormId = addTrackedVar("geom_grad_norm", VarType.Real, Variability.Continuous, Causality.Local, 0.1);
  stateVarIndices.push(geomNormId);
  builder.addEquation(
    EqKind.Simple,
    builder.addDer(geomNormId),
    builder.addBinaryExpr(
      BinOp.Mul,
      builder.addUnaryExpr(UnaryOp.Negate, builder.addName(geomStepRateId)),
      builder.addName(geomNormId),
    ),
  );
  equationCount++;

  return {
    dae: builder,
    stateVarIndices,
    parameterIndices,
    equationCount,
    variableMap,
  };
}
