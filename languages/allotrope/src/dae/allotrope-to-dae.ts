// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * @modelscript/allotrope — Direct Linear-Memory DAE Arena Lowering for Instrument Channels.
 *
 * Compiles Allotrope Simple Model (ASM) measurement channels, bioreactor/spectrometry
 * scalar quantities, and Gaussian chromatography peak reconstructions directly into
 * ModelScript's structurally square DAEBuilder struct-of-arrays arena.
 */

import { BinOp, Causality, DAEBuilder, EqKind, Variability, VarType } from "@modelscript/runtime";
import type { AllotropeDocument } from "../types.js";

export interface AllotropeDaeOptions {
  builder?: DAEBuilder | undefined;
  modelName?: string | undefined;
}

function sanitizeId(raw: string): string {
  const cleaned = raw
    .replace(/[^a-zA-Z0-9_]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  if (!cleaned) return "channel";
  return /^[0-9]/.test(cleaned) ? `ch_${cleaned}` : cleaned;
}

export function lowerAllotropeToDae(doc: AllotropeDocument, options?: AllotropeDaeOptions): DAEBuilder {
  const rawName = options?.modelName ?? doc.techniqueKey ?? "AllotropeAsmModel";
  const modelName = sanitizeId(rawName);
  const dae = options?.builder ?? new DAEBuilder(undefined, modelName);

  const addAdd = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Add, a, b);
  const addSub = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Sub, a, b);
  const addMul = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Mul, a, b);
  const addDiv = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Div, a, b);
  const addPow = (a: number, b: number): number => dae.addBinaryExpr(BinOp.Pow, a, b);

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

  for (let mIdx = 0; mIdx < doc.measurements.length; mIdx++) {
    const meas = doc.measurements[mIdx]!;
    const measLabel = sanitizeId(meas.measurementId || `meas_${mIdx + 1}`);

    // 1. Lower scalar measurement quantities into Continuous Output channels
    for (const qty of meas.quantities.values()) {
      const qtyLabel = sanitizeId(qty.name);
      const val = Number.isFinite(qty.value) ? qty.value : 0.0;
      const chVar = dae.addVariable(
        uniqueVarName(`ch_${measLabel}_${qtyLabel}`),
        VarType.Real,
        Variability.Continuous,
        Causality.Output,
        val,
      );
      dae.addEquation(EqKind.Simple, dae.addName(chVar), dae.addRealLiteral(val));
    }

    // 2. Lower chromatography / spectrometry peaks into Gaussian time-domain channel responses
    const peakChannelVars: number[] = [];
    for (let pIdx = 0; pIdx < meas.peaks.length; pIdx++) {
      const peak = meas.peaks[pIdx]!;
      const peakLabel = sanitizeId(peak.identifier || peak.compoundName || `peak_${peak.index ?? pIdx + 1}`);

      const rtVal =
        peak.retentionTime && Number.isFinite(peak.retentionTime.value) ? peak.retentionTime.value : pIdx + 1;
      const areaVal = peak.peakArea && Number.isFinite(peak.peakArea.value) ? peak.peakArea.value : 0.0;
      const widthVal =
        peak.peakWidth && Number.isFinite(peak.peakWidth.value) && peak.peakWidth.value > 0
          ? peak.peakWidth.value
          : 0.25;
      const sigmaVal = Math.max(1e-4, widthVal / 2.35482);
      const heightVal =
        peak.peakHeight && Number.isFinite(peak.peakHeight.value)
          ? peak.peakHeight.value
          : areaVal / (sigmaVal * Math.sqrt(2.0 * Math.PI));

      const rtVar = dae.addVariable(
        uniqueVarName(`rt_${measLabel}_${peakLabel}`),
        VarType.Real,
        Variability.Parameter,
        Causality.Local,
        rtVal,
      );
      dae.addEquation(EqKind.Simple, dae.addName(rtVar), dae.addRealLiteral(rtVal));

      const areaVar = dae.addVariable(
        uniqueVarName(`area_${measLabel}_${peakLabel}`),
        VarType.Real,
        Variability.Parameter,
        Causality.Local,
        areaVal,
      );
      dae.addEquation(EqKind.Simple, dae.addName(areaVar), dae.addRealLiteral(areaVal));

      const heightVar = dae.addVariable(
        uniqueVarName(`height_${measLabel}_${peakLabel}`),
        VarType.Real,
        Variability.Parameter,
        Causality.Local,
        heightVal,
      );
      dae.addEquation(EqKind.Simple, dae.addName(heightVar), dae.addRealLiteral(heightVal));

      const sigmaVar = dae.addVariable(
        uniqueVarName(`sigma_${measLabel}_${peakLabel}`),
        VarType.Real,
        Variability.Parameter,
        Causality.Local,
        sigmaVal,
      );
      dae.addEquation(EqKind.Simple, dae.addName(sigmaVar), dae.addRealLiteral(sigmaVal));

      // Peak response: y_peak = height * exp(-((time - rt)^2) / (2 * sigma^2))
      const peakRespVar = dae.addVariable(
        uniqueVarName(`peak_${measLabel}_${peakLabel}`),
        VarType.Real,
        Variability.Continuous,
        Causality.Output,
        0.0,
      );
      const dt = addSub(dae.addNameExpr("time"), dae.addName(rtVar));
      const dtSq = addPow(dt, dae.addRealLiteral(2.0));
      const denom = addMul(dae.addRealLiteral(2.0), addPow(dae.addName(sigmaVar), dae.addRealLiteral(2.0)));
      const exponent = dae.addNegateExpr(addDiv(dtSq, denom));
      const gaussian = addMul(dae.addName(heightVar), dae.addCallExpr("exp", [exponent]));
      dae.addEquation(EqKind.Simple, dae.addName(peakRespVar), gaussian);
      peakChannelVars.push(peakRespVar);
    }

    // 3. Lower data cube or aggregate detector signal channel
    for (let cIdx = 0; cIdx < meas.dataCubes.length; cIdx++) {
      const cube = meas.dataCubes[cIdx]!;
      const cubeLabel = sanitizeId(cube.label || cube.name || `cube_${cIdx + 1}`);
      const meanMeasure =
        cube.measures.length > 0 ? cube.measures.reduce((acc, v) => acc + v, 0) / cube.measures.length : 0.0;
      const cubeVar = dae.addVariable(
        uniqueVarName(`cube_${measLabel}_${cubeLabel}`),
        VarType.Real,
        Variability.Continuous,
        Causality.Output,
        meanMeasure,
      );
      dae.addEquation(EqKind.Simple, dae.addName(cubeVar), dae.addRealLiteral(meanMeasure));
    }

    if (peakChannelVars.length > 0) {
      const totalSignalVar = dae.addVariable(
        uniqueVarName(`signal_${measLabel}`),
        VarType.Real,
        Variability.Continuous,
        Causality.Output,
        0.0,
      );
      let sumExpr = dae.addName(peakChannelVars[0]!);
      for (let i = 1; i < peakChannelVars.length; i++) {
        sumExpr = addAdd(sumExpr, dae.addName(peakChannelVars[i]!));
      }
      dae.addEquation(EqKind.Simple, dae.addName(totalSignalVar), sumExpr);
    } else if (meas.quantities.size === 0 && meas.dataCubes.length === 0) {
      const fallbackVar = dae.addVariable(
        uniqueVarName(`channel_${measLabel}`),
        VarType.Real,
        Variability.Continuous,
        Causality.Output,
        0.0,
      );
      dae.addEquation(EqKind.Simple, dae.addName(fallbackVar), dae.addRealLiteral(0.0));
    }
  }

  return dae;
}
