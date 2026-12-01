// SPDX-License-Identifier: AGPL-3.0-or-later

import { luFactor } from "../matrix";
import { EMT_SOURCE_TYPE_AC_CURRENT, EMT_SOURCE_TYPE_DC_CURRENT } from "./emt_constants";

/**
 * Unmanaged linear-memory layout and primitive dense-matrix / stamping helpers for `WasmEmtSolver`.
 * Field order is preserved verbatim to maintain exact C-ABI memory layout compatibility.
 */
@unmanaged
export class EmtSolverState {
  nNodes: u32;
  nBranches: u32;
  maxBranches: u32;
  nSources: u32;
  maxSources: u32;
  nLines: u32;
  maxLines: u32;
  nWindings: u32;
  maxWindings: u32;
  nFaults: u32;
  maxFaults: u32;
  nBreakers: u32;
  maxBreakers: u32;
  nSatCores: u32;
  maxSatCores: u32;
  nArresters: u32;
  maxArresters: u32;
  nMachines: u32;
  maxMachines: u32;
  nConverters: u32;
  maxConverters: u32;
  nIndMachines: u32;
  maxIndMachines: u32;
  nFdLines: u32;
  maxFdLines: u32;
  nModalFdLines: u32;
  maxModalFdLines: u32;
  nCtrlBlocks: u32;
  maxCtrlBlocks: u32;
  nPlls: u32;
  maxPlls: u32;
  nBoundaries: u32;
  maxBoundaries: u32;
  nExtPorts: u32;
  maxExtPorts: u32;

  dt: f64;
  t: f64;
  stepCount: u32;
  factorizationCount: u32;
  maxNonlinearIterations: u32;
  nonlinearToleranceVolts: f64;
  totalNonlinearIterations: u32;
  enableCda: bool;
  enableInterpolation: bool;
  tmpArrI: f64;
  tmpArrG: f64;
  tmpNlmUpper: f64;
  tmpNlmLower: f64;

  // Conductance matrix [G] (dense nNodes * nNodes)
  gDensePtr: usize;
  // Factored LU matrix (dense nNodes * nNodes)
  luFactoredPtr: usize;
  luPivPtr: usize;       // Int32Array[nNodes]
  luScalePtr: usize;     // Float64Array[nNodes]
  luScratchPtr: usize;   // Float64Array[nNodes]
  isFactorized: bool;

  // Working state vectors
  bVecPtr: usize;        // Float64Array[nNodes] - Current RHS (i_inj - i_hist)
  bBaseVecPtr: usize;    // Float64Array[nNodes] - Linear base RHS before non-linear iteration
  vVecPtr: usize;        // Float64Array[nNodes] - Node voltages solution v(t)
  vIterPtr: usize;       // Float64Array[nNodes] - Candidate non-linear iteration voltages
  vPrevPtr: usize;       // Float64Array[nNodes] - Previous step node voltages v(t - dt)

  // Branch data
  branchFromPtr: usize;      // Int32Array[maxBranches]
  branchToPtr: usize;        // Int32Array[maxBranches]
  branchTypePtr: usize;      // Uint32Array[maxBranches]
  branchGLPtr: usize;        // Float64Array[maxBranches]
  branchAlphaLPtr: usize;    // Float64Array[maxBranches]
  branchGCPtr: usize;        // Float64Array[maxBranches]
  branchGRPtr: usize;        // Float64Array[maxBranches]
  branchGTotalPtr: usize;    // Float64Array[maxBranches]
  branchIHistLPtr: usize;    // Float64Array[maxBranches]
  branchIHistCPtr: usize;    // Float64Array[maxBranches]
  branchCurrentPtr: usize;   // Float64Array[maxBranches]
  branchRPtr: usize;         // Float64Array[maxBranches]
  branchLPtr: usize;         // Float64Array[maxBranches]
  branchCPtr: usize;         // Float64Array[maxBranches]
  branchVCapPtr: usize;      // Float64Array[maxBranches]
  branchIPrevPtr: usize;     // Float64Array[maxBranches]
  branchIsSeriesPtr: usize;  // Uint32Array[maxBranches]
  branchHasZeroSeqPtr: usize;// Uint32Array[maxBranches]
  branchPhaseIdxPtr: usize;  // Uint32Array[maxBranches]
  branchBaseIdxPtr: usize;   // Int32Array[maxBranches]
  branchR0Ptr: usize;        // Float64Array[maxBranches]
  branchL0Ptr: usize;        // Float64Array[maxBranches]
  branchC0Ptr: usize;        // Float64Array[maxBranches]
  branchGL0Ptr: usize;       // Float64Array[maxBranches]
  branchAlphaL0Ptr: usize;   // Float64Array[maxBranches]
  branchGC0Ptr: usize;       // Float64Array[maxBranches]
  branchGR0Ptr: usize;       // Float64Array[maxBranches]
  branchGTotal0Ptr: usize;   // Float64Array[maxBranches]
  branchGMutualPtr: usize;   // Float64Array[maxBranches]
  branchIHistL0Ptr: usize;   // Float64Array[maxBranches]
  branchIHistC0Ptr: usize;   // Float64Array[maxBranches]
  branchVCap0Ptr: usize;     // Float64Array[maxBranches]
  branchIPrev0Ptr: usize;    // Float64Array[maxBranches]

  // Source data
  sourceNodePtr: usize;      // Int32Array[maxSources]
  sourceTypePtr: usize;      // Uint32Array[maxSources]
  sourceVPeakPtr: usize;     // Float64Array[maxSources]
  sourceOmegaPtr: usize;     // Float64Array[maxSources]
  sourcePhasePtr: usize;     // Float64Array[maxSources]
  sourceGPtr: usize;         // Float64Array[maxSources]

  // Bergeron Traveling-Wave Line data
  lineFromPtr: usize;        // Int32Array[maxLines]
  lineToPtr: usize;          // Int32Array[maxLines]
  lineGcPtr: usize;          // Float64Array[maxLines]
  lineEtaPtr: usize;         // Float64Array[maxLines]
  lineDelayStepsPtr: usize;  // Int32Array[maxLines]
  lineDelayFracPtr: usize;   // Float64Array[maxLines]
  lineBufLenPtr: usize;      // Int32Array[maxLines]
  lineBufIdxPtr: usize;      // Int32Array[maxLines]
  lineBufFromPtrs: usize;    // usize[maxLines]
  lineBufToPtrs: usize;      // usize[maxLines]

  // 4-Terminal Coupled Transformer Winding data
  xfmrPPosPtr: usize;        // Int32Array[maxWindings]
  xfmrPNegPtr: usize;        // Int32Array[maxWindings]
  xfmrSPosPtr: usize;        // Int32Array[maxWindings]
  xfmrSNegPtr: usize;        // Int32Array[maxWindings]
  xfmrGLeakagePtr: usize;    // Float64Array[maxWindings]
  xfmrAlphaLPtr: usize;      // Float64Array[maxWindings]
  xfmrTurnsRatioPtr: usize;  // Float64Array[maxWindings]
  xfmrIHistPtr: usize;       // Float64Array[maxWindings]
  xfmrCurrentPPtr: usize;    // Float64Array[maxWindings]

  // Time-Switched Fault data
  faultNodeAPtr: usize;      // Int32Array[maxFaults]
  faultNodeBPtr: usize;      // Int32Array[maxFaults]
  faultStartSecPtr: usize;   // Float64Array[maxFaults]
  faultEndSecPtr: usize;     // Float64Array[maxFaults]
  faultGPtr: usize;          // Float64Array[maxFaults]
  faultActivePtr: usize;     // Uint32Array[maxFaults]

  // Circuit Breaker Pole data (with current zero-crossing & sub-step interpolation)
  brkFromPtr: usize;         // Int32Array[maxBreakers]
  brkToPtr: usize;           // Int32Array[maxBreakers]
  brkGClosedPtr: usize;      // Float64Array[maxBreakers]
  brkGOpenPtr: usize;        // Float64Array[maxBreakers]
  brkGCurrentPtr: usize;     // Float64Array[maxBreakers]
  brkOpenTimePtr: usize;     // Float64Array[maxBreakers]
  brkCloseTimePtr: usize;    // Float64Array[maxBreakers]
  brkChopAmpPtr: usize;      // Float64Array[maxBreakers]
  brkCurrentPtr: usize;      // Float64Array[maxBreakers]
  brkStatePtr: usize;        // Uint32Array[maxBreakers] (0=open, 1=closed, 2=pendingOpen, 3=cleared)
  brkIsDiodePtr: usize;      // Uint32Array[maxBreakers] (0=breaker, 1=ideal diode)
  brkPendingClosePtr: usize; // Uint32Array[maxBreakers] (0=no, 1=pendingClose)

  // Non-Linear Saturable Core data
  satNodePtr: usize;         // Int32Array[maxSatCores]
  satLUnsatPtr: usize;       // Float64Array[maxSatCores]
  satLSatPtr: usize;         // Float64Array[maxSatCores]
  satKneeFluxPtr: usize;     // Float64Array[maxSatCores]
  satFluxPtr: usize;         // Float64Array[maxSatCores]
  satVPrevPtr: usize;        // Float64Array[maxSatCores]
  satGCurrentPtr: usize;     // Float64Array[maxSatCores]
  satIHistPtr: usize;        // Float64Array[maxSatCores]

  // Non-Linear MOV Surge Arrester data (IEEE Std C62.22 piecewise V-I or 3-segment power law)
  arrFromPtr: usize;         // Int32Array[maxArresters]
  arrToPtr: usize;           // Int32Array[maxArresters]
  arrVRefPtr: usize;         // Float64Array[maxArresters]
  arrGCurrentPtr: usize;     // Float64Array[maxArresters]
  arrIHistPtr: usize;        // Float64Array[maxArresters]
  arrCurrentPtr: usize;      // Float64Array[maxArresters]
  arrEnergyJPtr: usize;      // Float64Array[maxArresters]
  arrUsePowerLawPtr: usize;  // Uint32Array[maxArresters]
  arrIRefAmpPtr: usize;      // Float64Array[maxArresters]
  arrAlphaLeakPtr: usize;    // Float64Array[maxArresters]
  arrAlphaClampPtr: usize;   // Float64Array[maxArresters]
  arrAlphaUpturnPtr: usize;  // Float64Array[maxArresters]
  arrGLeakagePtr: usize;     // Float64Array[maxArresters]

  // 6th-Order Subtransient Park d-q Synchronous Machine data
  macNodeAPtr: usize;        // Int32Array[maxMachines]
  macNodeBPtr: usize;        // Int32Array[maxMachines]
  macNodeCPtr: usize;        // Int32Array[maxMachines]
  macVBasePeakPtr: usize;    // Float64Array[maxMachines]
  macIBasePeakPtr: usize;    // Float64Array[maxMachines]
  macOmegaSyncPtr: usize;    // Float64Array[maxMachines]
  macGSubPtr: usize;         // Float64Array[maxMachines]
  macXdPtr: usize;           // Float64Array[maxMachines]
  macXqPtr: usize;           // Float64Array[maxMachines]
  macXdPrimePtr: usize;      // Float64Array[maxMachines]
  macXqPrimePtr: usize;      // Float64Array[maxMachines]
  macXdSubPtr: usize;        // Float64Array[maxMachines]
  macTd0PrimePtr: usize;     // Float64Array[maxMachines]
  macTq0PrimePtr: usize;     // Float64Array[maxMachines]
  macTd0SubPtr: usize;       // Float64Array[maxMachines]
  macTq0SubPtr: usize;       // Float64Array[maxMachines]
  macHInertiaPtr: usize;     // Float64Array[maxMachines]
  macDampingPtr: usize;      // Float64Array[maxMachines]
  macPmPuPtr: usize;         // Float64Array[maxMachines]
  macEfPuPtr: usize;         // Float64Array[maxMachines]
  macDeltaRadPtr: usize;     // Float64Array[maxMachines]
  macOmegaPuPtr: usize;      // Float64Array[maxMachines]
  macEqPrimePtr: usize;      // Float64Array[maxMachines]
  macEdPrimePtr: usize;      // Float64Array[maxMachines]
  macEqSubPtr: usize;        // Float64Array[maxMachines]
  macEdSubPtr: usize;        // Float64Array[maxMachines]
  macTePuPtr: usize;         // Float64Array[maxMachines]
  macITermAPtr: usize;       // Float64Array[maxMachines]
  macITermBPtr: usize;       // Float64Array[maxMachines]
  macITermCPtr: usize;       // Float64Array[maxMachines]

  // Power Electronics Converter Bridge data (0=vsc_pwm, 1=lcc_6pulse, 2=mmc_thevenin)
  convNodeAPtr: usize;       // Int32Array[maxConverters]
  convNodeBPtr: usize;       // Int32Array[maxConverters]
  convNodeCPtr: usize;       // Int32Array[maxConverters]
  convTopologyPtr: usize;    // Uint32Array[maxConverters]
  convVBasePeakPtr: usize;   // Float64Array[maxConverters]
  convVdcVoltsPtr: usize;    // Float64Array[maxConverters]
  convVdcNomVoltsPtr: usize; // Float64Array[maxConverters]
  convOmegaSyncPtr: usize;   // Float64Array[maxConverters]
  convGFilterPtr: usize;     // Float64Array[maxConverters]
  convAlphaFilterPtr: usize; // Float64Array[maxConverters]
  convCarrierFreqPtr: usize; // Float64Array[maxConverters]
  convAlphaRadPtr: usize;    // Float64Array[maxConverters]
  convDeltaRadPtr: usize;    // Float64Array[maxConverters]
  convModIndexPtr: usize;    // Float64Array[maxConverters]
  convNumSmPtr: usize;       // Uint32Array[maxConverters]
  convCSmPtr: usize;         // Float64Array[maxConverters]
  convLArmPtr: usize;        // Float64Array[maxConverters]
  convRArmPtr: usize;        // Float64Array[maxConverters]
  convLCommPtr: usize;       // Float64Array[maxConverters]
  convCDcPtr: usize;         // Float64Array[maxConverters]
  convGDcLoadPtr: usize;     // Float64Array[maxConverters]
  convIDcExtPtr: usize;      // Float64Array[maxConverters]
  convEnableCcscPtr: usize;  // Uint32Array[maxConverters]
  convVcAvgPtr: usize;       // Float64Array[maxConverters]
  convPllThetaPtr: usize;    // Float64Array[maxConverters]
  convIDcAmpPtr: usize;      // Float64Array[maxConverters]
  convPAcWattsPtr: usize;    // Float64Array[maxConverters]
  convDutyAPtr: usize;       // Float64Array[maxConverters]
  convOverlapRadPtr: usize;  // Float64Array[maxConverters]
  convActiveSmUpperAPtr: usize; // Uint32Array[maxConverters]
  convSmSpreadPctPtr: usize; // Float64Array[maxConverters]
  convVCapUpperPtrs: usize;  // usize[maxConverters] -> Float64Array[3]
  convVCapLowerPtrs: usize;  // usize[maxConverters] -> Float64Array[3]
  convICircPtrs: usize;      // usize[maxConverters] -> Float64Array[3]
  convIHistFilterPtrs: usize;// usize[maxConverters] -> Float64Array[3]
  convIInjAPtr: usize;       // Float64Array[maxConverters]
  convIInjBPtr: usize;       // Float64Array[maxConverters]
  convIInjCPtr: usize;       // Float64Array[maxConverters]
  convITermAPtr: usize;      // Float64Array[maxConverters]
  convITermBPtr: usize;      // Float64Array[maxConverters]
  convITermCPtr: usize;      // Float64Array[maxConverters]

  // 5th-Order Krause d-q Induction Machine & Type-3 DFIG Crowbar data
  indNodeAPtr: usize;        // Int32Array[maxIndMachines]
  indNodeBPtr: usize;        // Int32Array[maxIndMachines]
  indNodeCPtr: usize;        // Int32Array[maxIndMachines]
  indVBasePeakPtr: usize;    // Float64Array[maxIndMachines]
  indOmegaSyncPtr: usize;    // Float64Array[maxIndMachines]
  indGEqPtr: usize;          // Float64Array[maxIndMachines]
  indRsPuPtr: usize;         // Float64Array[maxIndMachines]
  indXsPuPtr: usize;         // Float64Array[maxIndMachines]
  indXmPuPtr: usize;         // Float64Array[maxIndMachines]
  indRrPuPtr: usize;         // Float64Array[maxIndMachines]
  indXrPuPtr: usize;         // Float64Array[maxIndMachines]
  indXPrimePtr: usize;       // Float64Array[maxIndMachines]
  indT0PrimePtr: usize;      // Float64Array[maxIndMachines]
  indHInertiaPtr: usize;     // Float64Array[maxIndMachines]
  indDampingPtr: usize;      // Float64Array[maxIndMachines]
  indTmLoadPuPtr: usize;     // Float64Array[maxIndMachines]
  indCrowbarThPtr: usize;    // Float64Array[maxIndMachines]
  indCrowbarResPtr: usize;   // Float64Array[maxIndMachines]
  indVRotorDPtr: usize;      // Float64Array[maxIndMachines]
  indVRotorQPtr: usize;      // Float64Array[maxIndMachines]
  indIsDfigPtr: usize;       // Uint32Array[maxIndMachines]
  indCrowbarActivePtr: usize;// Uint32Array[maxIndMachines]
  indOmegaRPuPtr: usize;     // Float64Array[maxIndMachines]
  indEdPrimePtr: usize;      // Float64Array[maxIndMachines]
  indEqPrimePtr: usize;      // Float64Array[maxIndMachines]
  indTePuPtr: usize;         // Float64Array[maxIndMachines]
  indRotorIMagPtr: usize;    // Float64Array[maxIndMachines]
  indITermAPtr: usize;       // Float64Array[maxIndMachines]
  indITermBPtr: usize;       // Float64Array[maxIndMachines]
  indITermCPtr: usize;       // Float64Array[maxIndMachines]

  // Marti / Gustavsen Rational Pole-Residue Frequency-Dependent Transmission Line (FD-Line) data
  fdFromPtr: usize;          // Int32Array[maxFdLines]
  fdToPtr: usize;            // Int32Array[maxFdLines]
  fdGInfPtr: usize;          // Float64Array[maxFdLines]
  fdGEqPtr: usize;           // Float64Array[maxFdLines]
  fdDelayStepsPtr: usize;    // Int32Array[maxFdLines]
  fdDelayFracPtr: usize;     // Float64Array[maxFdLines]
  fdBufLenPtr: usize;        // Int32Array[maxFdLines]
  fdBufIdxPtr: usize;        // Int32Array[maxFdLines]
  fdBufFromPtrs: usize;      // usize[maxFdLines]
  fdBufToPtrs: usize;        // usize[maxFdLines]
  fdVFromPrevPtr: usize;     // Float64Array[maxFdLines]
  fdVToPrevPtr: usize;       // Float64Array[maxFdLines]
  fdIHistFromPtr: usize;     // Float64Array[maxFdLines]
  fdIHistToPtr: usize;       // Float64Array[maxFdLines]
  fdNYPolesPtr: usize;       // Uint32Array[maxFdLines]
  fdNHPolesPtr: usize;       // Uint32Array[maxFdLines]
  fdMaxYPolesPtr: usize;     // Uint32Array[maxFdLines]
  fdMaxHPolesPtr: usize;     // Uint32Array[maxFdLines]
  fdYAlphaPtrs: usize;       // usize[maxFdLines]
  fdYBetaPtrs: usize;        // usize[maxFdLines]
  fdYGammaPtrs: usize;       // usize[maxFdLines]
  fdYStateFromPtrs: usize;   // usize[maxFdLines]
  fdYStateToPtrs: usize;     // usize[maxFdLines]
  fdHAlphaPtrs: usize;       // usize[maxFdLines]
  fdHBetaPtrs: usize;        // usize[maxFdLines]
  fdHGammaPtrs: usize;       // usize[maxFdLines]
  fdHStateFromPtrs: usize;   // usize[maxFdLines]
  fdHStateToPtrs: usize;     // usize[maxFdLines]
  fdIsModalInternalPtr: usize; // Uint32Array[maxFdLines]

  // 3-Phase Coupled Modal FD-Line data (Clarke transform over 3 single-phase FD lines)
  mfdFromAPtr: usize;        // Int32Array[maxModalFdLines]
  mfdFromBPtr: usize;        // Int32Array[maxModalFdLines]
  mfdFromCPtr: usize;        // Int32Array[maxModalFdLines]
  mfdToAPtr: usize;          // Int32Array[maxModalFdLines]
  mfdToBPtr: usize;          // Int32Array[maxModalFdLines]
  mfdToCPtr: usize;          // Int32Array[maxModalFdLines]
  mfdMode0IdxPtr: usize;     // Uint32Array[maxModalFdLines]
  mfdModeAlphaIdxPtr: usize; // Uint32Array[maxModalFdLines]
  mfdModeBetaIdxPtr: usize;  // Uint32Array[maxModalFdLines]
  mfdGSelfPtr: usize;        // Float64Array[maxModalFdLines]
  mfdGMutualPtr: usize;      // Float64Array[maxModalFdLines]
  mfdIHistFromPtrs: usize;   // usize[maxModalFdLines] -> Float64Array[3]
  mfdIHistToPtrs: usize;     // usize[maxModalFdLines] -> Float64Array[3]
  mfdITermAPtr: usize;       // Float64Array[maxModalFdLines]
  mfdITermBPtr: usize;       // Float64Array[maxModalFdLines]
  mfdITermCPtr: usize;       // Float64Array[maxModalFdLines]

  // CSMF Control Block Graph data
  ctrlKindPtr: usize;        // Uint32Array[maxCtrlBlocks]
  ctrlIn0Ptr: usize;         // Int32Array[maxCtrlBlocks]
  ctrlIn1Ptr: usize;         // Int32Array[maxCtrlBlocks]
  ctrlParam0Ptr: usize;      // Float64Array[maxCtrlBlocks]
  ctrlParam1Ptr: usize;      // Float64Array[maxCtrlBlocks]
  ctrlParam2Ptr: usize;      // Float64Array[maxCtrlBlocks]
  ctrlMinOutPtr: usize;      // Float64Array[maxCtrlBlocks]
  ctrlMaxOutPtr: usize;      // Float64Array[maxCtrlBlocks]
  ctrlExtIn0Ptr: usize;      // Float64Array[maxCtrlBlocks]
  ctrlExtIn1Ptr: usize;      // Float64Array[maxCtrlBlocks]
  ctrlUPrevPtr: usize;       // Float64Array[maxCtrlBlocks]
  ctrlYPrevPtr: usize;       // Float64Array[maxCtrlBlocks]
  ctrlIntStatePtr: usize;    // Float64Array[maxCtrlBlocks]
  ctrlOutPtr: usize;         // Float64Array[maxCtrlBlocks]
  ctrlSensorKindPtr: usize;  // Uint32Array[maxCtrlBlocks] (0=rlc, 1=breaker, 2=xfmr, 3=node)
  ctrlSensorModePtr: usize;  // Uint32Array[maxCtrlBlocks] (0=instant, 1=peak, 2=rms)
  ctrlRmsWinLenPtr: usize;   // Int32Array[maxCtrlBlocks]
  ctrlRmsIdxPtr: usize;      // Int32Array[maxCtrlBlocks]
  ctrlRmsCountPtr: usize;    // Int32Array[maxCtrlBlocks]
  ctrlRmsSqSumPtr: usize;    // Float64Array[maxCtrlBlocks]
  ctrlRmsBufPtrs: usize;     // usize[maxCtrlBlocks]
  ctrlActTypePtr: usize;     // Uint32Array[maxCtrlBlocks] (0=none, 1=breaker_trip, 2=breaker_status, 3=source_v_kv)
  ctrlActTargetPtr: usize;   // Int32Array[maxCtrlBlocks]

  // External Norton Injection Ports (FMU IBR / Custom Co-Sim)
  extPortNodePtr: usize;     // Int32Array[maxExtPorts]
  extPortGEqPtr: usize;      // Float64Array[maxExtPorts]
  extPortIInjPtr: usize;     // Float64Array[maxExtPorts]

  // 3-Phase Synchronous Reference Frame PLL (SRF-PLL) data
  pllNodeAPtr: usize;        // Int32Array[maxPlls]
  pllNodeBPtr: usize;        // Int32Array[maxPlls]
  pllNodeCPtr: usize;        // Int32Array[maxPlls]
  pllVBasePeakPtr: usize;    // Float64Array[maxPlls]
  pllOmegaNomPtr: usize;     // Float64Array[maxPlls]
  pllKpPtr: usize;           // Float64Array[maxPlls]
  pllKiPtr: usize;           // Float64Array[maxPlls]
  pllThetaRadPtr: usize;     // Float64Array[maxPlls]
  pllIntStatePtr: usize;     // Float64Array[maxPlls]
  pllFreqHzPtr: usize;       // Float64Array[maxPlls]
  pllVdPuPtr: usize;         // Float64Array[maxPlls]
  pllVqPuPtr: usize;         // Float64Array[maxPlls]

  // Hybrid EMT-TS Boundary Norton + Sliding-Window Fundamental DFT data
  bndNodeAPtr: usize;        // Int32Array[maxBoundaries]
  bndNodeBPtr: usize;        // Int32Array[maxBoundaries]
  bndNodeCPtr: usize;        // Int32Array[maxBoundaries]
  bndGThevPtr: usize;        // Float64Array[maxBoundaries]
  bndOmegaPtr: usize;        // Float64Array[maxBoundaries]
  bndIMagStartAPtr: usize;   // Float64Array[maxBoundaries]
  bndIMagEndAPtr: usize;     // Float64Array[maxBoundaries]
  bndIAngStartAPtr: usize;   // Float64Array[maxBoundaries]
  bndIAngEndAPtr: usize;     // Float64Array[maxBoundaries]
  bndIMagStartBPtr: usize;   // Float64Array[maxBoundaries]
  bndIMagEndBPtr: usize;     // Float64Array[maxBoundaries]
  bndIAngStartBPtr: usize;   // Float64Array[maxBoundaries]
  bndIAngEndBPtr: usize;     // Float64Array[maxBoundaries]
  bndIMagStartCPtr: usize;   // Float64Array[maxBoundaries]
  bndIMagEndCPtr: usize;     // Float64Array[maxBoundaries]
  bndIAngStartCPtr: usize;   // Float64Array[maxBoundaries]
  bndIAngEndCPtr: usize;     // Float64Array[maxBoundaries]
  bndRampStepPtr: usize;     // Uint32Array[maxBoundaries]
  bndRampTotalPtr: usize;    // Uint32Array[maxBoundaries]
  bndWinLenPtr: usize;       // Int32Array[maxBoundaries]
  bndWinIdxPtr: usize;       // Int32Array[maxBoundaries]
  bndWinCountPtr: usize;     // Int32Array[maxBoundaries]
  bndWinBufPtrs: usize;      // usize[maxBoundaries] (Float64Array[winLen * 12])
  bndDftSumsPtrs: usize;     // usize[maxBoundaries] (Float64Array[12])
  bndSeqOutPtrs: usize;      // usize[maxBoundaries] (Float64Array[8]: V1r, V1i, V2r, V2i, V0r, V0i, I1r, I1i)

  // Trajectory recording buffer in linear memory (zero-copy streaming)
  trajectoryBufferPtr: usize;
  trajectoryCapacitySteps: u32;
  trajectoryRecordedSteps: u32;
  stridePerStep: u32;        // 1 (time) + nNodes

  // Branch current trajectory buffer in linear memory
  branchTrajBufferPtr: usize;
  branchTrajCapacitySteps: u32;
  branchTrajRecordedSteps: u32;
  branchTrajStride: u32;

  // Control signal trajectory buffer in linear memory
  ctrlTrajBufferPtr: usize;
  ctrlTrajCapacitySteps: u32;
  ctrlTrajRecordedSteps: u32;
  ctrlTrajStride: u32;

  /** Returns the byte allocation size for the Bergeron line buffer length array. */
  @inline
  lineMaxAlloc(): u32 {
    return this.maxLines * sizeof<i32>();
  }

  /** Adds `delta` to entry `(r, c)` of the dense nodal conductance matrix $[G]$. */
  @inline
  addG(r: u32, c: u32, delta: f64): void {
    let ptr = this.gDensePtr + ((((r * this.nNodes + c) as usize)) << 3);
    store<f64>(ptr, load<f64>(ptr) + delta);
  }

  /** Bounds-checked helper that adds `delta` to $G_{r,c}$ when both node indices are non-ground ($\ge 0$). */
  @inline
  addGChecked(r: i32, c: i32, delta: f64): void {
    let n = this.nNodes;
    if (r >= 0 && (r as u32) < n && c >= 0 && (c as u32) < n) {
      this.addG(r as u32, c as u32, delta);
    }
  }

  /** Stamps a two-terminal conductance `g` between nodes `i` and `j` into $[G]$. */
  stampConductance(i: i32, j: i32, g: f64): void {
    let n = this.nNodes;
    if (i >= 0 && (i as u32) < n) {
      this.addG(i as u32, i as u32, g);
    }
    if (j >= 0 && (j as u32) < n) {
      this.addG(j as u32, j as u32, g);
    }
    if (i >= 0 && j >= 0 && (i as u32) < n && (j as u32) < n) {
      this.addG(i as u32, j as u32, -g);
      this.addG(j as u32, i as u32, -g);
    }
  }

  /** Stamps a grounded shunt conductance `g` at node `i` into $[G]$. */
  stampShunt(i: i32, g: f64): void {
    let n = this.nNodes;
    if (i >= 0 && (i as u32) < n) {
      this.addG(i as u32, i as u32, g);
    }
  }

  /** Stamps a 4-terminal coupled transformer winding with leakage conductance `g` and turns ratio `a` into $[G]$. */
  stampTransformer(pPos: i32, pNeg: i32, sPos: i32, sNeg: i32, g: f64, a: f64): void {
    this.stampConductance(pPos, pNeg, g);
    this.stampConductance(sPos, sNeg, a * a * g);
    let ag = a * g;
    this.addGChecked(pPos, sPos, -ag);
    this.addGChecked(sPos, pPos, -ag);
    this.addGChecked(pPos, sNeg, ag);
    this.addGChecked(sNeg, pPos, ag);
    this.addGChecked(pNeg, sPos, ag);
    this.addGChecked(sPos, pNeg, ag);
    this.addGChecked(pNeg, sNeg, -ag);
    this.addGChecked(sNeg, pNeg, -ag);
  }

  /** Copies the current nodal conductance matrix $[G]$ and computes its LU factorization with partial pivoting. */
  factorizeCurrentG(): bool {
    let n = this.nNodes;
    let matSize = n * n;
    for (let i: u32 = 0; i < matSize; i++) {
      let offset = (i as usize) << 3;
      store<f64>(this.luFactoredPtr + offset, load<f64>(this.gDensePtr + offset));
    }
    let ok = luFactor(
      this.luFactoredPtr as u32,
      this.luPivPtr as u32,
      this.luScalePtr as u32,
      n
    );
    this.isFactorized = ok;
    if (ok) this.factorizationCount++;
    return ok;
  }

  /** Updates peak voltage magnitude (kV) for voltage source `srcIdx`. */
  setSourceVPeakKv(srcIdx: u32, vPeakKv: f64): void {
    if (srcIdx >= this.nSources) return;
    let type = load<u32>(this.sourceTypePtr + (((srcIdx as usize)) << 2));
    let isCurrent = type == EMT_SOURCE_TYPE_AC_CURRENT || type == EMT_SOURCE_TYPE_DC_CURRENT;
    store<f64>(this.sourceVPeakPtr + (((srcIdx as usize)) << 3), isCurrent ? vPeakKv : vPeakKv * 1000.0);
  }
}
