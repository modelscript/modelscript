// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/dwsim — Direct Linear-Memory DAE Arena Lowering for Chemical Flowsheets.
 *
 * Compiles DWSIM MaterialStreams, EnergyStreams, and UnitOperations directly into
 * ModelScript's zero-GC DAEBuilder struct-of-arrays arena as a structurally square system:
 *   1. MaterialStream variables: T_<name> (K), P_<name> (Pa), m_dot_<name> (kg/s), h_<name> (J/kg), Cp_<name>
 *   2. Enthalpy constitutive equation: h_<name> = Cp_<name> * (T_<name> - 298.15)
 *   3. EnergyStream variables: Q_<name> (W)
 *   4. UnitOperation mass, momentum (pressure), and energy balance equations across connected outlets
 *   5. Boundary specifications on feed / unconnected streams
 */

import { BinOp, Causality, DAEBuilder, EqKind, Variability, VarType } from "@modelscript/runtime";
import type { DwsimDocument, DwsimEnergyStream, DwsimMaterialStream, DwsimUnitOperation } from "../types.js";

export interface DwsimDaeOptions {
  builder?: DAEBuilder | undefined;
  modelName?: string | undefined;
}

interface StreamVarIds {
  tVar: number;
  pVar: number;
  mVar: number;
  hVar: number;
  cpVar: number;
  tDefault: number;
  pDefault: number;
  mDefault: number;
}

function sanitizeId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_]/g, "_");
  return cleaned.length > 0 ? cleaned : "unnamed";
}

export function lowerDwsimToDae(doc: DwsimDocument, options?: DwsimDaeOptions): DAEBuilder {
  const model = doc.model;
  const rawName = options?.modelName ?? (model.name || model.id || "DwsimFlowsheet");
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

  const refToMaterialStream = new Map<string, DwsimMaterialStream>();
  const refToEnergyStream = new Map<string, DwsimEnergyStream>();
  const refToUnit = new Map<string, DwsimUnitOperation>();

  const streamVars = new Map<DwsimMaterialStream, StreamVarIds>();
  const energyVars = new Map<DwsimEnergyStream, number>();

  // 1. Declare MaterialStream thermodynamic state & enthalpy constitutive equations
  for (const s of model.materialStreams) {
    const label = sanitizeId(s.tag || s.name || s.id || "Stream");
    const tDefault = s.temperatureK && s.temperatureK > 0 ? s.temperatureK : 298.15;
    const pDefault = s.pressurePa && s.pressurePa > 0 ? s.pressurePa : 101325.0;
    const mDefault = s.massFlowKgS !== undefined && s.massFlowKgS >= 0 ? s.massFlowKgS : 1.0;
    const cpDefault = s.specificHeatJkgK && s.specificHeatJkgK > 0 ? s.specificHeatJkgK : 4184.0;
    const hDefault = s.enthalpyJkg ?? cpDefault * (tDefault - 298.15);

    const tVar = dae.addVariable(
      uniqueVarName(`T_${label}`),
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      tDefault,
    );
    const pVar = dae.addVariable(
      uniqueVarName(`P_${label}`),
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      pDefault,
    );
    const mVar = dae.addVariable(
      uniqueVarName(`m_dot_${label}`),
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      mDefault,
    );
    const hVar = dae.addVariable(
      uniqueVarName(`h_${label}`),
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      hDefault,
    );
    const cpVar = dae.addVariable(
      uniqueVarName(`Cp_${label}`),
      VarType.Real,
      Variability.Parameter,
      Causality.Local,
      cpDefault,
    );

    dae.addEquation(EqKind.Simple, dae.addName(cpVar), dae.addRealLiteral(cpDefault));
    const tDiff = addSub(dae.addName(tVar), dae.addRealLiteral(298.15));
    dae.addEquation(EqKind.Simple, dae.addName(hVar), addMul(dae.addName(cpVar), tDiff));

    streamVars.set(s, { tVar, pVar, mVar, hVar, cpVar, tDefault, pDefault, mDefault });
    if (s.id) refToMaterialStream.set(s.id, s);
    if (s.name) refToMaterialStream.set(s.name, s);
    if (s.tag) refToMaterialStream.set(s.tag, s);
  }

  // 2. Declare EnergyStream variables
  for (const es of model.energyStreams) {
    const label = sanitizeId(es.tag || es.name || es.id || "EnergyStream");
    const qDefault = es.energyFlowW ?? 0.0;
    const qVar = dae.addVariable(
      uniqueVarName(`Q_${label}`),
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      qDefault,
    );
    energyVars.set(es, qVar);
    if (es.id) refToEnergyStream.set(es.id, es);
    if (es.name) refToEnergyStream.set(es.name, es);
    if (es.tag) refToEnergyStream.set(es.tag, es);
  }

  // Index unit operations and merge any top-level <Connections> into unit inlet/outlet lists
  const unitInlets = new Map<DwsimUnitOperation, DwsimMaterialStream[]>();
  const unitOutlets = new Map<DwsimUnitOperation, DwsimMaterialStream[]>();
  const unitEnergyStreams = new Map<DwsimUnitOperation, DwsimEnergyStream[]>();

  for (const u of model.unitOperations) {
    if (u.id) refToUnit.set(u.id, u);
    if (u.name) refToUnit.set(u.name, u);
    if (u.tag) refToUnit.set(u.tag, u);

    const ins: DwsimMaterialStream[] = [];
    for (const ref of u.inletStreamIds) {
      const ms = refToMaterialStream.get(ref);
      if (ms && !ins.includes(ms)) ins.push(ms);
    }
    const outs: DwsimMaterialStream[] = [];
    for (const ref of u.outletStreamIds) {
      const ms = refToMaterialStream.get(ref);
      if (ms && !outs.includes(ms)) outs.push(ms);
    }
    const esList: DwsimEnergyStream[] = [];
    for (const ref of u.energyStreamIds) {
      const es = refToEnergyStream.get(ref);
      if (es && !esList.includes(es)) esList.push(es);
    }

    unitInlets.set(u, ins);
    unitOutlets.set(u, outs);
    unitEnergyStreams.set(u, esList);
  }

  for (const conn of model.connections) {
    const fromUnit = refToUnit.get(conn.fromId);
    const toUnit = refToUnit.get(conn.toId);
    const fromMs = refToMaterialStream.get(conn.fromId);
    const toMs = refToMaterialStream.get(conn.toId);
    const fromEs = refToEnergyStream.get(conn.fromId);
    const toEs = refToEnergyStream.get(conn.toId);

    if (fromMs && toUnit) {
      const ins = unitInlets.get(toUnit)!;
      if (!ins.includes(fromMs)) ins.push(fromMs);
    }
    if (fromUnit && toMs) {
      const outs = unitOutlets.get(fromUnit)!;
      if (!outs.includes(toMs)) outs.push(toMs);
    }
    if (fromEs && toUnit) {
      const esList = unitEnergyStreams.get(toUnit)!;
      if (!esList.includes(fromEs)) esList.push(fromEs);
    }
    if (fromUnit && toEs) {
      const esList = unitEnergyStreams.get(fromUnit)!;
      if (!esList.includes(toEs)) esList.push(toEs);
    }
  }

  const assignedOutlets = new Set<DwsimMaterialStream>();
  const assignedEnergyStreams = new Set<DwsimEnergyStream>();

  const sumExprs = (exprs: number[]): number => {
    if (exprs.length === 0) return dae.addRealLiteral(0.0);
    let acc = exprs[0]!;
    for (let i = 1; i < exprs.length; i++) {
      acc = addAdd(acc, exprs[i]!);
    }
    return acc;
  };

  // 3. UnitOperation Mass, Momentum, and Energy Balances
  for (const u of model.unitOperations) {
    const label = sanitizeId(u.tag || u.name || u.id || "UnitOp");
    const ins = unitInlets.get(u) ?? [];
    const rawOuts = unitOutlets.get(u) ?? [];
    const outs = rawOuts.filter((s) => !assignedOutlets.has(s));
    for (const s of outs) assignedOutlets.add(s);

    const esList = unitEnergyStreams.get(u) ?? [];
    const dpVal = u.pressureDropPa ?? 0.0;
    const dutyDefault = u.heatDutyW ?? esList.reduce((acc, e) => acc + (e.energyFlowW ?? 0.0), 0.0);

    const dpVar = dae.addVariable(
      uniqueVarName(`dP_${label}`),
      VarType.Real,
      Variability.Parameter,
      Causality.Local,
      dpVal,
    );
    dae.addEquation(EqKind.Simple, dae.addName(dpVar), dae.addRealLiteral(dpVal));

    const qUnitVar = dae.addVariable(
      uniqueVarName(`Q_duty_${label}`),
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      dutyDefault,
    );

    const inFlowSum = (): number => sumExprs(ins.map((s) => dae.addName(streamVars.get(s)!.mVar)));
    const inEnthalpySum = (): number =>
      sumExprs(
        ins.map((s) => {
          const sv = streamVars.get(s)!;
          return addMul(dae.addName(sv.mVar), dae.addName(sv.hVar));
        }),
      );

    let unitDutySolvedByEnergyBalance = false;

    if (outs.length === 1) {
      const outS = outs[0]!;
      const outV = streamVars.get(outS)!;

      // Mass balance
      if (ins.length > 0) {
        dae.addEquation(EqKind.Simple, dae.addName(outV.mVar), inFlowSum());
      } else {
        dae.addEquation(EqKind.Simple, dae.addName(outV.mVar), dae.addRealLiteral(outV.mDefault));
      }

      // Pressure / Momentum balance
      if (u.outletPressurePa !== undefined && u.outletPressurePa > 0) {
        dae.addEquation(EqKind.Simple, dae.addName(outV.pVar), dae.addRealLiteral(u.outletPressurePa));
      } else if (ins.length > 0) {
        const pIn = streamVars.get(ins[0]!)!.pVar;
        dae.addEquation(EqKind.Simple, dae.addName(outV.pVar), addSub(dae.addName(pIn), dae.addName(dpVar)));
      } else {
        dae.addEquation(EqKind.Simple, dae.addName(outV.pVar), dae.addRealLiteral(outV.pDefault));
      }

      // Energy balance / Outlet Temperature
      const outEnthalpy = addMul(dae.addName(outV.mVar), dae.addName(outV.hVar));
      if (u.outletTemperatureK !== undefined && u.outletTemperatureK > 0 && ins.length > 0) {
        dae.addEquation(EqKind.Simple, dae.addName(outV.tVar), dae.addRealLiteral(u.outletTemperatureK));
        dae.addEquation(EqKind.Simple, dae.addName(qUnitVar), addSub(outEnthalpy, inEnthalpySum()));
        unitDutySolvedByEnergyBalance = true;
      } else if (ins.length > 0) {
        dae.addEquation(EqKind.Simple, outEnthalpy, addAdd(inEnthalpySum(), dae.addName(qUnitVar)));
      } else {
        dae.addEquation(EqKind.Simple, dae.addName(outV.tVar), dae.addRealLiteral(outV.tDefault));
      }
    } else if (outs.length > 1) {
      // Multi-outlet unit (e.g. Splitter, Flash, HeatExchanger)
      const outFlowSum = sumExprs(outs.map((s) => dae.addName(streamVars.get(s)!.mVar)));
      if (ins.length > 0) {
        dae.addEquation(EqKind.Simple, outFlowSum, inFlowSum());
      } else {
        const firstOut = streamVars.get(outs[0]!)!;
        dae.addEquation(EqKind.Simple, dae.addName(firstOut.mVar), dae.addRealLiteral(firstOut.mDefault));
      }

      for (let j = 0; j < outs.length; j++) {
        const outV = streamVars.get(outs[j]!)!;
        if (ins.length > 0) {
          const pIn = streamVars.get(ins[0]!)!.pVar;
          dae.addEquation(EqKind.Simple, dae.addName(outV.pVar), addSub(dae.addName(pIn), dae.addName(dpVar)));
        } else {
          dae.addEquation(EqKind.Simple, dae.addName(outV.pVar), dae.addRealLiteral(outV.pDefault));
        }
        if (j > 0) {
          dae.addEquation(EqKind.Simple, dae.addName(outV.mVar), dae.addRealLiteral(outV.mDefault));
          dae.addEquation(EqKind.Simple, dae.addName(outV.tVar), dae.addRealLiteral(outV.tDefault));
        }
      }

      const outEnthalpySum = sumExprs(
        outs.map((s) => {
          const sv = streamVars.get(s)!;
          return addMul(dae.addName(sv.mVar), dae.addName(sv.hVar));
        }),
      );
      if (ins.length > 0) {
        dae.addEquation(EqKind.Simple, outEnthalpySum, addAdd(inEnthalpySum(), dae.addName(qUnitVar)));
      } else {
        const firstOut = streamVars.get(outs[0]!)!;
        dae.addEquation(EqKind.Simple, dae.addName(firstOut.tVar), dae.addRealLiteral(firstOut.tDefault));
      }
    }

    if (!unitDutySolvedByEnergyBalance) {
      // Link Q_duty_<unit> to attached EnergyStream if available, otherwise to heatDutyW
      const unassignedEs = esList.find((e) => !assignedEnergyStreams.has(e));
      if (unassignedEs && u.heatDutyW === undefined) {
        const esVar = energyVars.get(unassignedEs)!;
        dae.addEquation(EqKind.Simple, dae.addName(qUnitVar), dae.addName(esVar));
        dae.addEquation(EqKind.Simple, dae.addName(esVar), dae.addRealLiteral(unassignedEs.energyFlowW ?? 0.0));
        assignedEnergyStreams.add(unassignedEs);
      } else {
        dae.addEquation(EqKind.Simple, dae.addName(qUnitVar), dae.addRealLiteral(dutyDefault));
      }
    } else {
      // If Q_duty_<unit> was solved by energy balance, tie an unassigned EnergyStream to it
      const unassignedEs = esList.find((e) => !assignedEnergyStreams.has(e));
      if (unassignedEs) {
        const esVar = energyVars.get(unassignedEs)!;
        dae.addEquation(EqKind.Simple, dae.addName(esVar), dae.addName(qUnitVar));
        assignedEnergyStreams.add(unassignedEs);
      }
    }
  }

  // 4. Boundary conditions for feed / unassigned MaterialStreams and EnergyStreams
  for (const s of model.materialStreams) {
    if (assignedOutlets.has(s)) continue;
    const sv = streamVars.get(s)!;
    dae.addEquation(EqKind.Simple, dae.addName(sv.tVar), dae.addRealLiteral(sv.tDefault));
    dae.addEquation(EqKind.Simple, dae.addName(sv.pVar), dae.addRealLiteral(sv.pDefault));
    dae.addEquation(EqKind.Simple, dae.addName(sv.mVar), dae.addRealLiteral(sv.mDefault));
  }

  for (const es of model.energyStreams) {
    if (assignedEnergyStreams.has(es)) continue;
    const esVar = energyVars.get(es)!;
    dae.addEquation(EqKind.Simple, dae.addName(esVar), dae.addRealLiteral(es.energyFlowW ?? 0.0));
  }

  return dae;
}
