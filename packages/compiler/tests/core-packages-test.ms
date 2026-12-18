// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-End Integration Test for Ported Core Packages:
//   Phase 1: std/cad/* (BVH, CSG/SDF/OBJ/STL, 2D GCS, STEP AP242 & Assembly Mates)
//   Phase 2: std/diagram/* (IR, Sugiyama/Force Layout, Orthogonal Routing, SVG)
//   Phase 3: std/exchange/* (ZIP CRC-32, SSP, FMI Master Co-Sim, Gmsh & AASX)
//   Phase 4: std/numeric/estimation, std/control/qp-mpc, std/formal/{ai-ext,reach-poly}, std/dae/event-relax
//   Phase 5: dsl/closed-loop (Self-Healing Quickfix Engine)

import { alloc, arenaInit, host_eprint, host_print } from "../stage0/arena";
import { StdBuf as Buf, stdBufDataPtr, stdBufLen, stdBufNew } from "../std/text/buf";
import { fabs } from "../std/math/elementary";

import { bvhAddBox, bvhBuild, bvhMinClearance, bvhNew, bvhQueryAabb, bvhRayHit } from "../std/cad/bvh";
import {
  meshExportObj,
  meshExportStlBinary,
  SdfOp,
  sdfEval,
  sdfExtractMesh,
  sdfGrad,
  sdfPushBool,
  sdfPushBox,
  sdfPushSphere,
  sdfPushTransform,
  sdfTapeNew,
} from "../std/cad/csg";
import { gcsAddConstraint, gcsAddPoint, gcsGetX, gcsGetY, GcsKind, gcsNew, gcsSolve } from "../std/cad/gcs";
import { assemblyMatesSolve, MateKind, stepExportBoxSolid, stepExportMesh, stepParseSummary } from "../std/cad/step";

import { diagAddEdge, diagAddNode, DiagEdgeKind, diagInvertHexColor, diagNew, DiagNodeKind } from "../std/diagram/ir";
import { diagLayoutForce, diagLayoutSugiyama } from "../std/diagram/layout";
import { diagRouteOrthogonal } from "../std/diagram/routing";
import { diagRenderSvg } from "../std/diagram/svg";

import { zipCrc32, zipReaderCount, zipReaderExtract, zipReaderOpen, zipWriterAddStored, zipWriterFinish, zipWriterNew } from "../std/exchange/zip";
import { sspBuildArchive, sspInspectArchive } from "../std/exchange/ssp";
import { fmiMasterAddSlave, fmiMasterConnect, fmiMasterEventCount, fmiMasterNew, fmiMasterRun, fmiMasterSetStepEvent, fmiMasterSlaveX, FmiStepMode } from "../std/exchange/fmi-master";
import { aasxBuildPackage, gmshExportTetMesh, gmshParseSummary } from "../std/exchange/cae-mesh";

import { bayesCalibrate, palcTraceBranch, ukfGetMean, ukfInitState, ukfNew, ukfPredictLinearOrFn, ukfUpdateLinear } from "../std/numeric/estimation";
import { cbfClfFilter, directCollocate, solveBoxQp } from "../std/control/qp-mpc";
import {
  feAdd,
  feConst,
  feMul,
  kbBitAnd,
  kbConst,
  kbContains,
  kbJoin,
  kbTop,
  taintIsSafe,
  taintJoin,
  TaintKind,
  taintSanitize,
  tsAddTransition,
  tsHasError,
  tsInState,
  tsNew,
  tsStep,
  tvpiAdd,
  tvpiClose,
  tvpiGetLower,
  tvpiGetUpper,
  tvpiNew,
} from "../std/verify/ai-ext";
import { pzEncloseBox, pzFromBox, pzLinearMap, pzMinkowskiSum, verifyQuadraticBarrier } from "../std/verify/reach-poly";
import { DaeHomotopyKind, daeHomotopySolve, relaxSwitch, smoothAbs, smoothMax, smoothMin, smoothStep } from "../std/dae/event-relax";

import { closedLoopSuggestFixes } from "../dsl/closed-loop";

function cstrLen(p: usize): i32 {
  let n: i32 = 0;
  while (load<u8>(p + (n as usize)) != (0u8)) n += 1;
  return n;
}

function fail(msg: ptr<u8>): i32 {
  host_eprint(msg as usize, cstrLen(msg as usize));
  return 1;
}

@unsafe
function bufContainsLit(bufPtr: usize, lit: ptr<u8>): bool {
  let dp: usize = stdBufDataPtr(bufPtr);
  let dl: i32 = stdBufLen(bufPtr);
  let lp: usize = lit as usize;
  let ll: i32 = cstrLen(lp);
  if (dp == 0 || ll <= 0 || dl < ll) return false;
  for (let i: i32 = 0; i <= dl - ll; i += 1) {
    let ok: bool = true;
    for (let j: i32 = 0; j < ll; j += 1) {
      if (load<u8>(dp + ((i + j) as usize)) != load<u8>(lp + (j as usize))) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

@unsafe
export function main(): i32 {
  arenaInit(64);

  // --- Phase 1: Core CAD (std/cad/*) ---
  let bvh: usize = bvhNew(16);
  bvhAddBox(bvh, 10, -1.0, -1.0, -1.0, 1.0, 1.0, 1.0);
  bvhAddBox(bvh, 20, 4.0, -1.0, -1.0, 6.0, 1.0, 1.0);
  bvhAddBox(bvh, 30, 10.0, 10.0, 10.0, 12.0, 12.0, 12.0);
  if (bvhBuild(bvh) < 0) return fail("FAIL: bvhBuild\n" as ptr<u8>);

  let qOut: ptr<i32> = alloc(16) as ptr<i32>;
  let qCnt: i32 = bvhQueryAabb(bvh, -2.0, -2.0, -2.0, 2.0, 2.0, 2.0, qOut, 4);
  if (qCnt != 1 || qOut[0] != 10) return fail("FAIL: bvhQueryAabb\n" as ptr<u8>);

  let tHit: ptr<f64> = alloc(8) as ptr<f64>;
  if (bvhRayHit(bvh, -5.0, 0.0, 0.0, 1.0, 0.0, 0.0, tHit) != 10) return fail("FAIL: bvhRayHit\n" as ptr<u8>);

  let pA: ptr<i32> = alloc(4) as ptr<i32>;
  let pB: ptr<i32> = alloc(4) as ptr<i32>;
  let intCnt: ptr<i32> = alloc(4) as ptr<i32>;
  let clr: f64 = bvhMinClearance(bvh, pA, pB, intCnt);
  if (intCnt[0] != 0 || clr < 2.9 || clr > 3.1) return fail("FAIL: bvhMinClearance\n" as ptr<u8>);

  let tape: usize = sdfTapeNew(16);
  let bx: i32 = sdfPushBox(tape, 1.0, 1.0, 1.0);
  let sp: i32 = sdfPushSphere(tape, 0.8);
  let spShift: i32 = sdfPushTransform(tape, SdfOp.Translate, sp, 0.6, 0.0, 0.0);
  let carved: i32 = sdfPushBool(tape, SdfOp.Subtract, bx, spShift, 0.0);
  if (sdfEval(tape, carved, 0.8, 0.0, 0.0) <= 0.0) return fail("FAIL: sdfEval CSG subtract\n" as ptr<u8>);
  let gx: ptr<f64> = alloc(8) as ptr<f64>;
  let gy: ptr<f64> = alloc(8) as ptr<f64>;
  let gz: ptr<f64> = alloc(8) as ptr<f64>;
  sdfGrad(tape, bx, 1.0, 0.0, 0.0, gx, gy, gz);
  if (gx[0] < 0.8) return fail("FAIL: sdfGrad\n" as ptr<u8>);

  let mesh: usize = sdfExtractMesh(tape, sp, -1.2, 1.2, 8);
  if (mesh == 0) return fail("FAIL: sdfExtractMesh\n" as ptr<u8>);
  let objOut: usize = stdBufNew(4096);
  let stlOut: usize = stdBufNew(4096);
  let stepOut: usize = stdBufNew(4096);
  if (meshExportObj(mesh, objOut as ptr<Buf>) != 0 || stdBufLen(objOut) <= 0 || !bufContainsLit(objOut, "v " as ptr<u8>)) return fail("FAIL: meshExportObj\n" as ptr<u8>);
  if (meshExportStlBinary(mesh, stlOut as ptr<Buf>) != 0 || stdBufLen(stlOut) < 84) return fail("FAIL: meshExportStlBinary\n" as ptr<u8>);
  if (stepExportMesh(mesh, "SphereSolid" as usize, 11, stepOut as ptr<Buf>) != 0 || stdBufLen(stepOut) <= 0) return fail("FAIL: stepExportMesh\n" as ptr<u8>);

  let boxStep: usize = stdBufNew(2048);
  stepExportBoxSolid("Block" as usize, 5, 2.0, 1.0, 1.0, 1.0, 0.0, 0.0, boxStep as ptr<Buf>);
  let nPts: ptr<i32> = alloc(4) as ptr<i32>;
  let nFac: ptr<i32> = alloc(4) as ptr<i32>;
  let nSol: ptr<i32> = alloc(4) as ptr<i32>;
  let sMinX: ptr<f64> = alloc(8) as ptr<f64>;
  let sMaxX: ptr<f64> = alloc(8) as ptr<f64>;
  if (stepParseSummary(stdBufDataPtr(boxStep), stdBufLen(boxStep), nPts, nFac, nSol, sMinX, sMaxX) != 0 || nSol[0] < 1) {
    return fail("FAIL: stepParseSummary\n" as ptr<u8>);
  }

  let gcs: usize = gcsNew(8, 8);
  let gp0: i32 = gcsAddPoint(gcs, 0.0, 0.0, 1);
  let gp1: i32 = gcsAddPoint(gcs, 2.5, 0.8, 0);
  gcsAddConstraint(gcs, GcsKind.Horizontal, gp0, gp1, 0, 0, 0.0);
  gcsAddConstraint(gcs, GcsKind.Distance, gp0, gp1, 0, 0, 5.0);
  let gRes: ptr<f64> = alloc(8) as ptr<f64>;
  if (gcsSolve(gcs, 64, 1.0e-6, gRes) != 1 || fabs(gcsGetX(gcs, gp1) - 5.0) > 1.0e-3 || fabs(gcsGetY(gcs, gp1)) > 1.0e-3) {
    return fail("FAIL: gcsSolve\n" as ptr<u8>);
  }

  let mtx: ptr<f64> = alloc(16) as ptr<f64>;
  let mty: ptr<f64> = alloc(16) as ptr<f64>;
  let mtz: ptr<f64> = alloc(16) as ptr<f64>;
  mtx[0] = 0.0; mty[0] = 0.0; mtz[0] = 0.0;
  mtx[1] = 0.2; mty[1] = 1.0; mtz[1] = 1.0;
  let mKind: ptr<i32> = alloc(4) as ptr<i32>; mKind[0] = MateKind.Distance as i32;
  let mA: ptr<i32> = alloc(4) as ptr<i32>; mA[0] = 0;
  let mB: ptr<i32> = alloc(4) as ptr<i32>; mB[0] = 1;
  let mOx: ptr<f64> = alloc(8) as ptr<f64>; mOx[0] = 3.0;
  let mOy: ptr<f64> = alloc(8) as ptr<f64>; mOy[0] = 0.0;
  let mOz: ptr<f64> = alloc(8) as ptr<f64>; mOz[0] = 0.0;
  let mRes: i32 = assemblyMatesSolve(2, mtx, mty, mtz, 1, mKind, mA, mB, mOx, mOy, mOz);
  let mDist2: f64 = mtx[1] * mtx[1] + mty[1] * mty[1] + mtz[1] * mtz[1];
  if (mRes != 1 || fabs(mDist2 - 9.0) > 1.0e-2) {
    return fail("FAIL: assemblyMatesSolve\n" as ptr<u8>);
  }

  // --- Phase 2: Core Diagram (std/diagram/*) ---
  let invHex: usize = stdBufNew(16);
  diagInvertHexColor("#224466" as usize, 7, invHex as ptr<Buf>);
  if (stdBufLen(invHex) != 7) return fail("FAIL: diagInvertHexColor\n" as ptr<u8>);

  let dsc: usize = diagNew(16, 16, 1);
  let dPkg: i32 = diagAddNode(dsc, -1, DiagNodeKind.Container as i32, 0.0, 0.0, "Avionics" as usize, 8, "pkg" as usize, 3, "#1f2937" as usize, 7);
  let dN0: i32 = diagAddNode(dsc, dPkg, DiagNodeKind.Block as i32, 140.0, 60.0, "Sensor" as usize, 6, "part" as usize, 4, "#3b82f6" as usize, 7);
  let dN1: i32 = diagAddNode(dsc, dPkg, DiagNodeKind.Block as i32, 140.0, 60.0, "Controller" as usize, 10, "part" as usize, 4, "#10b981" as usize, 7);
  diagAddEdge(dsc, dN0, dN1, DiagEdgeKind.Flow as i32, "telemetry" as usize, 9);
  if (diagLayoutSugiyama(dsc, 40.0, 50.0) <= 0) return fail("FAIL: diagLayoutSugiyama\n" as ptr<u8>);
  if (diagRouteOrthogonal(dsc, 12.0) != 1) return fail("FAIL: diagRouteOrthogonal\n" as ptr<u8>);
  let dSvg: usize = stdBufNew(2048);
  if (diagRenderSvg(dsc, dSvg as ptr<Buf>) != 3 || !bufContainsLit(dSvg, "<svg" as ptr<u8>) || !bufContainsLit(dSvg, "<polyline" as ptr<u8>)) {
    return fail("FAIL: diagRenderSvg\n" as ptr<u8>);
  }

  // --- Phase 3: Core Exchange (std/exchange/*) ---
  let zw: usize = zipWriterNew(4);
  let hello: ptr<u8> = "HelloExchange123" as ptr<u8>;
  let expCrc: i32 = zipCrc32(hello as usize, 16);
  zipWriterAddStored(zw, "hello.txt" as usize, 9, hello as usize, 16);
  let zOut: usize = stdBufNew(256);
  zipWriterFinish(zw, zOut as ptr<Buf>);
  let zr: usize = zipReaderOpen(stdBufDataPtr(zOut), stdBufLen(zOut));
  if (zr == 0 || zipReaderCount(zr) != 1) return fail("FAIL: zipReaderOpen\n" as ptr<u8>);
  let zExt: usize = stdBufNew(64);
  if (zipReaderExtract(zr, 0, zExt as ptr<Buf>) != 16 || zipCrc32(stdBufDataPtr(zExt), 16) != expCrc) {
    return fail("FAIL: zipReaderExtract CRC\n" as ptr<u8>);
  }

  let cNames: ptr<usize> = alloc(16) as ptr<usize>; cNames[0] = "FMU_A" as usize; cNames[1] = "FMU_B" as usize;
  let cLens: ptr<i32> = alloc(8) as ptr<i32>; cLens[0] = 5; cLens[1] = 5;
  let connS: ptr<usize> = alloc(8) as ptr<usize>; connS[0] = "FMU_A.y" as usize;
  let connSL: ptr<i32> = alloc(4) as ptr<i32>; connSL[0] = 7;
  let connD: ptr<usize> = alloc(8) as ptr<usize>; connD[0] = "FMU_B.u" as usize;
  let connDL: ptr<i32> = alloc(4) as ptr<i32>; connDL[0] = 7;
  let sspZip: usize = stdBufNew(2048);
  sspBuildArchive("Sys" as usize, 3, 2, cNames, cLens, 1, connS, connSL, connD, connDL, "gain" as usize, 4, 2.5, sspZip as ptr<Buf>);
  let nComp: ptr<i32> = alloc(4) as ptr<i32>;
  let nConn: ptr<i32> = alloc(4) as ptr<i32>;
  let nPrm: ptr<i32> = alloc(4) as ptr<i32>;
  if (sspInspectArchive(stdBufDataPtr(sspZip), stdBufLen(sspZip), nComp, nConn, nPrm) != 1 || nComp[0] != 2 || nConn[0] != 1) {
    return fail("FAIL: sspInspectArchive\n" as ptr<u8>);
  }

  let fm: usize = fmiMasterNew(4);
  let fs0: i32 = fmiMasterAddSlave(fm, 1.0, -0.5, 0.0, 1.0, 0.0);
  let fs1: i32 = fmiMasterAddSlave(fm, 0.0, -1.0, 1.0, 1.0, 0.0);
  fmiMasterConnect(fm, fs0, fs1, 1.0);
  fmiMasterSetStepEvent(fm, 0.8);
  let fCsv: usize = stdBufNew(1024);
  let fSteps: i32 = fmiMasterRun(fm, FmiStepMode.GaussSeidel, 1.0, 0.1, fCsv as ptr<Buf>);
  if (fSteps <= 0 || fmiMasterEventCount(fm) <= 0 || fmiMasterSlaveX(fm, fs1) <= 0.0 || !bufContainsLit(fCsv, "t,x0," as ptr<u8>)) {
    return fail("FAIL: fmiMasterRun\n" as ptr<u8>);
  }

  let gVx: ptr<f64> = alloc(32) as ptr<f64>; gVx[0] = 0.0; gVx[1] = 1.0; gVx[2] = 0.0; gVx[3] = 0.0;
  let gVy: ptr<f64> = alloc(32) as ptr<f64>; gVy[0] = 0.0; gVy[1] = 0.0; gVy[2] = 1.0; gVy[3] = 0.0;
  let gVz: ptr<f64> = alloc(32) as ptr<f64>; gVz[0] = 0.0; gVz[1] = 0.0; gVz[2] = 0.0; gVz[3] = 1.0;
  let gt0: ptr<i32> = alloc(4) as ptr<i32>; gt0[0] = 0;
  let gt1: ptr<i32> = alloc(4) as ptr<i32>; gt1[0] = 1;
  let gt2: ptr<i32> = alloc(4) as ptr<i32>; gt2[0] = 2;
  let gt3: ptr<i32> = alloc(4) as ptr<i32>; gt3[0] = 3;
  let mshB: usize = stdBufNew(512);
  gmshExportTetMesh(4, gVx, gVy, gVz, 1, gt0, gt1, gt2, gt3, mshB as ptr<Buf>);
  let mN: ptr<i32> = alloc(4) as ptr<i32>;
  let mE: ptr<i32> = alloc(4) as ptr<i32>;
  if (gmshParseSummary(stdBufDataPtr(mshB), stdBufLen(mshB), mN, mE) != 0 || mN[0] != 4 || mE[0] != 1) {
    return fail("FAIL: gmshParseSummary\n" as ptr<u8>);
  }
  let aasxB: usize = stdBufNew(512);
  let aasLen: i32 = aasxBuildPackage("asset-1" as usize, 7, "{}" as usize, 2, aasxB as ptr<Buf>);
  if (aasLen <= 0 || zipReaderOpen(stdBufDataPtr(aasxB), aasLen) == 0) return fail("FAIL: aasxBuildPackage\n" as ptr<u8>);

  // --- Phase 4: Estimation, QP-MPC, AI-Ext, Reach-Poly, DAE Event-Relax ---
  let ukf: usize = ukfNew(1, 1, 0.5, 2.0, 0.0);
  let ux0: ptr<f64> = alloc(8) as ptr<f64>; ux0[0] = 0.0;
  let uP0: ptr<f64> = alloc(8) as ptr<f64>; uP0[0] = 1.0;
  let uA: ptr<f64> = alloc(8) as ptr<f64>; uA[0] = 1.0;
  let uQ: ptr<f64> = alloc(8) as ptr<f64>; uQ[0] = 0.01;
  let uH: ptr<f64> = alloc(8) as ptr<f64>; uH[0] = 1.0;
  let uZ: ptr<f64> = alloc(8) as ptr<f64>; uZ[0] = 4.0;
  let uR: ptr<f64> = alloc(8) as ptr<f64>; uR[0] = 0.1;
  ukfInitState(ukf, ux0, uP0);
  ukfPredictLinearOrFn(ukf, uA, uQ, 0.1);
  if (ukfUpdateLinear(ukf, uH, uZ, uR) == 0) return fail("FAIL: ukfUpdateLinear\n" as ptr<u8>);
  let uMean: ptr<f64> = alloc(8) as ptr<f64>;
  ukfGetMean(ukf, uMean);
  if (uMean[0] < 3.0) return fail("FAIL: ukfGetMean\n" as ptr<u8>);

  let th0: ptr<f64> = alloc(8) as ptr<f64>; th0[0] = 0.5;
  let thLo: ptr<f64> = alloc(8) as ptr<f64>; thLo[0] = 0.0;
  let thHi: ptr<f64> = alloc(8) as ptr<f64>; thHi[0] = 5.0;
  let oT: ptr<f64> = alloc(24) as ptr<f64>; oT[0] = 1.0; oT[1] = 2.0; oT[2] = 3.0;
  let oY: ptr<f64> = alloc(24) as ptr<f64>; oY[0] = 2.0; oY[1] = 4.0; oY[2] = 6.0;
  let bTh: ptr<f64> = alloc(8) as ptr<f64>;
  let bCost: ptr<f64> = alloc(8) as ptr<f64>;
  bayesCalibrate(1, th0, thLo, thHi, oT, oY, 3, 200, bTh, bCost);
  if (fabs(bTh[0] - 2.0) > 0.3) return fail("FAIL: bayesCalibrate\n" as ptr<u8>);

  let pX: ptr<f64> = alloc(160) as ptr<f64>;
  let pL: ptr<f64> = alloc(160) as ptr<f64>;
  if (palcTraceBranch(1.0, 0.0, -1.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.2, 12, pX, pL) < 5) {
    return fail("FAIL: palcTraceBranch\n" as ptr<u8>);
  }

  let qH: ptr<f64> = alloc(32) as ptr<f64>; qH[0] = 2.0; qH[1] = 0.0; qH[2] = 0.0; qH[3] = 2.0;
  let qg: ptr<f64> = alloc(16) as ptr<f64>; qg[0] = -4.0; qg[1] = -6.0;
  let qlb: ptr<f64> = alloc(16) as ptr<f64>; qlb[0] = 0.0; qlb[1] = 0.0;
  let qub: ptr<f64> = alloc(16) as ptr<f64>; qub[0] = 1.5; qub[1] = 5.0;
  let qx: ptr<f64> = alloc(16) as ptr<f64>;
  if (solveBoxQp(2, qH, qg, qlb, qub, qx, 200, 1.0e-7) < 0 || fabs(qx[0] - 1.5) > 1.0e-3 || fabs(qx[1] - 3.0) > 1.0e-3) {
    return fail("FAIL: solveBoxQp\n" as ptr<u8>);
  }

  let cbfU: ptr<f64> = alloc(8) as ptr<f64>;
  if (cbfClfFilter(2.0, -0.5, 0.0, -1.0, 1.0, -5.0, 5.0, cbfU) == 0 || cbfU[0] > 0.51) {
    return fail("FAIL: cbfClfFilter\n" as ptr<u8>);
  }
  let dcX: ptr<f64> = alloc(88) as ptr<f64>;
  let dcU: ptr<f64> = alloc(80) as ptr<f64>;
  if (directCollocate(10, 0.1, 0.0, 2.0, -10.0, 10.0, 10.0, 0.1, dcX, dcU) < 0.0) {
    return fail("FAIL: directCollocate\n" as ptr<u8>);
  }

  let fe: FloatErrorInterval = feMul(feAdd(feConst(2.0), feConst(3.0)), feConst(4.0));
  if (fe.lo > 20.0 || fe.hi < 20.0 || fe.maxErr <= 0.0) return fail("FAIL: FloatErrorInterval\n" as ptr<u8>);
  let kb: KnownBits64 = kbJoin(kbConst(6u64), kbConst(2u64));
  if (!kbContains(kb, 6u64) || !kbContains(kb, 2u64)) return fail("FAIL: KnownBits64\n" as ptr<u8>);
  let tk: TaintKind = taintJoin(TaintKind.Clean, TaintKind.Tainted);
  if (taintIsSafe(tk) || !taintIsSafe(taintSanitize(tk))) return fail("FAIL: TaintKind\n" as ptr<u8>);
  let ts: usize = tsNew(3, 2, 0);
  tsAddTransition(ts, 0, 0, 1);
  tsAddTransition(ts, 1, 1, 2);
  tsStep(ts, 0);
  if (tsHasError(ts) || !tsInState(ts, 1)) return fail("FAIL: TypestateDomain\n" as ptr<u8>);
  let tv: usize = tvpiNew(2);
  tvpiAdd(tv, 0, 1.0, 1, 1.0, 10.0);
  tvpiAdd(tv, 0, 1.0, 1, -1.0, 2.0);
  if (!tvpiClose(tv) || tvpiGetUpper(tv, 0) > 6.01) return fail("FAIL: Tvpi2\n" as ptr<u8>);

  let pzLo: ptr<f64> = alloc(16) as ptr<f64>; pzLo[0] = -1.0; pzLo[1] = 1.0;
  let pzHi: ptr<f64> = alloc(16) as ptr<f64>; pzHi[0] = 1.0; pzHi[1] = 3.0;
  let pz: usize = pzFromBox(2, pzLo, pzHi);
  let pzSum: usize = pzMinkowskiSum(pz, pz);
  let outLo: ptr<f64> = alloc(16) as ptr<f64>;
  let outHi: ptr<f64> = alloc(16) as ptr<f64>;
  pzEncloseBox(pzSum, outLo, outHi);
  if (fabs(outHi[0] - 2.0) > 1.0e-6 || fabs(outLo[1] - 2.0) > 1.0e-6) return fail("FAIL: PolyZonotope\n" as ptr<u8>);

  let pMat: ptr<f64> = alloc(32) as ptr<f64>; pMat[0] = 1.0; pMat[1] = 0.0; pMat[2] = 0.0; pMat[3] = 1.0;
  let fMat: ptr<f64> = alloc(32) as ptr<f64>; fMat[0] = -2.0; fMat[1] = 0.0; fMat[2] = 0.0; fMat[3] = -3.0;
  if (verifyQuadraticBarrier(2, pMat, fMat, 1.0, 0.5) != 1) return fail("FAIL: verifyQuadraticBarrier\n" as ptr<u8>);

  if (smoothStep(10.0, 0.01) < 0.99 || smoothMin(1.0, 5.0, 0.01) > 1.05 || smoothMax(1.0, 5.0, 0.01) < 4.95) {
    return fail("FAIL: event-relax smooth primitives\n" as ptr<u8>);
  }
  let hx: ptr<f64> = alloc(16) as ptr<f64>; hx[0] = 0.1; hx[1] = 0.1;
  if (daeHomotopySolve(2, DaeHomotopyKind.SmoothDiode as i32, 0.2, hx, 4) < 0) return fail("FAIL: daeHomotopySolve\n" as ptr<u8>);

  // --- Phase 5: Closed-Loop Quickfix Engine (dsl/closed-loop.ms) ---
  let clSrc: ptr<u8> = "package demoPkg { part def badDef { part arr [5..2]; attribute x : Real; } }" as ptr<u8>;
  let clOut: usize = stdBufNew(512);
  let nFix: i32 = closedLoopSuggestFixes(clSrc as usize, cstrLen(clSrc as usize), 3004, 45, 51, "" as usize, 0, clOut as ptr<Buf>);
  if (nFix <= 0 || !bufContainsLit(clOut, "[2..5]" as ptr<u8>)) return fail("FAIL: closedLoopSuggestFixes 3004\n" as ptr<u8>);

  let okMsg: ptr<u8> = "OK core-packages (CAD + Diagram + Exchange + Estimation/QP/AI/Reach/Homotopy + ClosedLoop) passed\n" as ptr<u8>;
  host_print(okMsg as usize, cstrLen(okMsg as usize));
  return 0;
}
