// SPDX-License-Identifier: AGPL-3.0-or-later

import type { CsmfControlEvaluator } from "./csmf-evaluator.js";
import type {
  BergeronLineState,
  BusInfo,
  CompanionBranch,
  ConverterBridgeRuntimeState,
  EmtSolverResult,
  EmtStepSession,
  EmtStepSessionCheckpoint,
  FmuState,
  IndMachineRuntimeState,
  NUlmLineRuntimeState,
  PscadSnapshot,
  RelayRuntimeState,
  SatXfmrRuntimeState,
  SourceInfo,
  SwitchState,
  SyncGenState,
} from "./emt-solver-types.js";
import type { UniversalLineModelData } from "./universal-line-model.js";

export interface EmtSnapshotContext {
  readonly nBuses: number;
  readonly nSteps: number;
  readonly timeStepSec: number;
  readonly omega: number;
  readonly time: Float64Array;
  readonly busList: readonly BusInfo[];
  readonly busIdxMap: ReadonlyMap<string, number>;
  readonly busPhaseVoltages: ReadonlyMap<string, { a: Float64Array; b: Float64Array; c: Float64Array }>;
  readonly vaStep: Float64Array;
  readonly vbStep: Float64Array;
  readonly vcStep: Float64Array;
  readonly companionBranches: readonly CompanionBranch[];
  readonly bergeronLines: readonly BergeronLineState[];
  readonly ulmLines?: readonly UniversalLineModelData[] | undefined;
  readonly nUlmLines?: readonly NUlmLineRuntimeState[] | undefined;
  readonly syncGenerators: readonly SyncGenState[];
  readonly satXfmrStates?: readonly SatXfmrRuntimeState[] | undefined;
  readonly bridgeRuntimeStates?: readonly ConverterBridgeRuntimeState[] | undefined;
  readonly fmuStates?: readonly FmuState[] | undefined;
  readonly indMachineStates?: readonly IndMachineRuntimeState[] | undefined;
  readonly csmfEvaluator?: CsmfControlEvaluator | null | undefined;
  readonly relayRuntimeStates?: readonly RelayRuntimeState[] | undefined;
  readonly busSources?: ReadonlyMap<number, readonly SourceInfo[]> | undefined;
  readonly switchStates: readonly SwitchState[];
}

function copyTyped(dst: Float64Array, src: readonly number[]): void {
  const len = Math.min(dst.length, src.length);
  for (let i = 0; i < len; i++) dst[i] = src[i]!;
}

/**
 * Restores solver internal state (bus voltages, companion branch histories, Bergeron/ULM/N-ULM line buffers,
 * synchronous generator transient/subtransient & shaft states, saturable transformers, converters, induction
 * machines, CSMF controls, protection relays, and switch states) from a `PscadSnapshot` (`.snp`).
 */
export function applyEmtSnapshot(ctx: EmtSnapshotContext, snapshot: PscadSnapshot): void {
  for (const [busId, v] of Object.entries(snapshot.busVoltages ?? {})) {
    const idx = ctx.busIdxMap.get(busId);
    if (idx !== undefined && idx >= 0) {
      ctx.vaStep[idx] = v.va;
      ctx.vbStep[idx] = v.vb;
      ctx.vcStep[idx] = v.vc;
    }
  }
  for (const br of ctx.companionBranches) {
    const h = snapshot.branchHistories?.[br.id];
    if (h) {
      br.iHistA = h.iHistA;
      br.iHistB = h.iHistB;
      br.iHistC = h.iHistC;
      if (br.isSeriesRlc) {
        if (h.vCapA !== undefined) br.vCapA = h.vCapA;
        if (h.vCapB !== undefined) br.vCapB = h.vCapB;
        if (h.vCapC !== undefined) br.vCapC = h.vCapC;
        if (h.iPrevA !== undefined) br.iPrevA = h.iPrevA;
        if (h.iPrevB !== undefined) br.iPrevB = h.iPrevB;
        if (h.iPrevC !== undefined) br.iPrevC = h.iPrevC;
      }
    }
  }
  if (snapshot.bergeronBuffers) {
    for (const bl of ctx.bergeronLines) {
      const b = snapshot.bergeronBuffers[bl.id];
      if (!b) continue;
      bl.ptr = b.ptr % bl.bufLen;
      copyTyped(bl.vkBufA, b.vkBufA);
      copyTyped(bl.vkBufB, b.vkBufB);
      copyTyped(bl.vkBufC, b.vkBufC);
      copyTyped(bl.vmBufA, b.vmBufA);
      copyTyped(bl.vmBufB, b.vmBufB);
      copyTyped(bl.vmBufC, b.vmBufC);
      copyTyped(bl.ikmBufA, b.ikmBufA);
      copyTyped(bl.ikmBufB, b.ikmBufB);
      copyTyped(bl.ikmBufC, b.ikmBufC);
      copyTyped(bl.imkBufA, b.imkBufA);
      copyTyped(bl.imkBufB, b.imkBufB);
      copyTyped(bl.imkBufC, b.imkBufC);
    }
  }
  if (snapshot.ulmBuffers && ctx.ulmLines) {
    for (const ulm of ctx.ulmLines) {
      const u = snapshot.ulmBuffers[ulm.id];
      if (!u) continue;
      ulm.ptr = u.ptr % Math.max(1, ulm.bufLen);
      for (let i = 0; i < ulm.bKBuf.length && i < u.bKBuf.length; i++) copyTyped(ulm.bKBuf[i]!, u.bKBuf[i]!);
      for (let i = 0; i < ulm.bMBuf.length && i < u.bMBuf.length; i++) copyTyped(ulm.bMBuf[i]!, u.bMBuf[i]!);
      for (let i = 0; i < ulm.xYk.length && i < u.xYk.length; i++) copyTyped(ulm.xYk[i]!, u.xYk[i]!);
      for (let i = 0; i < ulm.xYm.length && i < u.xYm.length; i++) copyTyped(ulm.xYm[i]!, u.xYm[i]!);
      for (let g = 0; g < ulm.xHk.length && g < u.xHk.length; g++) {
        for (let m = 0; m < ulm.xHk[g]!.length && m < u.xHk[g]!.length; m++) {
          copyTyped(ulm.xHk[g]![m]!, u.xHk[g]![m]!);
        }
      }
      for (let g = 0; g < ulm.xHm.length && g < u.xHm.length; g++) {
        for (let m = 0; m < ulm.xHm[g]!.length && m < u.xHm[g]!.length; m++) {
          copyTyped(ulm.xHm[g]![m]!, u.xHm[g]![m]!);
        }
      }
      copyTyped(ulm.iHistK, u.iHistK);
      copyTyped(ulm.iHistM, u.iHistM);
    }
  }
  if (snapshot.nUlmBuffers && ctx.nUlmLines) {
    for (const nu of ctx.nUlmLines) {
      const s = snapshot.nUlmBuffers[nu.id];
      if (!s) continue;
      nu.model.ptr = s.ptr % Math.max(1, nu.model.bufLen);
      copyTyped(nu.model.iHistK, s.iHistK);
      copyTyped(nu.model.iHistM, s.iHistM);
      for (let i = 0; i < nu.model.statesYk.length && i < s.statesYk.length; i++) {
        copyTyped(nu.model.statesYk[i]!, s.statesYk[i]!);
      }
      for (let i = 0; i < nu.model.statesYm.length && i < s.statesYm.length; i++) {
        copyTyped(nu.model.statesYm[i]!, s.statesYm[i]!);
      }
      for (let g = 0; g < nu.model.hGroups.length && g < s.hGroups.length; g++) {
        const dstG = nu.model.hGroups[g]!;
        const srcG = s.hGroups[g]!;
        for (let i = 0; i < dstG.ringK.length && i < srcG.ringK.length; i++) copyTyped(dstG.ringK[i]!, srcG.ringK[i]!);
        for (let i = 0; i < dstG.ringM.length && i < srcG.ringM.length; i++) copyTyped(dstG.ringM[i]!, srcG.ringM[i]!);
        for (let i = 0; i < dstG.statesHk.length && i < srcG.statesHk.length; i++) {
          copyTyped(dstG.statesHk[i]!, srcG.statesHk[i]!);
        }
        for (let i = 0; i < dstG.statesHm.length && i < srcG.statesHm.length; i++) {
          copyTyped(dstG.statesHm[i]!, srcG.statesHm[i]!);
        }
      }
    }
  }
  if (snapshot.syncGenerators) {
    for (const sg of ctx.syncGenerators) {
      const g = snapshot.syncGenerators[sg.id];
      if (g) {
        sg.deltaRad = g.deltaRad;
        sg.omegaRadSec = g.omegaRadSec;
        if (g.eqPrimePu !== undefined) sg.eqPrimePu = g.eqPrimePu;
        if (g.edPrimePu !== undefined) sg.edPrimePu = g.edPrimePu;
        if (g.eqSubPu !== undefined) sg.eqSubPu = g.eqSubPu;
        if (g.edSubPu !== undefined) sg.edSubPu = g.edSubPu;
        if (g.efPu !== undefined) sg.efPu = g.efPu;
        if (g.pmPu !== undefined) sg.pmPu = g.pmPu;
        if (g.iHistA !== undefined) sg.iHistA = g.iHistA;
        if (g.iHistB !== undefined) sg.iHistB = g.iHistB;
        if (g.iHistC !== undefined) sg.iHistC = g.iHistC;
        if (g.torsionalMasses && sg.torsionalMasses) {
          for (let j = 0; j < sg.torsionalMasses.length && j < g.torsionalMasses.length; j++) {
            sg.torsionalMasses[j]!.deltaRad = g.torsionalMasses[j]!.deltaRad;
            sg.torsionalMasses[j]!.omegaRadSec = g.torsionalMasses[j]!.omegaRadSec;
          }
        }
      }
    }
  }
  if (snapshot.satXfmrs && ctx.satXfmrStates) {
    for (const xf of ctx.satXfmrStates) {
      const s = snapshot.satXfmrs[xf.id];
      if (!s) continue;
      xf.fluxA = s.fluxA;
      xf.fluxB = s.fluxB;
      xf.fluxC = s.fluxC;
      xf.vPrevA = s.vPrevA;
      xf.vPrevB = s.vPrevB;
      xf.vPrevC = s.vPrevC;
      xf.iMagA = s.iMagA;
      xf.iMagB = s.iMagB;
      xf.iMagC = s.iMagC;
      xf.mA = s.mA;
      xf.mB = s.mB;
      xf.mC = s.mC;
      xf.hPrevA = s.hPrevA;
      xf.hPrevB = s.hPrevB;
      xf.hPrevC = s.hPrevC;
    }
  }
  if (snapshot.converterBridges && ctx.bridgeRuntimeStates) {
    for (const br of ctx.bridgeRuntimeStates) {
      const s = snapshot.converterBridges[br.conv.id];
      if (!s) continue;
      br.iHistChokeA = s.iHistChokeA;
      br.iHistChokeB = s.iHistChokeB;
      br.iHistChokeC = s.iHistChokeC;
      br.vDcVolts = s.vDcVolts;
      br.iDcAmp = s.iDcAmp;
      br.thetaPll = s.thetaPll;
      br.intErrD = s.intErrD;
      br.intErrQ = s.intErrQ;
      br.intErrVdc = s.intErrVdc;
      br.vPoleA = s.vPoleA;
      br.vPoleB = s.vPoleB;
      br.vPoleC = s.vPoleC;
      br.muRad = s.muRad;
      br.gammaRad = s.gammaRad;
    }
  }
  if (snapshot.fmuStates && ctx.fmuStates) {
    for (const fmu of ctx.fmuStates) {
      const s = snapshot.fmuStates[fmu.fmu.id];
      if (s) fmu.iqState = s.iqState;
    }
  }
  if (snapshot.indMachines && ctx.indMachineStates) {
    for (const im of ctx.indMachineStates) {
      const s = snapshot.indMachines[im.id];
      if (!s) continue;
      im.eInternalPu = s.eInternalPu;
      im.slip = s.slip;
      im.thetaR = s.thetaR;
    }
  }
  if (snapshot.csmfState && ctx.csmfEvaluator) {
    ctx.csmfEvaluator.restoreState(snapshot.csmfState);
  }
  if (snapshot.relayStates && ctx.relayRuntimeStates) {
    for (const rs of ctx.relayRuntimeStates) {
      const s = snapshot.relayStates[rs.relay.id];
      if (!s) continue;
      rs.timerSec = s.timerSec;
      rs.tripped = s.tripped;
      rs.dftIdx = s.dftIdx;
      rs.sampleCount = s.sampleCount;
      copyTyped(rs.vaBuf, s.vaBuf);
      copyTyped(rs.iaBuf, s.iaBuf);
      copyTyped(rs.secIaBuf, s.secIaBuf);
      rs.prevVa = s.prevVa;
      rs.prevIa = s.prevIa;
      rs.prevSecIa = s.prevSecIa;
      rs.vMemRe = s.vMemRe;
      rs.vMemIm = s.vMemIm;
      rs.ctFluxVs = s.ctFluxVs;
      rs.prevZAngleRad = s.prevZAngleRad;
      rs.freqEstHz = s.freqEstHz;
      rs.smoothRocofHzPerSec = s.smoothRocofHzPerSec;
    }
  }
  if (snapshot.busSources && ctx.busSources) {
    for (const entry of snapshot.busSources) {
      const dstList = ctx.busSources.get(entry.busIdx);
      if (!dstList) continue;
      for (let i = 0; i < dstList.length && i < entry.sources.length; i++) {
        const dst = dstList[i]!;
        const src = entry.sources[i]!;
        if (src.iHistA !== undefined) dst.iHistA = src.iHistA;
        if (src.iHistB !== undefined) dst.iHistB = src.iHistB;
        if (src.iHistC !== undefined) dst.iHistC = src.iHistC;
        if (src.prevEA !== undefined) dst.prevEA = src.prevEA;
        if (src.prevEB !== undefined) dst.prevEB = src.prevEB;
        if (src.prevEC !== undefined) dst.prevEC = src.prevEC;
        if (src.prevIA !== undefined) dst.prevIA = src.prevIA;
        if (src.prevIB !== undefined) dst.prevIB = src.prevIB;
        if (src.prevIC !== undefined) dst.prevIC = src.prevIC;
        if (src.lastStep !== undefined) dst.lastStep = src.lastStep;
      }
    }
  }
  if (snapshot.switchStates) {
    for (const sw of ctx.switchStates) {
      const st = snapshot.switchStates[sw.sw.id];
      if (typeof st === "boolean") {
        sw.currentClosed = st;
        sw.phaseClosed = [st, st, st];
      }
      const pSt = snapshot.switchPhaseClosed?.[sw.sw.id];
      if (pSt) {
        sw.phaseClosed = [pSt[0], pSt[1], pSt[2]];
        sw.currentClosed = pSt[0] || pSt[1] || pSt[2];
      }
    }
  }
}

/**
 * Exports the current (or specified step's) complete EMT operating point as a `PscadSnapshot` (`.snp`).
 */
export function exportEmtSnapshot(ctx: EmtSnapshotContext, stepIndex?: number): PscadSnapshot {
  const k = stepIndex !== undefined ? Math.max(0, Math.min(ctx.nSteps - 1, stepIndex)) : Math.max(0, ctx.nSteps - 1);
  const busVoltages: Record<string, { va: number; vb: number; vc: number }> = {};
  for (let i = 0; i < ctx.nBuses; i++) {
    const busId = ctx.busList[i]!.id;
    const pv = ctx.busPhaseVoltages.get(busId);
    const useTraj = Boolean(pv && (pv.a[k] !== 0 || pv.b[k] !== 0 || pv.c[k] !== 0));
    busVoltages[busId] = {
      va: useTraj ? pv!.a[k]! : ctx.vaStep[i]!,
      vb: useTraj ? pv!.b[k]! : ctx.vbStep[i]!,
      vc: useTraj ? pv!.c[k]! : ctx.vcStep[i]!,
    };
  }

  const branchHistories: PscadSnapshot["branchHistories"] = {};
  for (const br of ctx.companionBranches) {
    branchHistories[br.id] = {
      iHistA: br.iHistA,
      iHistB: br.iHistB,
      iHistC: br.iHistC,
      ...(br.isSeriesRlc
        ? {
            vCapA: br.vCapA,
            vCapB: br.vCapB,
            vCapC: br.vCapC,
            iPrevA: br.iPrevA,
            iPrevB: br.iPrevB,
            iPrevC: br.iPrevC,
          }
        : {}),
    };
  }

  const bergeronBuffers: NonNullable<PscadSnapshot["bergeronBuffers"]> = {};
  for (const bl of ctx.bergeronLines) {
    bergeronBuffers[bl.id] = {
      ptr: bl.ptr,
      vkBufA: Array.from(bl.vkBufA),
      vkBufB: Array.from(bl.vkBufB),
      vkBufC: Array.from(bl.vkBufC),
      vmBufA: Array.from(bl.vmBufA),
      vmBufB: Array.from(bl.vmBufB),
      vmBufC: Array.from(bl.vmBufC),
      ikmBufA: Array.from(bl.ikmBufA),
      ikmBufB: Array.from(bl.ikmBufB),
      ikmBufC: Array.from(bl.ikmBufC),
      imkBufA: Array.from(bl.imkBufA),
      imkBufB: Array.from(bl.imkBufB),
      imkBufC: Array.from(bl.imkBufC),
    };
  }

  const ulmBuffers: NonNullable<PscadSnapshot["ulmBuffers"]> = {};
  for (const ulm of ctx.ulmLines ?? []) {
    ulmBuffers[ulm.id] = {
      ptr: ulm.ptr,
      bKBuf: ulm.bKBuf.map((a) => Array.from(a)),
      bMBuf: ulm.bMBuf.map((a) => Array.from(a)),
      xYk: ulm.xYk.map((a) => Array.from(a)),
      xYm: ulm.xYm.map((a) => Array.from(a)),
      xHk: ulm.xHk.map((g) => g.map((a) => Array.from(a))),
      xHm: ulm.xHm.map((g) => g.map((a) => Array.from(a))),
      iHistK: Array.from(ulm.iHistK),
      iHistM: Array.from(ulm.iHistM),
    };
  }

  const nUlmBuffers: NonNullable<PscadSnapshot["nUlmBuffers"]> = {};
  for (const nu of ctx.nUlmLines ?? []) {
    nUlmBuffers[nu.id] = {
      ptr: nu.model.ptr,
      iHistK: Array.from(nu.model.iHistK),
      iHistM: Array.from(nu.model.iHistM),
      statesYk: nu.model.statesYk.map((a) => Array.from(a)),
      statesYm: nu.model.statesYm.map((a) => Array.from(a)),
      hGroups: nu.model.hGroups.map((g) => ({
        ringK: g.ringK.map((a) => Array.from(a)),
        ringM: g.ringM.map((a) => Array.from(a)),
        statesHk: g.statesHk.map((a) => Array.from(a)),
        statesHm: g.statesHm.map((a) => Array.from(a)),
      })),
    };
  }

  const syncGenerators: NonNullable<PscadSnapshot["syncGenerators"]> = {};
  for (const sg of ctx.syncGenerators) {
    syncGenerators[sg.id] = {
      deltaRad: sg.deltaRad,
      omegaRadSec: sg.omegaRadSec,
      eqPrimePu: sg.eqPrimePu,
      edPrimePu: sg.edPrimePu,
      eqSubPu: sg.eqSubPu,
      edSubPu: sg.edSubPu,
      efPu: sg.efPu,
      pmPu: sg.pmPu,
      iHistA: sg.iHistA,
      iHistB: sg.iHistB,
      iHistC: sg.iHistC,
      torsionalMasses: sg.torsionalMasses?.map((m) => ({
        deltaRad: m.deltaRad,
        omegaRadSec: m.omegaRadSec,
      })),
    };
  }

  const satXfmrs: NonNullable<PscadSnapshot["satXfmrs"]> = {};
  for (const xf of ctx.satXfmrStates ?? []) {
    satXfmrs[xf.id] = {
      fluxA: xf.fluxA,
      fluxB: xf.fluxB,
      fluxC: xf.fluxC,
      vPrevA: xf.vPrevA,
      vPrevB: xf.vPrevB,
      vPrevC: xf.vPrevC,
      iMagA: xf.iMagA,
      iMagB: xf.iMagB,
      iMagC: xf.iMagC,
      mA: xf.mA,
      mB: xf.mB,
      mC: xf.mC,
      hPrevA: xf.hPrevA,
      hPrevB: xf.hPrevB,
      hPrevC: xf.hPrevC,
    };
  }

  const converterBridges: NonNullable<PscadSnapshot["converterBridges"]> = {};
  for (const br of ctx.bridgeRuntimeStates ?? []) {
    converterBridges[br.conv.id] = {
      iHistChokeA: br.iHistChokeA,
      iHistChokeB: br.iHistChokeB,
      iHistChokeC: br.iHistChokeC,
      vDcVolts: br.vDcVolts,
      iDcAmp: br.iDcAmp,
      thetaPll: br.thetaPll,
      intErrD: br.intErrD,
      intErrQ: br.intErrQ,
      intErrVdc: br.intErrVdc,
      vPoleA: br.vPoleA,
      vPoleB: br.vPoleB,
      vPoleC: br.vPoleC,
      muRad: br.muRad,
      gammaRad: br.gammaRad,
    };
  }

  const fmuStates: NonNullable<PscadSnapshot["fmuStates"]> = {};
  for (const fmu of ctx.fmuStates ?? []) {
    fmuStates[fmu.fmu.id] = { iqState: fmu.iqState };
  }

  const indMachines: NonNullable<PscadSnapshot["indMachines"]> = {};
  for (const im of ctx.indMachineStates ?? []) {
    indMachines[im.id] = {
      eInternalPu: im.eInternalPu,
      slip: im.slip,
      thetaR: im.thetaR,
    };
  }

  const relayStates: NonNullable<PscadSnapshot["relayStates"]> = {};
  for (const rs of ctx.relayRuntimeStates ?? []) {
    relayStates[rs.relay.id] = {
      timerSec: rs.timerSec,
      tripped: rs.tripped,
      dftIdx: rs.dftIdx,
      sampleCount: rs.sampleCount,
      vaBuf: Array.from(rs.vaBuf),
      iaBuf: Array.from(rs.iaBuf),
      secIaBuf: Array.from(rs.secIaBuf),
      prevVa: rs.prevVa,
      prevIa: rs.prevIa,
      prevSecIa: rs.prevSecIa,
      vMemRe: rs.vMemRe,
      vMemIm: rs.vMemIm,
      ctFluxVs: rs.ctFluxVs,
      prevZAngleRad: rs.prevZAngleRad,
      freqEstHz: rs.freqEstHz,
      smoothRocofHzPerSec: rs.smoothRocofHzPerSec,
    };
  }

  const busSources: NonNullable<PscadSnapshot["busSources"]> = [];
  if (ctx.busSources) {
    for (const [busIdx, list] of ctx.busSources.entries()) {
      busSources.push({
        busIdx,
        sources: list.map((s) => ({
          iHistA: s.iHistA,
          iHistB: s.iHistB,
          iHistC: s.iHistC,
          prevEA: s.prevEA,
          prevEB: s.prevEB,
          prevEC: s.prevEC,
          prevIA: s.prevIA,
          prevIB: s.prevIB,
          prevIC: s.prevIC,
          lastStep: s.lastStep,
        })),
      });
    }
  }

  const switchStates: Record<string, boolean> = {};
  const switchPhaseClosed: Record<string, [boolean, boolean, boolean]> = {};
  for (const sw of ctx.switchStates) {
    switchStates[sw.sw.id] = sw.currentClosed;
    switchPhaseClosed[sw.sw.id] = [sw.phaseClosed[0], sw.phaseClosed[1], sw.phaseClosed[2]];
  }

  return {
    formatVersion: "1.0",
    timestampSec: ctx.time[k] ?? k * ctx.timeStepSec,
    nominalFrequencyHz: ctx.omega / (2 * Math.PI),
    busVoltages,
    branchHistories,
    bergeronBuffers: Object.keys(bergeronBuffers).length > 0 ? bergeronBuffers : undefined,
    ulmBuffers: Object.keys(ulmBuffers).length > 0 ? ulmBuffers : undefined,
    nUlmBuffers: Object.keys(nUlmBuffers).length > 0 ? nUlmBuffers : undefined,
    syncGenerators: Object.keys(syncGenerators).length > 0 ? syncGenerators : undefined,
    satXfmrs: Object.keys(satXfmrs).length > 0 ? satXfmrs : undefined,
    converterBridges: Object.keys(converterBridges).length > 0 ? converterBridges : undefined,
    fmuStates: Object.keys(fmuStates).length > 0 ? fmuStates : undefined,
    indMachines: Object.keys(indMachines).length > 0 ? indMachines : undefined,
    csmfState: ctx.csmfEvaluator ? ctx.csmfEvaluator.captureState() : undefined,
    relayStates: Object.keys(relayStates).length > 0 ? relayStates : undefined,
    busSources: busSources.length > 0 ? busSources : undefined,
    switchStates: Object.keys(switchStates).length > 0 ? switchStates : undefined,
    switchPhaseClosed: Object.keys(switchPhaseClosed).length > 0 ? switchPhaseClosed : undefined,
  };
}

/**
 * Serializes a `PscadSnapshot` operating point to a PSCAD `.snp` snapshot file string.
 */
export function serializePscadSnapshot(snapshot: PscadSnapshot): string {
  return JSON.stringify(snapshot, null, 2);
}

/**
 * Parses a PSCAD `.snp` snapshot file string into a `PscadSnapshot` structure.
 */
export function parsePscadSnapshot(content: string): PscadSnapshot {
  const parsed = JSON.parse(content) as PscadSnapshot;
  return {
    formatVersion: "1.0",
    timestampSec: Number(parsed.timestampSec ?? 0),
    nominalFrequencyHz: Number(parsed.nominalFrequencyHz ?? 60),
    busVoltages: parsed.busVoltages ?? {},
    branchHistories: parsed.branchHistories ?? {},
    bergeronBuffers: parsed.bergeronBuffers,
    ulmBuffers: parsed.ulmBuffers,
    nUlmBuffers: parsed.nUlmBuffers,
    syncGenerators: parsed.syncGenerators,
    satXfmrs: parsed.satXfmrs,
    converterBridges: parsed.converterBridges,
    fmuStates: parsed.fmuStates,
    indMachines: parsed.indMachines,
    csmfState: parsed.csmfState,
    relayStates: parsed.relayStates,
    busSources: parsed.busSources,
    switchStates: parsed.switchStates,
    switchPhaseClosed: parsed.switchPhaseClosed,
  };
}

/**
 * Collects all unique `ArrayBuffer` instances backing an `EmtSolverResult` so a
 * Web Worker can transfer 100k-step `Float64Array` trajectories across threads with zero copy.
 */
export function extractEmtTransferableBuffers(result: EmtSolverResult): ArrayBuffer[] {
  const seen = new Set<ArrayBuffer>();
  const addBuf = (arr?: Float64Array) => {
    if (arr && arr.buffer instanceof ArrayBuffer) {
      seen.add(arr.buffer);
    }
  };
  addBuf(result.time);
  const addMapBufs = (map?: Map<string, Float64Array>) => {
    if (!map) return;
    for (const arr of map.values()) {
      addBuf(arr);
    }
  };
  addMapBufs(result.vA);
  addMapBufs(result.vB);
  addMapBufs(result.vC);
  addMapBufs(result.iA);
  addMapBufs(result.iB);
  addMapBufs(result.iC);
  for (const pv of result.busPhaseVoltages.values()) {
    addBuf(pv.a);
    addBuf(pv.b);
    addBuf(pv.c);
  }
  for (const pc of result.branchPhaseCurrents.values()) {
    addBuf(pc.a);
    addBuf(pc.b);
    addBuf(pc.c);
  }
  if (result.controlSignals) {
    for (const sig of result.controlSignals.values()) {
      addBuf(sig);
    }
  }
  return Array.from(seen);
}

/**
 * Captures a complete in-memory checkpoint of an active EMT step session
 * for macro-step Picard / waveform-relaxation rollback.
 */
export function captureEmtStepSessionState(ctx: EmtSnapshotContext, session: EmtStepSession): EmtStepSessionCheckpoint {
  return {
    stepCursor: session.stepCursor,
    vaStep: new Float64Array(ctx.vaStep),
    vbStep: new Float64Array(ctx.vbStep),
    vcStep: new Float64Array(ctx.vcStep),
    vaPrevStep: new Float64Array(session.loopState.vaPrevStep),
    vbPrevStep: new Float64Array(session.loopState.vbPrevStep),
    vcPrevStep: new Float64Array(session.loopState.vcPrevStep),
    vPreStep3: new Float64Array(session.loopState.vPreStep3),
    branchHistories: ctx.companionBranches.map((br) => ({
      iHistA: br.iHistA,
      iHistB: br.iHistB,
      iHistC: br.iHistC,
      ...(br.isSeriesRlc
        ? {
            vCapA: br.vCapA,
            vCapB: br.vCapB,
            vCapC: br.vCapC,
            iPrevA: br.iPrevA,
            iPrevB: br.iPrevB,
            iPrevC: br.iPrevC,
          }
        : {}),
    })),
    bergeronStates: ctx.bergeronLines.map((bl) => ({
      ptr: bl.ptr,
      vkBufA: new Float64Array(bl.vkBufA),
      vkBufB: new Float64Array(bl.vkBufB),
      vkBufC: new Float64Array(bl.vkBufC),
      vmBufA: new Float64Array(bl.vmBufA),
      vmBufB: new Float64Array(bl.vmBufB),
      vmBufC: new Float64Array(bl.vmBufC),
      ikmBufA: new Float64Array(bl.ikmBufA),
      ikmBufB: new Float64Array(bl.ikmBufB),
      ikmBufC: new Float64Array(bl.ikmBufC),
      imkBufA: new Float64Array(bl.imkBufA),
      imkBufB: new Float64Array(bl.imkBufB),
      imkBufC: new Float64Array(bl.imkBufC),
    })),
    syncGenStates: ctx.syncGenerators.map((sg) => ({
      deltaRad: sg.deltaRad,
      omegaRadSec: sg.omegaRadSec,
      edSubPu: sg.edSubPu,
      eqSubPu: sg.eqSubPu,
    })),
    switchStates: ctx.switchStates.map((sw) => sw.currentClosed),
  };
}

/**
 * Restores a previously captured EMT step session checkpoint.
 */
export function restoreEmtStepSessionState(ctx: EmtSnapshotContext, session: EmtStepSession, snapshot: unknown): void {
  const s = snapshot as EmtStepSessionCheckpoint;
  session.stepCursor = s.stepCursor;
  ctx.vaStep.set(s.vaStep);
  ctx.vbStep.set(s.vbStep);
  ctx.vcStep.set(s.vcStep);
  session.loopState.vaPrevStep.set(s.vaPrevStep);
  session.loopState.vbPrevStep.set(s.vbPrevStep);
  session.loopState.vcPrevStep.set(s.vcPrevStep);
  session.loopState.vPreStep3.set(s.vPreStep3);

  for (let i = 0; i < ctx.companionBranches.length && i < s.branchHistories.length; i++) {
    const br = ctx.companionBranches[i]!;
    const h = s.branchHistories[i]!;
    br.iHistA = h.iHistA;
    br.iHistB = h.iHistB;
    br.iHistC = h.iHistC;
    if (br.isSeriesRlc) {
      if (h.vCapA !== undefined) br.vCapA = h.vCapA;
      if (h.vCapB !== undefined) br.vCapB = h.vCapB;
      if (h.vCapC !== undefined) br.vCapC = h.vCapC;
      if (h.iPrevA !== undefined) br.iPrevA = h.iPrevA;
      if (h.iPrevB !== undefined) br.iPrevB = h.iPrevB;
      if (h.iPrevC !== undefined) br.iPrevC = h.iPrevC;
    }
  }
  for (let i = 0; i < ctx.bergeronLines.length && i < s.bergeronStates.length; i++) {
    const bl = ctx.bergeronLines[i]!;
    const bs = s.bergeronStates[i]!;
    bl.ptr = bs.ptr;
    bl.vkBufA.set(bs.vkBufA);
    bl.vkBufB.set(bs.vkBufB);
    bl.vkBufC.set(bs.vkBufC);
    bl.vmBufA.set(bs.vmBufA);
    bl.vmBufB.set(bs.vmBufB);
    bl.vmBufC.set(bs.vmBufC);
    bl.ikmBufA.set(bs.ikmBufA);
    bl.ikmBufB.set(bs.ikmBufB);
    bl.ikmBufC.set(bs.ikmBufC);
    bl.imkBufA.set(bs.imkBufA);
    bl.imkBufB.set(bs.imkBufB);
    bl.imkBufC.set(bs.imkBufC);
  }
  for (let i = 0; i < ctx.syncGenerators.length && i < s.syncGenStates.length; i++) {
    const sg = ctx.syncGenerators[i]!;
    const gs = s.syncGenStates[i]!;
    sg.deltaRad = gs.deltaRad;
    sg.omegaRadSec = gs.omegaRadSec;
    sg.edSubPu = gs.edSubPu;
    sg.eqSubPu = gs.eqSubPu;
  }
  for (let i = 0; i < ctx.switchStates.length && i < s.switchStates.length; i++) {
    ctx.switchStates[i]!.currentClosed = s.switchStates[i]!;
  }
}
