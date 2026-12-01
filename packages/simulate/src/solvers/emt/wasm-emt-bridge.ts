// SPDX-License-Identifier: AGPL-3.0-or-later

/**
 * High-Performance Native WebAssembly EMT Companion Solver Bridge.
 *
 * Provides a zero-copy, zero-GC TypeScript interface to the AssemblyScript
 * EMT solver kernel running in WebAssembly linear memory.
 */

import { getDefaultWasmExports } from "@modelscript/runtime";

export interface WasmEmtBranchDef {
  from: number;
  to: number;
  r?: number | undefined;
  l?: number | undefined;
  c?: number | undefined;
}

export interface WasmEmtSourceDef {
  node: number;
  vPeakKv: number;
  freqHz: number;
  phaseRad?: number | undefined;
  gSource?: number | undefined;
  isDc?: boolean | undefined;
  isCurrent?: boolean | undefined;
}

export interface WasmEmtSimulationResult {
  stepCount: number;
  factorizationCount: number;
  totalNonlinearIterations: number;
  simulatedTimeSec: number;
  executionTimeMs: number;
  stepsPerSecond: number;
  timePoints: Float64Array;
  voltages: Float64Array[]; // Array of Float64Array for each node [0..nNodes-1]
  branchTrajectories?: Float64Array[] | undefined;
  ctrlTrajectories?: Float64Array[] | undefined;
}

export interface WasmEmtExports {
  memory: WebAssembly.Memory;
  emt_create(nNodes: number, maxBranches: number, maxSources: number, dt: number): number;
  emt_add_branch(solverPtr: number, from: number, to: number, r: number, l: number, c: number): number;
  emt_add_source(
    solverPtr: number,
    node: number,
    vPeakKv: number,
    freqHz: number,
    phaseRad: number,
    gSource: number,
    type: number,
  ): number;
  emt_add_bergeron_line(
    solverPtr: number,
    fromNode: number,
    toNode: number,
    zc: number,
    tauSec: number,
    rTotal: number,
  ): number;
  emt_add_transformer_winding(
    solverPtr: number,
    pPos: number,
    pNeg: number,
    sPos: number,
    sNeg: number,
    gLeakage: number,
    alphaL: number,
    turnsRatio: number,
  ): number;
  emt_add_fault(
    solverPtr: number,
    nodeA: number,
    nodeB: number,
    startSec: number,
    endSec: number,
    gFault: number,
  ): number;
  emt_add_breaker(
    solverPtr: number,
    fromNode: number,
    toNode: number,
    gClosed: number,
    gOpen: number,
    closedInitially: boolean,
    openTimeSec: number,
    closeTimeSec: number,
    choppingCurrentAmp: number,
  ): number;
  emt_add_saturable_core(
    solverPtr: number,
    node: number,
    lUnsatH: number,
    lSatH: number,
    kneeFluxWb: number,
    remanentFluxWb: number,
  ): number;
  emt_add_surge_arrester(solverPtr: number, fromNode: number, toNode: number, vRefVolts: number): number;
  emt_add_sync_machine(
    solverPtr: number,
    nodeA: number,
    nodeB: number,
    nodeC: number,
    sBaseMva: number,
    vBaseKvLL: number,
    freqHz: number,
    xd: number,
    xq: number,
    xdPrime: number,
    xqPrime: number,
    xdSub: number,
    td0Prime: number,
    tq0Prime: number,
    td0Sub: number,
    tq0Sub: number,
    hInertia: number,
    dampingD: number,
    pmPu: number,
    efPu: number,
  ): number;
  emt_set_nonlinear_options?(solverPtr: number, maxIterations: number, toleranceVolts: number): void;
  emt_get_nonlinear_iterations?(solverPtr: number): number;
  emt_add_converter_bridge(
    solverPtr: number,
    nodeA: number,
    nodeB: number,
    nodeC: number,
    topology: number,
    vBaseKvLL: number,
    vdcKv: number,
    freqHz: number,
    carrierFreqHz: number,
    phaseAngleRad: number,
    alphaDeg: number,
    modIndex: number,
    numSubmodules: number,
    cSubmoduleF: number,
    lFilterOrArmH: number,
    rFilterOrArmOhm: number,
    dcCapacitanceF: number,
    dcLoadConductanceS: number,
    dcCurrentSourceAmp: number,
    enableCcsc: boolean,
  ): number;
  emt_get_converter_dc_voltage_kv?(solverPtr: number, convIdx: number): number;
  emt_add_induction_machine(
    solverPtr: number,
    nodeA: number,
    nodeB: number,
    nodeC: number,
    sBaseMva: number,
    vBaseKvLL: number,
    freqHz: number,
    rsPu: number,
    xsPu: number,
    xmPu: number,
    rrPu: number,
    xrPu: number,
    hInertia: number,
    dampingD: number,
    tmLoadPu: number,
    isDfig: boolean,
    crowbarThresholdPu: number,
  ): number;
  emt_get_induction_machine_speed_pu?(solverPtr: number, indIdx: number): number;
  emt_get_induction_machine_torque_pu?(solverPtr: number, indIdx: number): number;
  emt_get_induction_machine_crowbar?(solverPtr: number, indIdx: number): number | boolean;
  emt_add_fd_line(
    solverPtr: number,
    fromNode: number,
    toNode: number,
    gInf: number,
    tauSec: number,
    maxYPoles: number,
    maxHPoles: number,
  ): number;
  emt_add_fd_line_y_pole(solverPtr: number, fdLineIdx: number, poleRad: number, residueSiemens: number): number;
  emt_add_fd_line_h_pole(solverPtr: number, fdLineIdx: number, poleRad: number, residueDimless: number): number;
  emt_get_fd_line_hist_from?(solverPtr: number, fdLineIdx: number): number;
  emt_get_fd_line_hist_to?(solverPtr: number, fdLineIdx: number): number;
  emt_add_control_block(
    solverPtr: number,
    typeCode: number,
    in1: number,
    in2: number,
    p0: number,
    p1: number,
    p2: number,
    minOut: number,
    maxOut: number,
  ): number;
  emt_set_control_input?(solverPtr: number, blkIdx: number, u0: number, u1: number): void;
  emt_get_control_output?(solverPtr: number, blkIdx: number): number;
  emt_add_pll(
    solverPtr: number,
    nodeA: number,
    nodeB: number,
    nodeC: number,
    vBaseKvLL: number,
    fNomHz: number,
    kp: number,
    ki: number,
  ): number;
  emt_get_pll_freq_hz?(solverPtr: number, pllIdx: number): number;
  emt_get_pll_angle_rad?(solverPtr: number, pllIdx: number): number;
  emt_get_pll_vd_pu?(solverPtr: number, pllIdx: number): number;
  emt_get_pll_vq_pu?(solverPtr: number, pllIdx: number): number;
  emt_build_and_factorize(solverPtr: number): number | boolean;
  emt_reset?(solverPtr: number): void;
  emt_alloc_trajectory(solverPtr: number, maxSteps: number): number;
  emt_step(solverPtr: number): void;
  emt_run_steps(solverPtr: number, nSteps: number): number;
  emt_get_voltages_ptr(solverPtr: number): number;
  emt_get_time(solverPtr: number): number;
  emt_get_factorization_count?(solverPtr: number): number;
  emt_get_branch_current(solverPtr: number, branchIdx: number): number;
  emt_get_arrester_energy?(solverPtr: number, arrIdx: number): number;
  emt_get_machine_speed_pu?(solverPtr: number, macIdx: number): number;
  emt_get_machine_angle_deg?(solverPtr: number, macIdx: number): number;
  emt_get_trajectory_count(solverPtr: number): number;
  emt_register_hybrid_boundary?(
    solverPtr: number,
    nodeA: number,
    nodeB: number,
    nodeC: number,
    gThevenin: number,
    freqNomHz: number,
  ): number;
  emt_update_boundary_norton?(
    solverPtr: number,
    bndIdx: number,
    iMagA: number,
    iAngA: number,
    iMagB: number,
    iAngB: number,
    iMagC: number,
    iAngC: number,
    rampSteps: number,
  ): void;
  emt_get_boundary_sequence_ptr?(solverPtr: number, bndIdx: number): number;
  emt_partition_network?(
    nNodes: number,
    nZeroDelayBranches: number,
    branchFromPtr: number,
    branchToPtr: number,
    nDelayLines: number,
    lineFromPtr: number,
    lineToPtr: number,
    lineDelaySecPtr: number,
    dtSec: number,
    numPartitions: number,
    outNodePartPtr: number,
  ): number;
  emt_set_solver_options?(solverPtr: number, enableCda: boolean, enableInterpolation: boolean): void;
  emt_add_zero_seq_branch?(
    solverPtr: number,
    fromA: number,
    toA: number,
    fromB: number,
    toB: number,
    fromC: number,
    toC: number,
    r1: number,
    l1: number,
    c1: number,
    r0: number,
    l0: number,
    c0: number,
  ): number;
  emt_set_source_v_peak_kv?(solverPtr: number, srcIdx: number, vPeakKv: number): void;
  emt_set_breaker_diode?(solverPtr: number, brkIdx: number, isDiode: boolean): void;
  emt_set_breaker_command?(solverPtr: number, brkIdx: number, cmd: number): void;
  emt_set_arrester_power_law?(
    solverPtr: number,
    arrIdx: number,
    iRefAmp: number,
    alphaLeak: number,
    alphaClamp: number,
    alphaUpturn: number,
  ): void;
  emt_set_induction_machine_params?(
    solverPtr: number,
    indIdx: number,
    initialSlip: number,
    vRotorDPu: number,
    vRotorQPu: number,
    crowbarResistancePu: number,
    vBasePeakOverride: number,
    gEqOverride: number,
  ): void;
  emt_add_modal_fd_line?(
    solverPtr: number,
    fromA: number,
    fromB: number,
    fromC: number,
    toA: number,
    toB: number,
    toC: number,
    mode0Idx: number,
    modeAlphaIdx: number,
    modeBetaIdx: number,
  ): number;
  emt_config_control_sensor?(
    solverPtr: number,
    blockIdx: number,
    sensorKind: number,
    sensorMode: number,
    rmsWinLen: number,
  ): void;
  emt_bind_control_actuator?(solverPtr: number, blockIdx: number, actType: number, targetIdx: number): void;
  emt_add_external_norton_port?(solverPtr: number, node: number, gEq: number): number;
  emt_set_external_norton_current?(solverPtr: number, portIdx: number, iInjAmp: number): void;
  emt_set_node_voltage?(solverPtr: number, nodeIdx: number, vVolts: number): void;
  emt_set_branch_state?(
    solverPtr: number,
    branchIdx: number,
    iHistL: number,
    iHistC: number,
    current: number,
    vCap: number,
    iPrev: number,
    iHistL0: number,
    iHistC0: number,
    vCap0: number,
    iPrev0: number,
  ): void;
  emt_set_xfmr_state?(solverPtr: number, xfmrIdx: number, iHistP: number, currentP: number): void;
  emt_set_breaker_current?(solverPtr: number, brkIdx: number, current: number): void;
  emt_set_bergeron_sample?(solverPtr: number, lineIdx: number, sampleIdx: number, valFrom: number, valTo: number): void;
  emt_set_bergeron_idx?(solverPtr: number, lineIdx: number, bufIdx: number): void;
  emt_set_sat_core_state?(solverPtr: number, scIdx: number, fluxWb: number, vPrev: number): void;
  emt_alloc_branch_trajectory?(solverPtr: number, maxSteps: number): number;
  emt_get_branch_trajectory_stride?(solverPtr: number): number;
  emt_alloc_ctrl_trajectory?(solverPtr: number, maxSteps: number): number;
  emt_get_breaker_status?(solverPtr: number, brkIdx: number): number;
  emt_get_breaker_current?(solverPtr: number, brkIdx: number): number;
  emt_get_xfmr_current?(solverPtr: number, xfmrIdx: number): number;
  emt_get_arrester_current?(solverPtr: number, arrIdx: number): number;
  emt_get_machine_torque_pu?(solverPtr: number, macIdx: number): number;
  emt_get_machine_eq_prime_pu?(solverPtr: number, macIdx: number): number;
  emt_get_machine_ed_prime_pu?(solverPtr: number, macIdx: number): number;
  emt_get_machine_eq_sub_pu?(solverPtr: number, macIdx: number): number;
  emt_get_machine_ed_sub_pu?(solverPtr: number, macIdx: number): number;
  emt_get_machine_terminal_current?(solverPtr: number, macIdx: number, phase: number): number;
  emt_get_induction_machine_rotor_current_pu?(solverPtr: number, indIdx: number): number;
  emt_get_induction_machine_eq_prime_pu?(solverPtr: number, indIdx: number): number;
  emt_get_induction_machine_ed_prime_pu?(solverPtr: number, indIdx: number): number;
  emt_get_induction_machine_terminal_current?(solverPtr: number, indIdx: number, phase: number): number;
  emt_get_converter_i_dc_amp?(solverPtr: number, convIdx: number): number;
  emt_get_converter_p_ac_watts?(solverPtr: number, convIdx: number): number;
  emt_get_converter_duty_a?(solverPtr: number, convIdx: number): number;
  emt_get_converter_overlap_rad?(solverPtr: number, convIdx: number): number;
  emt_get_converter_active_sm_upper_a?(solverPtr: number, convIdx: number): number;
  emt_get_converter_sm_spread_pct?(solverPtr: number, convIdx: number): number;
  emt_get_converter_terminal_current?(solverPtr: number, convIdx: number, phase: number): number;
  emt_get_modal_fd_line_current?(solverPtr: number, mfdIdx: number, phase: number): number;
  atomicChunkAlloc?(byteLength: number): number;
}

export interface WasmEmtHybridBoundarySequencePhasors {
  /** Positive-sequence peak voltage phasor (Re, Im) in Volts and magnitude/angle. */
  v1Re: number;
  v1Im: number;
  v1PeakVolts: number;
  v1AngleRad: number;
  /** Negative-sequence peak voltage phasor (Re, Im) in Volts and magnitude. */
  v2Re: number;
  v2Im: number;
  v2PeakVolts: number;
  /** Zero-sequence peak voltage phasor (Re, Im) in Volts and magnitude. */
  v0Re: number;
  v0Im: number;
  v0PeakVolts: number;
  /** Positive-sequence peak current phasor (Re, Im) entering EMT zone in Amperes. */
  i1Re: number;
  i1Im: number;
  i1PeakAmp: number;
  i1AngleRad: number;
  /** Fundamental 3-phase active power P_1 (MW) and reactive power Q_1 (MVAr) entering EMT zone. */
  p1Mw: number;
  q1Mvar: number;
}

export class WasmEmtBridge {
  private readonly wasm: WasmEmtExports;
  private readonly memory: WebAssembly.Memory;
  private readonly solverPtr: number;
  private readonly nNodes: number;
  public readonly dt: number;

  private trajectoryPtr: number = 0;
  private maxTrajectorySteps: number = 0;
  private branchTrajPtr: number = 0;
  private branchTrajStride: number = 0;
  private ctrlTrajPtr: number = 0;
  private ctrlTrajStride: number = 0;

  constructor(nNodes: number, dt: number, maxBranches = 128, maxSources = 32, wasmExports?: WasmEmtExports) {
    this.wasm = (wasmExports ?? getDefaultWasmExports()) as WasmEmtExports;
    if (!this.wasm) {
      throw new Error("Failed to load native WebAssembly runtime exports for WasmEmtBridge");
    }
    this.memory = this.wasm.memory;
    this.nNodes = nNodes;
    this.dt = dt;

    if (typeof this.wasm.emt_create !== "function") {
      throw new Error("WASM binary does not export emt_create");
    }

    this.solverPtr = this.wasm.emt_create(nNodes, maxBranches, maxSources, dt);
    if (!this.solverPtr) {
      throw new Error("Failed to allocate WasmEmtSolver in WASM linear memory");
    }
  }

  /**
   * Configures CDA damping and sub-step zero-crossing interpolation options.
   */
  public setSolverOptions(enableCda: boolean, enableInterpolation: boolean): void {
    if (typeof this.wasm.emt_set_solver_options === "function") {
      this.wasm.emt_set_solver_options(this.solverPtr, enableCda, enableInterpolation);
    }
  }

  /**
   * Adds an RLC branch to the companion circuit.
   * Nodes >= 0 are active buses, -1 is reference/ground (GND).
   */
  public addBranch(from: number, to: number, r = 0, l = 0, c = 0): number {
    return this.wasm.emt_add_branch(this.solverPtr, from, to, r, l, c);
  }

  /**
   * Adds a 3-phase mutually coupled RLC branch with positive-sequence (r1, l1, c1)
   * and zero-sequence (r0, l0, c0). Returns the base branch index for phase A.
   */
  public addThreePhaseZeroSeqBranch(
    fromA: number,
    toA: number,
    fromB: number,
    toB: number,
    fromC: number,
    toC: number,
    r1: number,
    l1: number,
    c1: number,
    r0: number,
    l0: number,
    c0: number,
  ): number {
    if (typeof this.wasm.emt_add_zero_seq_branch === "function") {
      return this.wasm.emt_add_zero_seq_branch(
        this.solverPtr,
        fromA,
        toA,
        fromB,
        toB,
        fromC,
        toC,
        r1,
        l1,
        c1,
        r0,
        l0,
        c0,
      );
    }
    return -1;
  }

  /**
   * Adds an AC or DC voltage/current source to a specific node.
   */
  public addSource(source: WasmEmtSourceDef): number {
    const type = source.isCurrent ? (source.isDc ? 4 : 3) : source.isDc ? 2 : 1;
    return this.wasm.emt_add_source(
      this.solverPtr,
      source.node,
      source.vPeakKv,
      source.freqHz,
      source.phaseRad ?? 0,
      source.gSource ?? 1000.0,
      type,
    );
  }

  /**
   * Updates peak voltage magnitude (kV) for voltage source `srcIdx`.
   */
  public setSourceVPeakKv(srcIdx: number, vPeakKv: number): void {
    if (typeof this.wasm.emt_set_source_v_peak_kv === "function") {
      this.wasm.emt_set_source_v_peak_kv(this.solverPtr, srcIdx, vPeakKv);
    }
  }

  /**
   * Adds a Bergeron traveling-wave transmission line with fractional delay interpolation.
   */
  public addBergeronLine(fromNode: number, toNode: number, zc: number, tauSec: number, rTotal = 0): number {
    return this.wasm.emt_add_bergeron_line(this.solverPtr, fromNode, toNode, zc, tauSec, rTotal);
  }

  /**
   * Adds a 4-terminal coupled transformer winding with arbitrary turns ratio a = V1 / V2.
   */
  public addTransformerWinding(
    pPos: number,
    pNeg: number,
    sPos: number,
    sNeg: number,
    gLeakage: number,
    alphaL: number,
    turnsRatio: number,
  ): number {
    return this.wasm.emt_add_transformer_winding(this.solverPtr, pPos, pNeg, sPos, sNeg, gLeakage, alphaL, turnsRatio);
  }

  /**
   * Adds a time-switched fault (nodeB = -1 for phase-to-ground, >= 0 for phase-to-phase).
   */
  public addFault(nodeA: number, nodeB: number, startSec: number, endSec: number, rFaultOhm = 1e-3): number {
    const gFault = 1.0 / Math.max(1e-6, rFaultOhm);
    return this.wasm.emt_add_fault(this.solverPtr, nodeA, nodeB, startSec, endSec, gFault);
  }

  /**
   * Adds a circuit breaker pole with physical current zero-crossing arc extinction,
   * optional ideal diode switching, and sub-step interpolation.
   */
  public addBreaker(
    fromNode: number,
    toNode: number,
    options?: {
      rClosedOhm?: number | undefined;
      rOpenOhm?: number | undefined;
      closedInitially?: boolean | undefined;
      openTimeSec?: number | undefined;
      closeTimeSec?: number | undefined;
      choppingCurrentAmp?: number | undefined;
      diode?: boolean | undefined;
    },
  ): number {
    const gClosed = 1.0 / Math.max(1e-6, options?.rClosedOhm ?? 1e-3);
    const gOpen = 1.0 / Math.max(1.0, options?.rOpenOhm ?? 1e9);
    const brkIdx = this.wasm.emt_add_breaker(
      this.solverPtr,
      fromNode,
      toNode,
      gClosed,
      gOpen,
      options?.closedInitially ?? true,
      options?.openTimeSec ?? 1e9,
      options?.closeTimeSec ?? 1e9,
      options?.choppingCurrentAmp ?? 0.5,
    );
    if (brkIdx >= 0 && options?.diode && typeof this.wasm.emt_set_breaker_diode === "function") {
      this.wasm.emt_set_breaker_diode(this.solverPtr, brkIdx, true);
    }
    return brkIdx;
  }

  /**
   * Applies an external open/close command to breaker `brkIdx` (1=trip, 2=status_open, 3=status_close).
   */
  public setBreakerCommand(brkIdx: number, cmd: 1 | 2 | 3): void {
    if (typeof this.wasm.emt_set_breaker_command === "function") {
      this.wasm.emt_set_breaker_command(this.solverPtr, brkIdx, cmd);
    }
  }

  /**
   * Adds a non-linear piecewise-linear saturable magnetic core branch at the specified node.
   */
  public addSaturableCore(
    node: number,
    lUnsatH: number,
    lSatH: number,
    kneeFluxWb: number,
    remanentFluxWb = 0,
  ): number {
    return this.wasm.emt_add_saturable_core(this.solverPtr, node, lUnsatH, lSatH, kneeFluxWb, remanentFluxWb);
  }

  /**
   * Adds an IEEE Std C62.22 non-linear Metal-Oxide Varistor (MOV) surge arrester between fromNode and toNode.
   */
  public addSurgeArrester(fromNode: number, toNode: number, vRefVolts: number): number {
    return this.wasm.emt_add_surge_arrester(this.solverPtr, fromNode, toNode, vRefVolts);
  }

  /**
   * Configures surge arrester `arrIdx` to use the continuous 3-segment power-law V-I curve.
   */
  public setArresterPowerLaw(
    arrIdx: number,
    iRefAmp: number,
    alphaLeakage: number,
    alphaClamping: number,
    alphaUpturn: number,
  ): void {
    if (typeof this.wasm.emt_set_arrester_power_law === "function") {
      this.wasm.emt_set_arrester_power_law(this.solverPtr, arrIdx, iRefAmp, alphaLeakage, alphaClamping, alphaUpturn);
    }
  }

  /**
   * Adds a 6th-order subtransient Park d-q synchronous machine connected to 3-phase nodes (nodeA, nodeB, nodeC).
   */
  public addSynchronousMachine(options: {
    nodeA: number;
    nodeB: number;
    nodeC: number;
    sBaseMva: number;
    vBaseKvLL: number;
    freqHz?: number | undefined;
    xd?: number | undefined;
    xq?: number | undefined;
    xdPrime?: number | undefined;
    xqPrime?: number | undefined;
    xdSub?: number | undefined;
    td0Prime?: number | undefined;
    tq0Prime?: number | undefined;
    td0Sub?: number | undefined;
    tq0Sub?: number | undefined;
    hInertia?: number | undefined;
    dampingD?: number | undefined;
    pmPu?: number | undefined;
    efPu?: number | undefined;
  }): number {
    return this.wasm.emt_add_sync_machine(
      this.solverPtr,
      options.nodeA,
      options.nodeB,
      options.nodeC,
      options.sBaseMva,
      options.vBaseKvLL,
      options.freqHz ?? 60.0,
      options.xd ?? 1.8,
      options.xq ?? 1.7,
      options.xdPrime ?? 0.3,
      options.xqPrime ?? 0.55,
      options.xdSub ?? 0.2,
      options.td0Prime ?? 8.0,
      options.tq0Prime ?? 0.4,
      options.td0Sub ?? 0.03,
      options.tq0Sub ?? 0.05,
      options.hInertia ?? 3.5,
      options.dampingD ?? 2.0,
      options.pmPu ?? 0.8,
      options.efPu ?? 1.2,
    );
  }

  /**
   * Configures within-step Newton-Raphson non-linear iteration for saturable cores and MOV arresters.
   */
  public setNonlinearIterationOptions(maxIterations: number, toleranceVolts = 1.0): void {
    if (typeof this.wasm.emt_set_nonlinear_options === "function") {
      this.wasm.emt_set_nonlinear_options(this.solverPtr, maxIterations, toleranceVolts);
    }
  }

  /**
   * Returns total number of within-step Newton-Raphson non-linear iterations performed across all steps.
   */
  public getTotalNonlinearIterations(): number {
    if (typeof this.wasm.emt_get_nonlinear_iterations === "function") {
      return this.wasm.emt_get_nonlinear_iterations(this.solverPtr);
    }
    return 0;
  }

  /**
   * Adds a power electronic converter bridge (VSC PWM, 6-pulse LCC thyristor, or MMC Thevenin equivalent)
   * directly into the native WebAssembly EMT kernel.
   */
  public addConverterBridge(options: {
    nodeA: number;
    nodeB: number;
    nodeC: number;
    nodeDcPos?: number | undefined;
    nodeDcNeg?: number | undefined;
    mode?: "vsc_pwm" | "lcc_6pulse" | "mmc_thevenin" | undefined;
    vBaseKvLL?: number | undefined;
    vdcKv?: number | undefined;
    freqHz?: number | undefined;
    carrierFreqHz?: number | undefined;
    phaseAngleRad?: number | undefined;
    modulationIndex?: number | undefined;
    firingAngleDeg?: number | undefined;
    nSubmodulesPerArm?: number | undefined;
    cSubmoduleFarad?: number | undefined;
    vSmInitVolts?: number | undefined;
    lArmHenry?: number | undefined;
    rArmOhm?: number | undefined;
    lFilterH?: number | undefined;
    rFilterOhm?: number | undefined;
    dcCapacitanceF?: number | undefined;
    dcLoadConductanceS?: number | undefined;
    dcCurrentSourceAmp?: number | undefined;
    enableCcsc?: boolean | undefined;
  }): number {
    const mode = options.mode ?? "vsc_pwm";
    const topology = mode === "lcc_6pulse" ? 1 : mode === "mmc_thevenin" ? 2 : 0;
    const nSm = options.nSubmodulesPerArm ?? 32;
    const vdcKv = options.vdcKv ?? (options.vSmInitVolts !== undefined ? (nSm * options.vSmInitVolts) / 1000.0 : 400.0);
    const lFilterOrArmH =
      topology === 2
        ? (options.lArmHenry ?? (options.lFilterH !== undefined ? 2.0 * options.lFilterH : 0.01))
        : (options.lFilterH ?? options.lArmHenry ?? 0.02);
    const rFilterOrArmOhm =
      topology === 2
        ? (options.rArmOhm ?? (options.rFilterOhm !== undefined ? 2.0 * options.rFilterOhm : 0.1))
        : (options.rFilterOhm ?? options.rArmOhm ?? 0.2);

    return this.wasm.emt_add_converter_bridge(
      this.solverPtr,
      options.nodeA,
      options.nodeB,
      options.nodeC,
      topology,
      options.vBaseKvLL ?? 230.0,
      vdcKv,
      options.freqHz ?? 60.0,
      options.carrierFreqHz ?? 2500.0,
      options.phaseAngleRad ?? 0.15,
      options.firingAngleDeg ?? 18.0,
      options.modulationIndex ?? 0.9,
      nSm,
      options.cSubmoduleFarad ?? 0.01,
      lFilterOrArmH,
      rFilterOrArmOhm,
      options.dcCapacitanceF ?? 2000e-6,
      options.dcLoadConductanceS ?? 0.02,
      options.dcCurrentSourceAmp ?? 0.0,
      options.enableCcsc ?? true,
    );
  }

  /**
   * Returns instantaneous DC-link voltage (kV) for the specified converter bridge index.
   */
  public getConverterDcVoltageKv(convIdx: number): number {
    if (typeof this.wasm.emt_get_converter_dc_voltage_kv === "function") {
      return this.wasm.emt_get_converter_dc_voltage_kv(this.solverPtr, convIdx);
    }
    return 0.0;
  }

  public getConverterIDcAmp(convIdx: number): number {
    return typeof this.wasm.emt_get_converter_i_dc_amp === "function"
      ? this.wasm.emt_get_converter_i_dc_amp(this.solverPtr, convIdx)
      : 0.0;
  }

  public getConverterPAcWatts(convIdx: number): number {
    return typeof this.wasm.emt_get_converter_p_ac_watts === "function"
      ? this.wasm.emt_get_converter_p_ac_watts(this.solverPtr, convIdx)
      : 0.0;
  }

  public getConverterDutyA(convIdx: number): number {
    return typeof this.wasm.emt_get_converter_duty_a === "function"
      ? this.wasm.emt_get_converter_duty_a(this.solverPtr, convIdx)
      : 0.5;
  }

  public getConverterOverlapRad(convIdx: number): number {
    return typeof this.wasm.emt_get_converter_overlap_rad === "function"
      ? this.wasm.emt_get_converter_overlap_rad(this.solverPtr, convIdx)
      : 0.0;
  }

  public getConverterActiveSmUpperA(convIdx: number): number {
    return typeof this.wasm.emt_get_converter_active_sm_upper_a === "function"
      ? this.wasm.emt_get_converter_active_sm_upper_a(this.solverPtr, convIdx)
      : 0;
  }

  public getConverterSmSpreadPct(convIdx: number): number {
    return typeof this.wasm.emt_get_converter_sm_spread_pct === "function"
      ? this.wasm.emt_get_converter_sm_spread_pct(this.solverPtr, convIdx)
      : 0.0;
  }

  public getConverterTerminalCurrent(convIdx: number, phase: number): number {
    return typeof this.wasm.emt_get_converter_terminal_current === "function"
      ? this.wasm.emt_get_converter_terminal_current(this.solverPtr, convIdx, phase)
      : 0.0;
  }

  /**
   * Adds a 5th-order Krause d-q Induction Machine or Type-3 DFIG (with rotor crowbar protection)
   * directly into the native WebAssembly EMT kernel.
   */
  public addInductionMachine(options: {
    nodeA: number;
    nodeB: number;
    nodeC: number;
    sBaseMva: number;
    vBaseKvLL: number;
    freqHz?: number | undefined;
    rsPu?: number | undefined;
    xsPu?: number | undefined;
    xmPu?: number | undefined;
    rrPu?: number | undefined;
    xrPu?: number | undefined;
    hInertia?: number | undefined;
    dampingD?: number | undefined;
    tmLoadPu?: number | undefined;
    isDfig?: boolean | undefined;
    crowbarThresholdPu?: number | undefined;
  }): number {
    return this.wasm.emt_add_induction_machine(
      this.solverPtr,
      options.nodeA,
      options.nodeB,
      options.nodeC,
      options.sBaseMva,
      options.vBaseKvLL,
      options.freqHz ?? 60.0,
      options.rsPu ?? 0.015,
      options.xsPu ?? 0.1,
      options.xmPu ?? 3.5,
      options.rrPu ?? 0.015,
      options.xrPu ?? 0.1,
      options.hInertia ?? 1.5,
      options.dampingD ?? 0.2,
      options.tmLoadPu ?? 0.6,
      Boolean(options.isDfig),
      options.crowbarThresholdPu ?? 2.0,
    );
  }

  /**
   * Returns current per-unit rotor speed (omega_r) for the specified induction machine index.
   */
  public getInductionMachineSpeedPu(indIdx: number): number {
    if (typeof this.wasm.emt_get_induction_machine_speed_pu === "function") {
      return this.wasm.emt_get_induction_machine_speed_pu(this.solverPtr, indIdx);
    }
    return 1.0;
  }

  /**
   * Returns current electromagnetic torque T_e (pu) for the specified induction machine index.
   */
  public getInductionMachineTorquePu(indIdx: number): number {
    if (typeof this.wasm.emt_get_induction_machine_torque_pu === "function") {
      return this.wasm.emt_get_induction_machine_torque_pu(this.solverPtr, indIdx);
    }
    return 0.0;
  }

  /**
   * Returns true if the DFIG rotor overcurrent crowbar protection has triggered for the specified induction machine.
   */
  public isInductionMachineCrowbarActive(indIdx: number): boolean {
    if (typeof this.wasm.emt_get_induction_machine_crowbar === "function") {
      return Boolean(this.wasm.emt_get_induction_machine_crowbar(this.solverPtr, indIdx));
    }
    return false;
  }

  public setInductionMachineParams(
    indIdx: number,
    initialSlip: number,
    vRotorDPu: number,
    vRotorQPu: number,
    crowbarResistancePu: number,
    vBasePeakOverride = 0.0,
    gEqOverride = 0.0,
  ): void {
    if (typeof this.wasm.emt_set_induction_machine_params === "function") {
      this.wasm.emt_set_induction_machine_params(
        this.solverPtr,
        indIdx,
        initialSlip,
        vRotorDPu,
        vRotorQPu,
        crowbarResistancePu,
        vBasePeakOverride,
        gEqOverride,
      );
    }
  }

  public getInductionMachineRotorCurrentPu(indIdx: number): number {
    return typeof this.wasm.emt_get_induction_machine_rotor_current_pu === "function"
      ? this.wasm.emt_get_induction_machine_rotor_current_pu(this.solverPtr, indIdx)
      : 0.0;
  }

  public getInductionMachineEqPrimePu(indIdx: number): number {
    return typeof this.wasm.emt_get_induction_machine_eq_prime_pu === "function"
      ? this.wasm.emt_get_induction_machine_eq_prime_pu(this.solverPtr, indIdx)
      : 0.0;
  }

  public getInductionMachineEdPrimePu(indIdx: number): number {
    return typeof this.wasm.emt_get_induction_machine_ed_prime_pu === "function"
      ? this.wasm.emt_get_induction_machine_ed_prime_pu(this.solverPtr, indIdx)
      : 0.0;
  }

  public getInductionMachineTerminalCurrent(indIdx: number, phase: number): number {
    return typeof this.wasm.emt_get_induction_machine_terminal_current === "function"
      ? this.wasm.emt_get_induction_machine_terminal_current(this.solverPtr, indIdx, phase)
      : 0.0;
  }

  /**
   * Adds a J. Marti / Vector-Fitted Frequency-Dependent Transmission Line (FD-Line)
   * with recursive convolution poles for characteristic admittance Y_c(s) and propagation H(s).
   */
  public addFrequencyDependentLine(options: {
    fromNode: number;
    toNode: number;
    gInf: number;
    tauSec: number;
    yPoles?: { pole: number; residue: number }[] | undefined;
    hPoles?: { pole: number; residue: number }[] | undefined;
  }): number {
    const yPoles = options.yPoles ?? [];
    const hPoles = options.hPoles ?? [];
    const idx = this.wasm.emt_add_fd_line(
      this.solverPtr,
      options.fromNode,
      options.toNode,
      options.gInf,
      options.tauSec,
      Math.max(4, yPoles.length),
      Math.max(4, hPoles.length),
    );
    if (idx >= 0) {
      for (const p of yPoles) {
        this.addFdLineYPole(idx, p.pole, p.residue);
      }
      for (const p of hPoles) {
        this.addFdLineHPole(idx, p.pole, p.residue);
      }
    }
    return idx;
  }

  /**
   * Appends a rational pole-residue pair to Y_c(s) of the specified FD-Line.
   */
  public addFdLineYPole(fdLineIdx: number, poleRad: number, residueSiemens: number): number {
    return this.wasm.emt_add_fd_line_y_pole(this.solverPtr, fdLineIdx, poleRad, residueSiemens);
  }

  /**
   * Appends a rational pole-residue pair to H(s) of the specified FD-Line.
   */
  public addFdLineHPole(fdLineIdx: number, poleRad: number, residueDimless: number): number {
    return this.wasm.emt_add_fd_line_h_pole(this.solverPtr, fdLineIdx, poleRad, residueDimless);
  }

  /**
   * Returns current sending-end recursive convolution history current for the specified FD-Line.
   */
  public getFdLineHistFrom(fdLineIdx: number): number {
    if (typeof this.wasm.emt_get_fd_line_hist_from === "function") {
      return this.wasm.emt_get_fd_line_hist_from(this.solverPtr, fdLineIdx);
    }
    return 0.0;
  }

  /**
   * Returns current receiving-end recursive convolution history current for the specified FD-Line.
   */
  public getFdLineHistTo(fdLineIdx: number): number {
    if (typeof this.wasm.emt_get_fd_line_hist_to === "function") {
      return this.wasm.emt_get_fd_line_hist_to(this.solverPtr, fdLineIdx);
    }
    return 0.0;
  }

  /**
   * Adds a 3-phase coupled Modal FD-Line from 3 previously registered modal FD lines (0, alpha, beta).
   */
  public addModalFdLine(
    fromA: number,
    fromB: number,
    fromC: number,
    toA: number,
    toB: number,
    toC: number,
    mode0Idx: number,
    modeAlphaIdx: number,
    modeBetaIdx: number,
  ): number {
    if (typeof this.wasm.emt_add_modal_fd_line === "function") {
      return this.wasm.emt_add_modal_fd_line(
        this.solverPtr,
        fromA,
        fromB,
        fromC,
        toA,
        toB,
        toC,
        mode0Idx,
        modeAlphaIdx,
        modeBetaIdx,
      );
    }
    return -1;
  }

  public getModalFdLineCurrent(mfdIdx: number, phase: number): number {
    return typeof this.wasm.emt_get_modal_fd_line_current === "function"
      ? this.wasm.emt_get_modal_fd_line_current(this.solverPtr, mfdIdx, phase)
      : 0.0;
  }

  /**
   * Adds a CSMF (Continuous System Modeling Functions) control block executed inside WASM at each step.
   */
  public addControlBlock(options: {
    type:
      | "const"
      | "gain"
      | "sum"
      | "sub"
      | "mult"
      | "div"
      | "limit"
      | "pi"
      | "lag"
      | "lead_lag"
      | "leadlag"
      | "cmp"
      | "compar"
      | "node_v_sensor"
      | "branch_i_sensor"
      | "sensor_v"
      | "sensor_i"
      | "tbreakn";
    in1?: number | undefined;
    in2?: number | undefined;
    k1?: number | undefined;
    k2?: number | undefined;
    t1?: number | undefined;
    t2?: number | undefined;
    p0?: number | undefined;
    p1?: number | undefined;
    p2?: number | undefined;
    minOut?: number | undefined;
    maxOut?: number | undefined;
  }): number {
    const typeMap: Record<string, number> = {
      const: 0,
      gain: 1,
      sum: 2,
      sub: 3,
      mult: 4,
      div: 5,
      limit: 6,
      pi: 7,
      lag: 8,
      lead_lag: 9,
      leadlag: 9,
      cmp: 10,
      compar: 10,
      node_v_sensor: 11,
      sensor_v: 11,
      branch_i_sensor: 12,
      sensor_i: 12,
      tbreakn: 13,
    };
    const p0 = options.p0 ?? options.k1 ?? 1.0;
    const p1 =
      options.p1 ??
      (options.type === "lag" || options.type === "lead_lag" || options.type === "leadlag"
        ? (options.t1 ?? 0.05)
        : (options.k2 ?? 0.0));
    const p2 = options.p2 ?? options.t2 ?? 0.0;
    return this.wasm.emt_add_control_block(
      this.solverPtr,
      typeMap[options.type] ?? 0,
      options.in1 ?? -1,
      options.in2 ?? -1,
      p0,
      p1,
      p2,
      options.minOut ?? -1e9,
      options.maxOut ?? 1e9,
    );
  }

  /** Configures sensor mode (`0=instant, 1=peak, 2=rms`) and target kind (`0=rlc, 1=breaker, 2=xfmr`) on a CSMF sensor block. */
  public configControlSensor(blockIdx: number, sensorKind: number, sensorMode: number, rmsWinLen = 0): void {
    if (typeof this.wasm.emt_config_control_sensor === "function") {
      this.wasm.emt_config_control_sensor(this.solverPtr, blockIdx, sensorKind, sensorMode, rmsWinLen);
    }
  }

  /** Binds an actuator (`1=breaker_trip`, `2=breaker_status`, `3=source_v_kv`) to a CSMF control block. */
  public bindControlActuator(blockIdx: number, actType: 1 | 2 | 3, targetIdx: number): void {
    if (typeof this.wasm.emt_bind_control_actuator === "function") {
      this.wasm.emt_bind_control_actuator(this.solverPtr, blockIdx, actType, targetIdx);
    }
  }

  public addExternalNortonPort(node: number, gEq: number): number {
    return typeof this.wasm.emt_add_external_norton_port === "function"
      ? this.wasm.emt_add_external_norton_port(this.solverPtr, node, gEq)
      : -1;
  }

  public setExternalNortonCurrent(portIdx: number, iInjAmp: number): void {
    if (typeof this.wasm.emt_set_external_norton_current === "function") {
      this.wasm.emt_set_external_norton_current(this.solverPtr, portIdx, iInjAmp);
    }
  }

  public setNodeVoltage(nodeIdx: number, vVolts: number): void {
    if (typeof this.wasm.emt_set_node_voltage === "function") {
      this.wasm.emt_set_node_voltage(this.solverPtr, nodeIdx, vVolts);
    }
  }

  public setBranchState(
    branchIdx: number,
    iHistL: number,
    iHistC: number,
    current: number,
    vCap = 0,
    iPrev = 0,
    iHistL0 = 0,
    iHistC0 = 0,
    vCap0 = 0,
    iPrev0 = 0,
  ): void {
    if (typeof this.wasm.emt_set_branch_state === "function") {
      this.wasm.emt_set_branch_state(
        this.solverPtr,
        branchIdx,
        iHistL,
        iHistC,
        current,
        vCap,
        iPrev,
        iHistL0,
        iHistC0,
        vCap0,
        iPrev0,
      );
    }
  }

  public setXfmrState(xfmrIdx: number, iHistP: number, currentP: number): void {
    if (typeof this.wasm.emt_set_xfmr_state === "function") {
      this.wasm.emt_set_xfmr_state(this.solverPtr, xfmrIdx, iHistP, currentP);
    }
  }

  public setBreakerCurrent(brkIdx: number, current: number): void {
    if (typeof this.wasm.emt_set_breaker_current === "function") {
      this.wasm.emt_set_breaker_current(this.solverPtr, brkIdx, current);
    }
  }

  public setBergeronSample(lineIdx: number, sampleIdx: number, valFrom: number, valTo: number): void {
    if (typeof this.wasm.emt_set_bergeron_sample === "function") {
      this.wasm.emt_set_bergeron_sample(this.solverPtr, lineIdx, sampleIdx, valFrom, valTo);
    }
  }

  public setBergeronIdx(lineIdx: number, bufIdx: number): void {
    if (typeof this.wasm.emt_set_bergeron_idx === "function") {
      this.wasm.emt_set_bergeron_idx(this.solverPtr, lineIdx, bufIdx);
    }
  }

  public setSatCoreState(scIdx: number, fluxWb: number, vPrev: number): void {
    if (typeof this.wasm.emt_set_sat_core_state === "function") {
      this.wasm.emt_set_sat_core_state(this.solverPtr, scIdx, fluxWb, vPrev);
    }
  }

  /**
   * Updates the external input values of a CSMF control block in WASM linear memory.
   */
  public setControlInput(blkIdx: number, u0: number, u1 = 0.0): void {
    if (typeof this.wasm.emt_set_control_input === "function") {
      this.wasm.emt_set_control_input(this.solverPtr, blkIdx, u0, u1);
    }
  }

  /**
   * Reads the instantaneous output of a CSMF control block in WASM linear memory.
   */
  public getControlOutput(blkIdx: number): number {
    if (typeof this.wasm.emt_get_control_output === "function") {
      return this.wasm.emt_get_control_output(this.solverPtr, blkIdx);
    }
    return 0.0;
  }

  /**
   * Adds a 3-Phase Synchronous Reference Frame Phase-Locked Loop (SRF-PLL) in WASM linear memory.
   */
  public addPll(options: {
    nodeA: number;
    nodeB: number;
    nodeC: number;
    vBaseKvLL?: number | undefined;
    vBasePeak?: number | undefined;
    fNomHz?: number | undefined;
    kp?: number | undefined;
    ki?: number | undefined;
  }): number {
    const vBaseKvLL =
      options.vBaseKvLL ??
      (options.vBasePeak !== undefined ? (options.vBasePeak / 1000.0) * Math.sqrt(3.0 / 2.0) : 1.0);
    return this.wasm.emt_add_pll(
      this.solverPtr,
      options.nodeA,
      options.nodeB,
      options.nodeC,
      vBaseKvLL,
      options.fNomHz ?? 60.0,
      options.kp ?? 50.0,
      options.ki ?? 500.0,
    );
  }

  /**
   * Returns tracked frequency (Hz) of the specified 3-phase SRF-PLL.
   */
  public getPllFreqHz(pllIdx: number): number {
    if (typeof this.wasm.emt_get_pll_freq_hz === "function") {
      return this.wasm.emt_get_pll_freq_hz(this.solverPtr, pllIdx);
    }
    return 60.0;
  }

  /**
   * Returns tracked synchronous phase angle theta (radians in [0, 2*pi)) of the specified 3-phase SRF-PLL.
   */
  public getPllAngleRad(pllIdx: number): number {
    if (typeof this.wasm.emt_get_pll_angle_rad === "function") {
      return this.wasm.emt_get_pll_angle_rad(this.solverPtr, pllIdx);
    }
    return 0.0;
  }

  /**
   * Returns positive-sequence d-axis voltage V_d (pu) of the specified 3-phase SRF-PLL.
   */
  public getPllVdPu(pllIdx: number): number {
    if (typeof this.wasm.emt_get_pll_vd_pu === "function") {
      return this.wasm.emt_get_pll_vd_pu(this.solverPtr, pllIdx);
    }
    return 0.0;
  }

  /**
   * Returns quadrature q-axis voltage V_q (pu) of the specified 3-phase SRF-PLL.
   */
  public getPllVqPu(pllIdx: number): number {
    if (typeof this.wasm.emt_get_pll_vq_pu === "function") {
      return this.wasm.emt_get_pll_vq_pu(this.solverPtr, pllIdx);
    }
    return 0.0;
  }

  /**
   * Assembles the system conductance matrix [G] and factors it using
   * row-equilibrated LU decomposition with partial pivoting.
   */
  public buildAndFactorize(): boolean {
    const ok = this.wasm.emt_build_and_factorize(this.solverPtr);
    return Boolean(ok);
  }

  /**
   * Resets simulation time and history currents to zero without reallocating WASM arena memory.
   */
  public reset(): void {
    if (typeof this.wasm.emt_reset === "function") {
      this.wasm.emt_reset(this.solverPtr);
    }
  }

  /**
   * Pre-allocates a continuous trajectory buffer in WASM linear memory
   * for zero-copy streaming of simulation results.
   */
  public allocateTrajectory(maxSteps: number): void {
    if (this.trajectoryPtr !== 0 && maxSteps <= this.maxTrajectorySteps) {
      this.reset();
      return;
    }
    this.maxTrajectorySteps = maxSteps;
    this.trajectoryPtr = this.wasm.emt_alloc_trajectory(this.solverPtr, maxSteps);
  }

  /**
   * Advances the simulation by a single microsecond time step dt.
   */
  public step(): void {
    this.wasm.emt_step(this.solverPtr);
  }

  /**
   * Runs nSteps consecutively entirely inside WebAssembly linear memory
   * with zero JS/V8 boundary crossings.
   */
  public runSteps(nSteps: number): number {
    return this.wasm.emt_run_steps(this.solverPtr, nSteps);
  }

  /**
   * Returns direct Float64Array view of the current node voltages [v0, v1, ..., v(N-1)].
   */
  public getVoltages(): Float64Array {
    const vPtr = this.wasm.emt_get_voltages_ptr(this.solverPtr);
    return new Float64Array(this.memory.buffer, vPtr, this.nNodes);
  }

  /**
   * Returns current simulation time in seconds.
   */
  public getTime(): number {
    return this.wasm.emt_get_time(this.solverPtr);
  }

  /**
   * Returns total number of LU factorizations performed during the simulation.
   */
  public getFactorizationCount(): number {
    if (typeof this.wasm.emt_get_factorization_count === "function") {
      return this.wasm.emt_get_factorization_count(this.solverPtr);
    }
    return 1;
  }

  /**
   * Returns current branch current for the specified branch index.
   */
  public getBranchCurrent(branchIdx: number): number {
    return this.wasm.emt_get_branch_current(this.solverPtr, branchIdx);
  }

  /**
   * Returns cumulative absorbed energy (Joules) for the specified MOV surge arrester index.
   */
  public getArresterEnergy(arrIdx: number): number {
    if (typeof this.wasm.emt_get_arrester_energy === "function") {
      return this.wasm.emt_get_arrester_energy(this.solverPtr, arrIdx);
    }
    return 0;
  }

  /**
   * Returns current per-unit rotor speed (omega / omega_sync) for the specified synchronous machine index.
   */
  public getMachineSpeedPu(macIdx: number): number {
    if (typeof this.wasm.emt_get_machine_speed_pu === "function") {
      return this.wasm.emt_get_machine_speed_pu(this.solverPtr, macIdx);
    }
    return 1.0;
  }

  /**
   * Returns current rotor power angle delta (degrees) for the specified synchronous machine index.
   */
  public getMachineAngleDeg(macIdx: number): number {
    if (typeof this.wasm.emt_get_machine_angle_deg === "function") {
      return this.wasm.emt_get_machine_angle_deg(this.solverPtr, macIdx);
    }
    return 0.0;
  }

  public getBreakerStatus(brkIdx: number): number {
    return typeof this.wasm.emt_get_breaker_status === "function"
      ? this.wasm.emt_get_breaker_status(this.solverPtr, brkIdx)
      : 0;
  }

  public getBreakerCurrent(brkIdx: number): number {
    return typeof this.wasm.emt_get_breaker_current === "function"
      ? this.wasm.emt_get_breaker_current(this.solverPtr, brkIdx)
      : 0.0;
  }

  public getXfmrCurrent(xfmrIdx: number): number {
    return typeof this.wasm.emt_get_xfmr_current === "function"
      ? this.wasm.emt_get_xfmr_current(this.solverPtr, xfmrIdx)
      : 0.0;
  }

  public getArresterCurrent(arrIdx: number): number {
    return typeof this.wasm.emt_get_arrester_current === "function"
      ? this.wasm.emt_get_arrester_current(this.solverPtr, arrIdx)
      : 0.0;
  }

  public getMachineTorquePu(macIdx: number): number {
    return typeof this.wasm.emt_get_machine_torque_pu === "function"
      ? this.wasm.emt_get_machine_torque_pu(this.solverPtr, macIdx)
      : 0.0;
  }

  public getMachineEqPrimePu(macIdx: number): number {
    return typeof this.wasm.emt_get_machine_eq_prime_pu === "function"
      ? this.wasm.emt_get_machine_eq_prime_pu(this.solverPtr, macIdx)
      : 0.0;
  }

  public getMachineEdPrimePu(macIdx: number): number {
    return typeof this.wasm.emt_get_machine_ed_prime_pu === "function"
      ? this.wasm.emt_get_machine_ed_prime_pu(this.solverPtr, macIdx)
      : 0.0;
  }

  public getMachineEqSubPu(macIdx: number): number {
    return typeof this.wasm.emt_get_machine_eq_sub_pu === "function"
      ? this.wasm.emt_get_machine_eq_sub_pu(this.solverPtr, macIdx)
      : 0.0;
  }

  public getMachineEdSubPu(macIdx: number): number {
    return typeof this.wasm.emt_get_machine_ed_sub_pu === "function"
      ? this.wasm.emt_get_machine_ed_sub_pu(this.solverPtr, macIdx)
      : 0.0;
  }

  public getMachineTerminalCurrent(macIdx: number, phase: number): number {
    return typeof this.wasm.emt_get_machine_terminal_current === "function"
      ? this.wasm.emt_get_machine_terminal_current(this.solverPtr, macIdx, phase)
      : 0.0;
  }

  /**
   * Allocates linear-memory branch trajectory recording buffer for `maxSteps`.
   * Returns total channel stride per step.
   */
  public allocateBranchTrajectory(maxSteps: number): number {
    if (typeof this.wasm.emt_alloc_branch_trajectory === "function") {
      this.branchTrajStride = this.wasm.emt_get_branch_trajectory_stride?.(this.solverPtr) ?? 0;
      this.branchTrajPtr =
        this.branchTrajStride > 0 ? this.wasm.emt_alloc_branch_trajectory(this.solverPtr, maxSteps) : 0;
      return this.branchTrajStride;
    }
    return 0;
  }

  /**
   * Allocates linear-memory CSMF control signal trajectory recording buffer for `maxSteps`.
   */
  public allocateCtrlTrajectory(maxSteps: number, nCtrlBlocks: number): number {
    if (nCtrlBlocks > 0 && typeof this.wasm.emt_alloc_ctrl_trajectory === "function") {
      this.ctrlTrajStride = nCtrlBlocks;
      this.ctrlTrajPtr = this.wasm.emt_alloc_ctrl_trajectory(this.solverPtr, maxSteps);
      return this.ctrlTrajStride;
    }
    return 0;
  }

  /**
   * Executes a complete transient simulation for totalSteps with zero GC pauses,
   * returning unpacked trajectory arrays.
   */
  public solve(
    totalSteps: number,
    options?: {
      recordBranchCurrents?: boolean | undefined;
      nCtrlBlocks?: number | undefined;
      skipAllocate?: boolean | undefined;
    },
  ): WasmEmtSimulationResult {
    if (!options?.skipAllocate) {
      this.allocateTrajectory(totalSteps);
      if (options?.recordBranchCurrents) {
        this.allocateBranchTrajectory(totalSteps);
      }
      if ((options?.nCtrlBlocks ?? 0) > 0) {
        this.allocateCtrlTrajectory(totalSteps, options!.nCtrlBlocks!);
      }
    }

    const tStart = performance.now();
    this.runSteps(totalSteps);
    const executionTimeMs = performance.now() - tStart;

    const recordedCount = this.wasm.emt_get_trajectory_count(this.solverPtr);
    const stride = 1 + this.nNodes;
    const rawBuffer = new Float64Array(this.memory.buffer, this.trajectoryPtr, recordedCount * stride);

    // Unpack trajectory into time points and node voltage series
    const timePoints = new Float64Array(recordedCount);
    const voltages: Float64Array[] = [];
    for (let i = 0; i < this.nNodes; i++) {
      voltages.push(new Float64Array(recordedCount));
    }

    for (let k = 0; k < recordedCount; k++) {
      const base = k * stride;
      timePoints[k] = rawBuffer[base]!;
      for (let i = 0; i < this.nNodes; i++) {
        voltages[i]![k] = rawBuffer[base + 1 + i]!;
      }
    }

    let branchTrajectories: Float64Array[] | undefined;
    if (options?.recordBranchCurrents && this.branchTrajPtr !== 0 && this.branchTrajStride > 0) {
      const bRaw = new Float64Array(this.memory.buffer, this.branchTrajPtr, recordedCount * this.branchTrajStride);
      branchTrajectories = [];
      for (let c = 0; c < this.branchTrajStride; c++) {
        branchTrajectories.push(new Float64Array(recordedCount));
      }
      for (let k = 0; k < recordedCount; k++) {
        const base = k * this.branchTrajStride;
        for (let c = 0; c < this.branchTrajStride; c++) {
          branchTrajectories[c]![k] = bRaw[base + c]!;
        }
      }
    }

    let ctrlTrajectories: Float64Array[] | undefined;
    if ((options?.nCtrlBlocks ?? 0) > 0 && this.ctrlTrajPtr !== 0 && this.ctrlTrajStride > 0) {
      const cRaw = new Float64Array(this.memory.buffer, this.ctrlTrajPtr, recordedCount * this.ctrlTrajStride);
      ctrlTrajectories = [];
      for (let c = 0; c < this.ctrlTrajStride; c++) {
        ctrlTrajectories.push(new Float64Array(recordedCount));
      }
      for (let k = 0; k < recordedCount; k++) {
        const base = k * this.ctrlTrajStride;
        for (let c = 0; c < this.ctrlTrajStride; c++) {
          ctrlTrajectories[c]![k] = cRaw[base + c]!;
        }
      }
    }

    const stepsPerSecond = executionTimeMs > 0 ? recordedCount / (executionTimeMs / 1000) : 0;

    return {
      stepCount: recordedCount,
      factorizationCount: this.getFactorizationCount(),
      totalNonlinearIterations: this.getTotalNonlinearIterations(),
      simulatedTimeSec: this.getTime(),
      executionTimeMs,
      stepsPerSecond,
      timePoints,
      voltages,
      branchTrajectories,
      ctrlTrajectories,
    };
  }

  /**
   * Registers a 3-phase hybrid EMT-TS boundary interface port at `(nodeA, nodeB, nodeC)`
   * with driving-point Norton conductance `gThevenin` (per phase) and sliding-window fundamental DFT.
   */
  public registerHybridBoundary(
    nodeA: number,
    nodeB: number,
    nodeC: number,
    gThevenin: number,
    freqNomHz = 60.0,
  ): number {
    if (typeof this.wasm.emt_register_hybrid_boundary === "function") {
      return this.wasm.emt_register_hybrid_boundary(this.solverPtr, nodeA, nodeB, nodeC, gThevenin, freqNomHz);
    }
    return -1;
  }

  /**
   * Updates the 3-phase Norton injection target magnitudes (in peak Amperes) and phase angles (in radians)
   * at hybrid boundary `bndIdx`, ramping linearly over `rampSteps` fast EMT sub-steps.
   */
  public updateBoundaryNorton(
    bndIdx: number,
    iMagA: number,
    iAngA: number,
    iMagB: number,
    iAngB: number,
    iMagC: number,
    iAngC: number,
    rampSteps = 1,
  ): void {
    if (typeof this.wasm.emt_update_boundary_norton === "function") {
      this.wasm.emt_update_boundary_norton(this.solverPtr, bndIdx, iMagA, iAngA, iMagB, iAngB, iMagC, iAngC, rampSteps);
    }
  }

  /**
   * Reads the latest sliding-window Fortescue sequence phasors `(V1, V2, V0, I1, P1, Q1)`
   * directly from WebAssembly linear memory with zero-copy view access.
   */
  public getBoundarySequencePhasors(bndIdx: number): WasmEmtHybridBoundarySequencePhasors {
    if (typeof this.wasm.emt_get_boundary_sequence_ptr === "function") {
      const ptr = this.wasm.emt_get_boundary_sequence_ptr(this.solverPtr, bndIdx);
      if (ptr > 0) {
        const view = new Float64Array(this.memory.buffer, ptr, 8);
        const v1Re = view[0]!;
        const v1Im = view[1]!;
        const v2Re = view[2]!;
        const v2Im = view[3]!;
        const v0Re = view[4]!;
        const v0Im = view[5]!;
        const i1Re = view[6]!;
        const i1Im = view[7]!;

        const v1PeakVolts = Math.hypot(v1Re, v1Im);
        const v1AngleRad = Math.atan2(v1Im, v1Re);
        const v2PeakVolts = Math.hypot(v2Re, v2Im);
        const v0PeakVolts = Math.hypot(v0Re, v0Im);
        const i1PeakAmp = Math.hypot(i1Re, i1Im);
        const i1AngleRad = Math.atan2(i1Im, i1Re);

        // S_1 = (3/2) * V_1_peak * conj(I_1_peak)
        const p1Watts = 1.5 * (v1Re * i1Re + v1Im * i1Im);
        const q1Var = 1.5 * (v1Im * i1Re - v1Re * i1Im);

        return {
          v1Re,
          v1Im,
          v1PeakVolts,
          v1AngleRad,
          v2Re,
          v2Im,
          v2PeakVolts,
          v0Re,
          v0Im,
          v0PeakVolts,
          i1Re,
          i1Im,
          i1PeakAmp,
          i1AngleRad,
          p1Mw: p1Watts * 1e-6,
          q1Mvar: q1Var * 1e-6,
        };
      }
    }
    return {
      v1Re: 0,
      v1Im: 0,
      v1PeakVolts: 0,
      v1AngleRad: 0,
      v2Re: 0,
      v2Im: 0,
      v2PeakVolts: 0,
      v0Re: 0,
      v0Im: 0,
      v0PeakVolts: 0,
      i1Re: 0,
      i1Im: 0,
      i1PeakAmp: 0,
      i1AngleRad: 0,
      p1Mw: 0,
      q1Mvar: 0,
    };
  }
}

/**
 * Invokes the AssemblyScript `emt_partition_network` kernel in WebAssembly linear memory
 * to partition an EMT graph across `numPartitions` delay-decoupled domains.
 */
export function partitionEmtGraphWasm(
  nNodes: number,
  zeroDelayEdges: ReadonlyArray<{ from: number; to: number }>,
  delayLines: ReadonlyArray<{ from: number; to: number; tauSec: number }>,
  dtSec: number,
  numPartitions: number,
  wasmExports?: WasmEmtExports,
): { nodePartitions: Int32Array; cutLineCount: number } {
  const wasm = (wasmExports ?? getDefaultWasmExports()) as WasmEmtExports | undefined;
  if (
    wasm &&
    typeof wasm.emt_partition_network === "function" &&
    typeof wasm.atomicChunkAlloc === "function" &&
    nNodes > 0
  ) {
    const nB = zeroDelayEdges.length;
    const nL = delayLines.length;
    const bFromPtr = nB > 0 ? wasm.atomicChunkAlloc(nB * 4) : 0;
    const bToPtr = nB > 0 ? wasm.atomicChunkAlloc(nB * 4) : 0;
    const lFromPtr = nL > 0 ? wasm.atomicChunkAlloc(nL * 4) : 0;
    const lToPtr = nL > 0 ? wasm.atomicChunkAlloc(nL * 4) : 0;
    const lTauPtr = nL > 0 ? wasm.atomicChunkAlloc(nL * 8) : 0;
    const outPartPtr = wasm.atomicChunkAlloc(nNodes * 4);

    if (nB > 0) {
      const bFromView = new Int32Array(wasm.memory.buffer, bFromPtr, nB);
      const bToView = new Int32Array(wasm.memory.buffer, bToPtr, nB);
      for (let i = 0; i < nB; i++) {
        bFromView[i] = zeroDelayEdges[i]!.from;
        bToView[i] = zeroDelayEdges[i]!.to;
      }
    }
    if (nL > 0) {
      const lFromView = new Int32Array(wasm.memory.buffer, lFromPtr, nL);
      const lToView = new Int32Array(wasm.memory.buffer, lToPtr, nL);
      const lTauView = new Float64Array(wasm.memory.buffer, lTauPtr, nL);
      for (let i = 0; i < nL; i++) {
        lFromView[i] = delayLines[i]!.from;
        lToView[i] = delayLines[i]!.to;
        lTauView[i] = delayLines[i]!.tauSec;
      }
    }

    const cutLineCount = wasm.emt_partition_network(
      nNodes,
      nB,
      bFromPtr,
      bToPtr,
      nL,
      lFromPtr,
      lToPtr,
      lTauPtr,
      dtSec,
      numPartitions,
      outPartPtr,
    );
    const outView = new Int32Array(wasm.memory.buffer, outPartPtr, nNodes);
    const nodePartitions = new Int32Array(outView);
    return { nodePartitions, cutLineCount };
  }

  // Deterministic TypeScript Union-Find + FM fallback
  const parent = new Int32Array(nNodes);
  const size = new Int32Array(nNodes);
  for (let i = 0; i < nNodes; i++) {
    parent[i] = i;
    size[i] = 1;
  }
  const find = (x: number): number => {
    let r = x;
    while (parent[r] !== r) r = parent[r]!;
    let c = x;
    while (c !== r) {
      const nxt = parent[c]!;
      parent[c] = r;
      c = nxt;
    }
    return r;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    if (size[ra]! < size[rb]!) {
      parent[ra] = rb;
      size[rb]! += size[ra]!;
    } else {
      parent[rb] = ra;
      size[ra]! += size[rb]!;
    }
  };
  for (const e of zeroDelayEdges) {
    if (e.from >= 0 && e.from < nNodes && e.to >= 0 && e.to < nNodes) {
      union(e.from, e.to);
    }
  }
  for (const l of delayLines) {
    if (l.tauSec + 1e-12 < dtSec && l.from >= 0 && l.from < nNodes && l.to >= 0 && l.to < nNodes) {
      union(l.from, l.to);
    }
  }
  const rootToCluster = new Map<number, number>();
  const clusterWeight: number[] = [];
  const nodeCluster = new Int32Array(nNodes);
  for (let i = 0; i < nNodes; i++) {
    const r = find(i);
    let c = rootToCluster.get(r);
    if (c === undefined) {
      c = clusterWeight.length;
      rootToCluster.set(r, c);
      clusterWeight.push(size[r]!);
    }
    nodeCluster[i] = c;
  }
  const nClusters = clusterWeight.length;
  const kParts = Math.max(1, Math.min(numPartitions, nClusters || 1));
  const clusterPart = new Int32Array(nClusters);
  const targetLoad = nNodes / kParts;
  let curP = 0;
  let accLoad = 0;
  for (let c = 0; c < nClusters; c++) {
    const w = clusterWeight[c]!;
    const remClusters = nClusters - c;
    const remParts = kParts - curP - 1;
    if (
      curP < kParts - 1 &&
      accLoad > 0 &&
      remClusters >= remParts &&
      (remClusters === remParts || accLoad + w > targetLoad * 1.05)
    ) {
      curP++;
      accLoad = 0;
    }
    clusterPart[c] = curP;
    accLoad += w;
  }
  const nodePartitions = new Int32Array(nNodes);
  for (let i = 0; i < nNodes; i++) {
    nodePartitions[i] = clusterPart[nodeCluster[i]!]!;
  }
  let cutLineCount = 0;
  for (const l of delayLines) {
    if (l.tauSec + 1e-12 >= dtSec && l.from >= 0 && l.from < nNodes && l.to >= 0 && l.to < nNodes) {
      if (nodePartitions[l.from] !== nodePartitions[l.to]) cutLineCount++;
    }
  }
  return { nodePartitions, cutLineCount };
}
