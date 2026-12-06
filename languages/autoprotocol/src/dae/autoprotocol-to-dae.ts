// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/autoprotocol — Direct Linear-Memory DAE Arena Lowering for Laboratory Protocols.
 *
 * Lowers Autoprotocol container liquid volumes (`V_<ref>_uL`), net volumetric transfer rates
 * (`Q_net_<ref>_uL_s`), and thermal setpoint relaxation dynamics (`T_<ref>_C`) into
 * ModelScript's zero-GC `DAEBuilder`.
 */

import { BinOp, Causality, DAEBuilder, EqKind, Variability, VarType } from "@modelscript/runtime";
import type { AutoprotocolDocument } from "../types.js";

export interface AutoprotocolDaeOptions {
  builder?: DAEBuilder | undefined;
  modelName?: string | undefined;
  thermalTimeConstantS?: number | undefined;
}

function sanitizeId(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_]/g, "_");
  return cleaned.length > 0 ? cleaned : "container";
}

export function lowerAutoprotocolToDae(doc: AutoprotocolDocument, options?: AutoprotocolDaeOptions): DAEBuilder {
  const modelName = sanitizeId(options?.modelName ?? "AutoprotocolProcess");
  const dae = options?.builder ?? new DAEBuilder(undefined, modelName);

  const addSub = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Sub, a, b);
  const addDiv = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Div, a, b);

  const usedNames = new Set<string>();
  const uniqueName = (base: string): string => {
    let candidate = base;
    let idx = 1;
    while (usedNames.has(candidate)) {
      candidate = `${base}_${idx++}`;
    }
    usedNames.add(candidate);
    return candidate;
  };

  const addParam = (name: string, val: number): number => {
    const id = dae.addVariable(uniqueName(name), VarType.Real, Variability.Parameter, Causality.Local, val);
    dae.addEquation(EqKind.Simple, dae.addName(id), dae.addRealLiteral(val));
    return id;
  };

  interface ContainerTrack {
    name: string;
    initialVolumeUl: number;
    netDeltaVolumeUl: number;
    initialTempC: number;
    targetTempC: number;
  }

  const containers = new Map<string, ContainerTrack>();
  const ensureContainer = (name: string): ContainerTrack => {
    let entry = containers.get(name);
    if (!entry) {
      const ref = doc.refs.get(name);
      const initT = ref?.initialTemperatureC ?? 22.0;
      entry = {
        name,
        initialVolumeUl: Math.max(0, ref?.initialVolumeUl ?? 0.0),
        netDeltaVolumeUl: 0.0,
        initialTempC: initT,
        targetTempC: initT,
      };
      containers.set(name, entry);
    }
    return entry;
  };

  for (const refName of doc.refs.keys()) {
    ensureContainer(refName);
  }

  let totalDurationS = 0.0;

  for (const inst of doc.instructions) {
    if (inst.durationS !== undefined && inst.durationS > 0) {
      totalDurationS += inst.durationS;
    }

    if (inst.op === "pipette" && inst.transfers) {
      for (const tr of inst.transfers) {
        const vol = tr.volumeUl ?? 0.0;
        if (tr.fromContainer) {
          const src = ensureContainer(tr.fromContainer);
          src.netDeltaVolumeUl -= vol;
          // Ensure source container starts with sufficient volume if uninitialized
          if (src.initialVolumeUl < Math.abs(src.netDeltaVolumeUl)) {
            src.initialVolumeUl = Math.abs(src.netDeltaVolumeUl);
          }
        }
        if (tr.toContainer) {
          const dst = ensureContainer(tr.toContainer);
          dst.netDeltaVolumeUl += vol;
        }
      }
      totalDurationS += Math.max(1.0, inst.transfers.length * 2.0);
    } else if (inst.op === "dispense" && inst.object) {
      const dst = ensureContainer(inst.object);
      let addedVol = 0.0;
      if (inst.dispenseColumns && inst.dispenseColumns.length > 0) {
        for (const col of inst.dispenseColumns) {
          addedVol += (col.volumeUl ?? 0.0) * 8.0;
        }
      } else if (inst.volumeUl !== undefined) {
        addedVol += inst.volumeUl;
      }
      dst.netDeltaVolumeUl += addedVol;
      totalDurationS += 5.0;
    } else if (inst.op === "incubate" && inst.object) {
      const target = ensureContainer(inst.object);
      if (inst.temperatureC !== undefined) {
        target.targetTempC = inst.temperatureC;
      }
    } else if (inst.op === "thermocycle" && inst.object) {
      const target = ensureContainer(inst.object);
      if (inst.groups) {
        for (const grp of inst.groups) {
          const cycles = Math.max(1, grp.cycles);
          let cycleDur = 0.0;
          for (const st of grp.steps) {
            if (st.durationS !== undefined && st.durationS > 0) cycleDur += st.durationS;
            if (st.temperatureC !== undefined) target.targetTempC = st.temperatureC;
          }
          totalDurationS += cycles * cycleDur;
        }
      }
    } else if (inst.op === "spin" && inst.object) {
      ensureContainer(inst.object);
    } else if (inst.op === "absorbance" && inst.object) {
      ensureContainer(inst.object);
      totalDurationS += 5.0;
    }
  }

  const effectiveDurationS = Math.max(1.0, totalDurationS);
  const tauDefault = Math.max(1e-3, options?.thermalTimeConstantS ?? 30.0);

  const tTotalVar = addParam("t_total_s", effectiveDurationS);
  addParam("T_ambient_C", 22.0);

  if (containers.size === 0) {
    ensureContainer("default_container");
  }

  for (const c of containers.values()) {
    const cLabel = sanitizeId(c.name);
    const deltaVolVar = addParam(`dV_${cLabel}_uL`, c.netDeltaVolumeUl);
    const tTargetVar = addParam(`T_target_${cLabel}_C`, c.targetTempC);
    const tauTVar = addParam(`tau_T_${cLabel}_s`, tauDefault);

    const qNetVar = dae.addVariable(
      uniqueName(`Q_net_${cLabel}_uL_s`),
      VarType.Real,
      Variability.Continuous,
      Causality.Local,
      c.netDeltaVolumeUl / effectiveDurationS,
    );
    dae.addEquation(EqKind.Simple, dae.addName(qNetVar), addDiv(dae.addName(deltaVolVar), dae.addName(tTotalVar)));

    const volVar = dae.addVariable(
      uniqueName(`V_${cLabel}_uL`),
      VarType.Real,
      Variability.Continuous,
      Causality.Output,
      c.initialVolumeUl,
    );
    dae.addEquation(EqKind.Simple, dae.addDer(volVar), dae.addName(qNetVar));

    const tempVar = dae.addVariable(
      uniqueName(`T_${cLabel}_C`),
      VarType.Real,
      Variability.Continuous,
      Causality.Output,
      c.initialTempC,
    );
    const tempErr = addSub(dae.addName(tTargetVar), dae.addName(tempVar));
    dae.addEquation(EqKind.Simple, dae.addDer(tempVar), addDiv(tempErr, dae.addName(tauTVar)));
  }

  return dae;
}
