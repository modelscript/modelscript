// SPDX-License-Identifier: AGPL-3.0-or-later
// Phase 4 Parity & Beyond-TS Verification Suite (WASM & Native x86-64 ELF64).

import { host_print } from "../stage0/arena";
import { stdArenaInit } from "../std/alloc/arena";
import { ScratchPool, scratchPoolNew } from "../std/alloc/scratch-pool";
import { cosF64, fabs, MATH_TWO_PI } from "../std/math/elementary";
import { stdBufDataPtr, stdBufI32, stdBufLen, stdBufNew, stdBufStr } from "../std/text/buf";
import {
  BusId,
  BusType,
  EmtNodeId,
  EmtSolver,
  EmtSourceKind,
  Esst1aState,
  GenrouState,
  PowerFlowResult,
  PowerFlowSolver,
  Tgov1State,
  emtAddBranchKernel,
  emtAddSourceKernel,
  emtSolverNew,
  emtStepKernel,
  EmtBranchKind,
  pfSolveAcNrKernel,
  powerFlowSolverNew,
} from "../std/domain/power/power-systems";
import {
  EmtVscState,
  emtFreqScanKernel,
  emtMovCurrentKernel,
  emtThdPercentKernel,
  emtVscStepKernel,
  pfBreakerDutyKaKernel,
  pfContingencyScreenKernel,
  pfContinuationStepKernel,
  pfDetectIslandsKernel,
  rmsCctSearchKernel,
} from "../std/domain/power/power-studies";
import {
  HybridCosimState,
  Ieee2800Cert,
  hybridCosimStepKernel,
  pfVoltageSensitivityDP,
  pfVoltageSensitivityDQ,
  verifyIeee2800IntervalKernel,
} from "../std/domain/power/power-beyond";
import { PsseRawCase, psseParseRaw, psseSolveRawCase } from "../languages/psse/raw-parser";
import { psseSerializeRaw } from "../languages/psse/raw-serializer";
import { psseParseRawxToCase, psseSavCodecSchema } from "../languages/psse/rawx-sav-parser";
import { PscadCircuit, pscadParsePscx } from "../languages/pscad/pscx-parser";
import { pscadSerializePscx } from "../languages/pscad/pscx-writer";
import { pscadWriteComtradeCfg, pscadWriteComtradeDat } from "../languages/pscad/psout-csmf";
import { pscadPsoutCodecSchema } from "../languages/pscad/v4-tline-psout";
import { psseRawToModelica, psseRawToModelScript, psseRawToPscadPscx } from "../domains/power-convert";
import {
  BC_LE,
  BinaryCodecRecord,
  BinaryCodecSchema,
  bcDecode,
  bcDecodeWindowF64,
  bcEncode,
  bcRecordNew,
} from "../dsl/binary-codec";

function unescapeLit(pool: ptr<ScratchPool>, p: ptr<u8>, outLen: ptr<i32>): usize {
  let buf: usize = pool.allocBytes(2048);
  let i: i32 = 0;
  let o: i32 = 0;
  while (load<u8>((p as usize) + (i as usize)) != (0u8) && o < 2040) {
    let c: u8 = load<u8>((p as usize) + (i as usize));
    if (c == 92) {
      let nxt: u8 = load<u8>((p as usize) + ((i + 1) as usize));
      if (nxt == 110) { store<u8>(buf + (o as usize), 10u8); o += 1; i += 2; continue; }
      if (nxt == 34) { store<u8>(buf + (o as usize), 34u8); o += 1; i += 2; continue; }
    }
    store<u8>(buf + (o as usize), c);
    o += 1;
    i += 1;
  }
  outLen[0] = o;
  return buf;
}

export function main(): i32 {
  stdArenaInit(32);
  let pool: ptr<ScratchPool> = scratchPoolNew(512 * 1024);
  let lenBox: ptr<i32> = pool.allocI32(1);

  // --- Phase 1: PSS/E .raw round-trip & AC PF parity ---
  let rawSrcLit: ptr<u8> = "0, 100.0, 33, 0, 1, 60.0\nCASE\nTEST\n1,'B1',230.0,3,1,1,1,1.04,0.0,1.1,0.9,1.1,0.9\n2,'B2',230.0,2,1,1,1,1.02,0.0,1.1,0.9,1.1,0.9\n3,'B3',230.0,1,1,1,1,1.00,0.0,1.1,0.9,1.1,0.9\n0 / END\n3,'1',1,1,1,60.0,15.0,0.0,0.0,0.0,0.0,1,1,1\n0 / END\n0 / END\n2,'1',40.0,0.0,30.0,-30.0,1.02,0,100.0,0.0,1.0,0.0,0.0,1.0,1,100.0,30.0,-30.0,1,1.0\n0 / END\n1,2,'1',0.01,0.10,0.02,100.0,100.0,100.0,0.0,0.0,0.0,0.0,1,1,0.0,1,1.0\n2,3,'1',0.02,0.15,0.03,100.0,100.0,100.0,0.0,0.0,0.0,0.0,1,1,0.0,1,1.0\n1,3,'1',0.015,0.12,0.025,100.0,100.0,100.0,0.0,0.0,0.0,0.0,1,1,0.0,1,1.0\n0 / END\nQ\n" as ptr<u8>;
  let rawSrc: usize = unescapeLit(pool, rawSrcLit, lenBox);
  let rawLen: i32 = lenBox[0];
  let c1: ptr<PsseRawCase> = psseParseRaw(pool, rawSrc, rawLen);
  if (c1.nBuses != 3 || c1.nBranches != 3) return 1;
  let r1: PowerFlowResult = psseSolveRawCase(pool, c1);
  if (!r1.converged) return 2;

  let serBuf: usize = stdBufNew(8192);
  psseSerializeRaw(serBuf, c1);
  let c2: ptr<PsseRawCase> = psseParseRaw(pool, stdBufDataPtr(serBuf), stdBufLen(serBuf));
  if (c2.nBuses != c1.nBuses || c2.nBranches != c1.nBranches) return 3;
  let r2: PowerFlowResult = psseSolveRawCase(pool, c2);
  if (!r2.converged || fabs(r1.totalLossMw - r2.totalLossMw) > 1.0e-3) return 4;

  // --- Phase 1: .rawx JSON unpacking ---
  let rawxJsonLit: ptr<u8> = "{\"network\":{\"bus\":[{\"ibus\":1,\"ide\":3,\"vm\":1.04,\"va\":0.0,\"pg\":0.0,\"pl\":0.0,\"qg\":0.0,\"ql\":0.0},{\"ibus\":2,\"ide\":1,\"vm\":1.0,\"va\":0.0,\"pg\":0.0,\"pl\":50.0,\"qg\":0.0,\"ql\":10.0}],\"acline\":[{\"ibus\":1,\"jbus\":2,\"rpu\":0.01,\"xpu\":0.1,\"bpu\":0.02}]}}" as ptr<u8>;
  let rawxJson: usize = unescapeLit(pool, rawxJsonLit, lenBox);
  let rawxCase: ptr<PsseRawCase> = psseParseRawxToCase(pool, rawxJson, lenBox[0]);
  if (rawxCase.nBuses != 2 || rawxCase.nBranches != 1) return 5;

  // --- Phase 1: PSCAD <param> + round-trip serializer ---
  let pscxSrcLit: ptr<u8> = "<project name=\"t\"><schematic><User name=\"source_1\" from=\"0\" V=\"100.0\" f=\"60.0\" R=\"0.5\"/><User name=\"rl\" from=\"0\" to=\"1\"><param name=\"R\" value=\"2.0\"/><param name=\"L\" value=\"0.01\"/></User></schematic></project>" as ptr<u8>;
  let pscxSrc: usize = unescapeLit(pool, pscxSrcLit, lenBox);
  let pc1: ptr<PscadCircuit> = pscadParsePscx(pool, pscxSrc, lenBox[0]);
  if (pc1.nSources != 1 || pc1.nBranches != 1 || fabs(pc1.brR[0] - 2.0) > 1.0e-6) return 6;
  let pscxOut: usize = stdBufNew(4096);
  pscadSerializePscx(pscxOut, pc1);
  let pc2: ptr<PscadCircuit> = pscadParsePscx(pool, stdBufDataPtr(pscxOut), stdBufLen(pscxOut));
  if (pc2.nSources != 1 || pc2.nBranches != 1) return 7;

  // --- Phase 2: PSS/E & PSCAD Study Kernels ---
  let pf: ptr<PowerFlowSolver> = powerFlowSolverNew(pool, 3, 3, 100.0);
  pf.setBus(0 as BusId, BusType.Slack, 1.04, 0.0, 0.0, 0.0);
  pf.setBus(1 as BusId, BusType.Pv, 1.02, 0.0, 40.0, 0.0);
  pf.setBus(2 as BusId, BusType.Pq, 1.00, 0.0, -60.0, -15.0);
  pf.setBranch(0 as BusId, 0 as BusId, 1 as BusId, 0.01, 0.10, 0.02, 100.0);
  pf.setBranch(1 as BusId, 1 as BusId, 2 as BusId, 0.02, 0.15, 0.03, 100.0);
  pf.setBranch(2 as BusId, 0 as BusId, 2 as BusId, 0.015, 0.12, 0.025, 100.0);
  pf.buildYbus(pool);
  let pfRes: PowerFlowResult = pfSolveAcNrKernel(pf, pool, 1.0e-7, 25);
  if (!pfRes.converged) return 8;

  let islands: ptr<i32> = pool.allocI32(3);
  if (pfDetectIslandsKernel(pf, pool, islands) != 1) return 9;
  let maxDev: ptr<f64> = pool.allocF64(1);
  let vio: i32 = pfContingencyScreenKernel(pf, pool, maxDev);
  if (vio < 0 || maxDev[0] <= 0.0) return 10;
  let lam: f64 = pfContinuationStepKernel(pf, pool, 0.25, 10);
  if (lam < 1.25) return 11;
  let ka: f64 = pfBreakerDutyKaKernel(pf, 2, 230.0, 0.15);
  if (ka <= 0.0) return 12;

  let gen: ptr<GenrouState> = pool.allocBytes(sizeof(GenrouState) as i32) as ptr<GenrouState>;
  gen.hSec = 3.5; gen.dPu = 1.0; gen.xd = 1.8; gen.xq = 1.7;
  gen.xdp = 0.3; gen.xqp = 0.5; gen.xdpp = 0.2; gen.td0p = 5.0; gen.tq0p = 0.5;
  gen.delta = 0.2; gen.omegaPu = 1.0; gen.eqp = 1.05; gen.edp = 0.0;
  let exc: ptr<Esst1aState> = pool.allocBytes(sizeof(Esst1aState) as i32) as ptr<Esst1aState>;
  exc.ka = 200.0; exc.ta = 0.02; exc.vrMin = -5.0; exc.vrMax = 5.0; exc.vRef = 1.0; exc.efd = 1.1;
  let gov: ptr<Tgov1State> = pool.allocBytes(sizeof(Tgov1State) as i32) as ptr<Tgov1State>;
  gov.rDroop = 0.05; gov.t1 = 0.5; gov.t2 = 1.0; gov.t3 = 2.0; gov.vMax = 1.2; gov.vMin = 0.0;
  gov.pRef = 0.8; gov.valve = 0.8; gov.pm = 0.8;
  let cct: f64 = rmsCctSearchKernel(gen, exc, gov, 0.05, 0.60, 0.02);
  if (cct < 0.05 || cct > 0.60) return 13;

  let iMov: f64 = emtMovCurrentKernel(120000.0, 100000.0, 100.0, 20.0);
  if (iMov <= 100.0) return 14;
  let vsc: ptr<EmtVscState> = pool.allocBytes(sizeof(EmtVscState) as i32) as ptr<EmtVscState>;
  vsc.kp = 1.5; vsc.ki = 20.0; vsc.idRef = 1.0; vsc.iqRef = 0.0;
  if (emtVscStepKernel(vsc, 5.0e-5, 0.8, 0.1) <= 0.0) return 15;

  let samples: ptr<f64> = pool.allocF64(32);
  for (let k: i32 = 0; k < 32; k += 1) {
    let ang: f64 = MATH_TWO_PI * (k as f64) / 32.0;
    samples[k] = 100.0 * cosF64(ang) + 10.0 * cosF64(5.0 * ang);
  }
  let thd: f64 = emtThdPercentKernel(samples, 32, 32);
  if (fabs(thd - 10.0) > 0.5) return 16;

  let zScan: ptr<f64> = pool.allocF64(5);
  emtFreqScanKernel(1.0, 0.01, 1.0e-5, 50.0, 500.0, 5, zScan);
  if (zScan[0] <= 0.0) return 17;

  // --- Phase 3: Cross-Format Translators ---
  let msBuf: usize = stdBufNew(4096);
  psseRawToModelScript(msBuf, c1);
  if (stdBufLen(msBuf) < 50) return 18;
  let pscxConv: usize = stdBufNew(4096);
  psseRawToPscadPscx(pscxConv, c1);
  if (stdBufLen(pscxConv) < 50) return 19;
  let moBuf: usize = stdBufNew(4096);
  psseRawToModelica(moBuf, c1);
  if (stdBufLen(moBuf) < 50) return 20;

  // --- Phase 5: Beyond-TS Kernels + COMTRADE ---
  let dVdP: f64 = pfVoltageSensitivityDP(pf, pool, 2, 1.0);
  let dVdQ: f64 = pfVoltageSensitivityDQ(pf, pool, 2, 1.0);
  if (dVdQ <= 0.0 || dVdP == 0.0) return 21;

  let certOk: Ieee2800Cert = verifyIeee2800IntervalKernel(0.95, 1.03, 59.5, 60.5, 0.5);
  if (!certOk.compliant || certOk.regimeCode != 0) return 22;
  let certRt: Ieee2800Cert = verifyIeee2800IntervalKernel(0.65, 1.05, 58.0, 60.5, 0.4);
  if (!certRt.compliant || certRt.regimeCode != 1) return 23;

  let emt: ptr<EmtSolver> = emtSolverNew(pool, 2, 4, 2, 5.0e-5);
  let sIdx: i32 = emtAddSourceKernel(emt, EmtSourceKind.Cosine, 0 as EmtNodeId, 180000.0, 60.0, 0.0, 0.5);
  emtAddBranchKernel(emt, EmtBranchKind.SeriesRl, 0 as EmtNodeId, 1 as EmtNodeId, 2.0, 0.01, 0.0);
  emtAddBranchKernel(emt, EmtBranchKind.Resistor, 1 as EmtNodeId, (-1) as EmtNodeId, 50.0, 0.0, 0.0);
  let cosim: ptr<HybridCosimState> = pool.allocBytes(sizeof(HybridCosimState) as i32) as ptr<HybridCosimState>;
  cosim.boundaryBusIdx = 2; cosim.boundaryEmtNode = 1; cosim.boundarySourceIdx = sIdx; cosim.baseKv = 230.0;
  if (!hybridCosimStepKernel(cosim, pf, pool, emt, 10)) return 24;

  let comCfg: usize = stdBufNew(1024);
  pscadWriteComtradeCfg(comCfg, emt, 60.0);
  let comDat: usize = stdBufNew(256);
  pscadWriteComtradeDat(comDat, emt, 1);
  if (stdBufLen(comCfg) < 40 || stdBufLen(comDat) < 5) return 25;

  // --- Phase 6: Declarative Binary-to-SoA Codecs (.sav, .psout, O(1) window seek) ---
  let savSchema: ptr<BinaryCodecSchema> = psseSavCodecSchema(pool);
  let savIn: ptr<BinaryCodecRecord> = bcRecordNew(pool, savSchema);
  savIn.i64Vals[1] = 35i64;
  savIn.i64Vals[2] = 0x5a as i64;
  savIn.strPtrs[3] = "IEEE_3BUS" as ptr<u8> as usize;
  savIn.strLens[3] = 9;
  savIn.i64Vals[4] = 3i64;
  let busIdsArr: ptr<i32> = pool.allocI32(3);
  busIdsArr[0] = 101; busIdsArr[1] = 102; busIdsArr[2] = 103;
  let busVmArr: ptr<f64> = pool.allocF64(3);
  busVmArr[0] = 1.04; busVmArr[1] = 1.02; busVmArr[2] = 0.99;
  savIn.arrI32Ptrs[5] = busIdsArr as usize; savIn.arrLens[5] = 3;
  savIn.arrF64Ptrs[6] = busVmArr as usize; savIn.arrLens[6] = 3;
  let savBin: usize = stdBufNew(256);
  if (!bcEncode(savSchema, savIn, savBin)) return 26;
  let savOut: ptr<BinaryCodecRecord> = bcDecode(pool, savSchema, stdBufDataPtr(savBin), stdBufLen(savBin));
  if (!savOut.ok || (savOut.i64Vals[1] as i32) != 35 || (savOut.i64Vals[2] as i32) != 0x5a) return 27;
  let decIds: ptr<i32> = savOut.arrI32Ptrs[5] as ptr<i32>;
  let decVms: ptr<f64> = savOut.arrF64Ptrs[6] as ptr<f64>;
  if (decIds[2] != 103 || fabs(decVms[2] - 0.99) > 1.0e-9) return 28;

  let psoSchema: ptr<BinaryCodecSchema> = pscadPsoutCodecSchema(pool);
  let psoIn: ptr<BinaryCodecRecord> = bcRecordNew(pool, psoSchema);
  psoIn.i64Vals[1] = 5i64;
  psoIn.i64Vals[2] = 2i64;
  psoIn.f64Vals[3] = 5.0e-5;
  let psoBuf: usize = stdBufNew(128);
  bcEncode(psoSchema, psoIn, psoBuf);
  let hdrBytes: i32 = stdBufLen(psoBuf);
  let psoDec: ptr<BinaryCodecRecord> = bcDecode(pool, psoSchema, stdBufDataPtr(psoBuf), hdrBytes);
  if (!psoDec.ok || fabs(psoDec.f64Vals[3] - 5.0e-5) > 1.0e-12) return 29;

  // Append 4 rows x 2 f64 columns and seek directly to row 2..3 in O(1)
  let rowSchema: ptr<BinaryCodecSchema> = pool.allocBytes(sizeof(BinaryCodecSchema) as i32) as ptr<BinaryCodecSchema>;
  rowSchema = psoSchema;
  let tblBuf: usize = stdBufNew(128);
  bcEncode(rowSchema, psoIn, tblBuf);
  // Write 8 packed f64 values (4 rows x 2 cols) cleanly via f64 store into raw bytes
  let rowsPtr: ptr<f64> = pool.allocF64(8);
  for (let rk: i32 = 0; rk < 8; rk += 1) rowsPtr[rk] = (rk as f64) * 1.5;
  for (let bi: i32 = 0; bi < 64; bi += 1) stdBufByte(tblBuf, load<u8>((rowsPtr as usize) + (bi as usize)) as i32);
  let winOut: ptr<f64> = pool.allocF64(4);
  let rowsGot: i32 = bcDecodeWindowF64(stdBufDataPtr(tblBuf), stdBufLen(tblBuf), hdrBytes, 2, 2, 2, BC_LE, winOut);
  if (rowsGot != 2 || fabs(winOut[0] - 6.0) > 1.0e-9 || fabs(winOut[3] - 10.5) > 1.0e-9) return 30;

  return 0;
}
