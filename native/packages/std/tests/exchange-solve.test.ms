// SPDX-License-Identifier: AGPL-3.0-or-later
// Test suite for `@modelscript/std/exchange` and `@modelscript/std/solve`.
// Tests:
//   1. FMI 2.0 Co-Simulation Master (Jacobi, Gauss-Seidel, algebraic loop, zero-crossing rollback, CSV)
//   2. SSP archive build & XML/ZIP round-trip via `compress/zip` + `data/xml`
//   3. CAE Gmsh mesh export/import (raw & ZIP) + AASX digital twin package
//   4. Solver proof certificates (rigor enforcement, IntervalF64 claims, growth, JSON)
//   5. Solver dispatch (LP/simplex, box QP, Newton dense & 2x2, IntervalNewton, SAT, Octagon, BDF, RK45)

import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { abs, exp } from "@modelscript/std/core/math";
import { ZipReader, ZipWriter } from "@modelscript/std/compress/zip";
import { XmlNode, parseXml } from "@modelscript/std/data/xml";
import { BufferOutputStream } from "@modelscript/std/io/memory";
import { IntervalF64 } from "@modelscript/std/math/reach";
import { ByteBuffer } from "@modelscript/std/text/byte-buffer";
import { String } from "@modelscript/std/text/string";
import {
  FmiMaster,
  FmiStepMode,
  GmshSummary,
  SspSummary,
  aasxBuildPackage,
  fmiMasterAddSlave,
  fmiMasterConnect,
  fmiMasterEventCount,
  fmiMasterLastRelaxIters,
  fmiMasterNew,
  fmiMasterRun,
  fmiMasterSetMinStep,
  fmiMasterSetRelaxIters,
  fmiMasterSetStepEvent,
  fmiMasterSlaveX,
  fmiMasterSlaveY,
  fmiMasterStepCount,
  gmshExportTetMesh,
  gmshExportTetMeshZip,
  gmshInspectZip,
  gmshParseSummary,
  sspBuildArchive,
  sspInspectArchive,
  sspInspectSummary,
} from "../src/exchange/index";
import {
  BdfStepper,
  CertClaim,
  CertStatus,
  ClaimKind,
  OCT_INF,
  Octagon,
  ProblemKind,
  ProofCertificate,
  RigorLevel,
  SatSolver,
  SolveOutcome,
  SolveRequest,
  SolveReturnCode,
  SolverAlgo,
  bdfNew,
  defaultAlgoForProblem,
  isRigorFormal,
  octAddDiff,
  octAddLower,
  octAddUpper,
  octNew,
  octUpperBound,
  satAddClause,
  satNew,
  solveDispatch,
  solveOdeRk45Step,
} from "../src/solve/index";

function assert(cond: bool, msg: u8*): void {
  if (!cond) {
    panic(msg);
  }
}

function decayRhs(_t: f64, y: f64*, dy: f64*): void {
  unsafe {
    dy[0] = -2.0 * y[0];
  }
}

// ---------------------------------------------------------------------------
// 1. FMI 2.0 Co-Simulation Master
// ---------------------------------------------------------------------------

function testFmiMaster(): void {
  // Single decaying slave: dx/dt = -x, x(0) = 1.0, dt = 0.01, tEnd = 0.5
  let m: FmiMaster = fmiMasterNew(8);
  let s0: i32 = fmiMasterAddSlave(m, 1.0, -1.0, 0.0, 1.0, 0.0);
  assert(s0 == 0, "fmi: add slave 0" as u8*);

  let csv: ByteBuffer = new ByteBuffer(256);
  let stepsJ: i32 = fmiMasterRun(m, FmiStepMode.Jacobi, 0.5, 0.01, csv);
  assert(stepsJ == 50, "fmi: jacobi step count == 50" as u8*);
  assert(fmiMasterStepCount(m) == 50, "fmi: stepCount getter" as u8*);
  let xJ: f64 = fmiMasterSlaveX(m, 0);
  let expected: f64 = exp(-0.5);
  assert(abs(xJ - expected) < 0.01, "fmi: jacobi matches exp(-0.5)" as u8*);

  let csvText: String = csv.toView();
  let hdr: String = "t,x0,y0\n";
  assert(csvText.startsWith(hdr), "fmi: CSV header matches" as u8*);

  // Gauss-Seidel on same slave
  let stepsGS: i32 = fmiMasterRun(m, FmiStepMode.GaussSeidel, 0.5, 0.01, null);
  assert(stepsGS == 50, "fmi: gauss-seidel step count == 50" as u8*);
  let xGS: f64 = fmiMasterSlaveX(m, 0);
  assert(abs(xGS - xJ) < 1.0e-9, "fmi: GS and Jacobi agree for uncoupled slave" as u8*);

  // Coupled two-slave loop with direct feedthrough:
  //   y0 = x0 + 0.25 * u0, u0 = y1
  //   y1 = x1 + 0.5  * u1, u1 = y0
  // Exact fixed point for x0=1, x1=0: y0 = 1 / (1 - 0.125) = 8/7, y1 = 4/7
  let mLoop: FmiMaster = fmiMasterNew(4);
  let a: i32 = fmiMasterAddSlave(mLoop, 1.0, 0.0, 0.0, 1.0, 0.25);
  let b: i32 = fmiMasterAddSlave(mLoop, 0.0, 0.0, 0.0, 1.0, 0.5);
  fmiMasterSetRelaxIters(mLoop, 64);
  let c0: i32 = fmiMasterConnect(mLoop, a, b, 1.0);
  let c1: i32 = fmiMasterConnect(mLoop, b, a, 1.0);
  assert(c0 == 0 && c1 == 1, "fmi: connect indices" as u8*);
  let loopSteps: i32 = fmiMasterRun(mLoop, FmiStepMode.Jacobi, 0.1, 0.05, null);
  assert(loopSteps == 2, "fmi: loop steps == 2" as u8*);
  assert(fmiMasterLastRelaxIters(mLoop) > 1, "fmi: loop relaxed > 1 iter" as u8*);
  assert(abs(fmiMasterSlaveY(mLoop, a) - (8.0 / 7.0)) < 1.0e-6, "fmi: algebraic loop y0 == 8/7" as u8*);
  assert(abs(fmiMasterSlaveY(mLoop, b) - (4.0 / 7.0)) < 1.0e-6, "fmi: algebraic loop y1 == 4/7" as u8*);

  // Zero-crossing rollback detection: x starts at 1.0, dx/dt = -2*x, threshold = 0.5
  let mEv: FmiMaster = fmiMasterNew(2);
  let se: i32 = fmiMasterAddSlave(mEv, 1.0, -2.0, 0.0, 1.0, 0.0);
  assert(se == 0, "fmi: event slave added" as u8*);
  fmiMasterSetStepEvent(mEv, 0.5);
  fmiMasterSetMinStep(mEv, 1.0e-4);
  let evSteps: i32 = fmiMasterRun(mEv, FmiStepMode.Jacobi, 1.0, 0.1, null);
  assert(evSteps > 10, "fmi: rollback subdivided steps" as u8*);
  assert(fmiMasterEventCount(mEv) >= 1, "fmi: detected zero crossing event" as u8*);
}

// ---------------------------------------------------------------------------
// 2. SSP Archive & XML Round-Trip (compress/zip + data/xml)
// ---------------------------------------------------------------------------

function testSspRoundTrip(): void {
  let sysName: String = "SpringDamperSys";
  let cPlant: String = "Plant";
  let cCtrl: String = "Controller";
  let src0: String = "Plant.y";
  let dst0: String = "Controller.u";
  let paramName: String = "Plant.k";

  let comps: String* = 0 as String*;
  let srcs: String* = 0 as String*;
  let dsts: String* = 0 as String*;
  unsafe {
    comps = alloc(2usize * sizeof(String) as usize) as String*;
    srcs = alloc(sizeof(String) as usize) as String*;
    dsts = alloc(sizeof(String) as usize) as String*;
    comps[0] = cPlant;
    comps[1] = cCtrl;
    srcs[0] = src0;
    dsts[0] = dst0;
  }

  let zipBuf: ByteBuffer = new ByteBuffer(2048);
  let written: i32 = sspBuildArchive(sysName, comps, 2, srcs, dsts, 1, paramName, 2.5, zipBuf);
  assert(written > 100 && written == (zipBuf.len as i32), "ssp: archive written" as u8*);

  let sum: SspSummary = sspInspectSummary(zipBuf.data, zipBuf.len);
  assert(sum.valid, "ssp: summary valid" as u8*);
  assert(sum.components == 2, "ssp: 2 components" as u8*);
  assert(sum.connections == 1, "ssp: 1 connection" as u8*);
  assert(sum.params == 1, "ssp: 1 param" as u8*);
  assert(sum.entryCount == 2, "ssp: 2 zip entries" as u8*);

  let nComp: i32 = 0;
  let nConn: i32 = 0;
  let nParam: i32 = 0;
  let rc: i32 = 0;
  unsafe {
    let out3: i32* = alloc(12usize) as i32*;
    rc = sspInspectArchive(
      zipBuf.data,
      zipBuf.len,
      out3,
      ((out3 as usize) + 4usize) as i32*,
      ((out3 as usize) + 8usize) as i32*
    );
    nComp = out3[0];
    nConn = out3[1];
    nParam = out3[2];
  }
  assert(rc == 1 && nComp == 2 && nConn == 1 && nParam == 1, "ssp: inspect out pointers" as u8*);

  // Verify XML DOM round-trip directly via ZipReader + parseXml
  let zr: ZipReader = ZipReader.open(zipBuf.data, zipBuf.len) catch (e) {
    panic("ssp: ZipReader.open failed" as u8*);
  };
  let eSsd: String = "SystemStructure.ssd";
  let eSsv: String = "resources/parameters.ssv";
  let ssdRaw: ByteBuffer = zr.extract(eSsd) catch (e) {
    panic("ssp: extract ssd failed" as u8*);
  };
  let ssdDoc: XmlNode = parseXml(ssdRaw.toView()) catch (e) {
    panic("ssp: parseXml ssd failed" as u8*);
  };
  let aName: String = "name";
  let ssdName: String? = ssdDoc.getAttr(aName);
  assert(ssdName != null && ssdName.equals(sysName), "ssp: SSD root name matches" as u8*);

  let ssvRaw: ByteBuffer = zr.extract(eSsv) catch (e) {
    panic("ssp: extract ssv failed" as u8*);
  };
  let ssvDoc: XmlNode = parseXml(ssvRaw.toView()) catch (e) {
    panic("ssp: parseXml ssv failed" as u8*);
  };
  let tParams: String = "ssv:Parameters";
  let tParam: String = "ssv:Parameter";
  let pList: XmlNode? = ssvDoc.childElement(tParams);
  assert(pList != null, "ssp: ssv:Parameters present" as u8*);
  if (pList != null) {
    let pElem: XmlNode? = pList.childElement(tParam);
    assert(pElem != null, "ssp: ssv:Parameter present" as u8*);
    if (pElem != null) {
      let pNameAttr: String? = pElem.getAttr(aName);
      assert(pNameAttr != null && pNameAttr.equals(paramName), "ssp: parameter name matches" as u8*);
    }
  }

  // Non-SSP archive must fail inspection
  let badZw: ZipWriter = new ZipWriter();
  let dummyName: String = "readme.txt";
  let dummyBody: String = "hello";
  badZw.addStored(dummyName, dummyBody.data, dummyBody.len);
  let badBuf: ByteBuffer = badZw.finish();
  let badSum: SspSummary = sspInspectSummary(badBuf.data, badBuf.len);
  assert(!badSum.valid, "ssp: rejects non-SSP zip" as u8*);
}

// ---------------------------------------------------------------------------
// 3. CAE Mesh (Gmsh .msh v2.2 ASCII + ZIP) & AASX Package
// ---------------------------------------------------------------------------

function testCaeMeshAndAasx(): void {
  let vx: f64* = 0 as f64*;
  let vy: f64* = 0 as f64*;
  let vz: f64* = 0 as f64*;
  let t0: i32* = 0 as i32*;
  let t1: i32* = 0 as i32*;
  let t2: i32* = 0 as i32*;
  let t3: i32* = 0 as i32*;
  unsafe {
    vx = alloc(32usize) as f64*;
    vy = alloc(32usize) as f64*;
    vz = alloc(32usize) as f64*;
    t0 = alloc(4usize) as i32*;
    t1 = alloc(4usize) as i32*;
    t2 = alloc(4usize) as i32*;
    t3 = alloc(4usize) as i32*;
    vx[0] = 0.0; vy[0] = 0.0; vz[0] = 0.0;
    vx[1] = 1.0; vy[1] = 0.0; vz[1] = 0.0;
    vx[2] = 0.0; vy[2] = 1.0; vz[2] = 0.0;
    vx[3] = 0.0; vy[3] = 0.0; vz[3] = 1.0;
    t0[0] = 0; t1[0] = 1; t2[0] = 2; t3[0] = 3;
  }

  let mshBuf: ByteBuffer = new ByteBuffer(512);
  let mshLen: i32 = gmshExportTetMesh(4, vx, vy, vz, 1, t0, t1, t2, t3, mshBuf);
  assert(mshLen > 0, "gmsh: exported tet mesh" as u8*);

  let nNodes: i32 = 0;
  let nElems: i32 = 0;
  let parseRc: i32 = 0;
  unsafe {
    let out2: i32* = alloc(8usize) as i32*;
    parseRc = gmshParseSummary(mshBuf.data, mshBuf.len, out2, ((out2 as usize) + 4usize) as i32*);
    nNodes = out2[0];
    nElems = out2[1];
  }
  assert(parseRc == 0 && nNodes == 4 && nElems == 1, "gmsh: parsed 4 nodes, 1 tet" as u8*);

  // ZIP export/import round-trip
  let meshEntry: String = "unit_tet.msh";
  let meshZip: ByteBuffer = new ByteBuffer(1024);
  let zipLen: i32 = gmshExportTetMeshZip(meshEntry, 4, vx, vy, vz, 1, t0, t1, t2, t3, meshZip);
  assert(zipLen > 0, "gmsh: exported zip" as u8*);

  let zSum: GmshSummary = gmshInspectZip(meshZip.data, meshZip.len);
  assert(zSum.valid && zSum.nodes == 4 && zSum.elems == 1, "gmsh: zip round-trip matches" as u8*);

  // AASX package round-trip via ZipReader + parseXml
  let assetId: String = "urn:modelscript:motor-01";
  let emptyJson: String = String.new(0, 0);
  let aasxZip: ByteBuffer = new ByteBuffer(1024);
  let aasxLen: i32 = aasxBuildPackage(assetId, emptyJson, aasxZip);
  assert(aasxLen > 0, "aasx: package built" as u8*);

  let azr: ZipReader = ZipReader.open(aasxZip.data, aasxZip.len) catch (e) {
    panic("aasx: ZipReader.open failed" as u8*);
  };
  let eCt: String = "[Content_Types].xml";
  let eRels: String = "_rels/.rels";
  let eSpec: String = "aasx/aas-spec.json";
  let ctRaw: ByteBuffer = azr.extract(eCt) catch (e) {
    panic("aasx: missing [Content_Types].xml" as u8*);
  };
  let ctDoc: XmlNode = parseXml(ctRaw.toView()) catch (e) {
    panic("aasx: parse [Content_Types].xml failed" as u8*);
  };
  let tTypes: String = "Types";
  assert(ctDoc.tag.equals(tTypes), "aasx: Types root" as u8*);

  let relsRaw: ByteBuffer = azr.extract(eRels) catch (e) {
    panic("aasx: missing _rels/.rels" as u8*);
  };
  let relsDoc: XmlNode = parseXml(relsRaw.toView()) catch (e) {
    panic("aasx: parse _rels/.rels failed" as u8*);
  };
  let tRels: String = "Relationships";
  assert(relsDoc.tag.equals(tRels), "aasx: Relationships root" as u8*);

  let specRaw: ByteBuffer = azr.extract(eSpec) catch (e) {
    panic("aasx: missing aasx/aas-spec.json" as u8*);
  };
  assert(specRaw.toView().contains(assetId), "aasx: spec JSON contains assetId" as u8*);
}

// ---------------------------------------------------------------------------
// 4. Solver Proof Certificates
// ---------------------------------------------------------------------------

function testProofCertificates(): void {
  assert(isRigorFormal(RigorLevel.ExactRational), "cert: exact-rational is formal" as u8*);
  assert(isRigorFormal(RigorLevel.OutwardF64), "cert: outward-f64 is formal" as u8*);
  assert(!isRigorFormal(RigorLevel.FloatingPoint), "cert: floating-point not formal" as u8*);
  assert(!isRigorFormal(RigorLevel.Heuristic), "cert: heuristic not formal" as u8*);

  // Formal passing certificate
  let cert: ProofCertificate = ProofCertificate.create(RigorLevel.OutwardF64, 4);
  let id0: i32 = cert.addEnclosureClaim(1.0, 2.0, 1.5);
  let id1: i32 = cert.addIntervalClaim(IntervalF64.bounds(-1.0, 1.0), 0.25);
  let id2: i32 = cert.addResidualClaim(1.0e-10, 1.0e-8);
  assert(id0 == 0 && id1 == 1 && id2 == 2, "cert: sequential ids" as u8*);
  assert(cert.claimCount() == 3, "cert: count == 3" as u8*);
  assert(cert.verifyAll() == CertStatus.Proven, "cert: formal all pass => Proven" as u8*);
  assert(cert.isSafe(), "cert: formal all pass => isSafe" as u8*);

  let c0: CertClaim = cert.getClaim(0);
  assert(c0.kind == ClaimKind.Enclosure && c0.passed, "cert: claim 0 enclosure passed" as u8*);

  // Non-formal passing certificate must be Unknown and NOT safe
  let fpCert: ProofCertificate = ProofCertificate.create(RigorLevel.FloatingPoint, 8);
  fpCert.addEnclosureClaim(0.0, 10.0, 5.0);
  assert(fpCert.verifyAll() == CertStatus.Unknown, "cert: floating-point => Unknown" as u8*);
  assert(!fpCert.isSafe(), "cert: floating-point not safe" as u8*);

  // Violated certificate
  let badCert: ProofCertificate = ProofCertificate.create(RigorLevel.ExactRational, 8);
  badCert.addResidualClaim(0.5, 1.0e-3);
  assert(badCert.verifyAll() == CertStatus.Violated, "cert: violated residual" as u8*);
  assert(!badCert.isSafe(), "cert: violated not safe" as u8*);

  // Capacity growth past initial cap (16)
  let growCert: ProofCertificate = ProofCertificate.create(RigorLevel.ExactRational, 8);
  for (let i: i32 = 0; i < 24; i += 1) {
    growCert.addEnclosureClaim(0.0, 100.0, i as f64);
  }
  assert(growCert.claimCount() == 24, "cert: grew past initial cap" as u8*);
  assert(growCert.verifyAll() == CertStatus.Proven, "cert: all 24 claims proven" as u8*);

  // JSON emission via formatJson and formatJsonStream
  let jBuf: ByteBuffer = new ByteBuffer(256);
  let jLen: i32 = cert.formatJson(jBuf);
  assert(jLen > 20, "cert: formatJson non-empty" as u8*);
  let jView: String = jBuf.toView();
  let kProven: String = "\"status\":\"proven\"";
  let kSafeTrue: String = "\"isCertifiedSafe\":true";
  assert(jView.contains(kProven), "cert: JSON has proven status" as u8*);
  assert(jView.contains(kSafeTrue), "cert: JSON has isCertifiedSafe:true" as u8*);

  let streamBuf: ByteBuffer = new ByteBuffer(256);
  let mw: BufferOutputStream = new BufferOutputStream(streamBuf);
  let sLen: i32 = cert.formatJsonStream(mw) catch (e) {
    panic("cert: formatJsonStream failed" as u8*);
  };
  assert(sLen == jLen && (streamBuf.len as i32) == jLen, "cert: stream len == buf len" as u8*);
}

// ---------------------------------------------------------------------------
// 5. Solver Dispatch & Verify Helpers
// ---------------------------------------------------------------------------

function testSolverDispatch(): void {
  assert(defaultAlgoForProblem(ProblemKind.LP) == SolverAlgo.Simplex, "disp: LP -> Simplex" as u8*);
  assert(defaultAlgoForProblem(ProblemKind.SAT) == SolverAlgo.DPLL, "disp: SAT -> DPLL" as u8*);
  assert(defaultAlgoForProblem(ProblemKind.Octagon) == SolverAlgo.OctagonClosure, "disp: Oct -> Closure" as u8*);
  assert(defaultAlgoForProblem(ProblemKind.ODE) == SolverAlgo.RK45, "disp: ODE -> RK45" as u8*);
  assert(defaultAlgoForProblem(ProblemKind.DAE) == SolverAlgo.BDF, "disp: DAE -> BDF" as u8*);

  // LP: maximize 3x + 2y s.t. x+y <= 4, x <= 2, y <= 3, x,y >= 0 => opt 11 at (2, 2)
  unsafe {
    let aMat: f64* = alloc(48usize) as f64*;
    let bVec: f64* = alloc(24usize) as f64*;
    let cVec: f64* = alloc(16usize) as f64*;
    let xOut: f64* = alloc(16usize) as f64*;
    let optOut: f64* = alloc(8usize) as f64*;
    aMat[0] = 1.0; aMat[1] = 1.0;
    aMat[2] = 1.0; aMat[3] = 0.0;
    aMat[4] = 0.0; aMat[5] = 1.0;
    bVec[0] = 4.0; bVec[1] = 2.0; bVec[2] = 3.0;
    cVec[0] = 3.0; cVec[1] = 2.0;
    let lpReq: SolveRequest = SolveRequest.lpDense(3, 2, aMat, bVec, cVec, xOut, optOut);
    let lpOut: SolveOutcome = solveDispatch(lpReq);
    assert(lpOut.retcode == SolveReturnCode.Success && lpOut.converged, "disp: LP optimal" as u8*);
    assert(abs(optOut[0] - 10.0) < 1.0e-7, "disp: LP opt == 10" as u8*);
    assert(abs(xOut[0] - 2.0) < 1.0e-7 && abs(xOut[1] - 2.0) < 1.0e-7, "disp: LP x == (2,2)" as u8*);
  }

  // Box QP: min 0.5 * (2*x^2 + 2*y^2) - 4*x - 2*y s.t. 0<=x<=1, 0<=y<=2 => (1, 1)
  unsafe {
    let hMat: f64* = alloc(32usize) as f64*;
    let cVec: f64* = alloc(16usize) as f64*;
    let lb: f64* = alloc(16usize) as f64*;
    let ub: f64* = alloc(16usize) as f64*;
    let xVec: f64* = alloc(16usize) as f64*;
    hMat[0] = 2.0; hMat[1] = 0.0;
    hMat[2] = 0.0; hMat[3] = 2.0;
    cVec[0] = -4.0; cVec[1] = -2.0;
    lb[0] = 0.0; lb[1] = 0.0;
    ub[0] = 1.0; ub[1] = 2.0;
    xVec[0] = 0.0; xVec[1] = 0.0;
    let qpReq: SolveRequest = SolveRequest.qp(2, hMat, cVec, lb, ub, xVec, 200, 1.0e-8);
    let qpOut: SolveOutcome = solveDispatch(qpReq);
    assert(qpOut.retcode == SolveReturnCode.Success && qpOut.converged, "disp: QP converged" as u8*);
    assert(abs(xVec[0] - 1.0) < 1.0e-5 && abs(xVec[1] - 1.0) < 1.0e-5, "disp: QP x == (1,1)" as u8*);
  }

  // Newton dense step: solve 2x + 3y = 8, x - y = -1 => (1, 2) from x0 = (0, 0)
  unsafe {
    let xVec: f64* = alloc(16usize) as f64*;
    let fVec: f64* = alloc(16usize) as f64*;
    let jMat: f64* = alloc(32usize) as f64*;
    xVec[0] = 0.0; xVec[1] = 0.0;
    fVec[0] = -8.0; fVec[1] = 1.0;
    jMat[0] = 2.0; jMat[1] = 3.0;
    jMat[2] = 1.0; jMat[3] = -1.0;
    let nReq: SolveRequest = SolveRequest.newtonDense(2, xVec, fVec, jMat, 10.0);
    let nCert: ProofCertificate = ProofCertificate.create(RigorLevel.OutwardF64, 4);
    nReq.cert = nCert;
    let nOut: SolveOutcome = solveDispatch(nReq);
    assert(nOut.retcode == SolveReturnCode.Success, "disp: newton dense ok" as u8*);
    assert(abs(xVec[0] - 1.0) < 1.0e-10 && abs(xVec[1] - 2.0) < 1.0e-10, "disp: newton dense (1,2)" as u8*);
    assert(nOut.certStatus == CertStatus.Proven, "disp: newton cert proven" as u8*);
  }

  // Newton 2x2 nonlinear: x + y = 5, x^2 + y^2 = 13 => (3, 2) or (2, 3)
  unsafe {
    let x0: f64* = alloc(16usize) as f64*;
    let xy: f64* = alloc(16usize) as f64*;
    x0[0] = 1.0; x0[1] = 4.0;
    let r2: SolveRequest = SolveRequest.empty(ProblemKind.RootFinding, SolverAlgo.Newton);
    r2.n = 2;
    r2.xVec = x0;
    r2.outX = xy;
    r2.param0 = 5.0;
    r2.param1 = 13.0;
    r2.tol = 1.0e-10;
    let o2: SolveOutcome = solveDispatch(r2);
    assert(o2.retcode == SolveReturnCode.Success && o2.converged, "disp: newton 2x2 ok" as u8*);
    assert(abs((xy[0] + xy[1]) - 5.0) < 1.0e-9, "disp: newton 2x2 sum == 5" as u8*);
    assert(abs((xy[0] * xy[0] + xy[1] * xy[1]) - 13.0) < 1.0e-9, "disp: newton 2x2 sqsum == 13" as u8*);
  }

  // Interval Newton: f(x) = x^2 - 2 on [1.0, 2.0], mid = 1.5, f(1.5) = 0.25, f'([1,2]) = [2, 4]
  let ivCert: ProofCertificate = ProofCertificate.create(RigorLevel.OutwardF64, 4);
  let ivReq: SolveRequest = SolveRequest.intervalNewton(IntervalF64.bounds(1.0, 2.0), 0.25, 2.0, 4.0, 0.5);
  ivReq.cert = ivCert;
  let ivOut: SolveOutcome = solveDispatch(ivReq);
  assert(ivOut.retcode == SolveReturnCode.Success && ivOut.consistent, "disp: interval newton ok" as u8*);
  assert(ivOut.box.contains(1.41421356), "disp: interval newton encloses sqrt(2)" as u8*);
  assert(ivOut.certStatus == CertStatus.Proven, "disp: interval newton cert proven" as u8*);

  // DPLL SAT: (x1 OR x2) AND (-x1 OR x2) AND (-x2 OR x3) => x2=1, x3=1
  unsafe {
    let sat: SatSolver = satNew(3);
    let cl: i32* = alloc(8usize) as i32*;
    cl[0] = 1; cl[1] = 2; satAddClause(sat, cl, 2);
    cl[0] = -1; cl[1] = 2; satAddClause(sat, cl, 2);
    cl[0] = -2; cl[1] = 3; satAddClause(sat, cl, 2);
    let model: i32* = alloc(12usize) as i32*;
    let sReq: SolveRequest = SolveRequest.sat(sat, 3, model);
    let sOut: SolveOutcome = solveDispatch(sReq);
    assert(sOut.retcode == SolveReturnCode.Success && sOut.satisfiable, "disp: SAT satisfiable" as u8*);
    assert(model[1] == 1 && model[2] == 1, "disp: SAT model x2=1, x3=1" as u8*);

    // UNSAT: (x1) AND (-x1)
    let unsat: SatSolver = satNew(1);
    cl[0] = 1; satAddClause(unsat, cl, 1);
    cl[0] = -1; satAddClause(unsat, cl, 1);
    let uOut: SolveOutcome = solveDispatch(SolveRequest.sat(unsat, 1, 0 as i32*));
    assert(uOut.retcode == SolveReturnCode.Infeasible && !uOut.satisfiable, "disp: SAT unsat" as u8*);
  }

  // Octagon closure: x1 <= 5, x0 - x1 <= 3 => tight x0 <= 8
  let oct: Octagon = octNew(2);
  octAddUpper(oct, 1, 5);
  octAddDiff(oct, 0, 1, 3);
  let octOut: SolveOutcome = solveDispatch(SolveRequest.octagon(oct));
  assert(octOut.retcode == SolveReturnCode.Success && octOut.consistent, "disp: octagon consistent" as u8*);
  assert(octUpperBound(oct, 0) == 8 && octUpperBound(oct, 0) < OCT_INF, "disp: octagon tight x0 <= 8" as u8*);

  // Inconsistent octagon: x0 >= 10, x0 <= 5
  let badOct: Octagon = octNew(1);
  octAddLower(badOct, 0, 10);
  octAddUpper(badOct, 0, 5);
  let badOctOut: SolveOutcome = solveDispatch(SolveRequest.octagon(badOct));
  assert(badOctOut.retcode == SolveReturnCode.Infeasible && !badOctOut.consistent, "disp: octagon infeasible" as u8*);

  // DAE / BDF step: dy/dt = -2*y, y(0) = 1.0, dt = 0.1
  // BDF1: (1 - 0.1*(-2)) * dy = 0.1*(-2) => 1.2 * dy = -0.2 => y1 = 1 - 1/6 = 5/6
  unsafe {
    let y0: f64* = alloc(8usize) as f64*;
    let f0: f64* = alloc(8usize) as f64*;
    let jM: f64* = alloc(8usize) as f64*;
    let yOut: f64* = alloc(8usize) as f64*;
    y0[0] = 1.0;
    f0[0] = -2.0;
    jM[0] = -2.0;
    let bdf: BdfStepper = bdfNew(1, y0);
    let bOut: SolveOutcome = solveDispatch(SolveRequest.daeBdf(bdf, 0.1, 3, f0, jM, yOut));
    assert(bOut.retcode == SolveReturnCode.Success && bOut.converged, "disp: BDF step ok" as u8*);
    assert(abs(yOut[0] - (5.0 / 6.0)) < 1.0e-12, "disp: BDF1 y1 == 5/6" as u8*);
  }

  // ODE RK45 step via std/math/ode: dy/dt = -2*y, y(0) = 1.0, dt = 0.05
  unsafe {
    let y: f64* = alloc(8usize) as f64*;
    let yNext: f64* = alloc(8usize) as f64*;
    y[0] = 1.0;
    let rkCert: ProofCertificate = ProofCertificate.create(RigorLevel.OutwardF64, 4);
    let rkOut: SolveOutcome = solveOdeRk45Step(decayRhs, 0.0, 0.05, y, yNext, 1, 1.0e-6, 1.0e-9, rkCert);
    assert(rkOut.retcode == SolveReturnCode.Success && rkOut.converged, "disp: RK45 step accepted" as u8*);
    assert(abs(yNext[0] - exp(-0.1)) < 1.0e-7, "disp: RK45 matches exp(-0.1)" as u8*);
    assert(rkOut.certStatus == CertStatus.Proven, "disp: RK45 cert proven" as u8*);
  }
}

export function main(): i32 {
  arenaInit(256);
  testFmiMaster();
  testSspRoundTrip();
  testCaeMeshAndAasx();
  testProofCertificates();
  testSolverDispatch();
  return 0;
}
