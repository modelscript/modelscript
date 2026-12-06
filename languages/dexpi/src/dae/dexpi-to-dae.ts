// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/dexpi — Direct Linear-Memory DAE Arena Lowering for P&ID Topology.
 *
 * Compiles DEXPI equipment units, nozzles, piping network segments, and process
 * instruments directly into ModelScript's zero-GC DAEBuilder struct-of-arrays arena:
 *   1. Equipment nodal pressure variables: P_<tag>
 *   2. Pump/compressor boost head parameters (dP_<tag>) and vessel holdup volumes (V_<tag>)
 *   3. Piping segment mass/volumetric flow variables (Q_<seg>) and resistance parameters (R_<seg>)
 *   4. Momentum/Darcy-Weisbach linearized pressure-drop equations & nodal continuity / holdup ODEs
 */

import { BinOp, Causality, DAEBuilder, EqKind, Variability, VarType } from "@modelscript/runtime";
import type { DexpiDocument, DexpiEquipment, DexpiPipingSegment } from "../types.js";

export interface DexpiDaeOptions {
  builder?: DAEBuilder | undefined;
  modelName?: string | undefined;
}

function sanitizeId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_]/g, "_");
  return cleaned.length > 0 ? cleaned : "unnamed";
}

function isPumpOrCompressor(componentClass: string): boolean {
  const lower = componentClass.toLowerCase();
  return lower.includes("pump") || lower.includes("compressor") || lower.includes("blower");
}

function isHoldupVessel(componentClass: string): boolean {
  const lower = componentClass.toLowerCase();
  return (
    lower.includes("vessel") ||
    lower.includes("tank") ||
    lower.includes("reactor") ||
    lower.includes("drum") ||
    lower.includes("column") ||
    lower.includes("separator")
  );
}

export function lowerDexpiToDae(doc: DexpiDocument, options?: DexpiDaeOptions): DAEBuilder {
  const model = doc.model;
  const rawName = options?.modelName ?? (model.name || model.id || "DexpiPlantModel");
  const modelName = sanitizeId(rawName);
  const dae = options?.builder ?? new DAEBuilder(undefined, modelName);

  const addAdd = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Add, a, b);
  const addSub = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Sub, a, b);
  const addMul = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Mul, a, b);
  const addDiv = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Div, a, b);

  // Map equipment ID, equipment TagName, and child nozzle IDs/TagNames -> canonical equipment index
  const endpointToEquip = new Map<string, DexpiEquipment>();
  const equipPressureVar = new Map<DexpiEquipment, number>();
  const equipBoostVar = new Map<DexpiEquipment, number>();
  const equipVolumeVar = new Map<DexpiEquipment, number>();
  const equipInFlows = new Map<DexpiEquipment, number[]>();
  const equipOutFlows = new Map<DexpiEquipment, number[]>();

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

  // 1. Declare Equipment Pressure Nodes & Auxiliary Parameters
  for (const eq of model.equipment) {
    const label = sanitizeId(eq.tagName || eq.id || "Equip");
    const pInit = eq.designPressureBar && eq.designPressureBar > 0 ? eq.designPressureBar : 1.01325;

    const pVar = dae.addVariable(
      uniqueVarName(`P_${label}`),
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      pInit,
    );
    equipPressureVar.set(eq, pVar);
    equipInFlows.set(eq, []);
    equipOutFlows.set(eq, []);

    if (eq.id) endpointToEquip.set(eq.id, eq);
    if (eq.tagName) endpointToEquip.set(eq.tagName, eq);
    for (const noz of eq.nozzles) {
      if (noz.id) endpointToEquip.set(noz.id, eq);
      if (noz.tagName) endpointToEquip.set(noz.tagName, eq);
    }

    if (isPumpOrCompressor(eq.componentClass)) {
      const boostVal = 2.5;
      const dpVar = dae.addVariable(
        uniqueVarName(`dP_${label}`),
        VarType.Real,
        Variability.Parameter,
        Causality.Local,
        boostVal,
      );
      equipBoostVar.set(eq, dpVar);
      dae.addEquation(EqKind.Simple, dae.addName(dpVar), dae.addRealLiteral(boostVal));
    } else if (isHoldupVessel(eq.componentClass)) {
      const volVal = eq.volumeM3 && eq.volumeM3 > 0 ? eq.volumeM3 : 5.0;
      const vVar = dae.addVariable(
        uniqueVarName(`V_${label}`),
        VarType.Real,
        Variability.Parameter,
        Causality.Local,
        volVal,
      );
      equipVolumeVar.set(eq, vVar);
      dae.addEquation(EqKind.Simple, dae.addName(vVar), dae.addRealLiteral(volVal));
    }
  }

  // 2. Declare Piping Segment Flow Variables & Linearized Resistance Drop Equations
  const segFlowVars = new Map<DexpiPipingSegment, number>();
  for (const sys of model.pipingSystems) {
    const sysLabel = sanitizeId(sys.tagName || sys.id || "PipeSys");
    for (let i = 0; i < sys.segments.length; i++) {
      const seg = sys.segments[i]!;
      const segLabel = sanitizeId(seg.tagName || seg.id || `${sysLabel}_seg${i + 1}`);
      const qInit = seg.designFlowM3h ?? 10.0;
      const diamMm = seg.nominalDiameterMm && seg.nominalDiameterMm > 0 ? seg.nominalDiameterMm : 100.0;
      const rVal = 50.0 / Math.max(10.0, diamMm);

      const qVar = dae.addVariable(
        uniqueVarName(`Q_${segLabel}`),
        VarType.Real,
        Variability.Continuous,
        Causality.Local,
        qInit,
      );
      segFlowVars.set(seg, qVar);

      const rVar = dae.addVariable(
        uniqueVarName(`R_${segLabel}`),
        VarType.Real,
        Variability.Parameter,
        Causality.Local,
        rVal,
      );
      dae.addEquation(EqKind.Simple, dae.addName(rVar), dae.addRealLiteral(rVal));

      const conn = seg.connection;
      const fromRef = conn?.fromId || conn?.fromNode;
      const toRef = conn?.toId || conn?.toNode;
      const fromEq = fromRef ? endpointToEquip.get(fromRef) : undefined;
      const toEq = toRef ? endpointToEquip.get(toRef) : undefined;

      if (fromEq && toEq) {
        const pFrom = equipPressureVar.get(fromEq)!;
        const pTo = equipPressureVar.get(toEq)!;
        const dpFrom = equipBoostVar.get(fromEq);

        const upstreamHead =
          dpFrom !== undefined ? addAdd(dae.addName(pFrom), dae.addName(dpFrom)) : dae.addName(pFrom);
        const deltaP = addSub(upstreamHead, dae.addName(pTo));
        const frictionDrop = addMul(dae.addName(rVar), dae.addName(qVar));
        dae.addEquation(EqKind.Simple, deltaP, frictionDrop);

        equipOutFlows.get(fromEq)!.push(qVar);
        equipInFlows.get(toEq)!.push(qVar);
      } else {
        dae.addEquation(EqKind.Simple, dae.addName(qVar), dae.addRealLiteral(qInit));
      }
    }
  }

  // 3. Nodal Continuity & Holdup Dynamic Balance Equations for Equipment
  for (const eq of model.equipment) {
    const pVar = equipPressureVar.get(eq)!;
    const inVars = equipInFlows.get(eq) ?? [];
    const outVars = equipOutFlows.get(eq) ?? [];

    const sumVars = (vars: number[]): number => {
      if (vars.length === 0) return dae.addRealLiteral(0.0);
      let acc = dae.addName(vars[0]!);
      for (let i = 1; i < vars.length; i++) {
        acc = addAdd(acc, dae.addName(vars[i]!));
      }
      return acc;
    };

    const vVar = equipVolumeVar.get(eq);
    if (vVar !== undefined && (inVars.length > 0 || outVars.length > 0)) {
      const netFlow = addSub(sumVars(inVars), sumVars(outVars));
      const rhs = addDiv(netFlow, dae.addName(vVar));
      dae.addEquation(EqKind.Simple, dae.addDer(pVar), rhs);
    } else if (inVars.length > 0 && outVars.length > 0) {
      const netFlow = addSub(sumVars(inVars), sumVars(outVars));
      dae.addEquation(EqKind.Simple, netFlow, dae.addRealLiteral(0.0));
    } else {
      const pInit = eq.designPressureBar && eq.designPressureBar > 0 ? eq.designPressureBar : 1.01325;
      dae.addEquation(EqKind.Simple, dae.addName(pVar), dae.addRealLiteral(pInit));
    }
  }

  // 4. Process Instruments (Measurement Signals)
  for (const inst of model.instruments) {
    const label = sanitizeId(inst.tagName || inst.id || "Inst");
    const targetEq = inst.processEquipmentRef ? endpointToEquip.get(inst.processEquipmentRef) : undefined;
    const targetP = targetEq ? equipPressureVar.get(targetEq) : undefined;

    const mVar = dae.addVariable(
      uniqueVarName(`sensor_${label}`),
      VarType.Real,
      Variability.Continuous,
      Causality.Output,
      0.0,
    );
    if (targetP !== undefined) {
      dae.addEquation(EqKind.Simple, dae.addName(mVar), dae.addName(targetP));
    } else {
      dae.addEquation(EqKind.Simple, dae.addName(mVar), dae.addRealLiteral(0.0));
    }
  }

  return dae;
}
