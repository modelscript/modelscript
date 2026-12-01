// SPDX-License-Identifier: AGPL-3.0-or-later

import { atomicChunkAlloc } from "../../arena";
import { WASM_EMT_SOLVER_SIZE } from "./emt_constants";
import { WasmEmtSolver } from "./emt_solver";

/** Allocates and initializes a new `WasmEmtSolver` instance in linear memory. */
export function emt_create(nNodes: u32, maxBranches: u32, maxSources: u32, dt: f64): usize {
  let solverPtr = atomicChunkAlloc(WASM_EMT_SOLVER_SIZE);
  let solver = changetype<WasmEmtSolver>(solverPtr);
  solver.init(nNodes, maxBranches, maxSources, dt);
  return solverPtr;
}

/** Resets the `WasmEmtSolver` instance at `solverPtr` to $t = 0$. */
export function emt_reset(solverPtr: usize): void {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  solver.reset();
}

/** C-ABI wrapper for `WasmEmtSolver.addBranch`. */
export function emt_add_branch(solverPtr: usize, from: i32, to: i32, r: f64, l: f64, c: f64): i32 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.addBranch(from, to, r, l, c);
}

/** C-ABI wrapper for `WasmEmtSolver.addSource`. */
export function emt_add_source(
  solverPtr: usize,
  node: i32,
  vPeakKv: f64,
  freqHz: f64,
  phaseRad: f64,
  gSource: f64,
  type: u32
): i32 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.addSource(node, vPeakKv, freqHz, phaseRad, gSource, type);
}

/** C-ABI wrapper for `WasmEmtSolver.addBergeronLine`. */
export function emt_add_bergeron_line(
  solverPtr: usize,
  fromNode: i32,
  toNode: i32,
  zc: f64,
  tauSec: f64,
  rTotal: f64
): i32 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.addBergeronLine(fromNode, toNode, zc, tauSec, rTotal);
}

/** C-ABI wrapper for `WasmEmtSolver.addTransformerWinding`. */
export function emt_add_transformer_winding(
  solverPtr: usize,
  pPos: i32,
  pNeg: i32,
  sPos: i32,
  sNeg: i32,
  gLeakage: f64,
  alphaL: f64,
  turnsRatio: f64
): i32 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.addTransformerWinding(pPos, pNeg, sPos, sNeg, gLeakage, alphaL, turnsRatio);
}

/** C-ABI wrapper for `WasmEmtSolver.addFault`. */
export function emt_add_fault(
  solverPtr: usize,
  nodeA: i32,
  nodeB: i32,
  startSec: f64,
  endSec: f64,
  gFault: f64
): i32 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.addFault(nodeA, nodeB, startSec, endSec, gFault);
}

/** C-ABI wrapper for `WasmEmtSolver.addBreaker`. */
export function emt_add_breaker(
  solverPtr: usize,
  fromNode: i32,
  toNode: i32,
  gClosed: f64,
  gOpen: f64,
  closedInitially: bool,
  openTimeSec: f64,
  closeTimeSec: f64,
  choppingCurrentAmp: f64
): i32 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.addBreaker(
    fromNode,
    toNode,
    gClosed,
    gOpen,
    closedInitially,
    openTimeSec,
    closeTimeSec,
    choppingCurrentAmp
  );
}

/** C-ABI wrapper for `WasmEmtSolver.addSaturableCore`. */
export function emt_add_saturable_core(
  solverPtr: usize,
  node: i32,
  lUnsatH: f64,
  lSatH: f64,
  kneeFluxWb: f64,
  remanentFluxWb: f64
): i32 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.addSaturableCore(node, lUnsatH, lSatH, kneeFluxWb, remanentFluxWb);
}

/** C-ABI wrapper for `WasmEmtSolver.addSurgeArrester`. */
export function emt_add_surge_arrester(
  solverPtr: usize,
  fromNode: i32,
  toNode: i32,
  vRefVolts: f64
): i32 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.addSurgeArrester(fromNode, toNode, vRefVolts);
}

/** C-ABI wrapper for `WasmEmtSolver.addSynchronousMachine`. */
export function emt_add_sync_machine(
  solverPtr: usize,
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
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.addSynchronousMachine(
    nodeA,
    nodeB,
    nodeC,
    sBaseMva,
    vBaseKvLL,
    freqHz,
    xd,
    xq,
    xdPrime,
    xqPrime,
    xdSub,
    td0Prime,
    tq0Prime,
    td0Sub,
    tq0Sub,
    hInertia,
    dampingD,
    pmPu,
    efPu
  );
}

/** C-ABI wrapper for `WasmEmtSolver.setNonlinearIterationOptions`. */
export function emt_set_nonlinear_options(solverPtr: usize, maxIterations: u32, toleranceVolts: f64): void {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  solver.setNonlinearIterationOptions(maxIterations, toleranceVolts);
}

/** Returns the cumulative number of nonlinear Newton-Raphson iterations executed across all steps. */
export function emt_get_nonlinear_iterations(solverPtr: usize): u32 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.totalNonlinearIterations;
}

/** C-ABI wrapper for `WasmEmtSolver.addConverterBridge`. */
export function emt_add_converter_bridge(
  solverPtr: usize,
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
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.addConverterBridge(
    nodeA,
    nodeB,
    nodeC,
    topology,
    vBaseKvLL,
    vdcKv,
    freqHz,
    carrierFreqHz,
    phaseAngleRad,
    alphaDeg,
    modIndex,
    numSubmodules,
    cSubmoduleF,
    lFilterOrArmH,
    rFilterOrArmOhm,
    dcCapacitanceF,
    dcLoadConductanceS,
    dcCurrentSourceAmp,
    enableCcsc
  );
}

/** Returns the current DC-link voltage (in kV) of converter bridge `convIdx`. */
export function emt_get_converter_dc_voltage_kv(solverPtr: usize, convIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (convIdx >= solver.nConverters) return 0.0;
  return load<f64>(solver.convVdcVoltsPtr + (((convIdx as usize)) << 3)) / 1000.0;
}

/** C-ABI wrapper for `WasmEmtSolver.addInductionMachine`. */
export function emt_add_induction_machine(
  solverPtr: usize,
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
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.addInductionMachine(
    nodeA,
    nodeB,
    nodeC,
    sBaseMva,
    vBaseKvLL,
    freqHz,
    rsPu,
    xsPu,
    xmPu,
    rrPu,
    xrPu,
    hInertia,
    dampingD,
    tmLoadPu,
    isDfig,
    crowbarThresholdPu
  );
}

/** Returns the per-unit rotor mechanical speed $\omega_r$ of induction machine `indIdx`. */
export function emt_get_induction_machine_speed_pu(solverPtr: usize, indIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (indIdx >= solver.nIndMachines) return 1.0;
  return load<f64>(solver.indOmegaRPuPtr + (((indIdx as usize)) << 3));
}

/** Returns the per-unit electromagnetic torque $T_e$ of induction machine `indIdx`. */
export function emt_get_induction_machine_torque_pu(solverPtr: usize, indIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (indIdx >= solver.nIndMachines) return 0.0;
  return load<f64>(solver.indTePuPtr + (((indIdx as usize)) << 3));
}

/** Returns `1` if the DFIG rotor crowbar protection is engaged on induction machine `indIdx`, else `0`. */
export function emt_get_induction_machine_crowbar(solverPtr: usize, indIdx: u32): u32 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (indIdx >= solver.nIndMachines) return 0;
  return load<u32>(solver.indCrowbarActivePtr + (((indIdx as usize)) << 2));
}

/** C-ABI wrapper for `WasmEmtSolver.addFrequencyDependentLine`. */
export function emt_add_fd_line(
  solverPtr: usize,
  fromNode: i32,
  toNode: i32,
  gInf: f64,
  tauSec: f64,
  maxPolesY: u32,
  maxPolesH: u32
): i32 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.addFrequencyDependentLine(fromNode, toNode, gInf, tauSec, maxPolesY, maxPolesH);
}

/** C-ABI wrapper for `WasmEmtSolver.addFdLineYPole`. */
export function emt_add_fd_line_y_pole(
  solverPtr: usize,
  fdLineIdx: u32,
  poleRad: f64,
  residueSiemens: f64
): i32 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.addFdLineYPole(fdLineIdx, poleRad, residueSiemens);
}

/** C-ABI wrapper for `WasmEmtSolver.addFdLineHPole`. */
export function emt_add_fd_line_h_pole(
  solverPtr: usize,
  fdLineIdx: u32,
  poleRad: f64,
  residueDimless: f64
): i32 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.addFdLineHPole(fdLineIdx, poleRad, residueDimless);
}

/** Returns the sending-end recursive convolution history current of FD-Line `fdLineIdx`. */
export function emt_get_fd_line_hist_from(solverPtr: usize, fdLineIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (fdLineIdx >= solver.nFdLines) return 0.0;
  return load<f64>(solver.fdIHistFromPtr + (((fdLineIdx as usize)) << 3));
}

/** Returns the receiving-end recursive convolution history current of FD-Line `fdLineIdx`. */
export function emt_get_fd_line_hist_to(solverPtr: usize, fdLineIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (fdLineIdx >= solver.nFdLines) return 0.0;
  return load<f64>(solver.fdIHistToPtr + (((fdLineIdx as usize)) << 3));
}

/** C-ABI wrapper for `WasmEmtSolver.buildAndFactorize`. */
export function emt_build_and_factorize(solverPtr: usize): bool {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.buildAndFactorize();
}

/** C-ABI wrapper for `WasmEmtSolver.step`. */
export function emt_step(solverPtr: usize): void {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  solver.step();
}

/** C-ABI wrapper for `WasmEmtSolver.runSteps`. */
export function emt_run_steps(solverPtr: usize, nSteps: u32): u32 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.runSteps(nSteps);
}

/** C-ABI wrapper for `WasmEmtSolver.allocTrajectory`. */
export function emt_alloc_trajectory(solverPtr: usize, maxSteps: u32): usize {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.allocTrajectory(maxSteps);
}

/** Returns the linear memory pointer to the current nodal voltage vector `v(t)`. */
export function emt_get_voltages_ptr(solverPtr: usize): usize {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.vVecPtr;
}

/** Returns the current simulation time $t$ in seconds. */
export function emt_get_time(solverPtr: usize): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.t;
}

/** Returns the number of completed simulation time steps. */
export function emt_get_step_count(solverPtr: usize): u32 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.stepCount;
}

/** Returns the number of LU matrix refactorizations performed during the simulation. */
export function emt_get_factorization_count(solverPtr: usize): u32 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.factorizationCount;
}

/** Returns the linear memory pointer to the recorded trajectory buffer. */
export function emt_get_trajectory_ptr(solverPtr: usize): usize {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.trajectoryBufferPtr;
}

/** Returns the number of time steps recorded in the trajectory buffer. */
export function emt_get_trajectory_count(solverPtr: usize): u32 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.trajectoryRecordedSteps;
}

/** Returns the instantaneous current (in Amperes) through branch `branchIdx`. */
export function emt_get_branch_current(solverPtr: usize, branchIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (branchIdx >= solver.nBranches) return 0.0;
  return load<f64>(solver.branchCurrentPtr + (((branchIdx as usize)) << 3));
}

/** Returns the cumulative energy (in Joules) absorbed by surge arrester `arrIdx`. */
export function emt_get_arrester_energy(solverPtr: usize, arrIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (arrIdx >= solver.nArresters) return 0.0;
  return load<f64>(solver.arrEnergyJPtr + (((arrIdx as usize)) << 3));
}

/** Returns the per-unit rotor speed $\omega$ of synchronous machine `macIdx`. */
export function emt_get_machine_speed_pu(solverPtr: usize, macIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (macIdx >= solver.nMachines) return 1.0;
  return load<f64>(solver.macOmegaPuPtr + (((macIdx as usize)) << 3));
}

/** Returns the rotor angle $\delta$ (in degrees) of synchronous machine `macIdx`. */
export function emt_get_machine_angle_deg(solverPtr: usize, macIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (macIdx >= solver.nMachines) return 0.0;
  return (load<f64>(solver.macDeltaRadPtr + (((macIdx as usize)) << 3)) * 180.0) / Math.PI;
}

/** C-ABI wrapper for `WasmEmtSolver.addControlBlock`. */
export function emt_add_control_block(
  solverPtr: usize,
  kind: u32,
  in0: i32,
  in1: i32,
  p0: f64,
  p1: f64,
  p2: f64,
  minOut: f64,
  maxOut: f64
): i32 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.addControlBlock(kind, in0, in1, p0, p1, p2, minOut, maxOut);
}

/** C-ABI wrapper for `WasmEmtSolver.setControlInput`. */
export function emt_set_control_input(solverPtr: usize, blockIdx: u32, u0: f64, u1: f64): void {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  solver.setControlInput(blockIdx, u0, u1);
}

/** C-ABI wrapper for `WasmEmtSolver.getControlOutput`. */
export function emt_get_control_output(solverPtr: usize, blockIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.getControlOutput(blockIdx);
}

/** C-ABI wrapper for `WasmEmtSolver.addPll`. */
export function emt_add_pll(
  solverPtr: usize,
  nodeA: i32,
  nodeB: i32,
  nodeC: i32,
  vBaseKvLL: f64,
  freqNomHz: f64,
  kp: f64,
  ki: f64
): i32 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.addPll(nodeA, nodeB, nodeC, vBaseKvLL, freqNomHz, kp, ki);
}

/** Returns the estimated grid frequency (in Hz) tracked by SRF-PLL `pllIdx`. */
export function emt_get_pll_freq_hz(solverPtr: usize, pllIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (pllIdx >= solver.nPlls) return 60.0;
  return load<f64>(solver.pllFreqHzPtr + (((pllIdx as usize)) << 3));
}

/** Returns the locked phase angle $\theta$ (in radians) tracked by SRF-PLL `pllIdx`. */
export function emt_get_pll_angle_rad(solverPtr: usize, pllIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (pllIdx >= solver.nPlls) return 0.0;
  return load<f64>(solver.pllThetaRadPtr + (((pllIdx as usize)) << 3));
}

/** Returns the direct-axis voltage $v_d$ (in p.u.) measured by SRF-PLL `pllIdx`. */
export function emt_get_pll_vd_pu(solverPtr: usize, pllIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (pllIdx >= solver.nPlls) return 0.0;
  return load<f64>(solver.pllVdPuPtr + (((pllIdx as usize)) << 3));
}

/** Returns the quadrature-axis voltage $v_q$ (in p.u.) measured by SRF-PLL `pllIdx`. */
export function emt_get_pll_vq_pu(solverPtr: usize, pllIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (pllIdx >= solver.nPlls) return 0.0;
  return load<f64>(solver.pllVqPuPtr + (((pllIdx as usize)) << 3));
}

/** C-ABI wrapper for `WasmEmtSolver.addHybridBoundary`. */
export function emt_register_hybrid_boundary(
  solverPtr: usize,
  nodeA: i32,
  nodeB: i32,
  nodeC: i32,
  gThevenin: f64,
  freqNomHz: f64
): i32 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.addHybridBoundary(nodeA, nodeB, nodeC, gThevenin, freqNomHz);
}

/** C-ABI wrapper for `WasmEmtSolver.updateBoundaryNorton`. */
export function emt_update_boundary_norton(
  solverPtr: usize,
  bndIdx: u32,
  iMagA: f64,
  iAngA: f64,
  iMagB: f64,
  iAngB: f64,
  iMagC: f64,
  iAngC: f64,
  rampSteps: u32
): void {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  solver.updateBoundaryNorton(bndIdx, iMagA, iAngA, iMagB, iAngB, iMagC, iAngC, rampSteps);
}

/** C-ABI wrapper for `WasmEmtSolver.getBoundarySequencePtr`. */
export function emt_get_boundary_sequence_ptr(solverPtr: usize, bndIdx: u32): usize {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.getBoundarySequencePtr(bndIdx);
}

/** C-ABI wrapper for `WasmEmtSolver.setSolverOptions`. */
export function emt_set_solver_options(solverPtr: usize, enableCda: bool, enableInterpolation: bool): void {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  solver.setSolverOptions(enableCda, enableInterpolation);
}

/** C-ABI wrapper for `WasmEmtSolver.addThreePhaseZeroSeqBranch`. */
export function emt_add_zero_seq_branch(
  solverPtr: usize,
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
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.addThreePhaseZeroSeqBranch(fromA, toA, fromB, toB, fromC, toC, r1, l1, c1, r0, l0, c0);
}

/** C-ABI wrapper for `WasmEmtSolver.setSourceVPeakKv`. */
export function emt_set_source_v_peak_kv(solverPtr: usize, srcIdx: u32, vPeakKv: f64): void {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  solver.setSourceVPeakKv(srcIdx, vPeakKv);
}

/** C-ABI wrapper for `WasmEmtSolver.setBreakerDiode`. */
export function emt_set_breaker_diode(solverPtr: usize, brkIdx: u32, isDiode: bool): void {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  solver.setBreakerDiode(brkIdx, isDiode);
}

/** C-ABI wrapper for `WasmEmtSolver.setBreakerCommand`. */
export function emt_set_breaker_command(solverPtr: usize, brkIdx: u32, cmd: u32): void {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  solver.setBreakerCommand(brkIdx, cmd);
}

/** C-ABI wrapper for `WasmEmtSolver.setArresterPowerLaw`. */
export function emt_set_arrester_power_law(
  solverPtr: usize,
  arrIdx: u32,
  iRefAmp: f64,
  alphaLeak: f64,
  alphaClamp: f64,
  alphaUpturn: f64
): void {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  solver.setArresterPowerLaw(arrIdx, iRefAmp, alphaLeak, alphaClamp, alphaUpturn);
}

/** C-ABI wrapper for `WasmEmtSolver.setInductionMachineParams`. */
export function emt_set_induction_machine_params(
  solverPtr: usize,
  indIdx: u32,
  initialSlip: f64,
  vRotorDPu: f64,
  vRotorQPu: f64,
  crowbarResistancePu: f64,
  vBasePeakOverride: f64,
  gEqOverride: f64
): void {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  solver.setInductionMachineParams(
    indIdx,
    initialSlip,
    vRotorDPu,
    vRotorQPu,
    crowbarResistancePu,
    vBasePeakOverride,
    gEqOverride
  );
}

/** C-ABI wrapper for `WasmEmtSolver.addModalFdLine`. */
export function emt_add_modal_fd_line(
  solverPtr: usize,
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
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.addModalFdLine(fromA, fromB, fromC, toA, toB, toC, mode0Idx, modeAlphaIdx, modeBetaIdx);
}

/** C-ABI wrapper for `WasmEmtSolver.configControlSensor`. */
export function emt_config_control_sensor(
  solverPtr: usize,
  blockIdx: u32,
  sensorKind: u32,
  sensorMode: u32,
  rmsWinLen: i32
): void {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  solver.configControlSensor(blockIdx, sensorKind, sensorMode, rmsWinLen);
}

/** C-ABI wrapper for `WasmEmtSolver.bindControlActuator`. */
export function emt_bind_control_actuator(solverPtr: usize, blockIdx: u32, actType: u32, targetIdx: i32): void {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  solver.bindControlActuator(blockIdx, actType, targetIdx);
}

/** C-ABI wrapper for `WasmEmtSolver.addExternalNortonPort`. */
export function emt_add_external_norton_port(solverPtr: usize, node: i32, gEq: f64): i32 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.addExternalNortonPort(node, gEq);
}

/** C-ABI wrapper for `WasmEmtSolver.setExternalNortonCurrent`. */
export function emt_set_external_norton_current(solverPtr: usize, portIdx: u32, iInjAmp: f64): void {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  solver.setExternalNortonCurrent(portIdx, iInjAmp);
}

/** C-ABI wrapper for `WasmEmtSolver.setNodeVoltage`. */
export function emt_set_node_voltage(solverPtr: usize, nodeIdx: u32, vVolts: f64): void {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  solver.setNodeVoltage(nodeIdx, vVolts);
}

/** C-ABI wrapper for `WasmEmtSolver.setBranchState`. */
export function emt_set_branch_state(
  solverPtr: usize,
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
  let solver = changetype<WasmEmtSolver>(solverPtr);
  solver.setBranchState(branchIdx, iHistL, iHistC, current, vCap, iPrev, iHistL0, iHistC0, vCap0, iPrev0);
}

/** C-ABI wrapper for `WasmEmtSolver.setXfmrState`. */
export function emt_set_xfmr_state(solverPtr: usize, xfmrIdx: u32, iHistP: f64, currentP: f64): void {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  solver.setXfmrState(xfmrIdx, iHistP, currentP);
}

/** C-ABI wrapper for `WasmEmtSolver.setBreakerCurrent`. */
export function emt_set_breaker_current(solverPtr: usize, brkIdx: u32, current: f64): void {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  solver.setBreakerCurrent(brkIdx, current);
}

/** C-ABI wrapper for `WasmEmtSolver.setBergeronSample`. */
export function emt_set_bergeron_sample(
  solverPtr: usize,
  lineIdx: u32,
  sampleIdx: i32,
  valFrom: f64,
  valTo: f64
): void {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  solver.setBergeronSample(lineIdx, sampleIdx, valFrom, valTo);
}

/** C-ABI wrapper for `WasmEmtSolver.setBergeronIdx`. */
export function emt_set_bergeron_idx(solverPtr: usize, lineIdx: u32, bufIdx: i32): void {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  solver.setBergeronIdx(lineIdx, bufIdx);
}

/** C-ABI wrapper for `WasmEmtSolver.setSatCoreState`. */
export function emt_set_sat_core_state(solverPtr: usize, scIdx: u32, fluxWb: f64, vPrev: f64): void {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  solver.setSatCoreState(scIdx, fluxWb, vPrev);
}

/** C-ABI wrapper for `WasmEmtSolver.allocBranchTrajectory`. */
export function emt_alloc_branch_trajectory(solverPtr: usize, maxSteps: u32): usize {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.allocBranchTrajectory(maxSteps);
}

/** C-ABI wrapper for `WasmEmtSolver.getBranchTrajectoryStride`. */
export function emt_get_branch_trajectory_stride(solverPtr: usize): u32 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.getBranchTrajectoryStride();
}

/** C-ABI wrapper for `WasmEmtSolver.allocCtrlTrajectory`. */
export function emt_alloc_ctrl_trajectory(solverPtr: usize, maxSteps: u32): usize {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  return solver.allocCtrlTrajectory(maxSteps);
}

/** Returns the discrete status (`0=open, 1=closed, 2=pendingOpen, 3=cleared`) of breaker pole `brkIdx`. */
export function emt_get_breaker_status(solverPtr: usize, brkIdx: u32): u32 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (brkIdx >= solver.nBreakers) return 0;
  return load<u32>(solver.brkStatePtr + (((brkIdx as usize)) << 2));
}

/** Returns the instantaneous current (in Amperes) through breaker pole `brkIdx`. */
export function emt_get_breaker_current(solverPtr: usize, brkIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (brkIdx >= solver.nBreakers) return 0.0;
  return load<f64>(solver.brkCurrentPtr + (((brkIdx as usize)) << 3));
}

/** Returns the primary current (in Amperes) through transformer winding `xfmrIdx`. */
export function emt_get_xfmr_current(solverPtr: usize, xfmrIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (xfmrIdx >= solver.nWindings) return 0.0;
  return load<f64>(solver.xfmrCurrentPPtr + (((xfmrIdx as usize)) << 3));
}

/** Returns the instantaneous current (in Amperes) through surge arrester `arrIdx`. */
export function emt_get_arrester_current(solverPtr: usize, arrIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (arrIdx >= solver.nArresters) return 0.0;
  return load<f64>(solver.arrCurrentPtr + (((arrIdx as usize)) << 3));
}

/** Returns the electromagnetic torque (p.u.) of synchronous machine `macIdx`. */
export function emt_get_machine_torque_pu(solverPtr: usize, macIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (macIdx >= solver.nMachines) return 0.0;
  return load<f64>(solver.macTePuPtr + (((macIdx as usize)) << 3));
}

/** Returns $E'_q$ (p.u.) of synchronous machine `macIdx`. */
export function emt_get_machine_eq_prime_pu(solverPtr: usize, macIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (macIdx >= solver.nMachines) return 0.0;
  return load<f64>(solver.macEqPrimePtr + (((macIdx as usize)) << 3));
}

/** Returns $E'_d$ (p.u.) of synchronous machine `macIdx`. */
export function emt_get_machine_ed_prime_pu(solverPtr: usize, macIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (macIdx >= solver.nMachines) return 0.0;
  return load<f64>(solver.macEdPrimePtr + (((macIdx as usize)) << 3));
}

/** Returns $E''_q$ (p.u.) of synchronous machine `macIdx`. */
export function emt_get_machine_eq_sub_pu(solverPtr: usize, macIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (macIdx >= solver.nMachines) return 0.0;
  return load<f64>(solver.macEqSubPtr + (((macIdx as usize)) << 3));
}

/** Returns $E''_d$ (p.u.) of synchronous machine `macIdx`. */
export function emt_get_machine_ed_sub_pu(solverPtr: usize, macIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (macIdx >= solver.nMachines) return 0.0;
  return load<f64>(solver.macEdSubPtr + (((macIdx as usize)) << 3));
}

/** Returns terminal current (Amperes) for phase `phase` (`0=A, 1=B, 2=C`) of synchronous machine `macIdx`. */
export function emt_get_machine_terminal_current(solverPtr: usize, macIdx: u32, phase: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (macIdx >= solver.nMachines) return 0.0;
  let off8 = (macIdx as usize) << 3;
  if (phase == 0) return load<f64>(solver.macITermAPtr + off8);
  if (phase == 1) return load<f64>(solver.macITermBPtr + off8);
  if (phase == 2) return load<f64>(solver.macITermCPtr + off8);
  return 0.0;
}

/** Returns rotor current magnitude (p.u.) of induction machine `indIdx`. */
export function emt_get_induction_machine_rotor_current_pu(solverPtr: usize, indIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (indIdx >= solver.nIndMachines) return 0.0;
  return load<f64>(solver.indRotorIMagPtr + (((indIdx as usize)) << 3));
}

/** Returns $E'_q$ (p.u.) of induction machine `indIdx`. */
export function emt_get_induction_machine_eq_prime_pu(solverPtr: usize, indIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (indIdx >= solver.nIndMachines) return 0.0;
  return load<f64>(solver.indEqPrimePtr + (((indIdx as usize)) << 3));
}

/** Returns $E'_d$ (p.u.) of induction machine `indIdx`. */
export function emt_get_induction_machine_ed_prime_pu(solverPtr: usize, indIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (indIdx >= solver.nIndMachines) return 0.0;
  return load<f64>(solver.indEdPrimePtr + (((indIdx as usize)) << 3));
}

/** Returns terminal current (Amperes) for phase `phase` (`0=A, 1=B, 2=C`) of induction machine `indIdx`. */
export function emt_get_induction_machine_terminal_current(solverPtr: usize, indIdx: u32, phase: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (indIdx >= solver.nIndMachines) return 0.0;
  let off8 = (indIdx as usize) << 3;
  if (phase == 0) return load<f64>(solver.indITermAPtr + off8);
  if (phase == 1) return load<f64>(solver.indITermBPtr + off8);
  if (phase == 2) return load<f64>(solver.indITermCPtr + off8);
  return 0.0;
}

/** Returns DC current (Amperes) of converter bridge `convIdx`. */
export function emt_get_converter_i_dc_amp(solverPtr: usize, convIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (convIdx >= solver.nConverters) return 0.0;
  return load<f64>(solver.convIDcAmpPtr + (((convIdx as usize)) << 3));
}

/** Returns instantaneous AC power (Watts) of converter bridge `convIdx`. */
export function emt_get_converter_p_ac_watts(solverPtr: usize, convIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (convIdx >= solver.nConverters) return 0.0;
  return load<f64>(solver.convPAcWattsPtr + (((convIdx as usize)) << 3));
}

/** Returns phase-A duty cycle `[0, 1]` of converter bridge `convIdx`. */
export function emt_get_converter_duty_a(solverPtr: usize, convIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (convIdx >= solver.nConverters) return 0.5;
  return load<f64>(solver.convDutyAPtr + (((convIdx as usize)) << 3));
}

/** Returns commutation overlap angle (radians) of LCC converter bridge `convIdx`. */
export function emt_get_converter_overlap_rad(solverPtr: usize, convIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (convIdx >= solver.nConverters) return 0.0;
  return load<f64>(solver.convOverlapRadPtr + (((convIdx as usize)) << 3));
}

/** Returns active phase-A upper submodule count of MMC converter bridge `convIdx`. */
export function emt_get_converter_active_sm_upper_a(solverPtr: usize, convIdx: u32): u32 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (convIdx >= solver.nConverters) return 0;
  return load<u32>(solver.convActiveSmUpperAPtr + (((convIdx as usize)) << 2));
}

/** Returns submodule capacitor voltage spread percentage of MMC converter bridge `convIdx`. */
export function emt_get_converter_sm_spread_pct(solverPtr: usize, convIdx: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (convIdx >= solver.nConverters) return 0.0;
  return load<f64>(solver.convSmSpreadPctPtr + (((convIdx as usize)) << 3));
}

/** Returns AC terminal current (Amperes) for phase `phase` (`0=A, 1=B, 2=C`) of converter bridge `convIdx`. */
export function emt_get_converter_terminal_current(solverPtr: usize, convIdx: u32, phase: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (convIdx >= solver.nConverters) return 0.0;
  let off8 = (convIdx as usize) << 3;
  if (phase == 0) return load<f64>(solver.convITermAPtr + off8);
  if (phase == 1) return load<f64>(solver.convITermBPtr + off8);
  if (phase == 2) return load<f64>(solver.convITermCPtr + off8);
  return 0.0;
}

/** Returns sending-end phase current (Amperes) for phase `phase` (`0=A, 1=B, 2=C`) of modal FD line `mfdIdx`. */
export function emt_get_modal_fd_line_current(solverPtr: usize, mfdIdx: u32, phase: u32): f64 {
  let solver = changetype<WasmEmtSolver>(solverPtr);
  if (mfdIdx >= solver.nModalFdLines) return 0.0;
  let off8 = (mfdIdx as usize) << 3;
  if (phase == 0) return load<f64>(solver.mfdITermAPtr + off8);
  if (phase == 1) return load<f64>(solver.mfdITermBPtr + off8);
  if (phase == 2) return load<f64>(solver.mfdITermCPtr + off8);
  return 0.0;
}
