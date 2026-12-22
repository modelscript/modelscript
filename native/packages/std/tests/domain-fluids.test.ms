// SPDX-License-Identifier: AGPL-3.0-or-later
// End-to-end tests for `@modelscript/std/domain/fluids/index`.
import { alloc, arenaInit } from "@modelscript/std/mem/arena";
import { abs, isFinite, sqrt } from "@modelscript/std/core/math";
import { String } from "@modelscript/std/text/string";
import {
  BioChemReactor,
  CableAmpacityResult,
  CableAmpacitySolver,
  CableFormation,
  CfdCaseConfig,
  ComplianceMhe,
  ComplianceMheResult,
  ConductorMaterial,
  EmFdTdSolver,
  FluidsDriftDetector,
  FluidsDriftSeverity,
  FluidsFluxKind,
  FluidsParsedF64,
  FluidsParsedI32,
  FluidsTetMeshSoA,
  FracComplianceModel,
  HeadLossFormula,
  InpParsedMesh,
  InstallMedium,
  InsulationMaterial,
  LbmTurbulenceKind,
  LbmVoxelizer,
  NilssAdjointSolver,
  NilssResult,
  PatchMode,
  PerfFrictionResult,
  PerforationErosionModel,
  PhysioPBPK,
  PipeNodeKind,
  RanCoverageSolver,
  RanCoverageStats,
  RayAabbHit,
  ReactorKind,
  ScreenoutAlarmLevel,
  ScreenoutDetector,
  ScreenoutDiagnostic,
  SheathBonding,
  SlurryHydraulics,
  StepFaceTessellator,
  StepSummaryInfo,
  SurfacePatchResult,
  TiltOptimResult,
  UnstructuredBcKind,
  UnstructuredFvmSolver,
  WallForces3D,
  WaterNetworkResult,
  WaterNetworkSolver,
  WellboreHydraulicsState,
  abaqusInpParse,
  bioChemEvalRatesKernel,
  bioChemIntegrateRk4Kernel,
  bioChemReactorNew,
  bioChemSetFeed,
  bioChemSetHill,
  bioChemSetMassAction,
  bioChemSetMichaelisMenten,
  bioChemSetReversibleMassAction,
  bioChemSetStoich,
  bioChemStoichRankKernel,
  bpmToM3PerSec,
  cableAmpacityDefault,
  cableAmpacitySolve,
  calculateNetPressure,
  calculatePerforationFriction,
  calculateSlurryDensity,
  cfdParseCfg,
  complianceMheNew,
  complianceMheEstimate,
  compute3GppAntennaLoss,
  computeFsplDb,
  computeKnifeEdgeLossDb,
  emFdtd1DNew,
  emFdtd2DNew,
  emFdtdEnergyKernel,
  emFdtdGetEz,
  emFdtdSetConductivity,
  emFdtdSetEpsR,
  emFdtdStep1DKernel,
  emFdtdStep2DKernel,
  fluidsCusumUpdate,
  fluidsDriftDetectorNew,
  fluidsDriftReset,
  fluidsEulerHllcFlux3D,
  fluidsEulerRusanovFlux3D,
  fluidsPageHinkleyUpdate,
  fluidsParseF64Bytes,
  fluidsParseI32Bytes,
  fluidsSpanContainsUpper,
  fluidsSpanEqUpper,
  fluidsTetMeshNew,
  fracComplianceNew,
  fracComplianceStepKernel,
  fvmComputeCflKernel,
  fvmComputeMaxResidualKernel,
  fvmComputeWallForces,
  fvmFillUniform,
  fvmSetBoundaryKindByPlane,
  fvmSetFarfield,
  fvmStepSspRk3,
  intersectRayAabb,
  lbmAddBox,
  lbmAddCylinder,
  lbmAddTriangleLattice,
  lbmComputeWallDistances,
  lbmVoxelizerNew,
  lbmVoxelizeKernel,
  modifiedGramSchmidtQRKernel,
  nilssAdjointNew,
  nilssFinalize,
  nilssInitBasis,
  nilssRecordStepKernel,
  pascalsToPsi,
  perfInitCluster,
  perfSolveFlowSplit,
  perfStepErosionKernel,
  perforationErosionNew,
  physioPbpkAdministerIv,
  physioPbpkAdministerOral,
  physioPbpkIntegrateRk4Kernel,
  physioPbpkNew,
  physioPbpkSetOrgan,
  physioPbpkTotalBodyMassMg,
  pointToTriangleDistSqKernel,
  ppaToKgPerM3,
  psiToPascals,
  ranCoverageSolverNew,
  ranOptimizeAntennaTilt,
  ranSetObstacle,
  ranSolveMultiSectorSinr,
  ranSolveSectorKernel,
  screenoutDetectorNew,
  screenoutEvaluate,
  slurryHydraulicsNew,
  slurrySetStation,
  slurrySolveWellbore,
  solveBlockTridiagonalKernel,
  stepAddPoint,
  stepBridgeChainsKernel,
  stepFaceTessellatorNew,
  stepFindPointIndex,
  stepParsePointsKernel,
  stepTessellatePlanarLoop,
  stepTessellatorSummarize,
  surfacePatchClassify,
  theoreticalPknCompliance,
  unstructuredFvmNew,
  waterHeadSensitivityKernel,
  waterNetworkSolverNew,
  waterSetNode,
  waterSetPipe,
  waterSolveGgaKernel,
} from "@modelscript/std/domain/fluids/index";

export function test_core_parse_and_drift(): i32 {
  arenaInit(32);

  let s1: u8* = "  -42  " as u8*;
  let pi: FluidsParsedI32 = fluidsParseI32Bytes(s1, 0, 7);
  if (!pi.ok || pi.val != -42) return 1;

  let s2: u8* = "  3.25e-2 " as u8*;
  let pf: FluidsParsedF64 = fluidsParseF64Bytes(s2, 0, 10);
  if (!pf.ok || abs(pf.val - 0.0325) > 1.0e-12) return 2;

  let kw: u8* = "node" as u8*;
  let txt: u8* = "  NODE  " as u8*;
  if (!fluidsSpanEqUpper(txt, 0, 8, kw, 4)) return 3;
  let hay: u8* = "hello CARTESIAN_POINT world" as u8*;
  if (!fluidsSpanContainsUpper(hay, 0, 27, "cartesian_point" as u8*, 15)) return 4;

  // Drift detector (local CUSUM + Page-Hinkley)
  let dd: FluidsDriftDetector = fluidsDriftDetectorNew(1, 1.0, 4.0);
  unsafe {
    let r: f64* = alloc(8usize) as f64*;
    let trig: i32* = alloc(4usize) as i32*;
    r[0] = 0.1;
    let sev0: FluidsDriftSeverity = fluidsCusumUpdate(dd, r, trig);
    if ((sev0 as i32) != (FluidsDriftSeverity.None as i32)) return 5;
    r[0] = 6.0;
    let hit: bool = false;
    for (let k: i32 = 0; k < 4; k += 1) {
      let sev: FluidsDriftSeverity = fluidsCusumUpdate(dd, r, trig);
      if ((sev as i32) != (FluidsDriftSeverity.None as i32)) hit = true;
    }
    if (!hit || trig[0] != 0) return 6;
  }
  fluidsDriftReset(dd);
  let phHit: bool = false;
  for (let k: i32 = 0; k < 20; k += 1) {
    let v: f64 = 0.0 if k < 5 else 10.0;
    if (fluidsPageHinkleyUpdate(dd, 0, v, 0.2, 5.0)) phHit = true;
  }
  if (!phHit) return 7;
  return 0;
}

export function test_frac_hydraulics_and_mhe(): i32 {
  arenaInit(32);

  let kgm3: f64 = ppaToKgPerM3(2.0);
  if (abs(kgm3 - 239.652854) > 1.0e-5) return 1;
  if (abs(pascalsToPsi(psiToPascals(5000.0)) - 5000.0) > 1.0e-6) return 2;
  if (bpmToM3PerSec(100.0) <= 0.2) return 3;

  let rhoSlurry: f64 = calculateSlurryDensity(kgm3, 1000.0, 2650.0);
  if (rhoSlurry <= 1050.0 || rhoSlurry >= 1200.0) return 4;

  let wb: SlurryHydraulics = slurryHydraulicsNew(3, 3000.0, 2500.0);
  slurrySetStation(wb, 0, 1000.0, 1000.0, 0.12, 4.5e-5);
  slurrySetStation(wb, 1, 2000.0, 2000.0, 0.12, 4.5e-5);
  slurrySetStation(wb, 2, 3000.0, 2500.0, 0.12, 4.5e-5);
  let ws: WellboreHydraulicsState = slurrySolveWellbore(wb, 4.0e7, 0.15, kgm3, 3000.0);
  if (ws.hydrostaticPa <= 2.0e7 || ws.frictionLossPa <= 0.0 || !isFinite(ws.bhtpPa)) return 5;

  let pf: PerfFrictionResult = calculatePerforationFriction(0.05, 6, 0.01, 0.65, 1100.0);
  if (pf.velocityMps <= 10.0 || pf.pressureDropPa <= 1.0e5) return 6;

  let perf: PerforationErosionModel = perforationErosionNew(4);
  perfInitCluster(perf, 0, 6, 2900.0, 0.01, 0.62);
  let pFrac: f64 = perfSolveFlowSplit(perf, 0.16, 1100.0, 6.0e7);
  if (pFrac >= 6.0e7 || perf.clusterEfficiencyPct <= 0.0) return 7;
  let d0: f64 = 0.0;
  unsafe { d0 = perf.currDiam[0]; }
  perfStepErosionKernel(perf, 200.0, 1100.0, 30.0);
  unsafe {
    if (perf.currDiam[0] <= d0 || perf.totalProppantPumpedKg <= 0.0) return 8;
  }

  let comp: FracComplianceModel = fracComplianceNew(4.0e7, 4.5e7, 0.12, 35.0);
  if (theoreticalPknCompliance(20.0, 35.0, 3.0e10, 0.25) <= 0.0) return 9;
  fracComplianceStepKernel(comp, 4.7e7, 0.15, 2.0e6, 5.0);
  if (comp.fractureVolumeM3 <= 0.1 || comp.leakoffRateM3PerSec <= 0.0) return 10;
  if (calculateNetPressure(5.0e7, 4.0e7, 2.0e6, 1.0e6) <= 6.9e6) return 11;

  let sd: ScreenoutDetector = screenoutDetectorNew(7.0e7, 20.0, 64);
  let lastDiag: ScreenoutDiagnostic = screenoutEvaluate(sd, 10.0, 2.0e6, 5.0e7);
  for (let i: i32 = 1; i <= 8; i += 1) {
    let t: f64 = 10.0 + (i as f64) * 5.0;
    lastDiag = screenoutEvaluate(sd, t, 2.0e6 + (i as f64) * 1.2e6, 5.0e7 + (i as f64) * 2.5e6);
  }
  if ((lastDiag.alarmLevel as i32) == (ScreenoutAlarmLevel.Normal as i32)) return 12;

  // ComplianceMhe synthetic fit
  let mhe: ComplianceMhe = complianceMheNew(4.0e7, 1.0e-4, 2.0e7);
  unsafe {
    let n: i32 = 10;
    let nf: usize = (n as usize) * 8usize;
    let tArr: f64* = alloc(nf) as f64*;
    let pArr: f64* = alloc(nf) as f64*;
    let qArr: f64* = alloc(nf) as f64*;
    let pfArr: f64* = alloc(nf) as f64*;
    for (let i: i32 = 0; i < n; i += 1) {
      tArr[i] = 10.0 + (i as f64) * 5.0;
      qArr[i] = 0.12;
      pfArr[i] = 1.0e6;
      pArr[i] = 4.2e7 + (i as f64) * 2.0e4;
    }
    let mr: ComplianceMheResult = complianceMheEstimate(mhe, n, tArr, pArr, qArr, pfArr);
    if (!isFinite(mr.closureStressPa) || mr.iterations <= 0) return 13;
  }
  return 0;
}

export function test_ran_coverage(): i32 {
  arenaInit(32);

  let hit: RayAabbHit = intersectRayAabb(0.0, 0.0, 5.0, 1.0, 0.0, 0.0, 10.0, -2.0, 0.0, 20.0, 2.0, 10.0);
  if (!(hit.tEnter < hit.tExit && abs(hit.tEnter - 10.0) < 1.0e-6)) return 1;

  if (compute3GppAntennaLoss(0.0, 0.0) != 0.0) return 2;
  if (compute3GppAntennaLoss(65.0, 0.0) <= 10.0) return 3;
  if (computeFsplDb(1000.0, 3.5) <= 100.0) return 4;
  if (computeKnifeEdgeLossDb(-1.0) != 0.0 || computeKnifeEdgeLossDb(2.0) <= 10.0) return 5;

  let ran: RanCoverageSolver = ranCoverageSolverNew(8, 8, 0.0, 0.0, 20.0, 1.5, 1);
  ranSetObstacle(ran, 0, 70.0, 40.0, 0.0, 90.0, 120.0, 30.0);
  let st: RanCoverageStats = ranSolveSectorKernel(ran, 10.0, 80.0, 25.0, 3.5, 60.0, 0.0, 8.0);
  if (!isFinite(st.meanRsrpDbm) || st.diffractedPct + st.shadowPct <= 0.0) return 6;

  unsafe {
    let txX: f64* = alloc(16usize) as f64*;
    let txY: f64* = alloc(16usize) as f64*;
    let txZ: f64* = alloc(16usize) as f64*;
    let fq: f64* = alloc(16usize) as f64*;
    let eirp: f64* = alloc(16usize) as f64*;
    let az: f64* = alloc(16usize) as f64*;
    let tl: f64* = alloc(16usize) as f64*;
    txX[0] = 10.0; txY[0] = 80.0; txZ[0] = 25.0; fq[0] = 3.5; eirp[0] = 60.0; az[0] = 0.0; tl[0] = 8.0;
    txX[1] = 150.0; txY[1] = 80.0; txZ[1] = 25.0; fq[1] = 3.5; eirp[1] = 60.0; az[1] = 180.0; tl[1] = 8.0;
    let ms: RanCoverageStats = ranSolveMultiSectorSinr(ran, 2, txX, txY, txZ, fq, eirp, az, tl, -104.0);
    if (!isFinite(ms.meanSinrDb) || ms.maxRsrpDbm <= ms.minRsrpDbm) return 7;
  }

  let opt: TiltOptimResult = ranOptimizeAntennaTilt(ran, 10.0, 80.0, 25.0, 3.5, 60.0, 0.0, 2.0, 14.0, 3.0);
  if (opt.bestTiltDeg < 2.0 || opt.bestTiltDeg > 14.0) return 8;
  return 0;
}

export function test_step_abaqus_loaders(): i32 {
  arenaInit(32);

  // Reuse cad/step summary parser via wrapper
  let stepSample: String = "ISO-10303-21;\nDATA;\n#1=CARTESIAN_POINT('',(0.0,0.0,0.0));\n#2=CARTESIAN_POINT('',(1.0,0.0,0.0));\n#3=CARTESIAN_POINT('',(1.0,1.0,0.0));\n#4=CARTESIAN_POINT('',(0.0,1.0,0.0));\nENDSEC;\n";
  let sum: StepSummaryInfo = stepTessellatorSummarize(stepSample);
  if (!sum.ok || sum.points < 4) return 1;

  let st: StepFaceTessellator = stepFaceTessellatorNew(16, 16);
  let parsedPts: i32 = stepParsePointsKernel(st, stepSample.data, stepSample.len as i32);
  if (parsedPts != 4) return 2;
  if (stepFindPointIndex(st, 3) != 2) return 3;
  unsafe {
    let loopV: i32* = alloc(16usize) as i32*;
    loopV[0] = 0; loopV[1] = 1; loopV[2] = 2; loopV[3] = 3;
    let added: i32 = stepTessellatePlanarLoop(st, loopV, 4, 7);
    if (added != 2 || st.numTris != 2) return 4;

    let idx4: i32 = stepAddPoint(st, 5, 0.0, 0.0, 1.0);
    let idx5: i32 = stepAddPoint(st, 6, 1.0, 0.0, 1.0);
    let cA: i32* = alloc(8usize) as i32*;
    let cB: i32* = alloc(8usize) as i32*;
    cA[0] = 0; cA[1] = 1;
    cB[0] = idx4; cB[1] = idx5;
    if (stepBridgeChainsKernel(st, cA, 2, cB, 2, 9) != 2) return 5;
  }

  let dSq: f64 = pointToTriangleDistSqKernel(0.25, 0.25, 2.0, 0.0, 0.0, 0.0, 1.0, 0.0, 0.0, 0.0, 1.0, 0.0);
  if (abs(dSq - 4.0) > 1.0e-9) return 6;

  // Surface patch classifier
  unsafe {
    let nx: f64* = alloc(32usize) as f64*;
    let ny: f64* = alloc(32usize) as f64*;
    let nz: f64* = alloc(32usize) as f64*;
    let tri: i32* = alloc(24usize) as i32*;
    nx[0] = 0.0; ny[0] = 0.0; nz[0] = 0.0;
    nx[1] = 2.0; ny[1] = 0.0; nz[1] = 0.0;
    nx[2] = 0.0; ny[2] = 1.0; nz[2] = 0.0;
    nx[3] = 0.0; ny[3] = 0.0; nz[3] = 3.0;
    tri[0] = 0; tri[1] = 1; tri[2] = 2; // z=0 -> FixedSupport (6) in Fea mode
    tri[3] = 0; tri[4] = 2; tri[5] = 3; // x=0 -> Inlet (0)
    let pr: SurfacePatchResult = surfacePatchClassify(4, nx, ny, nz, 2, tri, 0.02, PatchMode.Fea);
    if (abs(pr.dx - 2.0) > 1.0e-9 || pr.patchTriCounts[6] != 1 || pr.patchTriCounts[0] != 1) return 7;
  }

  // Abaqus INP parser (hex -> 6 tets + elastic + density + boundary + cload + unsupported)
  let inp: String =
    "*NODE\n1,0,0,0\n2,1,0,0\n3,1,1,0\n4,0,1,0\n5,0,0,1\n6,1,0,1\n7,1,1,1\n8,0,1,1\n*ELEMENT,TYPE=C3D8\n1,1,2,3,4,5,6,7,8\n*BOUNDARY\n1,1,3,0.0\n*CLOAD\n7,3,-100.0\n*ELASTIC\n210e9,0.3\n*DENSITY\n7850.0\n*PLASTIC\n250e6,0.0\n";
  let parsed: InpParsedMesh = abaqusInpParse(inp.data, inp.len as i32, 16, 16, 16, 16);
  if (parsed.mesh.numNodes != 8 || parsed.mesh.numElems != 6) return 8;
  if (parsed.numBcEntries != 1 || parsed.numCloadEntries != 1) return 9;
  if (abs(parsed.youngsModulus - 210.0e9) > 1.0e3 || abs(parsed.density - 7850.0) > 1.0e-3) return 10;
  if (parsed.unsupportedCount != 1) return 11;
  return 0;
}

export function test_cfd_lbm_fvm_nilss(): i32 {
  arenaInit(32);

  let cfgText: String = "FREESTREAM_DENSITY=1.2\nMU_CONSTANT=1.8e-5\nFREESTREAM_VELOCITY=(20.0,0.0,0.0)\nGAMMA_VALUE=1.4\nCFL_NUMBER=0.4\nKIND_TURB_MODEL=SST\n";
  let cfg: CfdCaseConfig = cfdParseCfg(cfgText.data, cfgText.len as i32, 12, 8, 8, 1.0);
  if (abs(cfg.density - 1.2) > 1.0e-9 || abs(cfg.uInX - 20.0) > 1.0e-9) return 1;
  if ((cfg.turbulenceModel as i32) != (LbmTurbulenceKind.SmagorinskyLes as i32)) return 2;

  let vox: LbmVoxelizer = lbmVoxelizerNew(cfg, 2, 2, 2);
  lbmAddBox(vox, 0.3, 0.3, 0.3, 0.5, 0.7, 0.7);
  lbmAddCylinder(vox, 0.7, 0.5, 0.5, 0.12, 0.5, 2);
  lbmAddTriangleLattice(vox, 2.0, 2.0, 2.0, 4.0, 2.0, 2.0, 3.0, 4.0, 2.0);
  lbmVoxelizeKernel(vox, true, true, true, true);
  let solidCount: i32 = 0;
  unsafe {
    for (let i: i32 = 0; i < vox.totalCells; i += 1) {
      if ((vox.grid[i] as i32) == 1) solidCount += 1;
    }
  }
  if (solidCount <= 0) return 3;
  let dw: f32* = lbmComputeWallDistances(vox);
  if ((dw as usize) == 0) return 4;

  // Build 1-tet mesh and verify uniform freestream residual ~0 for Rusanov & HLLC
  let mesh: FluidsTetMeshSoA = fluidsTetMeshNew(4, 1, 4);
  unsafe {
    mesh.x[0] = 0.0; mesh.y[0] = 0.0; mesh.z[0] = 0.0;
    mesh.x[1] = 1.0; mesh.y[1] = 0.0; mesh.z[1] = 0.0;
    mesh.x[2] = 0.0; mesh.y[2] = 1.0; mesh.z[2] = 0.0;
    mesh.x[3] = 0.0; mesh.y[3] = 0.0; mesh.z[3] = 1.0;
    mesh.conn[0] = 0; mesh.conn[1] = 1; mesh.conn[2] = 2; mesh.conn[3] = 3;
  }
  let fvm: UnstructuredFvmSolver = unstructuredFvmNew(mesh, 1.4, FluidsFluxKind.Hllc, 1, 0.45);
  fvmFillUniform(fvm, 1.2, 10.0, 0.0, 0.0, 101325.0);
  fvmSetFarfield(fvm, 1.2, 10.0, 0.0, 0.0, 101325.0);
  let resMax: f64 = fvmComputeMaxResidualKernel(fvm);
  if (resMax > 1.0e-7) return 5;
  let dtCfl: f64 = fvmComputeCflKernel(fvm, 0.45);
  if (dtCfl <= 0.0) return 6;
  fvmStepSspRk3(fvm, dtCfl);
  fvmSetBoundaryKindByPlane(fvm, 2, 0.0, 1.0e-6, UnstructuredBcKind.SlipWall);
  let wf: WallForces3D = fvmComputeWallForces(fvm);
  if (!isFinite(wf.fz)) return 7;

  // Flux sanity
  unsafe {
    let uL: f64* = alloc(40usize) as f64*;
    let uR: f64* = alloc(40usize) as f64*;
    let fRus: f64* = alloc(40usize) as f64*;
    let fHllc: f64* = alloc(40usize) as f64*;
    uL[0] = 1.0; uL[1] = 0.5; uL[2] = 0.0; uL[3] = 0.0; uL[4] = 2.5 + 0.125;
    uR[0] = 1.0; uR[1] = 0.5; uR[2] = 0.0; uR[3] = 0.0; uR[4] = 2.5 + 0.125;
    fluidsEulerRusanovFlux3D(uL, uR, 1.0, 0.0, 0.0, 1.4, fRus);
    fluidsEulerHllcFlux3D(uL, uR, 1.0, 0.0, 0.0, 1.4, fHllc);
    if (abs(fRus[0] - fHllc[0]) > 1.0e-9) return 8;
  }

  // MGS QR orthogonality
  unsafe {
    let cols: f64* = alloc(48usize) as f64*;
    let qMat: f64* = alloc(48usize) as f64*;
    let rMat: f64* = alloc(32usize) as f64*;
    cols[0] = 1.0; cols[1] = 1.0; cols[2] = 0.0;
    cols[3] = 1.0; cols[4] = 0.0; cols[5] = 1.0;
    modifiedGramSchmidtQRKernel(3, 2, cols, qMat, rMat);
    let dot01: f64 = qMat[0] * qMat[3] + qMat[1] * qMat[4] + qMat[2] * qMat[5];
    if (abs(dot01) > 1.0e-12) return 9;
  }

  // NILSS 2-segment adjoint solve
  let nilss: NilssAdjointSolver = nilssAdjointNew(3, 2, 2, 0.1, 2, false, 1.0e-10, 42);
  nilssInitBasis(nilss, 0 as f64*);
  unsafe {
    let gradJ: f64* = alloc(24usize) as f64*;
    gradJ[0] = 1.0; gradJ[1] = 0.0; gradJ[2] = 0.0;
    for (let seg: i32 = 0; seg < 2; seg += 1) {
      for (let stp: i32 = 0; stp <= 2; stp += 1) {
        nilssRecordStepKernel(nilss, seg, stp, 2.0, 0.5, gradJ, 0 as f64*);
      }
    }
  }
  let nr: NilssResult = nilssFinalize(nilss);
  if (abs(nr.meanObjective - 2.0) > 1.0e-9 || !isFinite(nr.sensitivity)) return 10;
  return 0;
}

export function test_fluids_biochem_em_cable_pbpk(): i32 {
  arenaInit(32);

  // 1. Water network (1 reservoir -> 2 junctions)
  let wn: WaterNetworkSolver = waterNetworkSolverNew(3, 2, HeadLossFormula.HazenWilliams);
  waterSetNode(wn, 0, PipeNodeKind.Reservoir, 50.0, 0.0, 100.0);
  waterSetNode(wn, 1, PipeNodeKind.Junction, 20.0, 10.0, 0.0);
  waterSetNode(wn, 2, PipeNodeKind.Junction, 15.0, 5.0, 0.0);
  waterSetPipe(wn, 0, 0, 1, 500.0, 0.2, 130.0, 15.0);
  waterSetPipe(wn, 1, 1, 2, 300.0, 0.15, 130.0, 5.0);
  let wr: WaterNetworkResult = waterSolveGgaKernel(wn, 1.0e-5, 40);
  if (!wr.converged) return 1;
  unsafe {
    if (wn.headM[1] >= 100.0 || wn.headM[2] >= wn.headM[1]) return 2;
    let sens: f64* = alloc(72usize) as f64*;
    if (!waterHeadSensitivityKernel(wn, sens)) return 3;
    if (sens[1 * 3 + 1] <= 0.0) return 4;
  }

  // 2. BioChemReactor (A -> B irreversible mass-action + stoichiometry rank)
  let br: BioChemReactor = bioChemReactorNew(2, 1, ReactorKind.Batch, 1.0, 0.0, 300.0);
  bioChemSetStoich(br, 0, 0, -1.0);
  bioChemSetStoich(br, 1, 0, 1.0);
  bioChemSetMassAction(br, 0, 0, -1, 0.5, 0.0);
  if (bioChemStoichRankKernel(br) != 1) return 5;
  unsafe {
    let c: f64* = alloc(16usize) as f64*;
    c[0] = 1.0; c[1] = 0.0;
    bioChemIntegrateRk4Kernel(br, c, 0.01, 100);
    if (abs((c[0] + c[1]) - 1.0) > 1.0e-9 || c[0] >= 1.0 || c[1] <= 0.0) return 6;
  }

  // 3. EmFdTdSolver 1D & 2D
  let em1: EmFdTdSolver = emFdtd1DNew(40, 1.0e-3, 20);
  emFdtdSetEpsR(em1, 25, 0, 2.0);
  for (let i: i32 = 0; i < 10; i += 1) emFdtdStep1DKernel(em1, 1.0 if i < 3 else 0.0);
  if (emFdtdEnergyKernel(em1) <= 0.0) return 7;

  let em2: EmFdTdSolver = emFdtd2DNew(16, 16, 1.0e-3, 1.0e-3, 8, 8);
  emFdtdSetConductivity(em2, 10, 8, 0.5);
  for (let i: i32 = 0; i < 6; i += 1) emFdtdStep2DKernel(em2, 1.0 if i == 0 else 0.0);
  if (emFdtdEnergyKernel(em2) <= 0.0 || !isFinite(emFdtdGetEz(em2, 8, 8))) return 8;

  // 4. CableAmpacitySolver
  let cCu: CableAmpacitySolver = cableAmpacityDefault(132.0, 630.0, ConductorMaterial.Copper, InsulationMaterial.Xlpe);
  let rCu: CableAmpacityResult = cableAmpacitySolve(cCu);
  let cAl: CableAmpacitySolver = cableAmpacityDefault(132.0, 630.0, ConductorMaterial.Aluminum, InsulationMaterial.Xlpe);
  let rAl: CableAmpacityResult = cableAmpacitySolve(cAl);
  if (rCu.continuousAmpacityA <= rAl.continuousAmpacityA || rCu.ratedPowerMva <= 0.0) return 9;

  // 5. PhysioPBPK mass conservation
  let pk: PhysioPBPK = physioPbpkNew(2, 3.0, 300.0, 1.2, 0.8, 5.0);
  physioPbpkSetOrgan(pk, 0, 1.5, 90.0, 2.0, 10.0, 0.0, 1.0);
  physioPbpkSetOrgan(pk, 1, 20.0, 60.0, 0.8, 0.0, 0.0, 1.0);
  physioPbpkAdministerOral(pk, 100.0);
  physioPbpkAdministerIv(pk, 50.0);
  physioPbpkIntegrateRk4Kernel(pk, 0.01, 200);
  let totalAcct: f64 = physioPbpkTotalBodyMassMg(pk) + pk.eliminatedMg;
  if (abs(totalAcct - pk.totalAdministeredMg) > 1.0e-5) return 10;
  return 0;
}

export function test_main(): i32 {
  let r: i32 = 0;
  r = test_core_parse_and_drift();
  if (r != 0) return 10 + r;
  r = test_frac_hydraulics_and_mhe();
  if (r != 0) return 30 + r;
  r = test_ran_coverage();
  if (r != 0) return 50 + r;
  r = test_step_abaqus_loaders();
  if (r != 0) return 70 + r;
  r = test_cfd_lbm_fvm_nilss();
  if (r != 0) return 90 + r;
  r = test_fluids_biochem_em_cable_pbpk();
  if (r != 0) return 110 + r;
  return 0;
}
