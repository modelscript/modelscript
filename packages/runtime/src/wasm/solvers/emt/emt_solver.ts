// SPDX-License-Identifier: AGPL-3.0-or-later

import { UnmanagedFloat64Array } from "../../core/array";
import { luSolve } from "../matrix";
import { EmtSolverState } from "./emt_state";
import {
  emtAllocBranchTrajectory,
  emtAllocCtrlTrajectory,
  emtAllocTrajectory,
  emtGetBranchTrajectoryStride,
  emtInitSolver,
  emtRecordTrajectories,
  emtResetSolver,
} from "./emt_init";
import { emtBuildAndFactorize } from "./emt_matrix";
import {
  emtAddBranch,
  emtAddBreaker,
  emtAddExternalNortonPort,
  emtAddFault,
  emtAddSource,
  emtAddThreePhaseZeroSeqBranch,
  emtAddTransformerWinding,
  emtCheckBreakerZeroCrossings,
  emtInjectExtPortCurrents,
  emtInjectSourcesAndExtPorts,
  emtProcessSwitchingEvents,
  emtSetBranchState,
  emtSetBreakerCommand,
  emtSetBreakerCurrent,
  emtSetBreakerDiode,
  emtSetExternalNortonCurrent,
  emtSetNodeVoltage,
  emtSetXfmrState,
  emtSubtractBranchAndXfmrHistory,
  emtUpdateBranchesAndWindings,
} from "./emt_branches";
import {
  emtAddBergeronLine,
  emtAddFdLineHPole,
  emtAddFdLineYPole,
  emtAddFrequencyDependentLine,
  emtAddModalFdLine,
  emtInjectLineHistory,
  emtSetBergeronIdx,
  emtSetBergeronSample,
  emtUpdateAllLines,
} from "./emt_lines";
import {
  emtAddSaturableCore,
  emtAddSurgeArrester,
  emtRunNonlinearNewton,
  emtSetArresterPowerLaw,
  emtSetSatCoreState,
  emtSubtractNonlinearHistory,
  emtUpdateNonlinearElements,
} from "./emt_nonlinear";
import {
  emtAddInductionMachine,
  emtAddSynchronousMachine,
  emtInjectMachineNortonCurrents,
  emtSetInductionMachineParams,
  emtUpdateInductionMachines,
  emtUpdateSynchronousMachines,
} from "./emt_machines";
import {
  emtAddConverterBridge,
  emtInjectConverterNortonCurrents,
  emtUpdateConverters,
} from "./emt_converters";
import {
  emtAddControlBlock,
  emtAddHybridBoundary,
  emtAddPll,
  emtBindControlActuator,
  emtConfigControlSensor,
  emtGetBoundarySequencePtr,
  emtGetControlOutput,
  emtInjectBoundaryNortonCurrents,
  emtSetControlInput,
  emtUpdateBoundaryNorton,
  emtUpdateControlBlocks,
  emtUpdateHybridBoundaries,
  emtUpdatePlls,
} from "./emt_controls";

/**
 * Unmanaged in-arena Electromagnetic Transients (EMT) companion-circuit solver implementing
 * Dommel's trapezoidal nodal admittance formulation with CDA damping, Bergeron and Marti/Gustavsen
 * frequency-dependent transmission lines, nonlinear saturable cores and MOV arresters,
 * 6th-order Park synchronous machines, 5th-order Krause induction/DFIG machines, VSC/LCC/MMC bridges,
 * SRF-PLLs, and bilinear Tustin CSMF control block graphs.
 */
@unmanaged
export class WasmEmtSolver extends EmtSolverState {
  /** Allocates all Struct-of-Arrays component buffers and nodal conductance matrices in linear memory for `nNodes` buses. */
  init(nNodes: u32, maxBranches: u32, maxSources: u32, dt: f64): void {
    emtInitSolver(this, nNodes, maxBranches, maxSources, dt);
  }

  /** Adds a discretized trapezoidal companion $R$-$L$-$C$ branch between `fromNode` and `toNode`. */
  addBranch(fromNode: i32, toNode: i32, r: f64, l: f64, c: f64): i32 {
    return emtAddBranch(this, fromNode, toNode, r, l, c);
  }

  /** Adds a 3-phase mutually coupled RLC branch with positive-sequence `(r1, l1, c1)` and zero-sequence `(r0, l0, c0)`. */
  addThreePhaseZeroSeqBranch(
    fromA: i32,
    toA: i32,
    fromB: i32,
    toB: i32,
    fromC: i32,
    toC: i32,
    r1: f64,
    l1: f64,
    c1: f64,
    r0: f64,
    l0: f64,
    c0: f64
  ): i32 {
    return emtAddThreePhaseZeroSeqBranch(this, fromA, toA, fromB, toB, fromC, toC, r1, l1, c1, r0, l0, c0);
  }

  /** Adds an AC or DC Norton voltage source (type 1, 2) or ideal current source (type 3, 4) connected to `node`. */
  addSource(node: i32, vPeakKv: f64, freqHz: f64, phaseRad: f64, gSource: f64, type: u32): i32 {
    return emtAddSource(this, node, vPeakKv, freqHz, phaseRad, gSource, type);
  }

  /** Adds a distributed-parameter Bergeron traveling-wave transmission line with surge impedance `zc` and travel time `tauSec`. */
  addBergeronLine(fromNode: i32, toNode: i32, zc: f64, tauSec: f64, rTotal: f64): i32 {
    return emtAddBergeronLine(this, fromNode, toNode, zc, tauSec, rTotal);
  }

  /** Adds a 4-terminal coupled transformer winding. */
  addTransformerWinding(
    pPos: i32,
    pNeg: i32,
    sPos: i32,
    sNeg: i32,
    gLeakage: f64,
    alphaL: f64,
    turnsRatio: f64
  ): i32 {
    return emtAddTransformerWinding(this, pPos, pNeg, sPos, sNeg, gLeakage, alphaL, turnsRatio);
  }

  /** Adds a time-switched fault conductance `gFault` between `nodeA` and `nodeB` (or ground if `nodeB < 0`). */
  addFault(nodeA: i32, nodeB: i32, startSec: f64, endSec: f64, gFault: f64): i32 {
    return emtAddFault(this, nodeA, nodeB, startSec, endSec, gFault);
  }

  /** Adds a circuit breaker pole between `fromNode` and `toNode` with current zero-crossing interruption and sub-step interpolation. */
  addBreaker(
    fromNode: i32,
    toNode: i32,
    gClosed: f64,
    gOpen: f64,
    closedInitially: bool,
    openTimeSec: f64,
    closeTimeSec: f64,
    choppingCurrentAmp: f64
  ): i32 {
    return emtAddBreaker(this, fromNode, toNode, gClosed, gOpen, closedInitially, openTimeSec, closeTimeSec, choppingCurrentAmp);
  }

  /** Configures breaker pole `brkIdx` as an ideal unidirectional diode. */
  setBreakerDiode(brkIdx: u32, isDiode: bool): void {
    emtSetBreakerDiode(this, brkIdx, isDiode);
  }

  /** Applies an external open/close command to breaker `brkIdx` (1=trip, 2=status_open, 3=status_close). */
  setBreakerCommand(brkIdx: u32, cmd: u32): void {
    emtSetBreakerCommand(this, brkIdx, cmd);
  }

  /** Adds a two-slope piecewise-linear saturable magnetizing core at `node`. */
  addSaturableCore(
    node: i32,
    lUnsatH: f64,
    lSatH: f64,
    kneeFluxWb: f64,
    remanentFluxWb: f64
  ): i32 {
    return emtAddSaturableCore(this, node, lUnsatH, lSatH, kneeFluxWb, remanentFluxWb);
  }

  /** Adds a nonlinear metal-oxide varistor (MOV) surge arrester (IEEE Std C62.22 piecewise V-I) between `fromNode` and `toNode`. */
  addSurgeArrester(fromNode: i32, toNode: i32, vRefVolts: f64): i32 {
    return emtAddSurgeArrester(this, fromNode, toNode, vRefVolts);
  }

  /** Configures surge arrester `arrIdx` to use the continuous 3-segment power-law V-I curve. */
  setArresterPowerLaw(
    arrIdx: u32,
    iRefAmp: f64,
    alphaLeakage: f64,
    alphaClamping: f64,
    alphaUpturn: f64
  ): void {
    emtSetArresterPowerLaw(this, arrIdx, iRefAmp, alphaLeakage, alphaClamping, alphaUpturn);
  }

  /** Adds a 3-phase 6th-order subtransient Park $d$-$q$ synchronous generator/motor connected to `(nodeA, nodeB, nodeC)`. */
  addSynchronousMachine(
    nodeA: i32,
    nodeB: i32,
    nodeC: i32,
    sBaseMva: f64,
    vBaseKvLL: f64,
    freqHz: f64,
    xd: f64,
    xq: f64,
    xdPrime: f64,
    xqPrime: f64,
    xdSub: f64,
    td0Prime: f64,
    tq0Prime: f64,
    td0Sub: f64,
    tq0Sub: f64,
    hInertia: f64,
    dampingD: f64,
    pmPu: f64,
    efPu: f64
  ): i32 {
    return emtAddSynchronousMachine(
      this,
      nodeA, nodeB, nodeC,
      sBaseMva, vBaseKvLL, freqHz,
      xd, xq, xdPrime, xqPrime, xdSub,
      td0Prime, tq0Prime, td0Sub, tq0Sub,
      hInertia, dampingD, pmPu, efPu
    );
  }

  /** Configures the maximum within-step Newton-Raphson iterations and voltage convergence tolerance for nonlinear elements. */
  setNonlinearIterationOptions(maxIterations: u32, toleranceVolts: f64): void {
    this.maxNonlinearIterations = maxIterations > 1 ? maxIterations : 1;
    this.nonlinearToleranceVolts = toleranceVolts > 1e-6 ? toleranceVolts : 1.0;
  }

  /** Configures CDA damping and sub-step zero-crossing interpolation options. */
  setSolverOptions(enableCda: bool, enableInterpolation: bool): void {
    this.enableCda = enableCda;
    this.enableInterpolation = enableInterpolation;
  }

  /** Adds a 3-phase power electronics converter bridge (`0` = 2-level VSC PWM, `1` = 6-pulse LCC Graetz bridge, `2` = MMC Thévenin arm model). */
  addConverterBridge(
    nodeA: i32,
    nodeB: i32,
    nodeC: i32,
    topology: u32,
    vBaseKvLL: f64,
    vdcKv: f64,
    freqHz: f64,
    carrierFreqHz: f64,
    phaseAngleRad: f64,
    alphaDeg: f64,
    modIndex: f64,
    numSubmodules: u32,
    cSubmoduleF: f64,
    lFilterOrArmH: f64,
    rFilterOrArmOhm: f64,
    dcCapacitanceF: f64,
    dcLoadConductanceS: f64,
    dcCurrentSourceAmp: f64,
    enableCcsc: bool
  ): i32 {
    return emtAddConverterBridge(
      this,
      nodeA, nodeB, nodeC,
      topology, vBaseKvLL, vdcKv, freqHz,
      carrierFreqHz, phaseAngleRad, alphaDeg, modIndex,
      numSubmodules, cSubmoduleF, lFilterOrArmH, rFilterOrArmOhm,
      dcCapacitanceF, dcLoadConductanceS, dcCurrentSourceAmp, enableCcsc
    );
  }

  /** Adds a 3-phase 5th-order Krause $d$-$q$ induction machine or Type-3 DFIG with rotor crowbar protection. */
  addInductionMachine(
    nodeA: i32,
    nodeB: i32,
    nodeC: i32,
    sBaseMva: f64,
    vBaseKvLL: f64,
    freqHz: f64,
    rsPu: f64,
    xsPu: f64,
    xmPu: f64,
    rrPu: f64,
    xrPu: f64,
    hInertia: f64,
    dampingD: f64,
    tmLoadPu: f64,
    isDfig: bool,
    crowbarThresholdPu: f64
  ): i32 {
    return emtAddInductionMachine(
      this,
      nodeA, nodeB, nodeC,
      sBaseMva, vBaseKvLL, freqHz,
      rsPu, xsPu, xmPu, rrPu, xrPu,
      hInertia, dampingD, tmLoadPu, isDfig, crowbarThresholdPu
    );
  }

  /** Sets optional induction machine / DFIG initial slip, rotor voltages, crowbar resistance, and base overrides. */
  setInductionMachineParams(
    indIdx: u32,
    initialSlip: f64,
    vRotorDPu: f64,
    vRotorQPu: f64,
    crowbarResistancePu: f64,
    vBasePeakOverride: f64,
    gEqOverride: f64
  ): void {
    emtSetInductionMachineParams(
      this,
      indIdx,
      initialSlip,
      vRotorDPu,
      vRotorQPu,
      crowbarResistancePu,
      vBasePeakOverride,
      gEqOverride
    );
  }

  /** Adds a Marti / Gustavsen rational pole-residue Frequency-Dependent Transmission Line (FD-Line). */
  addFrequencyDependentLine(
    fromNode: i32,
    toNode: i32,
    gInf: f64,
    tauSec: f64,
    maxPolesY: u32,
    maxPolesH: u32
  ): i32 {
    return emtAddFrequencyDependentLine(this, fromNode, toNode, gInf, tauSec, maxPolesY, maxPolesH);
  }

  /** Registers a 3-phase coupled modal FD-Line using three already-registered single-phase FD lines. */
  addModalFdLine(
    fromA: i32,
    fromB: i32,
    fromC: i32,
    toA: i32,
    toB: i32,
    toC: i32,
    mode0Idx: u32,
    modeAlphaIdx: u32,
    modeBetaIdx: u32
  ): i32 {
    return emtAddModalFdLine(this, fromA, fromB, fromC, toA, toB, toC, mode0Idx, modeAlphaIdx, modeBetaIdx);
  }

  /** Appends a vector-fitted characteristic admittance ($Y_c$) rational pole-residue pair to FD-Line `fdLineIdx`. */
  addFdLineYPole(fdLineIdx: u32, poleRad: f64, residueSiemens: f64): i32 {
    return emtAddFdLineYPole(this, fdLineIdx, poleRad, residueSiemens);
  }

  /** Appends a vector-fitted propagation function ($H$) rational pole-residue pair to FD-Line `fdLineIdx`. */
  addFdLineHPole(fdLineIdx: u32, poleRad: f64, residueDimless: f64): i32 {
    return emtAddFdLineHPole(this, fdLineIdx, poleRad, residueDimless);
  }

  /** Adds a CSMF continuous/discrete control block. */
  addControlBlock(
    kind: u32,
    in0: i32,
    in1: i32,
    p0: f64,
    p1: f64,
    p2: f64,
    minOut: f64,
    maxOut: f64
  ): i32 {
    return emtAddControlBlock(this, kind, in0, in1, p0, p1, p2, minOut, maxOut);
  }

  /** Configures sensor mode (`0=instant, 1=peak, 2=rms`) and target kind on a CSMF sensor block `blockIdx`. */
  configControlSensor(blockIdx: u32, sensorKind: u32, sensorMode: u32, rmsWinLen: i32): void {
    emtConfigControlSensor(this, blockIdx, sensorKind, sensorMode, rmsWinLen);
  }

  /** Binds an actuator (`1=breaker_trip`, `2=breaker_status`, `3=source_v_kv`) to CSMF block `blockIdx`. */
  bindControlActuator(blockIdx: u32, actType: u32, targetIdx: i32): void {
    emtBindControlActuator(this, blockIdx, actType, targetIdx);
  }

  /** Registers an external Norton equivalent injection port at `node` with shunt conductance `gEq`. */
  addExternalNortonPort(node: i32, gEq: f64): i32 {
    return emtAddExternalNortonPort(this, node, gEq);
  }

  /** Updates the Norton current injection (Amperes) for external port `portIdx`. */
  setExternalNortonCurrent(portIdx: u32, iInjAmp: f64): void {
    emtSetExternalNortonCurrent(this, portIdx, iInjAmp);
  }

  /** Seeds initial nodal voltage at $t = 0^-$ for steady-state initialization. */
  setNodeVoltage(nodeIdx: u32, vVolts: f64): void {
    emtSetNodeVoltage(this, nodeIdx, vVolts);
  }

  /** Seeds initial RLC / Series-RLC / Zero-Seq companion history state at $t = 0^-$. */
  setBranchState(
    branchIdx: u32,
    iHistL: f64,
    iHistC: f64,
    current: f64,
    vCap: f64,
    iPrev: f64,
    iHistL0: f64,
    iHistC0: f64,
    vCap0: f64,
    iPrev0: f64
  ): void {
    emtSetBranchState(this, branchIdx, iHistL, iHistC, current, vCap, iPrev, iHistL0, iHistC0, vCap0, iPrev0);
  }

  /** Seeds initial transformer winding history current at $t = 0^-$. */
  setXfmrState(xfmrIdx: u32, iHistP: f64, currentP: f64): void {
    emtSetXfmrState(this, xfmrIdx, iHistP, currentP);
  }

  /** Seeds initial breaker pole current at $t = 0^-$. */
  setBreakerCurrent(brkIdx: u32, current: f64): void {
    emtSetBreakerCurrent(this, brkIdx, current);
  }

  /** Seeds a Bergeron circular buffer sample at index `sampleIdx`. */
  setBergeronSample(lineIdx: u32, sampleIdx: i32, valFrom: f64, valTo: f64): void {
    emtSetBergeronSample(this, lineIdx, sampleIdx, valFrom, valTo);
  }

  /** Sets the circular buffer read/write index for Bergeron line `lineIdx`. */
  setBergeronIdx(lineIdx: u32, bufIdx: i32): void {
    emtSetBergeronIdx(this, lineIdx, bufIdx);
  }

  /** Seeds initial saturable core flux linkage and previous primary voltage at $t = 0^-$. */
  setSatCoreState(scIdx: u32, fluxWb: f64, vPrev: f64): void {
    emtSetSatCoreState(this, scIdx, fluxWb, vPrev);
  }

  /** Sets external scalar inputs `(u0, u1)` on CSMF control block `blockIdx`. */
  setControlInput(blockIdx: u32, u0: f64, u1: f64): void {
    emtSetControlInput(this, blockIdx, u0, u1);
  }

  /** Returns the current output signal value of CSMF control block `blockIdx`. */
  getControlOutput(blockIdx: u32): f64 {
    return emtGetControlOutput(this, blockIdx);
  }

  /** Adds a 3-phase Synchronous Reference Frame Phase-Locked Loop (SRF-PLL) connected to `(nodeA, nodeB, nodeC)`. */
  addPll(
    nodeA: i32,
    nodeB: i32,
    nodeC: i32,
    vBaseKvLL: f64,
    freqNomHz: f64,
    kp: f64,
    ki: f64
  ): i32 {
    return emtAddPll(this, nodeA, nodeB, nodeC, vBaseKvLL, freqNomHz, kp, ki);
  }

  /** Registers a 3-phase hybrid EMT-TS boundary interface port. */
  addHybridBoundary(
    nodeA: i32,
    nodeB: i32,
    nodeC: i32,
    gThevenin: f64,
    freqNomHz: f64
  ): i32 {
    return emtAddHybridBoundary(this, nodeA, nodeB, nodeC, gThevenin, freqNomHz);
  }

  /** Updates the 3-phase Norton injection target magnitudes and phase angles at hybrid boundary `bndIdx`. */
  updateBoundaryNorton(
    bndIdx: u32,
    iMagA: f64,
    iAngA: f64,
    iMagB: f64,
    iAngB: f64,
    iMagC: f64,
    iAngC: f64,
    rampSteps: u32
  ): void {
    emtUpdateBoundaryNorton(this, bndIdx, iMagA, iAngA, iMagB, iAngB, iMagC, iAngC, rampSteps);
  }

  /** Returns the linear memory pointer to the 8-element Fortescue sequence phasors array for `bndIdx`. */
  getBoundarySequencePtr(bndIdx: u32): usize {
    return emtGetBoundarySequencePtr(this, bndIdx);
  }

  /** Assembles the full nodal conductance matrix $[G]$ across all registered components and computes its initial LU factorization. */
  buildAndFactorize(): bool {
    return emtBuildAndFactorize(this);
  }

  /** Resets simulation time, nodal voltages, history currents, wave delay buffers, and control states to $t = 0$. */
  reset(): void {
    emtResetSolver(this);
  }

  /** Allocates a contiguous linear-memory trajectory buffer capable of recording `maxSteps` time steps of `(t, v_0..v_{N-1})`. */
  allocTrajectory(maxSteps: u32): usize {
    return emtAllocTrajectory(this, maxSteps);
  }

  /** Computes total branch current trajectory channels per step across all apparatus. */
  getBranchTrajectoryStride(): u32 {
    return emtGetBranchTrajectoryStride(this);
  }

  /** Allocates a contiguous linear-memory buffer recording all branch/element currents for `maxSteps`. */
  allocBranchTrajectory(maxSteps: u32): usize {
    return emtAllocBranchTrajectory(this, maxSteps);
  }

  /** Allocates a contiguous linear-memory buffer recording all CSMF control block outputs for `maxSteps`. */
  allocCtrlTrajectory(maxSteps: u32): usize {
    return emtAllocCtrlTrajectory(this, maxSteps);
  }

  /** Advances the EMT companion-circuit simulation by one fixed time step $\Delta t$. */
  step(): void {
    if (!this.isFactorized) return;
    let n = this.nNodes;
    let dt = this.dt;
    let t = this.t;

    let vVec = changetype<UnmanagedFloat64Array>(this.vVecPtr);

    for (let i: u32 = 0; i < n; i++) {
      let offset = (i as usize) << 3;
      store<f64>(this.vPrevPtr + offset, load<f64>(this.vVecPtr + offset));
    }

    emtProcessSwitchingEvents(this, t);

    for (let i: u32 = 0; i < n; i++) {
      store<f64>(this.bVecPtr + (((i as usize)) << 3), 0.0);
    }

    emtInjectSourcesAndExtPorts(this, n, t);
    emtInjectMachineNortonCurrents(this, n, t);
    emtInjectConverterNortonCurrents(this, n);
    emtInjectBoundaryNortonCurrents(this, n, t);
    emtInjectExtPortCurrents(this, n);
    emtSubtractBranchAndXfmrHistory(this, n);
    emtInjectLineHistory(this, n);

    for (let i: u32 = 0; i < n; i++) {
      let offset = (i as usize) << 3;
      store<f64>(this.bBaseVecPtr + offset, load<f64>(this.bVecPtr + offset));
    }

    emtSubtractNonlinearHistory(this, n);

    luSolve(
      this.luFactoredPtr as u32,
      this.luPivPtr as u32,
      this.luScalePtr as u32,
      this.bVecPtr as u32,
      this.luScratchPtr as u32,
      n
    );
    this.totalNonlinearIterations++;

    for (let i: u32 = 0; i < n; i++) {
      let offset = (i as usize) << 3;
      store<f64>(this.vVecPtr + offset, load<f64>(this.bVecPtr + offset));
    }

    emtRunNonlinearNewton(this, n, dt, vVec);

    let breakerZeroCrossed = emtCheckBreakerZeroCrossings(this, n, vVec);
    emtUpdateBranchesAndWindings(this, n, dt, vVec, breakerZeroCrossed);
    emtUpdateAllLines(this, n, vVec);
    let satChanged = emtUpdateNonlinearElements(this, n, dt, vVec);
    emtUpdateSynchronousMachines(this, n, t, dt, vVec);
    emtUpdateInductionMachines(this, n, t, dt, vVec);
    emtUpdateConverters(this, n, t, dt, vVec);

    if (satChanged) {
      this.factorizeCurrentG();
    }

    emtUpdatePlls(this, n, dt, vVec);
    emtUpdateControlBlocks(this, n, t, dt, vVec);
    emtUpdateHybridBoundaries(this, n, t, vVec);
    emtRecordTrajectories(this, n, t, vVec);

    this.t = t + dt;
    this.stepCount++;
  }

  /** Executes `nSteps` consecutive EMT simulation steps in a tight in-WASM loop and returns the updated `stepCount`. */
  runSteps(nSteps: u32): u32 {
    for (let k: u32 = 0; k < nSteps; k++) {
      this.step();
    }
    return this.stepCount;
  }
}
