// SPDX-License-Identifier: AGPL-3.0-or-later
// Large-Grid Auto-Dispatch Sparse Shift-Invert Modal Verification (nBuses > 64)
// and Small-Grid Dense Path Regression Verification (nBuses <= 64).

import { host_print } from "../stage0/arena";
import { stdArenaInit } from "../std/alloc/arena";
import { ScratchPool, scratchPoolNew } from "../std/alloc/scratch-pool";
import { fabs, isFiniteF64 } from "../std/math/elementary";
import { stdBufByte, stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufStr } from "../std/text/buf";
import { DyrModelBank, DyrModelKind, dyrBankAddRecord, dyrModelBankNew } from "../std/domain/power/models/registry";
import { ModalAnalysisResult, ModalMode } from "../std/domain/power/power-modal";
import { RmsDaeSystem, rmsDaeInitFromPowerFlow } from "../std/domain/power/power-rms-dae";
import { PsseRawCase } from "../languages/psse/raw-parser";
import { PsseDyrCase } from "../languages/psse/dyr-parser";
import { psseBuildRmsDae, psseComputeModalAnalysis } from "../languages/psse/rms-modal-bridge";

function getMode(res: ptr<ModalAnalysisResult>, idx: i32): ptr<ModalMode> {
  return ((res.modes as usize) + ((idx as usize) * (sizeof(ModalMode) as usize))) as ptr<ModalMode>;
}

function printMetric(label: ptr<u8>, val: i32): void {
  let buf: usize = stdBufNew(128);
  stdBufStr(buf, label);
  stdBufI32(buf, val);
  stdBufByte(buf, 10);
  host_print(stdBufDataPtr(buf), stdBufLen(buf));
}

function buildSyntheticGrid(
  pool: ptr<ScratchPool>,
  nBuses: i32,
  genStride: i32,
  outDyr: ptr<PsseDyrCase>
): ptr<PsseRawCase> {
  let raw: ptr<PsseRawCase> = pool.allocBytes(sizeof(PsseRawCase) as i32) as ptr<PsseRawCase>;
  raw.sbase = 100.0;
  raw.nBuses = nBuses;
  raw.busIds = pool.allocI32(nBuses);
  raw.busTypes = pool.allocI32(nBuses);
  raw.busVm = pool.allocF64(nBuses);
  raw.busVaRad = pool.allocF64(nBuses);
  raw.busPMw = pool.allocF64(nBuses);
  raw.busQMvar = pool.allocF64(nBuses);
  raw.busGShuntPu = pool.allocF64(nBuses);
  raw.busBShuntPu = pool.allocF64(nBuses);

  let bank: ptr<DyrModelBank> = dyrModelBankNew(pool, 64);
  let genParams: ptr<f64> = pool.allocF64(16);
  // GENROU: [Td0p, Td0pp, Tq0p, Tq0pp, H, D, Xd, Xq, Xdp, Xqp, Xpp, Xl, S10, S12]
  genParams[0] = 5.0;
  genParams[1] = 0.035;
  genParams[2] = 0.6;
  genParams[3] = 0.05;
  genParams[4] = 4.0;
  genParams[5] = 1.5;
  genParams[6] = 1.8;
  genParams[7] = 1.7;
  genParams[8] = 0.30;
  genParams[9] = 0.50;
  genParams[10] = 0.20;
  genParams[11] = 0.12;
  genParams[12] = 0.0;
  genParams[13] = 0.0;

  let avrParams: ptr<f64> = pool.allocF64(16);
  for (let i: i32 = 0; i < 16; i += 1) avrParams[i] = 0.0;
  // ESST1A: ka=p[7], ta=p[8], vrMax=p[11], vrMin=p[12]
  avrParams[7] = 80.0;
  avrParams[8] = 0.04;
  avrParams[11] = 5.0;
  avrParams[12] = -5.0;

  let nGen: i32 = 0;
  for (let i: i32 = 0; i < nBuses; i += 1) {
    let busNum: i32 = i + 1;
    raw.busIds[i] = busNum;
    raw.busVaRad[i] = 0.0;
    raw.busGShuntPu[i] = 0.0;
    raw.busBShuntPu[i] = 0.0;

    if (i == 0) {
      raw.busTypes[i] = 0; // Slack
      raw.busVm[i] = 1.03;
      raw.busPMw[i] = 0.0;
      raw.busQMvar[i] = 0.0;
      dyrBankAddRecord(bank, busNum, DyrModelKind.GENROU as i32, 14, genParams);
      dyrBankAddRecord(bank, busNum, DyrModelKind.ESST1A as i32, 16, avrParams);
      nGen += 1;
    } else if ((i % genStride) == 0) {
      raw.busTypes[i] = 1; // PV
      raw.busVm[i] = 1.02;
      raw.busPMw[i] = 40.0;
      raw.busQMvar[i] = 0.0;
      dyrBankAddRecord(bank, busNum, DyrModelKind.GENROU as i32, 14, genParams);
      dyrBankAddRecord(bank, busNum, DyrModelKind.ESST1A as i32, 16, avrParams);
      nGen += 1;
    } else {
      raw.busTypes[i] = 2; // PQ
      raw.busVm[i] = 1.00;
      raw.busPMw[i] = -4.5;
      raw.busQMvar[i] = -1.2;
    }
  }

  // Ring backbone + chordal cross-ties every 5 buses
  let maxBranches: i32 = nBuses * 2 + 8;
  raw.brFrom = pool.allocI32(maxBranches);
  raw.brTo = pool.allocI32(maxBranches);
  raw.brR = pool.allocF64(maxBranches);
  raw.brX = pool.allocF64(maxBranches);
  raw.brB = pool.allocF64(maxBranches);
  raw.brTap = pool.allocF64(maxBranches);

  let nbBr: i32 = 0;
  for (let i: i32 = 0; i < nBuses; i += 1) {
    let nxt: i32 = (i + 1) % nBuses;
    raw.brFrom[nbBr] = i;
    raw.brTo[nbBr] = nxt;
    raw.brR[nbBr] = 0.008;
    raw.brX[nbBr] = 0.06;
    raw.brB[nbBr] = 0.015;
    raw.brTap[nbBr] = 1.0;
    nbBr += 1;
  }
  for (let i: i32 = 0; i + 5 < nBuses; i += 5) {
    raw.brFrom[nbBr] = i;
    raw.brTo[nbBr] = i + 5;
    raw.brR[nbBr] = 0.012;
    raw.brX[nbBr] = 0.08;
    raw.brB[nbBr] = 0.01;
    raw.brTap[nbBr] = 1.0;
    nbBr += 1;
  }
  raw.nBranches = nbBr;

  outDyr.nGenrou = nGen;
  outDyr.nEsst1a = nGen;
  outDyr.nTgov1 = 0;
  outDyr.nPss2a = 0;
  outDyr.nRegca1 = 0;
  outDyr.bank = bank;
  outDyr.nTotalModels = bank.count;
  return raw;
}

export function main(): i32 {
  stdArenaInit(64);
  let pool: ptr<ScratchPool> = scratchPoolNew(16 * 1024 * 1024);

  // --------------------------------------------------------------------------
  // 1. 100-bus synthetic grid with 10 generators -> auto-dispatches sparse solver
  //    nBuses = 100 (> 64), nStates = 50 (in 20..60), nAlg = 200 (> 128)
  // --------------------------------------------------------------------------
  let dyr100: ptr<PsseDyrCase> = pool.allocBytes(sizeof(PsseDyrCase) as i32) as ptr<PsseDyrCase>;
  let raw100: ptr<PsseRawCase> = buildSyntheticGrid(pool, 100, 10, dyr100);

  let sys100: ptr<RmsDaeSystem> = psseBuildRmsDae(pool, raw100, dyr100);
  if ((sys100 as usize) == 0) return 1;
  if (sys100.nBuses != 100 || sys100.nAlg != 200) return 2;
  if (sys100.nMachines != 10 || sys100.nStates < 20 || sys100.nStates > 60) return 3;

  let initRes100: f64 = rmsDaeInitFromPowerFlow(sys100, pool);
  if (!isFiniteF64(initRes100) || initRes100 >= 1.0e-7) return 4;

  let res100: ptr<ModalAnalysisResult> = psseComputeModalAnalysis(pool, sys100);
  if ((res100 as usize) == 0) return 5;
  if (res100.nStates != sys100.nStates || res100.nModes <= 0) return 6;
  if (!isFiniteF64(res100.minDampingRatio) || res100.minDampingRatio <= 0.0) return 7;
  if (res100.unstableCount != 0) return 8;
  if ((res100.participation as usize) != 0) return 9;

  for (let i: i32 = 0; i < res100.nModes; i += 1) {
    let mp: ptr<ModalMode> = getMode(res100, i);
    if (!isFiniteF64(mp.re) || !isFiniteF64(mp.im)) return 10;
    if (!isFiniteF64(mp.freqHz) || !isFiniteF64(mp.dampingRatio)) return 11;
    if (mp.freqHz < 0.0) return 12;
  }

  printMetric("large100_nStates=" as ptr<u8>, res100.nStates);
  printMetric("large100_nAlg=" as ptr<u8>, sys100.nAlg);
  printMetric("large100_nModes=" as ptr<u8>, res100.nModes);
  printMetric("large100_unstable=" as ptr<u8>, res100.unstableCount);
  printMetric("large100_minDamp_1e4=" as ptr<u8>, (res100.minDampingRatio * 10000.0) as i32);

  // --------------------------------------------------------------------------
  // 2. 12-bus small grid -> keeps dense Schur + QR path (populates participation)
  // --------------------------------------------------------------------------
  let dyr12: ptr<PsseDyrCase> = pool.allocBytes(sizeof(PsseDyrCase) as i32) as ptr<PsseDyrCase>;
  let raw12: ptr<PsseRawCase> = buildSyntheticGrid(pool, 12, 4, dyr12);

  let sys12: ptr<RmsDaeSystem> = psseBuildRmsDae(pool, raw12, dyr12);
  if ((sys12 as usize) == 0) return 20;
  if (sys12.nBuses != 12 || sys12.nAlg != 24 || sys12.nMachines != 3 || sys12.nStates != 15) return 21;

  let initRes12: f64 = rmsDaeInitFromPowerFlow(sys12, pool);
  if (!isFiniteF64(initRes12) || initRes12 >= 1.0e-7) return 22;

  let res12: ptr<ModalAnalysisResult> = psseComputeModalAnalysis(pool, sys12);
  if ((res12 as usize) == 0) return 23;
  if (res12.nStates != 15 || res12.nModes <= 0) return 24;
  if (!isFiniteF64(res12.minDampingRatio) || res12.minDampingRatio <= 0.0) return 25;
  if (res12.unstableCount != 0) return 26;
  if ((res12.participation as usize) == 0) return 27;

  let hasOsc12: bool = false;
  for (let i: i32 = 0; i < res12.nModes; i += 1) {
    let mp: ptr<ModalMode> = getMode(res12, i);
    if (!isFiniteF64(mp.re) || !isFiniteF64(mp.im)) return 28;
    if (!isFiniteF64(mp.freqHz) || !isFiniteF64(mp.dampingRatio)) return 29;
    if (mp.im > 0.05 && mp.freqHz > 0.1) {
      hasOsc12 = true;
    }
  }
  if (!hasOsc12) return 30;

  printMetric("small12_nStates=" as ptr<u8>, res12.nStates);
  printMetric("small12_nModes=" as ptr<u8>, res12.nModes);
  printMetric("small12_unstable=" as ptr<u8>, res12.unstableCount);
  printMetric("small12_minDamp_1e4=" as ptr<u8>, (res12.minDampingRatio * 10000.0) as i32);

  return 0;
}
