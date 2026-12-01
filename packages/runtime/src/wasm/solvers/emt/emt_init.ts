// SPDX-License-Identifier: AGPL-3.0-or-later

import { atomicChunkAlloc } from "../../arena";
import { UnmanagedFloat64Array } from "../../core/array";
import { EmtSolverState } from "./emt_state";

/**
 * Allocates all Struct-of-Arrays component buffers and nodal conductance matrices in linear memory for `nNodes` buses.
 */
export function emtInitSolver(
  s: EmtSolverState,
  nNodes: u32,
  maxBranches: u32,
  maxSources: u32,
  dt: f64
): void {
  s.nNodes = nNodes;
  s.maxBranches = maxBranches > 0 ? maxBranches : 64;
  s.maxSources = maxSources > 0 ? maxSources : 16;
  s.maxLines = 64;
  s.maxWindings = 64;
  s.maxFaults = 64;
  s.maxBreakers = 64;
  s.maxSatCores = 64;
  s.maxArresters = 64;
  s.maxMachines = 32;
  s.maxConverters = 32;
  s.maxIndMachines = 32;
  s.maxFdLines = 64;
  s.maxModalFdLines = 32;
  s.maxCtrlBlocks = 256;
  s.maxPlls = 32;
  s.maxBoundaries = 16;
  s.maxExtPorts = 64;

  s.nBranches = 0;
  s.nSources = 0;
  s.nLines = 0;
  s.nWindings = 0;
  s.nFaults = 0;
  s.nBreakers = 0;
  s.nSatCores = 0;
  s.nArresters = 0;
  s.nMachines = 0;
  s.nConverters = 0;
  s.nIndMachines = 0;
  s.nFdLines = 0;
  s.nModalFdLines = 0;
  s.nCtrlBlocks = 0;
  s.nPlls = 0;
  s.nBoundaries = 0;
  s.nExtPorts = 0;

  s.dt = dt;
  s.t = 0.0;
  s.stepCount = 0;
  s.factorizationCount = 0;
  s.maxNonlinearIterations = 1;
  s.nonlinearToleranceVolts = 1.0;
  s.totalNonlinearIterations = 0;
  s.enableCda = true;
  s.enableInterpolation = true;
  s.tmpArrI = 0.0;
  s.tmpArrG = 0.0;
  s.tmpNlmUpper = 0.0;
  s.tmpNlmLower = 0.0;
  s.isFactorized = false;

  // Allocate matrix and vectors
  let matSize = nNodes * nNodes;
  s.gDensePtr = atomicChunkAlloc(matSize * sizeof<f64>());
  s.luFactoredPtr = atomicChunkAlloc(matSize * sizeof<f64>());
  s.luPivPtr = atomicChunkAlloc(nNodes * sizeof<i32>());
  s.luScalePtr = atomicChunkAlloc(nNodes * sizeof<f64>());
  s.luScratchPtr = atomicChunkAlloc(nNodes * sizeof<f64>());

  s.bVecPtr = atomicChunkAlloc(nNodes * sizeof<f64>());
  s.bBaseVecPtr = atomicChunkAlloc(nNodes * sizeof<f64>());
  s.vVecPtr = atomicChunkAlloc(nNodes * sizeof<f64>());
  s.vIterPtr = atomicChunkAlloc(nNodes * sizeof<f64>());
  s.vPrevPtr = atomicChunkAlloc(nNodes * sizeof<f64>());

  // Allocate branch buffers
  s.branchFromPtr = atomicChunkAlloc(s.maxBranches * sizeof<i32>());
  s.branchToPtr = atomicChunkAlloc(s.maxBranches * sizeof<i32>());
  s.branchTypePtr = atomicChunkAlloc(s.maxBranches * sizeof<u32>());
  s.branchGLPtr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchAlphaLPtr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchGCPtr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchGRPtr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchGTotalPtr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchIHistLPtr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchIHistCPtr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchCurrentPtr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchRPtr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchLPtr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchCPtr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchVCapPtr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchIPrevPtr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchIsSeriesPtr = atomicChunkAlloc(s.maxBranches * sizeof<u32>());
  s.branchHasZeroSeqPtr = atomicChunkAlloc(s.maxBranches * sizeof<u32>());
  s.branchPhaseIdxPtr = atomicChunkAlloc(s.maxBranches * sizeof<u32>());
  s.branchBaseIdxPtr = atomicChunkAlloc(s.maxBranches * sizeof<i32>());
  s.branchR0Ptr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchL0Ptr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchC0Ptr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchGL0Ptr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchAlphaL0Ptr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchGC0Ptr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchGR0Ptr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchGTotal0Ptr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchGMutualPtr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchIHistL0Ptr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchIHistC0Ptr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchVCap0Ptr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());
  s.branchIPrev0Ptr = atomicChunkAlloc(s.maxBranches * sizeof<f64>());

  // Allocate source buffers
  s.sourceNodePtr = atomicChunkAlloc(s.maxSources * sizeof<i32>());
  s.sourceTypePtr = atomicChunkAlloc(s.maxSources * sizeof<u32>());
  s.sourceVPeakPtr = atomicChunkAlloc(s.maxSources * sizeof<f64>());
  s.sourceOmegaPtr = atomicChunkAlloc(s.maxSources * sizeof<f64>());
  s.sourcePhasePtr = atomicChunkAlloc(s.maxSources * sizeof<f64>());
  s.sourceGPtr = atomicChunkAlloc(s.maxSources * sizeof<f64>());

  // Allocate Bergeron line buffers
  s.lineFromPtr = atomicChunkAlloc(s.maxLines * sizeof<i32>());
  s.lineToPtr = atomicChunkAlloc(s.maxLines * sizeof<i32>());
  s.lineGcPtr = atomicChunkAlloc(s.maxLines * sizeof<f64>());
  s.lineEtaPtr = atomicChunkAlloc(s.maxLines * sizeof<f64>());
  s.lineDelayStepsPtr = atomicChunkAlloc(s.maxLines * sizeof<i32>());
  s.lineDelayFracPtr = atomicChunkAlloc(s.maxLines * sizeof<f64>());
  s.lineBufLenPtr = atomicChunkAlloc(s.lineMaxAlloc());
  s.lineBufIdxPtr = atomicChunkAlloc(s.maxLines * sizeof<i32>());
  s.lineBufFromPtrs = atomicChunkAlloc(s.maxLines * sizeof<usize>());
  s.lineBufToPtrs = atomicChunkAlloc(s.maxLines * sizeof<usize>());

  // Allocate transformer winding buffers
  s.xfmrPPosPtr = atomicChunkAlloc(s.maxWindings * sizeof<i32>());
  s.xfmrPNegPtr = atomicChunkAlloc(s.maxWindings * sizeof<i32>());
  s.xfmrSPosPtr = atomicChunkAlloc(s.maxWindings * sizeof<i32>());
  s.xfmrSNegPtr = atomicChunkAlloc(s.maxWindings * sizeof<i32>());
  s.xfmrGLeakagePtr = atomicChunkAlloc(s.maxWindings * sizeof<f64>());
  s.xfmrAlphaLPtr = atomicChunkAlloc(s.maxWindings * sizeof<f64>());
  s.xfmrTurnsRatioPtr = atomicChunkAlloc(s.maxWindings * sizeof<f64>());
  s.xfmrIHistPtr = atomicChunkAlloc(s.maxWindings * sizeof<f64>());
  s.xfmrCurrentPPtr = atomicChunkAlloc(s.maxWindings * sizeof<f64>());

  // Allocate fault buffers
  s.faultNodeAPtr = atomicChunkAlloc(s.maxFaults * sizeof<i32>());
  s.faultNodeBPtr = atomicChunkAlloc(s.maxFaults * sizeof<i32>());
  s.faultStartSecPtr = atomicChunkAlloc(s.maxFaults * sizeof<f64>());
  s.faultEndSecPtr = atomicChunkAlloc(s.maxFaults * sizeof<f64>());
  s.faultGPtr = atomicChunkAlloc(s.maxFaults * sizeof<f64>());
  s.faultActivePtr = atomicChunkAlloc(s.maxFaults * sizeof<u32>());

  // Allocate breaker buffers
  s.brkFromPtr = atomicChunkAlloc(s.maxBreakers * sizeof<i32>());
  s.brkToPtr = atomicChunkAlloc(s.maxBreakers * sizeof<i32>());
  s.brkGClosedPtr = atomicChunkAlloc(s.maxBreakers * sizeof<f64>());
  s.brkGOpenPtr = atomicChunkAlloc(s.maxBreakers * sizeof<f64>());
  s.brkGCurrentPtr = atomicChunkAlloc(s.maxBreakers * sizeof<f64>());
  s.brkOpenTimePtr = atomicChunkAlloc(s.maxBreakers * sizeof<f64>());
  s.brkCloseTimePtr = atomicChunkAlloc(s.maxBreakers * sizeof<f64>());
  s.brkChopAmpPtr = atomicChunkAlloc(s.maxBreakers * sizeof<f64>());
  s.brkCurrentPtr = atomicChunkAlloc(s.maxBreakers * sizeof<f64>());
  s.brkStatePtr = atomicChunkAlloc(s.maxBreakers * sizeof<u32>());
  s.brkIsDiodePtr = atomicChunkAlloc(s.maxBreakers * sizeof<u32>());
  s.brkPendingClosePtr = atomicChunkAlloc(s.maxBreakers * sizeof<u32>());

  // Allocate saturable core buffers
  s.satNodePtr = atomicChunkAlloc(s.maxSatCores * sizeof<i32>());
  s.satLUnsatPtr = atomicChunkAlloc(s.maxSatCores * sizeof<f64>());
  s.satLSatPtr = atomicChunkAlloc(s.maxSatCores * sizeof<f64>());
  s.satKneeFluxPtr = atomicChunkAlloc(s.maxSatCores * sizeof<f64>());
  s.satFluxPtr = atomicChunkAlloc(s.maxSatCores * sizeof<f64>());
  s.satVPrevPtr = atomicChunkAlloc(s.maxSatCores * sizeof<f64>());
  s.satGCurrentPtr = atomicChunkAlloc(s.maxSatCores * sizeof<f64>());
  s.satIHistPtr = atomicChunkAlloc(s.maxSatCores * sizeof<f64>());

  // Allocate surge arrester buffers
  s.arrFromPtr = atomicChunkAlloc(s.maxArresters * sizeof<i32>());
  s.arrToPtr = atomicChunkAlloc(s.maxArresters * sizeof<i32>());
  s.arrVRefPtr = atomicChunkAlloc(s.maxArresters * sizeof<f64>());
  s.arrGCurrentPtr = atomicChunkAlloc(s.maxArresters * sizeof<f64>());
  s.arrIHistPtr = atomicChunkAlloc(s.maxArresters * sizeof<f64>());
  s.arrCurrentPtr = atomicChunkAlloc(s.maxArresters * sizeof<f64>());
  s.arrEnergyJPtr = atomicChunkAlloc(s.maxArresters * sizeof<f64>());
  s.arrUsePowerLawPtr = atomicChunkAlloc(s.maxArresters * sizeof<u32>());
  s.arrIRefAmpPtr = atomicChunkAlloc(s.maxArresters * sizeof<f64>());
  s.arrAlphaLeakPtr = atomicChunkAlloc(s.maxArresters * sizeof<f64>());
  s.arrAlphaClampPtr = atomicChunkAlloc(s.maxArresters * sizeof<f64>());
  s.arrAlphaUpturnPtr = atomicChunkAlloc(s.maxArresters * sizeof<f64>());
  s.arrGLeakagePtr = atomicChunkAlloc(s.maxArresters * sizeof<f64>());

  // Allocate synchronous machine buffers
  s.macNodeAPtr = atomicChunkAlloc(s.maxMachines * sizeof<i32>());
  s.macNodeBPtr = atomicChunkAlloc(s.maxMachines * sizeof<i32>());
  s.macNodeCPtr = atomicChunkAlloc(s.maxMachines * sizeof<i32>());
  s.macVBasePeakPtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macIBasePeakPtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macOmegaSyncPtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macGSubPtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macXdPtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macXqPtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macXdPrimePtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macXqPrimePtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macXdSubPtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macTd0PrimePtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macTq0PrimePtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macTd0SubPtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macTq0SubPtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macHInertiaPtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macDampingPtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macPmPuPtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macEfPuPtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macDeltaRadPtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macOmegaPuPtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macEqPrimePtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macEdPrimePtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macEqSubPtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macEdSubPtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macTePuPtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macITermAPtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macITermBPtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());
  s.macITermCPtr = atomicChunkAlloc(s.maxMachines * sizeof<f64>());

  // Allocate converter bridge buffers
  s.convNodeAPtr = atomicChunkAlloc(s.maxConverters * sizeof<i32>());
  s.convNodeBPtr = atomicChunkAlloc(s.maxConverters * sizeof<i32>());
  s.convNodeCPtr = atomicChunkAlloc(s.maxConverters * sizeof<i32>());
  s.convTopologyPtr = atomicChunkAlloc(s.maxConverters * sizeof<u32>());
  s.convVBasePeakPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convVdcVoltsPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convVdcNomVoltsPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convOmegaSyncPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convGFilterPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convAlphaFilterPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convCarrierFreqPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convAlphaRadPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convDeltaRadPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convModIndexPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convNumSmPtr = atomicChunkAlloc(s.maxConverters * sizeof<u32>());
  s.convCSmPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convLArmPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convRArmPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convLCommPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convCDcPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convGDcLoadPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convIDcExtPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convEnableCcscPtr = atomicChunkAlloc(s.maxConverters * sizeof<u32>());
  s.convVcAvgPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convPllThetaPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convIDcAmpPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convPAcWattsPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convDutyAPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convOverlapRadPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convActiveSmUpperAPtr = atomicChunkAlloc(s.maxConverters * sizeof<u32>());
  s.convSmSpreadPctPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convVCapUpperPtrs = atomicChunkAlloc(s.maxConverters * sizeof<usize>());
  s.convVCapLowerPtrs = atomicChunkAlloc(s.maxConverters * sizeof<usize>());
  s.convICircPtrs = atomicChunkAlloc(s.maxConverters * sizeof<usize>());
  s.convIHistFilterPtrs = atomicChunkAlloc(s.maxConverters * sizeof<usize>());
  s.convIInjAPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convIInjBPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convIInjCPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convITermAPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convITermBPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());
  s.convITermCPtr = atomicChunkAlloc(s.maxConverters * sizeof<f64>());

  // Allocate induction machine buffers
  s.indNodeAPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<i32>());
  s.indNodeBPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<i32>());
  s.indNodeCPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<i32>());
  s.indVBasePeakPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());
  s.indOmegaSyncPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());
  s.indGEqPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());
  s.indRsPuPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());
  s.indXsPuPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());
  s.indXmPuPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());
  s.indRrPuPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());
  s.indXrPuPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());
  s.indXPrimePtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());
  s.indT0PrimePtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());
  s.indHInertiaPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());
  s.indDampingPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());
  s.indTmLoadPuPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());
  s.indCrowbarThPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());
  s.indCrowbarResPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());
  s.indVRotorDPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());
  s.indVRotorQPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());
  s.indIsDfigPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<u32>());
  s.indCrowbarActivePtr = atomicChunkAlloc(s.maxIndMachines * sizeof<u32>());
  s.indOmegaRPuPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());
  s.indEdPrimePtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());
  s.indEqPrimePtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());
  s.indTePuPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());
  s.indRotorIMagPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());
  s.indITermAPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());
  s.indITermBPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());
  s.indITermCPtr = atomicChunkAlloc(s.maxIndMachines * sizeof<f64>());

  // Allocate FD-Line buffers
  s.fdFromPtr = atomicChunkAlloc(s.maxFdLines * sizeof<i32>());
  s.fdToPtr = atomicChunkAlloc(s.maxFdLines * sizeof<i32>());
  s.fdGInfPtr = atomicChunkAlloc(s.maxFdLines * sizeof<f64>());
  s.fdGEqPtr = atomicChunkAlloc(s.maxFdLines * sizeof<f64>());
  s.fdDelayStepsPtr = atomicChunkAlloc(s.maxFdLines * sizeof<i32>());
  s.fdDelayFracPtr = atomicChunkAlloc(s.maxFdLines * sizeof<f64>());
  s.fdBufLenPtr = atomicChunkAlloc(s.maxFdLines * sizeof<i32>());
  s.fdBufIdxPtr = atomicChunkAlloc(s.maxFdLines * sizeof<i32>());
  s.fdBufFromPtrs = atomicChunkAlloc(s.maxFdLines * sizeof<usize>());
  s.fdBufToPtrs = atomicChunkAlloc(s.maxFdLines * sizeof<usize>());
  s.fdVFromPrevPtr = atomicChunkAlloc(s.maxFdLines * sizeof<f64>());
  s.fdVToPrevPtr = atomicChunkAlloc(s.maxFdLines * sizeof<f64>());
  s.fdIHistFromPtr = atomicChunkAlloc(s.maxFdLines * sizeof<f64>());
  s.fdIHistToPtr = atomicChunkAlloc(s.maxFdLines * sizeof<f64>());
  s.fdNYPolesPtr = atomicChunkAlloc(s.maxFdLines * sizeof<u32>());
  s.fdNHPolesPtr = atomicChunkAlloc(s.maxFdLines * sizeof<u32>());
  s.fdMaxYPolesPtr = atomicChunkAlloc(s.maxFdLines * sizeof<u32>());
  s.fdMaxHPolesPtr = atomicChunkAlloc(s.maxFdLines * sizeof<u32>());
  s.fdYAlphaPtrs = atomicChunkAlloc(s.maxFdLines * sizeof<usize>());
  s.fdYBetaPtrs = atomicChunkAlloc(s.maxFdLines * sizeof<usize>());
  s.fdYGammaPtrs = atomicChunkAlloc(s.maxFdLines * sizeof<usize>());
  s.fdYStateFromPtrs = atomicChunkAlloc(s.maxFdLines * sizeof<usize>());
  s.fdYStateToPtrs = atomicChunkAlloc(s.maxFdLines * sizeof<usize>());
  s.fdHAlphaPtrs = atomicChunkAlloc(s.maxFdLines * sizeof<usize>());
  s.fdHBetaPtrs = atomicChunkAlloc(s.maxFdLines * sizeof<usize>());
  s.fdHGammaPtrs = atomicChunkAlloc(s.maxFdLines * sizeof<usize>());
  s.fdHStateFromPtrs = atomicChunkAlloc(s.maxFdLines * sizeof<usize>());
  s.fdHStateToPtrs = atomicChunkAlloc(s.maxFdLines * sizeof<usize>());
  s.fdIsModalInternalPtr = atomicChunkAlloc(s.maxFdLines * sizeof<u32>());

  // Allocate 3-phase Modal FD-Line buffers
  s.mfdFromAPtr = atomicChunkAlloc(s.maxModalFdLines * sizeof<i32>());
  s.mfdFromBPtr = atomicChunkAlloc(s.maxModalFdLines * sizeof<i32>());
  s.mfdFromCPtr = atomicChunkAlloc(s.maxModalFdLines * sizeof<i32>());
  s.mfdToAPtr = atomicChunkAlloc(s.maxModalFdLines * sizeof<i32>());
  s.mfdToBPtr = atomicChunkAlloc(s.maxModalFdLines * sizeof<i32>());
  s.mfdToCPtr = atomicChunkAlloc(s.maxModalFdLines * sizeof<i32>());
  s.mfdMode0IdxPtr = atomicChunkAlloc(s.maxModalFdLines * sizeof<u32>());
  s.mfdModeAlphaIdxPtr = atomicChunkAlloc(s.maxModalFdLines * sizeof<u32>());
  s.mfdModeBetaIdxPtr = atomicChunkAlloc(s.maxModalFdLines * sizeof<u32>());
  s.mfdGSelfPtr = atomicChunkAlloc(s.maxModalFdLines * sizeof<f64>());
  s.mfdGMutualPtr = atomicChunkAlloc(s.maxModalFdLines * sizeof<f64>());
  s.mfdIHistFromPtrs = atomicChunkAlloc(s.maxModalFdLines * sizeof<usize>());
  s.mfdIHistToPtrs = atomicChunkAlloc(s.maxModalFdLines * sizeof<usize>());
  s.mfdITermAPtr = atomicChunkAlloc(s.maxModalFdLines * sizeof<f64>());
  s.mfdITermBPtr = atomicChunkAlloc(s.maxModalFdLines * sizeof<f64>());
  s.mfdITermCPtr = atomicChunkAlloc(s.maxModalFdLines * sizeof<f64>());

  // Allocate CSMF control block buffers
  s.ctrlKindPtr = atomicChunkAlloc(s.maxCtrlBlocks * sizeof<u32>());
  s.ctrlIn0Ptr = atomicChunkAlloc(s.maxCtrlBlocks * sizeof<i32>());
  s.ctrlIn1Ptr = atomicChunkAlloc(s.maxCtrlBlocks * sizeof<i32>());
  s.ctrlParam0Ptr = atomicChunkAlloc(s.maxCtrlBlocks * sizeof<f64>());
  s.ctrlParam1Ptr = atomicChunkAlloc(s.maxCtrlBlocks * sizeof<f64>());
  s.ctrlParam2Ptr = atomicChunkAlloc(s.maxCtrlBlocks * sizeof<f64>());
  s.ctrlMinOutPtr = atomicChunkAlloc(s.maxCtrlBlocks * sizeof<f64>());
  s.ctrlMaxOutPtr = atomicChunkAlloc(s.maxCtrlBlocks * sizeof<f64>());
  s.ctrlExtIn0Ptr = atomicChunkAlloc(s.maxCtrlBlocks * sizeof<f64>());
  s.ctrlExtIn1Ptr = atomicChunkAlloc(s.maxCtrlBlocks * sizeof<f64>());
  s.ctrlUPrevPtr = atomicChunkAlloc(s.maxCtrlBlocks * sizeof<f64>());
  s.ctrlYPrevPtr = atomicChunkAlloc(s.maxCtrlBlocks * sizeof<f64>());
  s.ctrlIntStatePtr = atomicChunkAlloc(s.maxCtrlBlocks * sizeof<f64>());
  s.ctrlOutPtr = atomicChunkAlloc(s.maxCtrlBlocks * sizeof<f64>());
  s.ctrlSensorKindPtr = atomicChunkAlloc(s.maxCtrlBlocks * sizeof<u32>());
  s.ctrlSensorModePtr = atomicChunkAlloc(s.maxCtrlBlocks * sizeof<u32>());
  s.ctrlRmsWinLenPtr = atomicChunkAlloc(s.maxCtrlBlocks * sizeof<i32>());
  s.ctrlRmsIdxPtr = atomicChunkAlloc(s.maxCtrlBlocks * sizeof<i32>());
  s.ctrlRmsCountPtr = atomicChunkAlloc(s.maxCtrlBlocks * sizeof<i32>());
  s.ctrlRmsSqSumPtr = atomicChunkAlloc(s.maxCtrlBlocks * sizeof<f64>());
  s.ctrlRmsBufPtrs = atomicChunkAlloc(s.maxCtrlBlocks * sizeof<usize>());
  s.ctrlActTypePtr = atomicChunkAlloc(s.maxCtrlBlocks * sizeof<u32>());
  s.ctrlActTargetPtr = atomicChunkAlloc(s.maxCtrlBlocks * sizeof<i32>());

  // Allocate External Norton Port buffers
  s.extPortNodePtr = atomicChunkAlloc(s.maxExtPorts * sizeof<i32>());
  s.extPortGEqPtr = atomicChunkAlloc(s.maxExtPorts * sizeof<f64>());
  s.extPortIInjPtr = atomicChunkAlloc(s.maxExtPorts * sizeof<f64>());

  // Allocate 3-phase SRF-PLL buffers
  s.pllNodeAPtr = atomicChunkAlloc(s.maxPlls * sizeof<i32>());
  s.pllNodeBPtr = atomicChunkAlloc(s.maxPlls * sizeof<i32>());
  s.pllNodeCPtr = atomicChunkAlloc(s.maxPlls * sizeof<i32>());
  s.pllVBasePeakPtr = atomicChunkAlloc(s.maxPlls * sizeof<f64>());
  s.pllOmegaNomPtr = atomicChunkAlloc(s.maxPlls * sizeof<f64>());
  s.pllKpPtr = atomicChunkAlloc(s.maxPlls * sizeof<f64>());
  s.pllKiPtr = atomicChunkAlloc(s.maxPlls * sizeof<f64>());
  s.pllThetaRadPtr = atomicChunkAlloc(s.maxPlls * sizeof<f64>());
  s.pllIntStatePtr = atomicChunkAlloc(s.maxPlls * sizeof<f64>());
  s.pllFreqHzPtr = atomicChunkAlloc(s.maxPlls * sizeof<f64>());
  s.pllVdPuPtr = atomicChunkAlloc(s.maxPlls * sizeof<f64>());
  s.pllVqPuPtr = atomicChunkAlloc(s.maxPlls * sizeof<f64>());

  // Allocate hybrid EMT-TS boundary buffers
  s.bndNodeAPtr = atomicChunkAlloc(s.maxBoundaries * sizeof<i32>());
  s.bndNodeBPtr = atomicChunkAlloc(s.maxBoundaries * sizeof<i32>());
  s.bndNodeCPtr = atomicChunkAlloc(s.maxBoundaries * sizeof<i32>());
  s.bndGThevPtr = atomicChunkAlloc(s.maxBoundaries * sizeof<f64>());
  s.bndOmegaPtr = atomicChunkAlloc(s.maxBoundaries * sizeof<f64>());
  s.bndIMagStartAPtr = atomicChunkAlloc(s.maxBoundaries * sizeof<f64>());
  s.bndIMagEndAPtr = atomicChunkAlloc(s.maxBoundaries * sizeof<f64>());
  s.bndIAngStartAPtr = atomicChunkAlloc(s.maxBoundaries * sizeof<f64>());
  s.bndIAngEndAPtr = atomicChunkAlloc(s.maxBoundaries * sizeof<f64>());
  s.bndIMagStartBPtr = atomicChunkAlloc(s.maxBoundaries * sizeof<f64>());
  s.bndIMagEndBPtr = atomicChunkAlloc(s.maxBoundaries * sizeof<f64>());
  s.bndIAngStartBPtr = atomicChunkAlloc(s.maxBoundaries * sizeof<f64>());
  s.bndIAngEndBPtr = atomicChunkAlloc(s.maxBoundaries * sizeof<f64>());
  s.bndIMagStartCPtr = atomicChunkAlloc(s.maxBoundaries * sizeof<f64>());
  s.bndIMagEndCPtr = atomicChunkAlloc(s.maxBoundaries * sizeof<f64>());
  s.bndIAngStartCPtr = atomicChunkAlloc(s.maxBoundaries * sizeof<f64>());
  s.bndIAngEndCPtr = atomicChunkAlloc(s.maxBoundaries * sizeof<f64>());
  s.bndRampStepPtr = atomicChunkAlloc(s.maxBoundaries * sizeof<u32>());
  s.bndRampTotalPtr = atomicChunkAlloc(s.maxBoundaries * sizeof<u32>());
  s.bndWinLenPtr = atomicChunkAlloc(s.maxBoundaries * sizeof<i32>());
  s.bndWinIdxPtr = atomicChunkAlloc(s.maxBoundaries * sizeof<i32>());
  s.bndWinCountPtr = atomicChunkAlloc(s.maxBoundaries * sizeof<i32>());
  s.bndWinBufPtrs = atomicChunkAlloc(s.maxBoundaries * sizeof<usize>());
  s.bndDftSumsPtrs = atomicChunkAlloc(s.maxBoundaries * sizeof<usize>());
  s.bndSeqOutPtrs = atomicChunkAlloc(s.maxBoundaries * sizeof<usize>());

  s.trajectoryBufferPtr = 0;
  s.trajectoryCapacitySteps = 0;
  s.trajectoryRecordedSteps = 0;
  s.stridePerStep = 1 + nNodes;

  s.branchTrajBufferPtr = 0;
  s.branchTrajCapacitySteps = 0;
  s.branchTrajRecordedSteps = 0;
  s.branchTrajStride = 0;

  s.ctrlTrajBufferPtr = 0;
  s.ctrlTrajCapacitySteps = 0;
  s.ctrlTrajRecordedSteps = 0;
  s.ctrlTrajStride = 0;
}

/** Resets simulation time, nodal voltages, history currents, wave delay buffers, and control states to $t = 0$. */
export function emtResetSolver(s: EmtSolverState): void {
  s.t = 0.0;
  s.stepCount = 0;
  s.trajectoryRecordedSteps = 0;
  s.branchTrajRecordedSteps = 0;
  s.ctrlTrajRecordedSteps = 0;
  for (let i: u32 = 0; i < s.nNodes; i++) {
    store<f64>(s.bVecPtr + (((i as usize)) << 3), 0.0);
    store<f64>(s.vVecPtr + (((i as usize)) << 3), 0.0);
    store<f64>(s.vPrevPtr + (((i as usize)) << 3), 0.0);
  }
  for (let b: u32 = 0; b < s.nBranches; b++) {
    let off8 = (b as usize) << 3;
    store<f64>(s.branchIHistLPtr + off8, 0.0);
    store<f64>(s.branchIHistCPtr + off8, 0.0);
    store<f64>(s.branchCurrentPtr + off8, 0.0);
    store<f64>(s.branchVCapPtr + off8, 0.0);
    store<f64>(s.branchIPrevPtr + off8, 0.0);
    store<f64>(s.branchIHistL0Ptr + off8, 0.0);
    store<f64>(s.branchIHistC0Ptr + off8, 0.0);
    store<f64>(s.branchVCap0Ptr + off8, 0.0);
    store<f64>(s.branchIPrev0Ptr + off8, 0.0);
  }
  for (let w: u32 = 0; w < s.nWindings; w++) {
    store<f64>(s.xfmrIHistPtr + (((w as usize)) << 3), 0.0);
    store<f64>(s.xfmrCurrentPPtr + (((w as usize)) << 3), 0.0);
  }
  for (let l: u32 = 0; l < s.nLines; l++) {
    let bufLen = load<i32>(s.lineBufLenPtr + (((l as usize)) << 2));
    let bufFrom = load<usize>(s.lineBufFromPtrs + ((l as usize) * sizeof<usize>()));
    let bufTo = load<usize>(s.lineBufToPtrs + ((l as usize) * sizeof<usize>()));
    store<i32>(s.lineBufIdxPtr + (((l as usize)) << 2), 0);
    for (let k: i32 = 0; k < bufLen; k++) {
      store<f64>(bufFrom + (((k as usize)) << 3), 0.0);
      store<f64>(bufTo + (((k as usize)) << 3), 0.0);
    }
  }
  for (let fd: u32 = 0; fd < s.nFdLines; fd++) {
    let bufLen = load<i32>(s.fdBufLenPtr + (((fd as usize)) << 2));
    let bufFrom = load<usize>(s.fdBufFromPtrs + ((fd as usize) * sizeof<usize>()));
    let bufTo = load<usize>(s.fdBufToPtrs + ((fd as usize) * sizeof<usize>()));
    store<i32>(s.fdBufIdxPtr + (((fd as usize)) << 2), 0);
    store<f64>(s.fdVFromPrevPtr + (((fd as usize)) << 3), 0.0);
    store<f64>(s.fdVToPrevPtr + (((fd as usize)) << 3), 0.0);
    store<f64>(s.fdIHistFromPtr + (((fd as usize)) << 3), 0.0);
    store<f64>(s.fdIHistToPtr + (((fd as usize)) << 3), 0.0);
    for (let k: i32 = 0; k < bufLen; k++) {
      store<f64>(bufFrom + (((k as usize)) << 3), 0.0);
      store<f64>(bufTo + (((k as usize)) << 3), 0.0);
    }
    let nY = load<u32>(s.fdNYPolesPtr + (((fd as usize)) << 2));
    let yStateFrom = load<usize>(s.fdYStateFromPtrs + ((fd as usize) * sizeof<usize>()));
    let yStateTo = load<usize>(s.fdYStateToPtrs + ((fd as usize) * sizeof<usize>()));
    for (let k: u32 = 0; k < nY; k++) {
      store<f64>(yStateFrom + (((k as usize)) << 3), 0.0);
      store<f64>(yStateTo + (((k as usize)) << 3), 0.0);
    }
    let nH = load<u32>(s.fdNHPolesPtr + (((fd as usize)) << 2));
    let hStateFrom = load<usize>(s.fdHStateFromPtrs + ((fd as usize) * sizeof<usize>()));
    let hStateTo = load<usize>(s.fdHStateToPtrs + ((fd as usize) * sizeof<usize>()));
    for (let k: u32 = 0; k < nH; k++) {
      store<f64>(hStateFrom + (((k as usize)) << 3), 0.0);
      store<f64>(hStateTo + (((k as usize)) << 3), 0.0);
    }
  }
  for (let arr: u32 = 0; arr < s.nArresters; arr++) {
    store<f64>(s.arrIHistPtr + (((arr as usize)) << 3), 0.0);
    store<f64>(s.arrCurrentPtr + (((arr as usize)) << 3), 0.0);
    store<f64>(s.arrEnergyJPtr + (((arr as usize)) << 3), 0.0);
  }
  for (let cb: u32 = 0; cb < s.nCtrlBlocks; cb++) {
    let kind = load<u32>(s.ctrlKindPtr + (((cb as usize)) << 2));
    let p0 = load<f64>(s.ctrlParam0Ptr + (((cb as usize)) << 3));
    let initOut: f64 = kind == 0 ? p0 : 0.0;
    store<f64>(s.ctrlUPrevPtr + (((cb as usize)) << 3), 0.0);
    store<f64>(s.ctrlYPrevPtr + (((cb as usize)) << 3), initOut);
    store<f64>(s.ctrlIntStatePtr + (((cb as usize)) << 3), 0.0);
    store<f64>(s.ctrlOutPtr + (((cb as usize)) << 3), initOut);
    store<i32>(s.ctrlRmsIdxPtr + (((cb as usize)) << 2), 0);
    store<i32>(s.ctrlRmsCountPtr + (((cb as usize)) << 2), 0);
    store<f64>(s.ctrlRmsSqSumPtr + (((cb as usize)) << 3), 0.0);
    let rmsBufPtr = load<usize>(s.ctrlRmsBufPtrs + ((cb as usize) * sizeof<usize>()));
    let rmsWinLen = load<i32>(s.ctrlRmsWinLenPtr + (((cb as usize)) << 2));
    if (rmsBufPtr != 0 && rmsWinLen > 0) {
      for (let k: i32 = 0; k < rmsWinLen; k++) {
        store<f64>(rmsBufPtr + (((k as usize)) << 3), 0.0);
      }
    }
  }
  for (let mfd: u32 = 0; mfd < s.nModalFdLines; mfd++) {
    let iHistF = load<usize>(s.mfdIHistFromPtrs + ((mfd as usize) * sizeof<usize>()));
    let iHistT = load<usize>(s.mfdIHistToPtrs + ((mfd as usize) * sizeof<usize>()));
    for (let p: i32 = 0; p < 3; p++) {
      store<f64>(iHistF + (((p as usize)) << 3), 0.0);
      store<f64>(iHistT + (((p as usize)) << 3), 0.0);
    }
    store<f64>(s.mfdITermAPtr + (((mfd as usize)) << 3), 0.0);
    store<f64>(s.mfdITermBPtr + (((mfd as usize)) << 3), 0.0);
    store<f64>(s.mfdITermCPtr + (((mfd as usize)) << 3), 0.0);
  }
  for (let pll: u32 = 0; pll < s.nPlls; pll++) {
    let omegaNom = load<f64>(s.pllOmegaNomPtr + (((pll as usize)) << 3));
    store<f64>(s.pllThetaRadPtr + (((pll as usize)) << 3), 0.0);
    store<f64>(s.pllIntStatePtr + (((pll as usize)) << 3), 0.0);
    store<f64>(s.pllFreqHzPtr + (((pll as usize)) << 3), omegaNom / (2.0 * Math.PI));
    store<f64>(s.pllVdPuPtr + (((pll as usize)) << 3), 0.0);
    store<f64>(s.pllVqPuPtr + (((pll as usize)) << 3), 1.0);
  }
  for (let bnd: u32 = 0; bnd < s.nBoundaries; bnd++) {
    let winLen = load<i32>(s.bndWinLenPtr + (((bnd as usize)) << 2));
    let winBufPtr = load<usize>(s.bndWinBufPtrs + ((bnd as usize) * sizeof<usize>()));
    let dftSumsPtr = load<usize>(s.bndDftSumsPtrs + ((bnd as usize) * sizeof<usize>()));
    let seqOutPtr = load<usize>(s.bndSeqOutPtrs + ((bnd as usize) * sizeof<usize>()));
    store<i32>(s.bndWinIdxPtr + (((bnd as usize)) << 2), 0);
    store<i32>(s.bndWinCountPtr + (((bnd as usize)) << 2), 0);
    store<u32>(s.bndRampStepPtr + (((bnd as usize)) << 2), 0);
    for (let k: i32 = 0; k < winLen * 12; k++) {
      store<f64>(winBufPtr + (((k as usize)) << 3), 0.0);
    }
    for (let k: i32 = 0; k < 12; k++) {
      store<f64>(dftSumsPtr + (((k as usize)) << 3), 0.0);
    }
    for (let k: i32 = 0; k < 8; k++) {
      store<f64>(seqOutPtr + (((k as usize)) << 3), 0.0);
    }
  }
}

/** Allocates a contiguous linear-memory trajectory buffer capable of recording `maxSteps` time steps of `(t, v_0..v_{N-1})`. */
export function emtAllocTrajectory(s: EmtSolverState, maxSteps: u32): usize {
  let totalElements = maxSteps * s.stridePerStep;
  s.trajectoryBufferPtr = atomicChunkAlloc(totalElements * sizeof<f64>());
  s.trajectoryCapacitySteps = maxSteps;
  s.trajectoryRecordedSteps = 0;
  return s.trajectoryBufferPtr;
}

/** Computes total branch current trajectory channels per step across all apparatus. */
export function emtGetBranchTrajectoryStride(s: EmtSolverState): u32 {
  return (
    s.nBranches +
    s.nWindings +
    s.nBreakers +
    s.nArresters +
    3 * s.nMachines +
    3 * s.nIndMachines +
    3 * s.nConverters +
    3 * s.nModalFdLines
  );
}

/** Allocates a contiguous linear-memory buffer recording all branch/element currents for `maxSteps`. */
export function emtAllocBranchTrajectory(s: EmtSolverState, maxSteps: u32): usize {
  let stride = emtGetBranchTrajectoryStride(s);
  s.branchTrajStride = stride;
  s.branchTrajCapacitySteps = maxSteps;
  s.branchTrajRecordedSteps = 0;
  if (stride == 0 || maxSteps == 0) {
    s.branchTrajBufferPtr = 0;
    return 0;
  }
  s.branchTrajBufferPtr = atomicChunkAlloc(maxSteps * stride * sizeof<f64>());
  return s.branchTrajBufferPtr;
}

/** Allocates a contiguous linear-memory buffer recording all CSMF control block outputs for `maxSteps`. */
export function emtAllocCtrlTrajectory(s: EmtSolverState, maxSteps: u32): usize {
  let stride = s.nCtrlBlocks;
  s.ctrlTrajStride = stride;
  s.ctrlTrajCapacitySteps = maxSteps;
  s.ctrlTrajRecordedSteps = 0;
  if (stride == 0 || maxSteps == 0) {
    s.ctrlTrajBufferPtr = 0;
    return 0;
  }
  s.ctrlTrajBufferPtr = atomicChunkAlloc(maxSteps * stride * sizeof<f64>());
  return s.ctrlTrajBufferPtr;
}

/** Records nodal voltages, branch/apparatus currents, and CSMF control signals for step `t`. */
export function emtRecordTrajectories(
  s: EmtSolverState,
  n: u32,
  t: f64,
  vVec: UnmanagedFloat64Array
): void {
  if (s.trajectoryBufferPtr != 0 && s.trajectoryRecordedSteps < s.trajectoryCapacitySteps) {
    let offset = (s.trajectoryRecordedSteps * s.stridePerStep) as usize;
    let ptr = s.trajectoryBufferPtr + (offset << 3);
    store<f64>(ptr, t);
    for (let i: u32 = 0; i < n; i++) {
      store<f64>(ptr + (((i + 1) as usize) << 3), vVec[i]);
    }
    s.trajectoryRecordedSteps++;
  }

  if (s.branchTrajBufferPtr != 0 && s.branchTrajRecordedSteps < s.branchTrajCapacitySteps) {
    let ptr = s.branchTrajBufferPtr + (((s.branchTrajRecordedSteps * s.branchTrajStride) as usize) << 3);
    let cIdx: usize = 0;
    for (let b: u32 = 0; b < s.nBranches; b++) {
      store<f64>(ptr + (cIdx++ << 3), load<f64>(s.branchCurrentPtr + (((b as usize)) << 3)));
    }
    for (let w: u32 = 0; w < s.nWindings; w++) {
      store<f64>(ptr + (cIdx++ << 3), load<f64>(s.xfmrCurrentPPtr + (((w as usize)) << 3)));
    }
    for (let brk: u32 = 0; brk < s.nBreakers; brk++) {
      store<f64>(ptr + (cIdx++ << 3), load<f64>(s.brkCurrentPtr + (((brk as usize)) << 3)));
    }
    for (let arr: u32 = 0; arr < s.nArresters; arr++) {
      store<f64>(ptr + (cIdx++ << 3), load<f64>(s.arrCurrentPtr + (((arr as usize)) << 3)));
    }
    for (let m: u32 = 0; m < s.nMachines; m++) {
      let off8 = (m as usize) << 3;
      store<f64>(ptr + (cIdx++ << 3), load<f64>(s.macITermAPtr + off8));
      store<f64>(ptr + (cIdx++ << 3), load<f64>(s.macITermBPtr + off8));
      store<f64>(ptr + (cIdx++ << 3), load<f64>(s.macITermCPtr + off8));
    }
    for (let im: u32 = 0; im < s.nIndMachines; im++) {
      let off8 = (im as usize) << 3;
      store<f64>(ptr + (cIdx++ << 3), load<f64>(s.indITermAPtr + off8));
      store<f64>(ptr + (cIdx++ << 3), load<f64>(s.indITermBPtr + off8));
      store<f64>(ptr + (cIdx++ << 3), load<f64>(s.indITermCPtr + off8));
    }
    for (let conv: u32 = 0; conv < s.nConverters; conv++) {
      let off8 = (conv as usize) << 3;
      store<f64>(ptr + (cIdx++ << 3), load<f64>(s.convITermAPtr + off8));
      store<f64>(ptr + (cIdx++ << 3), load<f64>(s.convITermBPtr + off8));
      store<f64>(ptr + (cIdx++ << 3), load<f64>(s.convITermCPtr + off8));
    }
    for (let mfd: u32 = 0; mfd < s.nModalFdLines; mfd++) {
      let off8 = (mfd as usize) << 3;
      store<f64>(ptr + (cIdx++ << 3), load<f64>(s.mfdITermAPtr + off8));
      store<f64>(ptr + (cIdx++ << 3), load<f64>(s.mfdITermBPtr + off8));
      store<f64>(ptr + (cIdx++ << 3), load<f64>(s.mfdITermCPtr + off8));
    }
    s.branchTrajRecordedSteps++;
  }

  if (s.ctrlTrajBufferPtr != 0 && s.ctrlTrajRecordedSteps < s.ctrlTrajCapacitySteps) {
    let ptr = s.ctrlTrajBufferPtr + (((s.ctrlTrajRecordedSteps * s.ctrlTrajStride) as usize) << 3);
    for (let cb: u32 = 0; cb < s.nCtrlBlocks; cb++) {
      store<f64>(ptr + (((cb as usize)) << 3), load<f64>(s.ctrlOutPtr + (((cb as usize)) << 3)));
    }
    s.ctrlTrajRecordedSteps++;
  }
}
