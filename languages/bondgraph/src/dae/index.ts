// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * Direct DAE Arena Lowering for ENPORT / Bond Graph models.
 *
 * Lowers energy-storage elements (`I` momentum states `p`, `C` displacement states `q`),
 * sources (`SE`, `SF`), dissipative elements (`R`), 2-port transducers (`TF`, `GY`),
 * and power-conserving `0`/`1` junctions directly into `@modelscript/runtime`'s `DAEBuilder`.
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
import { parseBondgraph } from "../parser/index.js";
import type { BondgraphBond, BondgraphNodeDecl, BondgraphProgram } from "../types.js";

export interface BondgraphDaeLoweringResult {
  dae: IDaeBuilder;
  stateVarIndices: number[];
  parameterIndices: number[];
  equationCount: number;
  variableMap: Map<string, number>;
}

interface IncidentBond {
  bond: BondgraphBond;
  /** +1 when bond enters node (head), -1 when bond leaves node (tail). */
  dir: 1 | -1;
}

/**
 * Lowers a parsed `BondgraphProgram` or raw ENPORT/Bond Graph text into `DAEBuilder`.
 */
export function lowerBondgraphToDae(
  programOrText: BondgraphProgram | string,
  dae?: IDaeBuilder,
): BondgraphDaeLoweringResult {
  const program = typeof programOrText === "string" ? parseBondgraph(programOrText) : programOrText;
  const builder: IDaeBuilder = dae ?? new DAEBuilder();

  const variableMap = new Map<string, number>();
  const stateVarIndices: number[] = [];
  const parameterIndices: number[] = [];
  let equationCount = 0;

  const getOrAddVar = (
    name: string,
    type: VarType,
    variability: Variability,
    causality: Causality,
    startVal = 0.0,
  ): number => {
    const existingMapped = variableMap.get(name);
    if (existingMapped !== undefined) return existingMapped;

    const existingIdx = builder.lookupVariable(name);
    if (existingIdx !== -1) {
      variableMap.set(name, existingIdx);
      return existingIdx;
    }

    const idx = builder.addVariable(name, type, variability, causality, startVal);
    variableMap.set(name, idx);
    return idx;
  };

  // 1. Register PARAM declarations (INCON values are applied as start values on storage states in step 2)
  for (const [name, param] of program.parameters) {
    const idx = getOrAddVar(name, VarType.Real, Variability.Parameter, Causality.Local, param.value);
    parameterIndices.push(idx);
  }

  // 2. Register node parameters, energy-storage states (I, C), and junction common variables (0, 1)
  const nodeParamVarIds = new Map<string, number>();
  const storageStateVarIds = new Map<string, number>();
  const junctionVarIds = new Map<string, number>();

  const defaultValueForKind = (kind: BondgraphNodeDecl["kind"]): number => {
    if (kind === "SE" || kind === "SF") return 0.0;
    return 1.0;
  };

  for (const node of program.nodes.values()) {
    if (node.kind === "0") {
      const jVar = getOrAddVar(`${node.name}_e`, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
      junctionVarIds.set(node.name, jVar);
      continue;
    }
    if (node.kind === "1") {
      const jVar = getOrAddVar(`${node.name}_f`, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
      junctionVarIds.set(node.name, jVar);
      continue;
    }

    // Parameter variable for SE, SF, I, C, R, TF, GY
    let paramVarId: number;
    if (node.value === undefined && node.valueExpr !== undefined && variableMap.has(node.valueExpr)) {
      paramVarId = variableMap.get(node.valueExpr)!;
    } else {
      const val =
        node.value ??
        (node.valueExpr !== undefined ? program.parameters.get(node.valueExpr)?.value : undefined) ??
        defaultValueForKind(node.kind);
      const causality = node.kind === "SE" || node.kind === "SF" ? Causality.Input : Causality.Local;
      paramVarId = getOrAddVar(node.name, VarType.Real, Variability.Parameter, causality, val);
      parameterIndices.push(paramVarId);
    }
    nodeParamVarIds.set(node.name, paramVarId);

    if (node.kind === "I") {
      const stateName = `${node.name}_p`;
      const icVal =
        program.initialConditions.get(stateName)?.value ?? program.initialConditions.get(node.name)?.value ?? 0.0;
      const stateId = getOrAddVar(stateName, VarType.Real, Variability.Continuous, Causality.Local, icVal);
      storageStateVarIds.set(node.name, stateId);
      stateVarIndices.push(stateId);
    } else if (node.kind === "C") {
      const stateName = `${node.name}_q`;
      const icVal =
        program.initialConditions.get(stateName)?.value ?? program.initialConditions.get(node.name)?.value ?? 0.0;
      const stateId = getOrAddVar(stateName, VarType.Real, Variability.Continuous, Causality.Local, icVal);
      storageStateVarIds.set(node.name, stateId);
      stateVarIndices.push(stateId);
    }
  }

  // 3. Register per-bond effort (e) and flow (f) variables and build incidence map
  const bondEffortVars = new Map<string, number>();
  const bondFlowVars = new Map<string, number>();
  const incidentMap = new Map<string, IncidentBond[]>();

  for (const name of program.nodes.keys()) {
    incidentMap.set(name, []);
  }

  for (const bond of program.bonds) {
    const eVar = getOrAddVar(`${bond.id}_e`, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    const fVar = getOrAddVar(`${bond.id}_f`, VarType.Real, Variability.Continuous, Causality.Local, 0.0);
    bondEffortVars.set(bond.id, eVar);
    bondFlowVars.set(bond.id, fVar);

    const fromList = incidentMap.get(bond.from);
    if (fromList) {
      fromList.push({ bond, dir: -1 });
    }
    const toList = incidentMap.get(bond.to);
    if (toList) {
      toList.push({ bond, dir: 1 });
    }
  }

  const signedExpr = (varId: number, sign: 1 | -1): number => {
    const ref = builder.addName(varId);
    return sign === 1 ? ref : builder.addUnaryExpr(UnaryOp.Negate, ref);
  };

  const emitConservationSum = (incidents: IncidentBond[], varLookup: Map<string, number>): void => {
    if (incidents.length === 0) return;
    let sumExpr: number | undefined;
    for (const inc of incidents) {
      const vId = varLookup.get(inc.bond.id);
      if (vId === undefined) continue;
      const ref = builder.addName(vId);
      if (sumExpr === undefined) {
        sumExpr = inc.dir === 1 ? ref : builder.addUnaryExpr(UnaryOp.Negate, ref);
      } else {
        sumExpr = builder.addBinaryExpr(inc.dir === 1 ? BinOp.Add : BinOp.Sub, sumExpr, ref);
      }
    }
    if (sumExpr !== undefined) {
      builder.addEquation(EqKind.Simple, sumExpr, builder.addRealLiteral(0.0));
      equationCount++;
    }
  };

  // 4. Lower constitutive and junction equations into DAEBuilder
  for (const node of program.nodes.values()) {
    const incidents = incidentMap.get(node.name) ?? [];
    if (incidents.length === 0) continue;

    if (node.kind === "0") {
      const jEffortId = junctionVarIds.get(node.name)!;
      for (const inc of incidents) {
        const bEffortId = bondEffortVars.get(inc.bond.id)!;
        builder.addEquation(EqKind.Simple, builder.addName(bEffortId), builder.addName(jEffortId));
        equationCount++;
      }
      emitConservationSum(incidents, bondFlowVars);
      continue;
    }

    if (node.kind === "1") {
      const jFlowId = junctionVarIds.get(node.name)!;
      for (const inc of incidents) {
        const bFlowId = bondFlowVars.get(inc.bond.id)!;
        builder.addEquation(EqKind.Simple, builder.addName(bFlowId), builder.addName(jFlowId));
        equationCount++;
      }
      emitConservationSum(incidents, bondEffortVars);
      continue;
    }

    const paramId = nodeParamVarIds.get(node.name)!;

    if (node.kind === "SE") {
      const inc = incidents[0]!;
      const eId = bondEffortVars.get(inc.bond.id)!;
      builder.addEquation(EqKind.Simple, builder.addName(eId), builder.addName(paramId));
      equationCount++;
      continue;
    }

    if (node.kind === "SF") {
      const inc = incidents[0]!;
      const fId = bondFlowVars.get(inc.bond.id)!;
      builder.addEquation(EqKind.Simple, builder.addName(fId), builder.addName(paramId));
      equationCount++;
      continue;
    }

    if (node.kind === "R") {
      const inc = incidents[0]!;
      const eId = bondEffortVars.get(inc.bond.id)!;
      const fId = bondFlowVars.get(inc.bond.id)!;
      const prod = builder.addBinaryExpr(BinOp.Mul, builder.addName(paramId), signedExpr(fId, inc.dir));
      builder.addEquation(EqKind.Simple, builder.addName(eId), prod);
      equationCount++;
      continue;
    }

    if (node.kind === "I") {
      const inc = incidents[0]!;
      const stateId = storageStateVarIds.get(node.name)!;
      const eId = bondEffortVars.get(inc.bond.id)!;
      const fId = bondFlowVars.get(inc.bond.id)!;

      // der(p) = dir * e
      builder.addEquation(EqKind.Simple, builder.addDer(stateId), signedExpr(eId, inc.dir));
      equationCount++;

      // f = dir * (p / I)
      const ratio = builder.addBinaryExpr(BinOp.Div, builder.addName(stateId), builder.addName(paramId));
      const rhsFlow = inc.dir === 1 ? ratio : builder.addUnaryExpr(UnaryOp.Negate, ratio);
      builder.addEquation(EqKind.Simple, builder.addName(fId), rhsFlow);
      equationCount++;
      continue;
    }

    if (node.kind === "C") {
      const inc = incidents[0]!;
      const stateId = storageStateVarIds.get(node.name)!;
      const eId = bondEffortVars.get(inc.bond.id)!;
      const fId = bondFlowVars.get(inc.bond.id)!;

      // der(q) = dir * f
      builder.addEquation(EqKind.Simple, builder.addDer(stateId), signedExpr(fId, inc.dir));
      equationCount++;

      // e = dir * (q / C)
      const ratio = builder.addBinaryExpr(BinOp.Div, builder.addName(stateId), builder.addName(paramId));
      const rhsEffort = inc.dir === 1 ? ratio : builder.addUnaryExpr(UnaryOp.Negate, ratio);
      builder.addEquation(EqKind.Simple, builder.addName(eId), rhsEffort);
      equationCount++;
      continue;
    }

    if ((node.kind === "TF" || node.kind === "GY") && incidents.length >= 2) {
      const incomingIdx = incidents.findIndex((i) => i.dir === 1);
      const p1 = incomingIdx >= 0 ? incidents[incomingIdx]! : incidents[0]!;
      const p2 = incidents.find((i) => i !== p1) ?? incidents[1]!;

      const e1Id = bondEffortVars.get(p1.bond.id)!;
      const f1Id = bondFlowVars.get(p1.bond.id)!;
      const e2Id = bondEffortVars.get(p2.bond.id)!;
      const f2Id = bondFlowVars.get(p2.bond.id)!;

      const s1: 1 | -1 = p1.dir;
      const s2: 1 | -1 = p2.dir === -1 ? 1 : -1;
      const sign: 1 | -1 = s1 * s2 > 0 ? 1 : -1;

      if (node.kind === "TF") {
        // e1 = m * e2, f2 = m * f1
        builder.addEquation(
          EqKind.Simple,
          builder.addName(e1Id),
          builder.addBinaryExpr(BinOp.Mul, builder.addName(paramId), signedExpr(e2Id, sign)),
        );
        equationCount++;

        builder.addEquation(
          EqKind.Simple,
          builder.addName(f2Id),
          builder.addBinaryExpr(BinOp.Mul, builder.addName(paramId), signedExpr(f1Id, sign)),
        );
        equationCount++;
      } else {
        // GY: e1 = r * f2, e2 = r * f1
        builder.addEquation(
          EqKind.Simple,
          builder.addName(e1Id),
          builder.addBinaryExpr(BinOp.Mul, builder.addName(paramId), signedExpr(f2Id, sign)),
        );
        equationCount++;

        builder.addEquation(
          EqKind.Simple,
          builder.addName(e2Id),
          builder.addBinaryExpr(BinOp.Mul, builder.addName(paramId), signedExpr(f1Id, sign)),
        );
        equationCount++;
      }
    }
  }

  return {
    dae: builder,
    stateVarIndices,
    parameterIndices,
    equationCount,
    variableMap,
  };
}
